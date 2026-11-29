use super::*;

pub(super) struct Fixture {
    pub(super) base: PathBuf,
    pub(super) pool: SqlitePool,
    _lock: File,
}
impl Fixture {
    pub(super) async fn new() -> Self {
        let base = test_directory();
        let (pool, lock) = open_library(&base).await.unwrap();
        Self {
            base: base.canonicalize().unwrap(),
            pool,
            _lock: lock,
        }
    }
    pub(super) async fn call(&self, operation: &str, args: Value) -> Result<Value> {
        let mut tx = self.pool.begin().await.map_err(error)?;
        match dispatch(&mut tx, operation, &args, &self.base, 1).await {
            Ok(value) => {
                tx.commit().await.map_err(error)?;
                Ok(value)
            }
            Err(e) => {
                tx.rollback().await.map_err(error)?;
                Err(e)
            }
        }
    }
    pub(super) async fn insert(&self, title: &str) -> i64 {
        self.call("insert_work", json!({"input":{"title":title,"category":"galgame","status":"watching","game_path":"game.exe"}})).await.unwrap().as_i64().unwrap()
    }
    async fn count(&self, table: &str) -> i64 {
        sqlx::query_scalar(&format!("SELECT COUNT(*) FROM {table}"))
            .fetch_one(&self.pool)
            .await
            .unwrap()
    }
}

pub(super) fn test_directory() -> PathBuf {
    let base = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .unwrap()
        .join("outputs/storage-tests")
        .join(stamp());
    fs::create_dir_all(&base).unwrap();
    base
}

async fn legacy(base: &Path) {
    let mut conn = connect(&base.join("acg.db"), true, false).await.unwrap();
    sqlx::Executor::execute(&mut conn, "CREATE TABLE works(id INTEGER PRIMARY KEY AUTOINCREMENT,title TEXT NOT NULL,category TEXT NOT NULL,status TEXT NOT NULL,notes TEXT,cover_path TEXT,created_at TEXT NOT NULL,updated_at TEXT NOT NULL,custom_legacy_column TEXT); INSERT INTO works(id,title,category,status,notes,cover_path,created_at,updated_at,custom_legacy_column) VALUES (41,'Old title','anime','completed','Important old note','','2020-01-01T01:02:03Z','2021-02-03T04:05:06Z','retain unknown fields'); CREATE TABLE settings(key TEXT PRIMARY KEY,value TEXT NOT NULL); INSERT INTO settings VALUES ('theme','dark');").await.unwrap();
    conn.close().await.unwrap();
}

#[tokio::test]
async fn legacy_upgrade_preserves_ids_times_notes_unknown_columns_and_preupgrade_snapshot() {
    let base = test_directory();
    legacy(&base).await;
    let (pool, lock) = open_library(&base).await.unwrap();
    let row = sqlx::query("SELECT * FROM works")
        .fetch_one(&pool)
        .await
        .unwrap();
    assert_eq!(row.get::<i64, _>("id"), 41);
    assert_eq!(row.get::<String, _>("notes"), "Important old note");
    assert_eq!(row.get::<String, _>("created_at"), "2020-01-01T01:02:03Z");
    assert_eq!(row.get::<String, _>("updated_at"), "2021-02-03T04:05:06Z");
    assert_eq!(
        row.get::<String, _>("custom_legacy_column"),
        "retain unknown fields"
    );
    assert_eq!(row.get::<i64, _>("revision"), 0);
    assert_eq!(
        sqlx::query_scalar::<_, String>("SELECT value FROM settings WHERE key='theme'")
            .fetch_one(&pool)
            .await
            .unwrap(),
        "dark"
    );
    let backup = fs::read_dir(base.join("backups"))
        .unwrap()
        .map(|e| e.unwrap().path())
        .find(|p| p.extension().and_then(|s| s.to_str()) == Some("db"))
        .unwrap();
    let mut old = connect(&backup, false, true).await.unwrap();
    let columns = sqlx::query("PRAGMA table_info(works)")
        .fetch_all(&mut old)
        .await
        .unwrap();
    assert!(!columns
        .iter()
        .any(|r| r.get::<String, _>("name") == "revision"));
    old.close().await.unwrap();
    migrate(&base, &pool).await.unwrap();
    assert_eq!(
        sqlx::query_scalar::<_, i64>("SELECT COUNT(*) FROM works")
            .fetch_one(&pool)
            .await
            .unwrap(),
        1
    );
    pool.close().await;
    drop(lock);
}

#[tokio::test]
async fn newer_schema_is_rejected_without_changing_the_file() {
    let base = test_directory();
    legacy(&base).await;
    let mut conn = connect(&base.join("acg.db"), false, false).await.unwrap();
    sqlx::query("PRAGMA user_version=999")
        .execute(&mut conn)
        .await
        .unwrap();
    conn.close().await.unwrap();
    let before = fs::read(base.join("acg.db")).unwrap();
    assert!(open_library(&base).await.is_err());
    assert_eq!(before, fs::read(base.join("acg.db")).unwrap());
}

#[tokio::test]
async fn another_instance_cannot_open_the_same_library() {
    let f = Fixture::new().await;
    assert!(open_library(&f.base).await.is_err());
}

#[tokio::test]
async fn bootstrap_replacement_is_atomic_and_malformed_config_never_falls_back_to_empty() {
    let cfg = test_directory();
    write_bootstrap(&cfg, "D:/first 中文").unwrap();
    assert_eq!(bootstrap(&cfg).unwrap(), "D:/first 中文");
    write_bootstrap(&cfg, "D:/second O'Brien").unwrap();
    assert_eq!(bootstrap(&cfg).unwrap(), "D:/second O'Brien");
    fs::write(cfg.join("data_dir.json"), b"broken json").unwrap();
    assert!(bootstrap(&cfg).is_err());
}

