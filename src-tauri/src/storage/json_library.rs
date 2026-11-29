//! Versioned, lossless database exchange. Imports always create a separate library.
use super::*;
use sha2::{Digest, Sha256};

const MAX_BYTES: usize = 64 * 1024 * 1024;

struct Temporary(PathBuf);
impl Temporary {
    fn new(base: &Path) -> Result<Self> {
        let directory = base.join(format!(".json-exchange-{}", stamp()));
        fs::create_dir(&directory).map_err(error)?;
        Ok(Self(directory))
    }
    fn database(&self) -> PathBuf {
        self.0.join("acg.db")
    }
}
impl Drop for Temporary {
    fn drop(&mut self) {
        // Only our own files; a nonempty/unexpected directory is left for inspection.
        for name in ["acg.db", "acg.db-journal", "acg.db-wal", "acg.db-shm"] {
            let _ = fs::remove_file(self.0.join(name));
        }
        let _ = fs::remove_dir(&self.0);
    }
}

fn digest(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}

fn decode(payload: &Value) -> Result<Vec<u8>> {
    if payload["app"] != "acg-tracker"
        || payload["version"] != 3
        || payload["kind"] != "library-snapshot"
        || payload["database"]["encoding"] != "hex"
    {
        return Err("不是受支持的完整 JSON 资料库格式".into());
    }
    let data = payload["database"]["data"]
        .as_str()
        .ok_or("缺少数据库内容")?;
    if data.len() > MAX_BYTES * 2 || data.len() % 2 != 0 {
        return Err("JSON 数据库长度无效或超过 64 MB，请使用资料库备份恢复".into());
    }
    fn nibble(c: u8) -> Option<u8> {
        match c {
            b'0'..=b'9' => Some(c - b'0'),
            b'a'..=b'f' => Some(c - b'a' + 10),
            _ => None,
        }
    }
    let bytes = data
        .as_bytes()
        .chunks_exact(2)
        .map(|pair| {
            Ok((nibble(pair[0]).ok_or("数据库编码无效")? << 4)
                | nibble(pair[1]).ok_or("数据库编码无效")?)
        })
        .collect::<Result<Vec<u8>>>()?;
    if !bytes.starts_with(b"SQLite format 3\0") || payload["database"]["sha256"] != digest(&bytes) {
        return Err("JSON 数据库校验失败，文件可能不完整或已修改".into());
    }
    Ok(bytes)
}

async fn inspect(path: &Path) -> Result<Value> {
    validate_database(path).await?;
    let mut conn = connect(path, false, true).await?;
    let result = async {
        let mut counts = Map::new();
        for row in query(&mut conn, "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name", &[]).await? {
            let name = row["name"].as_str().ok_or("表名无效")?;
            let count: i64 = sqlx::query_scalar(&format!("SELECT COUNT(*) FROM \"{}\"", name.replace('"', "\"\"")))
                .fetch_one(&mut conn).await.map_err(error)?;
            counts.insert(name.into(), json!(count));
        }
        let schema: i64 = sqlx::query_scalar("PRAGMA user_version").fetch_one(&mut conn).await.map_err(error)?;
        Ok(json!({"counts":counts,"schemaVersion":schema}))
    }.await;
    conn.close().await.map_err(error)?;
    result
}

pub(super) async fn export(base: &Path) -> Result<Value> {
    let temporary = Temporary::new(base)?;
    snapshot_database(&base.join("acg.db"), &temporary.database()).await?;
    if fs::metadata(temporary.database()).map_err(error)?.len() > MAX_BYTES as u64 {
        return Err("数据库超过 64 MB，请使用数据库备份或完整资料库导出".into());
    }
    let metadata = inspect(&temporary.database()).await?;
    let bytes = fs::read(temporary.database()).map_err(error)?;
    const HEX: &[u8] = b"0123456789abcdef";
    let mut data = String::with_capacity(bytes.len() * 2);
    for &byte in &bytes {
        data.push(HEX[(byte >> 4) as usize] as char);
        data.push(HEX[(byte & 15) as usize] as char);
    }
    Ok(
        json!({"app":"acg-tracker","version":3,"kind":"library-snapshot","exportedAt":now_ms(),
        "schemaVersion":metadata["schemaVersion"],"counts":metadata["counts"],
        "database":{"encoding":"hex","sha256":digest(&bytes),"data":data}}),
    )
}

