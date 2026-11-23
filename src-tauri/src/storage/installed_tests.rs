use super::*;

fn snapshot_file(base: &Path, raw: &str, kind: &str) -> Option<PathBuf> {
    if raw.is_empty() || raw.starts_with("http://") || raw.starts_with("https://") {
        return None;
    }
    if let Some(relative) = safe_relative(raw) {
        let path = base.join(relative);
        if path.is_file() {
            return Some(path);
        }
    }
    let normalized = raw.replace('\\', "/");
    if let Some(index) = normalized.to_lowercase().rfind(&format!("/{kind}/")) {
        let relative = &normalized[index + 1..];
        if safe_relative(relative).is_some() && base.join(relative).is_file() {
            return Some(base.join(relative));
        }
    }
    Path::new(raw).is_file().then(|| PathBuf::from(raw))
}

#[tokio::test]
#[ignore = "requires a private snapshot; never opens or upgrades the installed library"]
async fn installed_snapshot_upgrade_preserves_records_and_resource_bytes() {
    let source =
        PathBuf::from(std::env::var("ACG_INSTALLED_SNAPSHOT").expect("snapshot directory"));
    let report = PathBuf::from(std::env::var("ACG_INSTALLED_REPORT").expect("report path"));
    let root = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .unwrap()
        .join("outputs");
    let target = root.join("installed-upgrade-tests").join(stamp());
    fs::create_dir_all(&target).unwrap();

    // Snapshot only. No connection is opened against the actual installed database.
    let mut original = connect(&source.join("acg.db"), false, true).await.unwrap();
    let works = query(&mut original, "SELECT * FROM works ORDER BY id", &[])
        .await
        .unwrap();
    let mut histories: Vec<(&str, Vec<Value>)> = Vec::new();
    for table in [
        "settings",
        "activity_log",
        "play_sessions",
        "sqlite_sequence",
    ] {
        let exists: i64 =
            sqlx::query_scalar("SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name=?")
                .bind(table)
                .fetch_one(&mut original)
                .await
                .unwrap();
        if exists > 0 {
            let order = if table == "settings" {
                "key"
            } else if table == "sqlite_sequence" {
                "name"
            } else {
                "id"
            };
            histories.push((
                table,
                query(
                    &mut original,
                    &format!("SELECT * FROM {table} ORDER BY {order}"),
                    &[],
                )
                .await
                .unwrap(),
            ));
        }
    }
    original.close().await.unwrap();
    copy_file(&source.join("acg.db"), &target.join("acg.db")).unwrap();
    for folder in ["covers", "backgrounds", "calendar_cache", "backups"] {
        copy_tree(&source.join(folder), &target.join(folder)).unwrap();
    }
    // The observed 0.3.0 installed database has WAL headers even when no WAL
    // sidecar remains. Reproduce that mode on the private test copy as well.
    let mut legacy = connect(&target.join("acg.db"), false, false).await.unwrap();
    let journal: String = sqlx::query_scalar("PRAGMA journal_mode=WAL")
        .fetch_one(&mut legacy)
        .await
        .unwrap();
    assert_eq!(journal, "wal");
    legacy.close().await.unwrap();
    let (pool, lock) = open_library(&target)
        .await
        .expect("actual installed snapshot must upgrade");
    let mut conn = pool.acquire().await.unwrap();
    let upgraded = query(&mut conn, "SELECT * FROM works ORDER BY id", &[])
        .await
        .unwrap();
    assert_eq!(works.len(), upgraded.len(), "work count changed");
    let mut preserved_fields = 0;
    let mut cover_files_verified = 0;
    let mut preexisting_missing_covers = 0;
    let mut remaining_missing_covers = 0;
    let mut remote_refs_verified = 0;
    for (before, after) in works.iter().zip(&upgraded) {
        for (field, value) in before.as_object().unwrap() {
            if ["cover_path", "cover_url", "season"].contains(&field.as_str()) {
                continue;
            }
            assert!(
                value == &after[field],
                "original field changed: id={} field={field}",
                before["id"]
            );
            preserved_fields += 1;
        }
        let season = if before["season"] == "fall" {
            json!("autumn")
        } else {
            before["season"].clone()
        };
        assert!(
            season == after["season"],
            "season mapping changed meaning: id={}",
            before["id"]
        );
        let raw = before["cover_path"].as_str().unwrap_or("");
        let fallback = before["cover_url"].as_str().unwrap_or("");
        if !fallback.is_empty() {
            assert!(
                after["cover_url"] == fallback,
                "fallback URL lost: id={}",
                before["id"]
            );
            remote_refs_verified += 1;
        }
        if raw.starts_with("http://") || raw.starts_with("https://") {
            assert!(
                after["cover_path"] == raw || after["cover_url"] == raw,
                "primary URL lost: id={}",
                before["id"]
            );
            remote_refs_verified += 1;
        } else if let Some(file) = snapshot_file(&source, raw, "covers") {
            let actual = PathBuf::from(display_reference(
                &target,
                after["cover_path"].as_str().unwrap_or(""),
            ));
            assert!(
                actual.is_file(),
                "existing local cover lost: id={}",
                before["id"]
            );
            assert!(
                fs::read(file).unwrap() == fs::read(actual).unwrap(),
                "cover bytes changed: id={}",
                before["id"]
            );
            assert!(
                safe_relative(after["cover_path"].as_str().unwrap_or("")).is_some(),
                "managed cover remains tied to original directory"
            );
            cover_files_verified += 1;
        } else if !raw.is_empty() {
            preexisting_missing_covers += 1;
            let actual = PathBuf::from(display_reference(
                &target,
                after["cover_path"].as_str().unwrap_or(""),
            ));
            if !actual.is_file() {
                remaining_missing_covers += 1;
            }
            assert!(
                !after["cover_path"].as_str().unwrap_or("").is_empty()
                    || !after["cover_url"].as_str().unwrap_or("").is_empty(),
                "missing historical reference erased"
            );
        }
    }
    let mut counts = Map::new();
    let mut background_files_verified = 0;
    for (table, rows) in histories {
        let order = if table == "settings" {
            "key"
        } else if table == "sqlite_sequence" {
            "name"
        } else {
            "id"
        };
        let current = query(
            &mut conn,
            &format!("SELECT * FROM {table} ORDER BY {order}"),
            &[],
        )
        .await
        .unwrap();
        assert_eq!(rows.len(), current.len(), "history count changed: {table}");
        for (before, after) in rows.iter().zip(&current) {
            for (field, value) in before.as_object().unwrap() {
                if table == "settings" && before["key"] == "background_image" && field == "value" {
                    let raw = value.as_str().unwrap_or("");
                    if let Some(file) = snapshot_file(&source, raw, "backgrounds") {
                        let actual = PathBuf::from(display_reference(
                            &target,
                            after["value"].as_str().unwrap_or(""),
                        ));
                        assert!(actual.is_file(), "background lost");
                        assert!(
                            fs::read(file).unwrap() == fs::read(actual).unwrap(),
                            "background bytes changed"
                        );
                        background_files_verified += 1;
                    } else {
                        assert!(
                            value == &after[field],
                            "historical background reference changed without a file"
                        );
                    }
                } else {
                    assert!(
                        value == &after[field],
                        "history value changed: table={table} field={field}"
                    );
                    preserved_fields += 1;
                }
            }
        }
        counts.insert(table.into(), json!(current.len()));
    }
    drop(conn);
    pool.close().await;
    drop(lock);
    validate_database(&target.join("acg.db")).await.unwrap();
    let schema_backups = fs::read_dir(target.join("backups"))
        .unwrap()
        .filter_map(|e| e.ok())
        .filter(|e| {
            e.file_name()
                .to_string_lossy()
                .starts_with("safety-schema-")
                && e.path().extension().and_then(|s| s.to_str()) == Some("db")
        })
        .count();
    assert!(schema_backups > 0, "pre-upgrade safety snapshot missing");
    let summary = json!({
        "passed":true,"legacyJournalMode":"wal","snapshot":friendly_path(&source),"upgradedReplica":friendly_path(&target),
        "works":upgraded.len(),"originalFieldsVerified":preserved_fields,"otherTableCounts":counts,
        "coverFilesVerified":cover_files_verified,"backgroundFilesVerified":background_files_verified,
        "remoteReferencesVerified":remote_refs_verified,
        "preexistingMissingCoverFiles":preexisting_missing_covers,"remainingMissingCoverFiles":remaining_missing_covers,
        "preUpgradeSafetySnapshots":schema_backups,"databaseQuickCheck":"ok","schemaVersion":SCHEMA_VERSION
    });
    fs::write(&report, serde_json::to_vec_pretty(&summary).unwrap()).unwrap();
    println!("Installed snapshot passed: {} works, {} original fields, {} covers, {} backgrounds; report={}",upgraded.len(),preserved_fields,cover_files_verified,background_files_verified,report.display());
}