#[tokio::test]
async fn snapshot_includes_committed_wal_records_without_changing_source() {
    let base = test_directory();
    legacy(&base).await;
    let options = SqliteConnectOptions::new()
        .filename(base.join("acg.db"))
        .journal_mode(SqliteJournalMode::Wal);
    let mut live = SqliteConnection::connect_with(&options).await.unwrap();
    sqlx::query("INSERT INTO works(title,category,status,notes,created_at,updated_at) VALUES ('In WAL','anime','planned','committed','a','b')").execute(&mut live).await.unwrap();
    let before = fs::read(base.join("acg.db")).unwrap();
    let snapshot = base.join("wal-snapshot.db");
    snapshot_database(&base.join("acg.db"), &snapshot)
        .await
        .unwrap();
    let mut copied = connect(&snapshot, false, true).await.unwrap();
    assert_eq!(
        sqlx::query_scalar::<_, i64>("SELECT COUNT(*) FROM works")
            .fetch_one(&mut copied)
            .await
            .unwrap(),
        2
    );
    assert_eq!(before, fs::read(base.join("acg.db")).unwrap());
    copied.close().await.unwrap();
    live.close().await.unwrap();
}

#[tokio::test]
async fn legacy_duplicate_ids_are_preserved_and_ambiguous_merge_is_rejected() {
    let base = test_directory();
    legacy(&base).await;
    let mut conn = connect(&base.join("acg.db"), false, false).await.unwrap();
    sqlx::Executor::execute(&mut conn,"ALTER TABLE works ADD COLUMN mal_id INTEGER; UPDATE works SET mal_id=7; INSERT INTO works(title,category,status,created_at,updated_at,mal_id) VALUES ('Legacy duplicate','anime','planned','a','b',7)").await.unwrap();
    conn.close().await.unwrap();
    let (pool, lock) = open_library(&base).await.unwrap();
    let f = Fixture {
        base,
        pool,
        _lock: lock,
    };
    assert_eq!(f.count("works").await, 2);
    assert!(f
        .call(
            "import_work",
            json!({"input":{"title":"New alias","category":"anime","mal_id":7}})
        )
        .await
        .is_err());
    assert_eq!(f.count("works").await, 2);
    f.call(
        "update_work",
        json!({"id":41,"patch":{"notes":"Still editable without destructive dedup"}}),
    )
    .await
    .unwrap();
    assert_eq!(f.count("works").await, 2);
}

#[tokio::test]
async fn referenced_cover_cannot_be_deleted_until_live_and_undo_references_are_removed() {
    let f = Fixture::new().await;
    let first = f.insert("First").await;
    let second = f.insert("Second").await;
    fs::create_dir_all(f.base.join("covers")).unwrap();
    let cover = f.base.join("covers/shared.png");
    fs::write(&cover, b"shared image").unwrap();
    for id in [first, second] {
        f.call(
            "update_work",
            json!({"id":id,"patch":{"cover_path":"covers/shared.png"}}),
        )
        .await
        .unwrap();
    }
    f.call("update_work", json!({"id":first,"patch":{"cover_path":""}}))
        .await
        .unwrap();
    assert!(f
        .call(
            "delete_asset",
            json!({"kind":"covers","path":cover.to_string_lossy()})
        )
        .await
        .is_err());
    assert!(cover.exists());
    f.call(
        "update_work",
        json!({"id":second,"patch":{"cover_path":""}}),
    )
    .await
    .unwrap();
    // Removing a visible cover still retains it for undo. A deliberate library clear
    // removes these recovery references (the production command first makes a backup).
    assert!(f
        .call(
            "delete_asset",
            json!({"kind":"covers","path":cover.to_string_lossy()})
        )
        .await
        .is_err());
    f.call("clear_works", json!({})).await.unwrap();
    f.call(
        "delete_asset",
        json!({"kind":"covers","path":cover.to_string_lossy()}),
    )
    .await
    .unwrap();
    assert!(!cover.exists());
}

#[tokio::test]
async fn mal_ids_are_scoped_and_merge_keeps_personal_fields() {
    let f = Fixture::new().await;
    let a=f.call("import_work",json!({"input":{"title":"Anime","category":"anime","mal_id":1,"total_count":26,"notes":"keep","status":"watching","current_count":7,"my_rating":9}})).await.unwrap();
    let b = f
        .call(
            "import_work",
            json!({"input":{"title":"Manga","category":"manga","mal_id":1,"total_count":8}}),
        )
        .await
        .unwrap();
    assert_eq!(a["result"], "inserted");
    assert_eq!(b["result"], "inserted");
    assert_eq!(f.count("works").await, 2);
    let merged=f.call("import_work",json!({"input":{"title":"Different alias","category":"anime","mal_id":1,"total_count":99,"notes":"discard incoming","status":"completed","current_count":26,"my_rating":4,"synopsis":"new metadata"}})).await.unwrap();
    assert_eq!(merged["result"], "merged");
    let work = f.call("get_work", json!({"id":a["id"]})).await.unwrap();
    assert_eq!(work["total_count"], 26);
    assert_eq!(work["notes"], "keep");
    assert_eq!(work["current_count"], 7);
    assert_eq!(work["my_rating"], 9.0);
    assert_eq!(work["synopsis"], "new metadata");
}