pub(super) async fn preview(base: &Path, payload: &Value) -> Result<Value> {
    let bytes = decode(payload)?;
    let temporary = Temporary::new(base)?;
    fs::write(temporary.database(), &bytes).map_err(error)?;
    let mut metadata = inspect(&temporary.database()).await?;
    // Counts and schema are derived from SQLite, never trusted from the envelope.
    metadata["token"] = json!(digest(&bytes));
    metadata["currentCounts"] = inspect(&base.join("acg.db")).await?["counts"].clone();
    Ok(metadata)
}

pub(super) async fn import(base: &Path, args: &Value) -> Result<Value> {
    let payload = &args["payload"];
    let bytes = decode(payload)?;
    if args["previewToken"] != digest(&bytes) {
        return Err("导入内容已变化，请重新预览".into());
    }
    // Validate before creating any destination. Keep the current library untouched.
    let metadata = preview(base, payload).await?;
    let parent = PathBuf::from(string(args, "directory")?);
    if !parent.is_absolute() {
        return Err("请选择绝对路径目录".into());
    }
    let parent = parent.canonicalize().map_err(error)?;
    if !parent.is_dir() || parent.starts_with(base.canonicalize().map_err(error)?) {
        return Err("请选择当前资料库以外的目录".into());
    }
    let target = parent.join(format!("ACG-JSON-{}", stamp()));
    fs::create_dir(&target).map_err(error)?; // Atomic reservation, never reuse or overwrite.
    let result = async {
        let mut file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(target.join("acg.db"))
            .map_err(error)?;
        std::io::Write::write_all(&mut file, &bytes).map_err(error)?;
        file.sync_all().map_err(error)?;
        drop(file);
        let (pool, lock) = open_library(&target).await?;
        let changed = sqlx::query(
            "UPDATE library_meta SET value=lower(hex(randomblob(16))) WHERE key='library_id'",
        )
        .execute(&pool)
        .await
        .map_err(error);
        pool.close().await;
        drop(lock);
        changed?;
        Ok(json!({"directory":friendly_path(&target),"counts":metadata["counts"]}))
    }
    .await;
    result.map_err(|e: String| {
        format!(
            "{e}；导入副本保留于 {}，当前资料库未改动",
            friendly_path(&target)
        )
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn full_json_roundtrip_retains_all_tables_unknown_fields_and_recovery() {
        let f = super::super::tests::Fixture::new().await;
        let a = f.insert("JSON 主篇").await;
        let b = f.insert("JSON 续篇").await;
        let work = f.call("get_work", json!({"id":a})).await.unwrap();
        f.call(
            "init_progress",
            json!({"id":a,"count":3,"expectedRevision":work["revision"]}),
        )
        .await
        .unwrap();
        let work = f.call("get_work", json!({"id":a})).await.unwrap();
        f.call(
            "fill_progress",
            json!({"id":a,"count":1,"completed_at":null,"expectedRevision":work["revision"]}),
        )
        .await
        .unwrap();
        let series = f
            .call("save_series", json!({"name":"JSON 系列","workId":a}))
            .await
            .unwrap();
        let group = f.call("get_series", json!({"id":series})).await.unwrap();
        f.call("add_series_member", json!({"seriesId":series,"workId":b,"expectedRevision":group["group"]["revision"],"note":"第二部"})).await.unwrap();
        f.call(
            "add_relation",
            json!({"workId":a,"targetId":b,"kind":"sequel"}),
        )
        .await
        .unwrap();
        let deleted = f.insert("保留于回收站的作品").await;
        f.call("delete_work", json!({"id":deleted})).await.unwrap();
        sqlx::query("ALTER TABLE works ADD COLUMN historical_extra TEXT")
            .execute(&f.pool)
            .await
            .unwrap();
        sqlx::query("UPDATE works SET historical_extra='保留未知字段'")
            .execute(&f.pool)
            .await
            .unwrap();
        sqlx::query("CREATE TABLE historical_table(id INTEGER, detail TEXT)")
            .execute(&f.pool)
            .await
            .unwrap();
        sqlx::query("INSERT INTO historical_table VALUES(7,'保留未知表')")
            .execute(&f.pool)
            .await
            .unwrap();
        let source_hash = digest(&fs::read(f.base.join("acg.db")).unwrap());
        let payload = export(&f.base).await.unwrap();
        assert_eq!(
            source_hash,
            digest(&fs::read(f.base.join("acg.db")).unwrap())
        );
        let preview = preview(&f.base, &payload).await.unwrap();
        assert_eq!(preview["counts"]["work_trash"], 1);
        assert_eq!(preview["counts"]["progress_items"], 3);
        assert!(preview["counts"]["work_changes"].as_i64().unwrap() > 0);
        let destination = super::super::tests::test_directory();
        let restored = import(
            &f.base,
            &json!({"payload":payload,"previewToken":preview["token"],"directory":destination}),
        )
        .await
        .unwrap();
        let target = PathBuf::from(restored["directory"].as_str().unwrap());
        let (pool, lock) = open_library(&target).await.unwrap();
        let mut source = f.pool.acquire().await.unwrap();
        let mut copy = pool.acquire().await.unwrap();
        for table in preview["counts"]
            .as_object()
            .unwrap()
            .keys()
            .filter(|t| t.as_str() != "library_meta")
        {
            let sql = format!(
                "SELECT * FROM \"{}\" ORDER BY rowid",
                table.replace('"', "\"\"")
            );
            assert_eq!(
                query(&mut source, &sql, &[]).await.unwrap(),
                query(&mut copy, &sql, &[]).await.unwrap(),
                "{table}"
            );
        }
        let sql = "SELECT value FROM library_meta WHERE key='library_id'";
        assert_ne!(
            query(&mut source, sql, &[]).await.unwrap(),
            query(&mut copy, sql, &[]).await.unwrap()
        );
        drop(copy);
        pool.close().await;
        drop(lock);
        assert_eq!(
            source_hash,
            digest(&fs::read(f.base.join("acg.db")).unwrap())
        );
        assert!(!fs::read_dir(&f.base).unwrap().any(|p| p
            .unwrap()
            .file_name()
            .to_string_lossy()
            .starts_with(".json-exchange")));
    }

    #[tokio::test]
    async fn json_rejects_corruption_new_schema_and_source_directory_without_overwrite() {
        let f = super::super::tests::Fixture::new().await;
        f.insert("原库").await;
        let payload = export(&f.base).await.unwrap();
        let original = fs::read(f.base.join("acg.db")).unwrap();
        let mut wrong = payload.clone();
        wrong["database"]["sha256"] = json!("bad");
        assert!(preview(&f.base, &wrong).await.is_err());
        wrong = payload.clone();
        wrong["database"]["data"] = json!("a💡");
        assert!(preview(&f.base, &wrong).await.is_err());
        let preview = preview(&f.base, &payload).await.unwrap();
        assert!(import(
            &f.base,
            &json!({"payload":payload,"previewToken":"stale","directory":f.base})
        )
        .await
        .is_err());
        assert!(import(
            &f.base,
            &json!({"payload":payload,"previewToken":preview["token"],"directory":f.base})
        )
        .await
        .is_err());
        let temp = Temporary::new(&f.base).unwrap();
        fs::write(temp.database(), decode(&payload).unwrap()).unwrap();
        let mut conn = connect(&temp.database(), false, false).await.unwrap();
        execute(&mut conn, "PRAGMA user_version=999", &[])
            .await
            .unwrap();
        conn.close().await.unwrap();
        let bytes = fs::read(temp.database()).unwrap();
        wrong = payload.clone();
        wrong["database"]["sha256"] = json!(digest(&bytes));
        wrong["database"]["data"] =
            json!(bytes.iter().map(|b| format!("{b:02x}")).collect::<String>());
        assert!(super::preview(&f.base, &wrong)
            .await
            .unwrap_err()
            .contains("较新版本"));
        assert_eq!(original, fs::read(f.base.join("acg.db")).unwrap());
    }
}