#[tokio::test]
async fn source_ids_pointing_to_different_records_abort_without_overwrite() {
    let f = Fixture::new().await;
    f.call("insert_work", json!({"input":{"title":"A","bangumi_id":5}}))
        .await
        .unwrap();
    f.call("insert_work", json!({"input":{"title":"B","anilist_id":6}}))
        .await
        .unwrap();
    let before = f.call("export_records", json!({})).await.unwrap()["works"].clone();
    assert!(f
        .call(
            "import_work",
            json!({"input":{"title":"Conflict","bangumi_id":5,"anilist_id":6}})
        )
        .await
        .is_err());
    assert_eq!(
        before,
        f.call("export_records", json!({})).await.unwrap()["works"]
    );
}

#[tokio::test]
async fn normalized_title_dedup_includes_category() {
    let f = Fixture::new().await;
    f.call(
        "import_work",
        json!({"input":{"title":"Example Name","year":2025,"category":"anime"}}),
    )
    .await
    .unwrap();
    let same = f
        .call(
            "import_work",
            json!({"input":{"title":" example  NAME ","year":2025,"category":"anime"}}),
        )
        .await
        .unwrap();
    let manga = f
        .call(
            "import_work",
            json!({"input":{"title":"Example Name","year":2025,"category":"manga"}}),
        )
        .await
        .unwrap();
    assert_eq!(same["result"], "skipped");
    assert_eq!(manga["result"], "inserted");
}

#[tokio::test]
async fn batch_validation_failure_does_not_commit_a_partial_import() {
    let f = Fixture::new().await;
    assert!(f
        .call(
            "import_records",
            json!({"payload":{"works":[{"title":"Valid"},{"title":"Invalid","rating":100}]}})
        )
        .await
        .is_err());
    assert_eq!(f.count("works").await, 0);
    assert_eq!(f.count("activity_log").await, 0);
}

#[tokio::test]
async fn failed_activity_write_rolls_back_the_work() {
    let f = Fixture::new().await;
    sqlx::query("CREATE TRIGGER injected_failure BEFORE INSERT ON activity_log BEGIN SELECT RAISE(ABORT,'test failure'); END").execute(&f.pool).await.unwrap();
    assert!(f
        .call("insert_work", json!({"input":{"title":"Rollback"}}))
        .await
        .is_err());
    assert_eq!(f.count("works").await, 0);
}

#[tokio::test]
async fn stale_form_cannot_overwrite_settled_playtime_and_cover_patch_is_narrow() {
    let f = Fixture::new().await;
    let id = f.insert("Game").await;
    let before = f.call("get_work", json!({"id":id})).await.unwrap();
    f.call("finish_session",json!({"workId":id,"startedAt":"2026-01-01T00:00:00Z","endedAt":"2026-01-01T01:00:00Z","durationSeconds":3600,"sessionKey":"one"})).await.unwrap();
    assert!(f.call("update_work",json!({"id":id,"patch":{"notes":"stale","playtime_minutes":0},"expectedRevision":before["revision"]})).await.is_err());
    f.call(
        "update_work",
        json!({"id":id,"patch":{"cover_path":"covers/example.png"}}),
    )
    .await
    .unwrap();
    let current = f.call("get_work", json!({"id":id})).await.unwrap();
    assert_eq!(current["playtime_seconds"], 3600);
    assert_eq!(current["playtime_minutes"], 60.0);
}

#[tokio::test]
async fn settlement_retry_is_idempotent_and_key_conflicts_are_rejected() {
    let f = Fixture::new().await;
    let id = f.insert("Game").await;
    let args = json!({"workId":id,"startedAt":"2026-01-01T00:00:00Z","endedAt":"2026-01-01T00:00:15Z","durationSeconds":15,"sessionKey":"retry"});
    f.call("finish_session", args.clone()).await.unwrap();
    f.call("finish_session", args.clone()).await.unwrap();
    assert_eq!(f.count("play_sessions").await, 1);
    let current = f.call("get_work", json!({"id":id})).await.unwrap();
    assert_eq!(current["playtime_seconds"], 15);
    assert_eq!(current["playtime_minutes"], 0.25);
    let mut conflicting = args;
    conflicting["durationSeconds"] = json!(99);
    assert!(f.call("finish_session", conflicting).await.is_err());
}

#[tokio::test]
async fn delete_and_clear_maintain_relations() {
    let f = Fixture::new().await;
    let id = f.insert("Game").await;
    f.call("finish_session",json!({"workId":id,"startedAt":"2026-01-01T00:00:00Z","endedAt":"2026-01-01T00:00:05Z","durationSeconds":5,"sessionKey":"delete"})).await.unwrap();
    f.call("delete_work", json!({"id":id})).await.unwrap();
    assert_eq!(f.count("play_sessions").await, 0);
    let orphan: i64 =
        sqlx::query_scalar("SELECT COUNT(*) FROM activity_log WHERE work_id IS NOT NULL")
            .fetch_one(&f.pool)
            .await
            .unwrap();
    assert_eq!(orphan, 0);
    f.call("clear_works", json!({})).await.unwrap();
    assert_eq!(f.count("activity_log").await, 0);
    assert!(f.call("finish_session",json!({"workId":id,"startedAt":"2026-01-01T00:00:00Z","endedAt":"2026-01-01T00:00:05Z","durationSeconds":5,"sessionKey":"orphan"})).await.is_err());
}

async fn tick(f: &Fixture, ids: Value, time: i64, observer: &str) -> Result<Value> {
    let mut tx = f.pool.begin().await.map_err(error)?;
    match timer_tick(
        &mut tx,
        &json!({"runningIds":ids,"observerId":observer}),
        time,
    )
    .await
    {
        Ok(value) => {
            tx.commit().await.map_err(error)?;
            Ok(value)
        }
        Err(e) => {
            tx.rollback().await.map_err(error)?;
            Err(e)
        }
    }
}

#[tokio::test]
async fn timers_count_confirmed_intervals_not_restart_or_sleep_gaps() {
    let f = Fixture::new().await;
    let id = f.insert("Game").await;
    tick(&f, json!([id]), 1000, "first").await.unwrap();
    tick(&f, json!([id]), 6000, "first").await.unwrap();
    tick(&f, json!([id]), 86_400_000, "second").await.unwrap();
    tick(&f, json!([id]), 86_405_000, "second").await.unwrap();
    tick(&f, json!([id]), 86_500_000, "second").await.unwrap(); // long sleep gap
    tick(&f, json!([]), 86_505_000, "second").await.unwrap();
    assert_eq!(f.count("active_timers").await, 0);
    let duration: i64 = sqlx::query_scalar("SELECT duration_seconds FROM play_sessions")
        .fetch_one(&f.pool)
        .await
        .unwrap();
    assert_eq!(duration, 10);
}

#[tokio::test]
async fn failed_timer_settlement_preserves_retry_state_and_totals() {
    let f = Fixture::new().await;
    let id = f.insert("Game").await;
    tick(&f, json!([id]), 1000, "first").await.unwrap();
    tick(&f, json!([id]), 6000, "first").await.unwrap();
    sqlx::query("CREATE TRIGGER injected_failure BEFORE INSERT ON activity_log BEGIN SELECT RAISE(ABORT,'test failure'); END").execute(&f.pool).await.unwrap();
    assert!(tick(&f, json!([]), 7000, "first").await.is_err());
    assert_eq!(f.count("active_timers").await, 1);
    assert_eq!(f.count("play_sessions").await, 0);
    let seconds: i64 = sqlx::query_scalar("SELECT playtime_seconds FROM works WHERE id=?")
        .bind(id)
        .fetch_one(&f.pool)
        .await
        .unwrap();
    assert_eq!(seconds, 0);
    sqlx::query("DROP TRIGGER injected_failure")
        .execute(&f.pool)
        .await
        .unwrap();
    tick(&f, json!([]), 8000, "first").await.unwrap();
    tick(&f, json!([]), 9000, "first").await.unwrap();
    assert_eq!(f.count("play_sessions").await, 1);
}

#[tokio::test]
async fn stale_library_context_and_detection_are_rejected() {
    let f = Fixture::new().await;
    let id = f.insert("Game").await;
    assert!(f
        .call(
            "update_work",
            json!({"id":id,"patch":{"notes":"wrong library"},"expectedLibraryId":"different"})
        )
        .await
        .is_err());
    assert!(f
        .call(
            "timer_tick",
            json!({"libraryId":"different","generation":1,"observerId":"x","runningIds":[id]})
        )
        .await
        .is_err());
}

#[tokio::test]
async fn portable_copy_contains_resources_history_settings_and_keeps_source() {
    let f = Fixture::new().await;
    let id = f.insert("Portable").await;
    fs::create_dir_all(f.base.join("covers")).unwrap();
    fs::write(f.base.join("covers/a.png"), b"cover fixture").unwrap();
    fs::create_dir_all(f.base.join("backgrounds")).unwrap();
    fs::write(f.base.join("backgrounds/b.png"), b"background fixture").unwrap();
    f.call("update_work",json!({"id":id,"patch":{"cover_path":f.base.join("covers/a.png").to_string_lossy(),"notes":"portable notes"}})).await.unwrap();
    f.call("set_settings",json!({"values":{"theme":"dark","background_image":f.base.join("backgrounds/b.png").to_string_lossy()}})).await.unwrap();
    let target = test_directory().join("moved");
    copy_library(&f.base, &target, true).await.unwrap();
    assert!(f.base.join("acg.db").exists());
    assert_eq!(
        fs::read(target.join("covers/a.png")).unwrap(),
        b"cover fixture"
    );
    let (pool, lock) = open_library(&target).await.unwrap();
    assert_eq!(
        sqlx::query_scalar::<_, String>("SELECT cover_path FROM works")
            .fetch_one(&pool)
            .await
            .unwrap(),
        "covers/a.png"
    );
    assert_eq!(
        sqlx::query_scalar::<_, String>("SELECT value FROM settings WHERE key='background_image'")
            .fetch_one(&pool)
            .await
            .unwrap(),
        "backgrounds/b.png"
    );
    assert_eq!(
        sqlx::query_scalar::<_, i64>("SELECT COUNT(*) FROM activity_log")
            .fetch_one(&pool)
            .await
            .unwrap(),
        f.count("activity_log").await
    );
    pool.close().await;
    drop(lock);
}

#[tokio::test]
async fn migration_never_overwrites_existing_target_or_source() {
    let source = Fixture::new().await;
    source.insert("Source").await;
    let target = Fixture::new().await;
    target.insert("Target").await;
    let before = target.call("export_records", json!({})).await.unwrap()["works"].clone();
    assert!(copy_library(&source.base, &target.base, true)
        .await
        .is_err());
    assert_eq!(
        before,
        target.call("export_records", json!({})).await.unwrap()["works"]
    );
}

#[tokio::test]
async fn nested_copy_is_rejected_before_resources_can_recurse() {
    let f = Fixture::new().await;
    f.insert("Original").await;
    assert!(copy_library(&f.base, &f.base.join("covers/export"), false)
        .await
        .is_err());
    assert_eq!(f.count("works").await, 1);
}

#[tokio::test]
async fn bulk_cover_cleanup_preserves_references_with_windows_canonical_prefixes() {
    let f = Fixture::new().await;
    let id = f.insert("Keep image").await;
    fs::create_dir_all(f.base.join("covers")).unwrap();
    let image = f.base.join("covers/keep.png");
    fs::write(&image, b"keep").unwrap();
    f.call(
        "update_work",
        json!({"id":id,"patch":{"cover_path":"covers/keep.png"}}),
    )
    .await
    .unwrap();
    assert_eq!(f.call("clear_cover_files", json!({})).await.unwrap(), 0);
    assert!(image.exists());
}

#[tokio::test]
async fn apostrophes_and_unicode_in_backup_paths_are_supported() {
    let base = test_directory().join("O'Brien 中文");
    let (pool, lock) = open_library(&base).await.unwrap();
    let backup = backup_at(&base, "acg_").await.unwrap();
    validate_database(&backup).await.unwrap();
    assert!(backup
        .with_extension("assets")
        .join("manifest.json")
        .exists());
    pool.close().await;
    drop(lock);
}

#[tokio::test]
async fn corrupt_backup_is_rejected_and_current_database_is_unchanged() {
    let f = Fixture::new().await;
    f.insert("Keep current").await;
    let bad = f.base.join("bad.db");
    fs::write(&bad, b"not sqlite").unwrap();
    let before = f.call("export_records", json!({})).await.unwrap()["works"].clone();
    let mut inner = Inner {
        pool: Some(f.pool.clone()),
        directory: f.base.clone(),
        lock: None,
        generation: 1,
    };
    assert!(restore_at(&mut inner, &bad).await.is_err());
    assert_eq!(
        before,
        f.call("export_records", json!({})).await.unwrap()["works"]
    );
}

#[tokio::test]
async fn restore_retains_confirmed_time_from_an_unfinished_snapshot_session() {
    let f = Fixture::new().await;
    let id = f.insert("Unfinished").await;
    tick(&f, json!([id]), 1000, "before").await.unwrap();
    tick(&f, json!([id]), 6000, "before").await.unwrap();
    let backup = backup_at(&f.base, "acg_").await.unwrap();
    let mut inner = Inner {
        pool: Some(f.pool.clone()),
        directory: f.base.clone(),
        lock: None,
        generation: 1,
    };
    restore_at(&mut inner, &backup).await.unwrap();
    let pool = inner.pool.as_ref().unwrap();
    assert_eq!(
        sqlx::query_scalar::<_, i64>("SELECT playtime_seconds FROM works WHERE id=?")
            .bind(id)
            .fetch_one(pool)
            .await
            .unwrap(),
        5
    );
    assert_eq!(
        sqlx::query_scalar::<_, i64>("SELECT COUNT(*) FROM active_timers")
            .fetch_one(pool)
            .await
            .unwrap(),
        0
    );
    pool.close().await;
}

#[tokio::test]
async fn valid_restore_preserves_original_resource_versions_and_recovery_snapshot() {
    let f = Fixture::new().await;
    let id = f.insert("Original").await;
    fs::create_dir_all(f.base.join("covers")).unwrap();
    fs::write(f.base.join("covers/a.png"), b"old cover").unwrap();
    f.call(
        "update_work",
        json!({"id":id,"patch":{"cover_path":"covers/a.png","notes":"old note"}}),
    )
    .await
    .unwrap();
    let backup = backup_at(&f.base, "acg_").await.unwrap();
    f.call("update_work", json!({"id":id,"patch":{"notes":"new note"}}))
        .await
        .unwrap();
    fs::write(f.base.join("covers/a.png"), b"new cover").unwrap();
    let mut inner = Inner {
        pool: Some(f.pool.clone()),
        directory: f.base.clone(),
        lock: None,
        generation: 1,
    };
    restore_at(&mut inner, &backup).await.unwrap();
    let pool = inner.pool.as_ref().unwrap();
    let row = sqlx::query("SELECT notes,cover_path FROM works WHERE id=?")
        .bind(id)
        .fetch_one(pool)
        .await
        .unwrap();
    assert_eq!(row.get::<String, _>("notes"), "old note");
    let cover = row.get::<String, _>("cover_path");
    assert_eq!(fs::read(f.base.join(cover)).unwrap(), b"old cover");
    assert_eq!(fs::read(f.base.join("covers/a.png")).unwrap(), b"new cover");
    assert!(fs::read_dir(f.base.join("backups")).unwrap().any(|e| e
        .unwrap()
        .file_name()
        .to_string_lossy()
        .starts_with("safety-restore-")));
    pool.close().await;
}

#[tokio::test]
async fn legacy_json_import_retains_original_timestamps_and_null_text_compatibility() {
    let f = Fixture::new().await;
    let payload = json!({"app":"acg-tracker","version":1,"works":[{"id":100,"title":"Old export","category":"anime","status":"completed","notes":null,"tags":null,"created_at":"2019-01-01T00:00:00Z","updated_at":"2020-01-01T00:00:00Z","season":"fall","start_date":"0000-00-00"}]});
    f.call("import_records", json!({"payload":payload}))
        .await
        .unwrap();
    let works = f.call("export_records", json!({})).await.unwrap();
    assert_eq!(works["works"][0]["created_at"], "2019-01-01T00:00:00Z");
    assert_eq!(works["works"][0]["updated_at"], "2020-01-01T00:00:00Z");
    assert_eq!(works["works"][0]["notes"], "");
    assert_eq!(works["works"][0]["season"], "autumn");
    assert!(works["works"][0]["start_date"].is_null());
    assert!(f
        .call(
            "import_records",
            json!({"payload":{"version":99,"works":[{"title":"Future"}]}})
        )
        .await
        .is_err());
    assert_eq!(f.count("works").await, 1);
    let both=normalize_work(&json!({"title":"Two URLs","cover_path":"https://example.invalid/primary.jpg","cover_url":"https://example.invalid/fallback.jpg"}),&f.base).unwrap();
    assert_eq!(both["cover_path"], "https://example.invalid/primary.jpg");
    assert_eq!(both["cover_url"], "https://example.invalid/fallback.jpg");
}

#[tokio::test]
async fn sql_constraints_reject_invalid_new_records_and_orphan_sessions() {
    let f = Fixture::new().await;
    assert!(sqlx::query("INSERT INTO works(title,category,status,created_at,updated_at) VALUES ('x','invalid','planned','a','b')").execute(&f.pool).await.is_err());
    assert!(
        sqlx::query("INSERT INTO play_sessions(work_id,started_at) VALUES (999,'a')")
            .execute(&f.pool)
            .await
            .is_err()
    );
    let valid = f
        .call(
            "insert_work",
            json!({"input":{"title":"Date","start_date":"2024-02-29"}}),
        )
        .await;
    assert!(valid.is_ok());
    assert!(f
        .call(
            "insert_work",
            json!({"input":{"title":"Date","start_date":"2023-02-29"}})
        )
        .await
        .is_err());
}

#[tokio::test]
async fn json_source_conflict_rolls_back_prior_rows_in_the_batch() {
    let f = Fixture::new().await;
    f.call("insert_work", json!({"input":{"title":"A","bangumi_id":5}}))
        .await
        .unwrap();
    f.call("insert_work", json!({"input":{"title":"B","anilist_id":6}}))
        .await
        .unwrap();
    let input = json!({"payload":{"works":[{"title":"Added first"},{"title":"Conflict later","bangumi_id":5,"anilist_id":6}]}});
    assert!(f.call("import_records", input).await.is_err());
    assert_eq!(f.count("works").await, 2);
}

#[tokio::test]
#[ignore = "requires ACG_LEGACY_FIXTURE_ROOT pointing to read-only safety snapshots"]
async fn existing_local_snapshots_survive_upgrade_without_record_loss() {
    let snapshots = PathBuf::from(
        std::env::var("ACG_LEGACY_FIXTURE_ROOT").expect("set fixture snapshot directory"),
    );
    let mut checked = 0;
    for entry in fs::read_dir(snapshots).unwrap() {
        let source = entry.unwrap().path();
        if !source.join("acg.db").is_file() {
            continue;
        }
        let target = test_directory();
        let mut before = connect(&source.join("acg.db"), false, true).await.unwrap();
        let original = query(&mut before, "SELECT * FROM works ORDER BY id", &[])
            .await
            .unwrap();
        let mut original_counts = Vec::new();
        for table in ["settings", "activity_log", "play_sessions"] {
            let exists: i64 = sqlx::query_scalar(
                "SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name=?",
            )
            .bind(table)
            .fetch_one(&mut before)
            .await
            .unwrap();
            if exists > 0 {
                original_counts.push((
                    table,
                    sqlx::query_scalar::<_, i64>(&format!("SELECT COUNT(*) FROM {table}"))
                        .fetch_one(&mut before)
                        .await
                        .unwrap(),
                ));
            }
        }
        before.close().await.unwrap();
        copy_file(&source.join("acg.db"), &target.join("acg.db")).unwrap();
        for resource in ["covers", "backgrounds"] {
            copy_tree(&source.join(resource), &target.join(resource)).unwrap();
        }
        let (pool, lock) = open_library(&target).await.unwrap();
        let mut conn = pool.acquire().await.unwrap();
        let upgraded = query(&mut conn, "SELECT * FROM works ORDER BY id", &[])
            .await
            .unwrap();
        assert_eq!(original.len(), upgraded.len());
        for (before, after) in original.iter().zip(&upgraded) {
            for (key, value) in before.as_object().unwrap() {
                if ["cover_path", "cover_url", "season"].contains(&key.as_str()) {
                    continue;
                }
                assert_eq!(value, &after[key], "changed original field: {key}");
            }
        }
        for (table, count) in original_counts {
            assert_eq!(
                sqlx::query_scalar::<_, i64>(&format!("SELECT COUNT(*) FROM {table}"))
                    .fetch_one(&mut *conn)
                    .await
                    .unwrap(),
                count
            );
        }
        drop(conn);
        pool.close().await;
        drop(lock);
        checked += 1;
    }
    assert!(checked > 0);
    println!("Verified {checked} actual library snapshots; IDs, values, timestamps and historical row counts preserved");
}

#[tokio::test]
async fn checksummed_backup_detects_resource_corruption_before_restore_writes() {
    let f = Fixture::new().await;
    f.insert("Preserve me").await;
    fs::create_dir_all(f.base.join("covers")).unwrap();
    fs::write(f.base.join("covers/test.png"), b"original cover").unwrap();
    let path = backup_at(&f.base, "acg_").await.unwrap();
    assert!(backup::verify(&path).unwrap());
    let before = fs::read(f.base.join("acg.db")).unwrap();
    fs::write(
        path.with_extension("assets").join("covers/test.png"),
        b"damaged",
    )
    .unwrap();
    let mut inner = Inner {
        pool: Some(f.pool.clone()),
        directory: f.base.clone(),
        ..Default::default()
    };
    assert!(restore_at(&mut inner, &path)
        .await
        .unwrap_err()
        .contains("校验失败"));
    assert_eq!(before, fs::read(f.base.join("acg.db")).unwrap());
    assert!(!fs::read_dir(f.base.join("backups")).unwrap().any(|e| e
        .unwrap()
        .file_name()
        .to_string_lossy()
        .starts_with("safety-restore-")));
}
#[tokio::test]
async fn cancelled_resource_copy_never_publishes_a_backup_and_keeps_source() {
    let f = Fixture::new().await;
    f.insert("Keep source").await;
    fs::create_dir_all(f.base.join("covers")).unwrap();
    fs::write(f.base.join("covers/test.png"), b"cover").unwrap();
    let prepared = backup::prepare(&f.base, "acg_", backup::Mode::Full)
        .await
        .unwrap();
    let runtime = backup::Runtime::default();
    runtime.cancel();
    assert!(backup::publish(prepared, &runtime)
        .unwrap_err()
        .contains("取消"));
    assert_eq!(backup::list(&f.base).unwrap(), json!([]));
    assert_eq!(fs::read_dir(f.base.join("backups")).unwrap().count(), 0);
    assert_eq!(f.count("works").await, 1);
    assert_eq!(fs::read(f.base.join("covers/test.png")).unwrap(), b"cover");
}
#[tokio::test]
async fn backup_snapshot_remains_consistent_while_later_edits_continue() {
    let f = Fixture::new().await;
    f.insert("Before snapshot").await;
    let prepared = backup::prepare(&f.base, "acg_", backup::Mode::Full)
        .await
        .unwrap();
    f.insert("After snapshot").await;
    let path = backup::publish(prepared, &backup::Runtime::default()).unwrap();
    let preview = backup::preview(&f.base, &path).await.unwrap();
    assert_eq!(preview["current"]["works"], 2);
    assert_eq!(preview["backup"]["works"], 1);
    assert_eq!(preview["verified"], true);
}
#[tokio::test]
async fn backup_retention_lists_safety_snapshots_and_never_prunes_them() {
    let f = Fixture::new().await;
    let safety = backup_at(&f.base, "safety-clear-").await.unwrap();
    let first = backup_at(&f.base, "acg_").await.unwrap();
    let last = backup_at(&f.base, "acg_").await.unwrap();
    backup::prune(&f.base, 1).unwrap();
    let list = backup::list(&f.base).unwrap();
    assert_eq!(list.as_array().unwrap().len(), 2);
    assert!(safety.exists() && last.exists());
    assert!(!first.exists());
    assert!(!first.with_extension("assets").exists());
    for entry in list.as_array().unwrap() {
        assert!(entry["totalSize"].as_u64().unwrap() > entry["size"].as_u64().unwrap());
    }
    assert!(backup::selected(&f.base, &friendly_path(&f.base.join("acg.db"))).is_err());
}
#[tokio::test]
async fn legacy_database_only_backup_is_previewed_and_restored() {
    let f = Fixture::new().await;
    f.insert("Legacy backup").await;
    fs::create_dir_all(f.base.join("backups")).unwrap();
    let path = f.base.join("backups/acg_legacy.db");
    snapshot_database(&f.base.join("acg.db"), &path)
        .await
        .unwrap();
    let preview = backup::preview(&f.base, &path).await.unwrap();
    assert_eq!(preview["verified"], false);
    assert_eq!(preview["backup"]["works"], 1);
    f.insert("Later work").await;
    let mut inner = Inner {
        pool: Some(f.pool.clone()),
        directory: f.base.clone(),
        ..Default::default()
    };
    restore_at(&mut inner, &path).await.unwrap();
    let count: i64 = sqlx::query_scalar("SELECT count(*) FROM works")
        .fetch_one(inner.pool.as_ref().unwrap())
        .await
        .unwrap();
    assert_eq!(count, 1);
}

#[tokio::test]
async fn database_only_backup_restores_records_without_copying_or_replacing_artwork() {
    let f = Fixture::new().await;
    let id = f.insert("Original record").await;
    fs::create_dir_all(f.base.join("covers")).unwrap();
    fs::create_dir_all(f.base.join("backgrounds")).unwrap();
    fs::write(f.base.join("covers/local.png"), b"cover at backup").unwrap();
    fs::write(
        f.base.join("backgrounds/local.png"),
        b"background at backup",
    )
    .unwrap();
    sqlx::query("UPDATE works SET cover_path='covers/local.png',cover_url='https://example.invalid/cover.png' WHERE id=?").bind(id).execute(&f.pool).await.unwrap();
    sqlx::query("INSERT INTO settings(key,value) VALUES('background_image','backgrounds/local.png'),('backup_mode','database')").execute(&f.pool).await.unwrap();
    let prepared = backup::prepare(&f.base, "acg_", backup::Mode::Database)
        .await
        .unwrap();
    let path = backup::publish(prepared, &backup::Runtime::default()).unwrap();
    let assets = path.with_extension("assets");
    assert!(!assets.join("covers").exists() && !assets.join("backgrounds").exists());
    let manifest: Value =
        serde_json::from_slice(&fs::read(assets.join("manifest.json")).unwrap()).unwrap();
    assert_eq!(manifest["files"].as_object().unwrap().len(), 1);
    let preview = backup::preview(&f.base, &path).await.unwrap();
    assert_eq!(preview["mode"], "database");
    assert_eq!(preview["verified"], true);
    assert!(preview["warning"]
        .as_str()
        .unwrap()
        .contains("无法找回已删除的图片"));
    assert_eq!(backup::list(&f.base).unwrap()[0]["mode"], "database");
    // A database-only restore must reuse current files, rather than roll back their contents.
    fs::write(f.base.join("covers/local.png"), b"new current cover").unwrap();
    fs::write(
        f.base.join("backgrounds/local.png"),
        b"new current background",
    )
    .unwrap();
    f.insert("Later record").await;
    let mut inner = Inner {
        pool: Some(f.pool.clone()),
        directory: f.base.clone(),
        ..Default::default()
    };
    restore_at(&mut inner, &path).await.unwrap();
    let pool = inner.pool.as_ref().unwrap();
    assert_eq!(
        sqlx::query_scalar::<_, i64>("SELECT count(*) FROM works")
            .fetch_one(pool)
            .await
            .unwrap(),
        1
    );
    assert_eq!(
        sqlx::query_scalar::<_, String>("SELECT cover_path FROM works")
            .fetch_one(pool)
            .await
            .unwrap(),
        "covers/local.png"
    );
    assert_eq!(
        sqlx::query_scalar::<_, String>("SELECT value FROM settings WHERE key='background_image'")
            .fetch_one(pool)
            .await
            .unwrap(),
        "backgrounds/local.png"
    );
    assert_eq!(
        fs::read(f.base.join("covers/local.png")).unwrap(),
        b"new current cover"
    );
    assert_eq!(
        fs::read(f.base.join("backgrounds/local.png")).unwrap(),
        b"new current background"
    );
    let backups = backup::list(&f.base).unwrap();
    let safety = backups
        .as_array()
        .unwrap()
        .iter()
        .find(|b| b["kind"] == "safety")
        .unwrap();
    assert_eq!(safety["mode"], "full");
    let safety_assets = PathBuf::from(safety["path"].as_str().unwrap()).with_extension("assets");
    assert_eq!(
        fs::read(safety_assets.join("covers/local.png")).unwrap(),
        b"new current cover"
    );
    pool.close().await;
}

#[tokio::test]
async fn database_only_backup_is_portable_even_when_images_are_unavailable() {
    let f = Fixture::new().await;
    f.insert("Portable record").await;
    sqlx::query("UPDATE works SET cover_path='covers/deleted.png',cover_url='https://example.invalid/cover.png'").execute(&f.pool).await.unwrap();
    let prepared = backup::prepare(&f.base, "acg_", backup::Mode::Database)
        .await
        .unwrap();
    let path = backup::publish(prepared, &backup::Runtime::default()).unwrap();
    let target = Fixture::new().await;
    let target_path = target.base.join("backups/acg_imported.db");
    copy_file(&path, &target_path).unwrap();
    copy_tree(
        &path.with_extension("assets"),
        &target_path.with_extension("assets"),
    )
    .unwrap();
    let mut inner = Inner {
        pool: Some(target.pool.clone()),
        directory: target.base.clone(),
        ..Default::default()
    };
    restore_at(&mut inner, &target_path).await.unwrap();
    let pool = inner.pool.as_ref().unwrap();
    assert_eq!(
        sqlx::query_scalar::<_, String>("SELECT title FROM works")
            .fetch_one(pool)
            .await
            .unwrap(),
        "Portable record"
    );
    assert_eq!(
        sqlx::query_scalar::<_, String>("SELECT cover_url FROM works")
            .fetch_one(pool)
            .await
            .unwrap(),
        "https://example.invalid/cover.png"
    );
    assert!(sqlx::query("PRAGMA foreign_key_check")
        .fetch_all(pool)
        .await
        .unwrap()
        .is_empty());
    pool.close().await;
}

#[tokio::test]
async fn old_full_backup_metadata_and_forced_full_safety_snapshots_remain_compatible() {
    let f = Fixture::new().await;
    fs::create_dir_all(f.base.join("covers")).unwrap();
    fs::write(f.base.join("covers/keep.png"), b"keep").unwrap();
    let prepared = backup::prepare(&f.base, "safety-test-", backup::Mode::Database)
        .await
        .unwrap();
    let path = backup::publish(prepared, &backup::Runtime::default()).unwrap();
    assert_eq!(backup::mode(&path).unwrap(), "full");
    assert!(path
        .with_extension("assets")
        .join("covers/keep.png")
        .exists());
    let manifest_path = path.with_extension("assets").join("manifest.json");
    let mut m: Value = serde_json::from_slice(&fs::read(&manifest_path).unwrap()).unwrap();
    m.as_object_mut().unwrap().remove("mode");
    fs::write(&manifest_path, serde_json::to_vec(&m).unwrap()).unwrap();
    assert!(backup::verify(&path).unwrap());
    assert_eq!(
        backup::preview(&f.base, &path).await.unwrap()["mode"],
        "full"
    );
    m["mode"] = json!("database");
    fs::write(&manifest_path, serde_json::to_vec(&m).unwrap()).unwrap();
    assert!(backup::verify(&path).unwrap_err().contains("不一致"));
}

#[test]
fn backup_mode_defaults_to_full_and_rejects_unrecognized_values() {
    assert!(backup::Mode::from_args(&json!({})).unwrap() == backup::Mode::Full);
    assert!(
        backup::Mode::from_args(&json!({"mode":"database"})).unwrap() == backup::Mode::Database
    );
    for invalid in [json!(true), json!(42), json!("typo"), json!({})] {
        assert!(backup::Mode::from_args(&json!({"mode":invalid})).is_err());
    }
}
