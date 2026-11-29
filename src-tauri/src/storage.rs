//! Single owner for database transactions, migrations and file maintenance.
//! Legacy rows are never deleted or deduplicated during schema upgrades.
use serde_json::{json, Map, Value};
use sqlx::{
    sqlite::{
        SqliteConnectOptions, SqliteJournalMode, SqlitePoolOptions, SqliteRow, SqliteSynchronous,
    },
    Column, Connection, Row, SqliteConnection, SqlitePool, TypeInfo, ValueRef,
};
use std::{
    fs::{self, File, OpenOptions},
    path::{Component, Path, PathBuf},
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use tauri::Manager;
mod backup;
mod health;
mod health_graph;
mod json_library;
mod organize;
#[cfg(test)]
mod organize_tests;
mod progress;
mod read_models;
mod series;
#[cfg(test)]
mod tracking_tests;
#[cfg(test)]
mod workflow_tests;

type Result<T> = std::result::Result<T, String>;
const SCHEMA_VERSION: i64 = 3;
const TEXT_FIELDS: &[&str] = &[
    "synopsis",
    "tags",
    "notes",
    "cover_path",
    "cover_url",
    "links",
    "source",
    "game_path",
    "vndb_id",
];
const WORK_FIELDS: &[&str] = &[
    "title",
    "category",
    "year",
    "season",
    "status",
    "total_count",
    "current_count",
    "count_unit",
    "rating",
    "my_rating",
    "synopsis",
    "tags",
    "notes",
    "cover_path",
    "cover_url",
    "links",
    "source",
    "start_date",
    "end_date",
    "playtime_minutes",
    "game_path",
    "bangumi_id",
    "vndb_id",
    "mal_id",
    "anilist_id",
    "created_at",
    "updated_at",
];

#[derive(Default)]
pub struct Storage {
    inner: tauri::async_runtime::Mutex<Inner>,
    maintenance: tauri::async_runtime::Mutex<()>,
    backup: backup::Runtime,
}

#[derive(Default)]
pub struct Inner {
    pool: Option<SqlitePool>,
    directory: PathBuf,
    lock: Option<File>,
    generation: u64,
}

fn error(e: impl std::fmt::Display) -> String {
    e.to_string()
}

fn friendly_path(path: &Path) -> String {
    let path = path.to_string_lossy();
    if let Some(unc) = path.strip_prefix(r"\\?\UNC\") {
        return format!(r"\\{unc}");
    }
    path.strip_prefix(r"\\?\").unwrap_or(&path).into()
}
fn stamp() -> String {
    static SEQUENCE: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
    format!(
        "{}-{}-{:016x}",
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos(),
        std::process::id(),
        SEQUENCE.fetch_add(1, std::sync::atomic::Ordering::Relaxed)
    )
}
fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as i64
}
pub(crate) fn write_atomic(path: &Path, bytes: &[u8]) -> Result<()> {
    let temporary = path.with_extension(format!("{}.pending", stamp()));
    let result = (|| {
        let mut file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&temporary)
            .map_err(error)?;
        std::io::Write::write_all(&mut file, bytes).map_err(error)?;
        file.sync_all().map_err(error)?;
        drop(file);
        replace_file(&temporary, path)
    })();
    if result.is_err() {
        let _ = fs::remove_file(temporary);
    }
    result
}
pub fn default_dir(app: &tauri::AppHandle) -> PathBuf {
    super::default_data_dir(app)
}

pub fn bootstrap(cfg: &Path) -> Result<String> {
    let path = cfg.join("data_dir.json");
    if !path.exists() {
        return Ok(String::new());
    }
    let data: Value = serde_json::from_slice(&fs::read(path).map_err(error)?)
        .map_err(|e| format!("数据目录配置损坏，请先检查 data_dir.json：{e}"))?;
    data.get("dataDir")
        .and_then(Value::as_str)
        .map(str::to_owned)
        .ok_or_else(|| "data_dir.json 缺少 dataDir，未改用空库以保护原数据".into())
}

#[cfg(windows)]
fn replace_file(from: &Path, to: &Path) -> Result<()> {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Storage::FileSystem::{
        MoveFileExW, MOVEFILE_REPLACE_EXISTING, MOVEFILE_WRITE_THROUGH,
    };
    let from: Vec<u16> = from.as_os_str().encode_wide().chain(Some(0)).collect();
    let to: Vec<u16> = to.as_os_str().encode_wide().chain(Some(0)).collect();
    if unsafe {
        MoveFileExW(
            from.as_ptr(),
            to.as_ptr(),
            MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH,
        )
    } == 0
    {
        return Err(error(std::io::Error::last_os_error()));
    }
    Ok(())
}
#[cfg(not(windows))]
fn replace_file(from: &Path, to: &Path) -> Result<()> {
    fs::rename(from, to).map_err(error)
}

pub fn write_bootstrap(cfg: &Path, directory: &str) -> Result<()> {
    fs::create_dir_all(cfg).map_err(error)?;
    let tmp = cfg.join(format!("data_dir-{}.tmp", stamp()));
    let text = serde_json::to_vec_pretty(&json!({"dataDir": directory})).map_err(error)?;
    use std::io::Write;
    let mut file = File::create(&tmp).map_err(error)?;
    file.write_all(&text).map_err(error)?;
    file.sync_all().map_err(error)?;
    drop(file);
    replace_file(&tmp, &cfg.join("data_dir.json"))
}

async fn connect(path: &Path, create: bool, readonly: bool) -> Result<SqliteConnection> {
    let mut options = SqliteConnectOptions::new()
        .filename(path)
        .create_if_missing(create)
        .read_only(readonly)
        .busy_timeout(Duration::from_secs(10))
        .foreign_keys(true);
    if !readonly {
        options = options
            .journal_mode(SqliteJournalMode::Delete)
            .synchronous(SqliteSynchronous::Full);
    }
    SqliteConnection::connect_with(&options)
        .await
        .map_err(error)
}

pub async fn validate_database(path: &Path) -> Result<()> {
    let mut conn = connect(path, false, true).await?;
    let result = async {
        let checks: Vec<String> = sqlx::query_scalar("PRAGMA quick_check")
            .fetch_all(&mut conn)
            .await
            .map_err(error)?;
        if checks != ["ok"] {
            return Err(format!("数据库完整性检查失败：{}", checks.join("；")));
        }
        let version: i64 = sqlx::query_scalar("PRAGMA user_version")
            .fetch_one(&mut conn)
            .await
            .map_err(error)?;
        if version > SCHEMA_VERSION {
            return Err("资料库来自较新版本，当前版本拒绝降级写入".into());
        }
        let columns = sqlx::query("PRAGMA table_info(works)")
            .fetch_all(&mut conn)
            .await
            .map_err(error)?;
        for required in ["id", "title", "category", "status"] {
            if !columns
                .iter()
                .any(|r| r.get::<String, _>("name") == required)
            {
                return Err(format!("不是兼容的 ACG 数据库：works 缺少 {required}"));
            }
        }
        Ok(())
    }
    .await;
    conn.close().await.map_err(error)?;
    result
}

/// VACUUM INTO is bound, includes committed WAL data and leaves its source intact.
async fn snapshot_database(source: &Path, destination: &Path) -> Result<()> {
    if destination.exists() {
        return Err("快照目标已存在，拒绝覆盖".into());
    }
    let mut conn = connect(source, false, true).await?;
    let result = sqlx::query("VACUUM INTO ?")
        .bind(destination.to_string_lossy().as_ref())
        .execute(&mut conn)
        .await
        .map_err(error);
    conn.close().await.map_err(error)?;
    result?;
    let file = OpenOptions::new()
        .read(true)
        .write(true)
        .open(destination)
        .map_err(|e| format!("打开快照以刷盘 {}：{e}", destination.display()))?;
    file.sync_all()
        .map_err(|e| format!("快照刷盘 {}：{e}", destination.display()))?;
    validate_database(destination).await
}

fn copy_file(source: &Path, destination: &Path) -> Result<()> {
    if destination.exists() {
        return Err(format!("拒绝覆盖已有文件：{}", destination.display()));
    }
    if let Some(parent) = destination.parent() {
        fs::create_dir_all(parent).map_err(error)?;
    }
    fs::copy(source, destination).map_err(error)?;
    if fs::read(source).map_err(error)? != fs::read(destination).map_err(error)? {
        return Err("复制校验失败，源文件仍保留".into());
    }
    OpenOptions::new()
        .read(true)
        .write(true)
        .open(destination)
        .map_err(error)?
        .sync_all()
        .map_err(error)
}

fn copy_tree(source: &Path, destination: &Path) -> Result<()> {
    if !source.exists() {
        return Ok(());
    }
    fs::create_dir_all(destination).map_err(error)?;
    for entry in fs::read_dir(source).map_err(error)? {
        let entry = entry.map_err(error)?;
        if entry.file_type().map_err(error)?.is_symlink() {
            return Err(format!(
                "资源目录含符号链接，请先整理：{}",
                entry.path().display()
            ));
        }
        let to = destination.join(entry.file_name());
        if entry.file_type().map_err(error)?.is_dir() {
            copy_tree(&entry.path(), &to)?;
        } else {
            copy_file(&entry.path(), &to)?;
        }
    }
    Ok(())
}

fn cleanup_staging(parent: &Path, staging: &Path) {
    // Only remove a direct child created by this operation, after publication.
    let (Ok(parent), Ok(target)) = (parent.canonicalize(), staging.canonicalize()) else {
        return;
    };
    let permitted = target
        .file_name()
        .and_then(|s| s.to_str())
        .is_some_and(|s| s.starts_with(".acg-stage-") || s.starts_with(".restore-"));
    if permitted && target.parent() == Some(parent.as_path()) {
        let _ = fs::remove_dir_all(target);
    }
}

async fn backup_at(base: &Path, prefix: &str) -> Result<PathBuf> {
    let prepared = backup::prepare(base, prefix, backup::Mode::Full).await?;
    backup::publish(prepared, &backup::Runtime::default())
}

fn safe_relative(raw: &str) -> Option<PathBuf> {
    let normalized = raw.replace('\\', "/");
    let path = PathBuf::from(normalized);
    if path.is_absolute()
        || path
            .components()
            .any(|p| !matches!(p, Component::Normal(_)))
    {
        return None;
    }
    Some(path)
}

/// Known managed files become relative. Missing historical references are retained.
fn portable_reference(base: &Path, raw: &str, kind: &str) -> Result<String> {
    reference_with_copy(base, raw, kind, true)
}

fn reference_with_copy(base: &Path, raw: &str, kind: &str, materialize: bool) -> Result<String> {
    if raw.is_empty() || raw.starts_with("https://") || raw.starts_with("http://") {
        return Ok(raw.into());
    }
    let normalized = raw.replace('\\', "/");
    if let Some(relative) = safe_relative(&normalized) {
        if relative.starts_with(kind) {
            return Ok(normalized);
        }
    }
    if let Some(index) = normalized.to_lowercase().rfind(&format!("/{kind}/")) {
        let relative = &normalized[index + 1..];
        if safe_relative(relative).is_some()
            && base.join(relative).is_file()
            && (!Path::new(raw).is_file()
                || fs::read(raw).map_err(error)? == fs::read(base.join(relative)).map_err(error)?)
        {
            return Ok(relative.into());
        }
    }
    let source = PathBuf::from(raw);
    if source.is_file() {
        use std::hash::{Hash, Hasher};
        let bytes = fs::read(&source).map_err(error)?;
        let mut hash = std::collections::hash_map::DefaultHasher::new();
        bytes.hash(&mut hash);
        let extension = source.extension().and_then(|v| v.to_str()).unwrap_or("img");
        let relative = format!("{kind}/legacy_{:x}.{extension}", hash.finish());
        let to = base.join(&relative);
        if !to.exists() && materialize {
            copy_file(&source, &to)?;
        }
        if to.exists() && fs::read(to).map_err(error)? != bytes {
            return Err("资源文件名冲突，未替换原文件".into());
        }
        return Ok(relative);
    }
    Ok(raw.into())
}

fn display_reference(base: &Path, raw: &str) -> String {
    if let Some(relative) = safe_relative(raw) {
        if relative.starts_with("covers") || relative.starts_with("backgrounds") {
            return friendly_path(&base.join(relative));
        }
    }
    raw.into()
}

fn reference_key(path: &Path) -> String {
    friendly_path(&path.canonicalize().unwrap_or_else(|_| path.to_path_buf()))
        .replace('\\', "/")
        .to_lowercase()
}

fn row_json(row: &SqliteRow) -> Result<Value> {
    let mut out = Map::new();
    for (i, column) in row.columns().iter().enumerate() {
        let value = row.try_get_raw(i).map_err(error)?;
        let value = if value.is_null() {
            Value::Null
        } else {
            match value.type_info().name() {
                "INTEGER" => json!(row.try_get::<i64, _>(i).map_err(error)?),
                "REAL" => json!(row.try_get::<f64, _>(i).map_err(error)?),
                _ => json!(row.try_get::<String, _>(i).map_err(error)?),
            }
        };
        out.insert(column.name().into(), value);
    }
    Ok(Value::Object(out))
}

async fn query(conn: &mut SqliteConnection, sql: &str, values: &[Value]) -> Result<Vec<Value>> {
    let mut q = sqlx::query(sql);
    for value in values {
        q = bind_value(q, value);
    }
    q.fetch_all(conn)
        .await
        .map_err(error)?
        .iter()
        .map(row_json)
        .collect()
}

fn bind_value<'q>(
    query: sqlx::query::Query<'q, sqlx::Sqlite, sqlx::sqlite::SqliteArguments<'q>>,
    value: &Value,
) -> sqlx::query::Query<'q, sqlx::Sqlite, sqlx::sqlite::SqliteArguments<'q>> {
    match value {
        Value::Null => query.bind(None::<String>),
        Value::String(v) => query.bind(v.clone()),
        Value::Number(v) if v.is_i64() => query.bind(v.as_i64().unwrap()),
        Value::Number(v) => query.bind(v.as_f64().unwrap_or(0.0)),
        _ => query.bind(value.to_string()),
    }
}

async fn execute(
    conn: &mut SqliteConnection,
    sql: &str,
    values: &[Value],
) -> Result<sqlx::sqlite::SqliteQueryResult> {
    let mut q = sqlx::query(sql);
    for value in values {
        q = bind_value(q, value);
    }
    q.execute(conn).await.map_err(error)
}

async fn iso(conn: &mut SqliteConnection) -> Result<String> {
    sqlx::query_scalar("SELECT strftime('%Y-%m-%dT%H:%M:%fZ','now')")
        .fetch_one(conn)
        .await
        .map_err(error)
}

async fn migrate(base: &Path, pool: &SqlitePool) -> Result<()> {
    let mut tx = pool.begin().await.map_err(error)?;
    let existing = sqlx::query("PRAGMA table_info(works)")
        .fetch_all(&mut *tx)
        .await
        .map_err(error)?;
    // Old versions already have the core table; only add missing columns, never rebuild it.
    if !existing.is_empty() {
        let columns: std::collections::HashSet<String> =
            existing.iter().map(|r| r.get("name")).collect();
        let definitions = [
            ("year", "INTEGER"),
            ("season", "TEXT"),
            ("total_count", "INTEGER"),
            ("current_count", "INTEGER DEFAULT 0"),
            ("count_unit", "TEXT"),
            ("rating", "REAL"),
            ("my_rating", "REAL"),
            ("synopsis", "TEXT"),
            ("tags", "TEXT"),
            ("notes", "TEXT"),
            ("cover_path", "TEXT"),
            ("cover_url", "TEXT"),
            ("links", "TEXT"),
            ("source", "TEXT DEFAULT 'manual'"),
            ("start_date", "TEXT"),
            ("end_date", "TEXT"),
            ("playtime_minutes", "REAL DEFAULT 0"),
            ("game_path", "TEXT"),
            ("bangumi_id", "INTEGER"),
            ("vndb_id", "TEXT"),
            ("mal_id", "INTEGER"),
            ("anilist_id", "INTEGER"),
            ("created_at", "TEXT"),
            ("updated_at", "TEXT"),
            ("revision", "INTEGER NOT NULL DEFAULT 0"),
            ("playtime_seconds", "INTEGER NOT NULL DEFAULT 0"),
        ];
        for (name, definition) in definitions {
            if !columns.contains(name) {
                sqlx::query(&format!("ALTER TABLE works ADD COLUMN {name} {definition}"))
                    .execute(&mut *tx)
                    .await
                    .map_err(error)?;
            }
        }
        if !columns.contains("playtime_seconds") {
            sqlx::query("UPDATE works SET playtime_seconds=CAST(ROUND(COALESCE(playtime_minutes,0)*60) AS INTEGER)").execute(&mut *tx).await.map_err(error)?;
        }
    }
    let sessions = sqlx::query("PRAGMA table_info(play_sessions)")
        .fetch_all(&mut *tx)
        .await
        .map_err(error)?;
    if !sessions.is_empty()
        && !sessions
            .iter()
            .any(|r| r.get::<String, _>("name") == "session_key")
    {
        sqlx::query("ALTER TABLE play_sessions ADD COLUMN session_key TEXT")
            .execute(&mut *tx)
            .await
            .map_err(error)?;
    }
    let trash_columns = query(&mut tx, "PRAGMA table_info(work_trash)", &[]).await?;
    if !trash_columns.is_empty() && !trash_columns.iter().any(|c| c["name"] == "restored_at") {
        execute(
            &mut tx,
            "ALTER TABLE work_trash ADD COLUMN restored_at TEXT",
            &[],
        )
        .await?;
    }
    sqlx::Executor::execute(&mut *tx, include_str!("schema.sql"))
        .await
        .map_err(error)?;
    sqlx::query("INSERT OR IGNORE INTO library_meta(key,value) VALUES ('library_id',lower(hex(randomblob(16))))").execute(&mut *tx).await.map_err(error)?;
    sqlx::query("UPDATE works SET season='autumn' WHERE season='fall'")
        .execute(&mut *tx)
        .await
        .map_err(error)?;
    let works = query(&mut tx, "SELECT id,cover_path,cover_url FROM works", &[]).await?;
    for work in works {
        let raw = work["cover_path"].as_str().unwrap_or("");
        if raw.starts_with("https://") || raw.starts_with("http://") {
            execute(&mut tx,"UPDATE works SET cover_url=?,cover_path='' WHERE id=? AND (COALESCE(cover_url,'')='' OR cover_url=?)", &[json!(raw),work["id"].clone(),json!(raw)]).await?;
        } else {
            let relative = portable_reference(base, raw, "covers")?;
            if relative != raw {
                execute(
                    &mut tx,
                    "UPDATE works SET cover_path=? WHERE id=?",
                    &[json!(relative), work["id"].clone()],
                )
                .await?;
            }
        }
    }
    let background: Option<String> =
        sqlx::query_scalar("SELECT value FROM settings WHERE key='background_image'")
            .fetch_optional(&mut *tx)
            .await
            .map_err(error)?;
    if let Some(raw) = background {
        let relative = portable_reference(base, &raw, "backgrounds")?;
        sqlx::query("UPDATE settings SET value=? WHERE key='background_image'")
            .bind(relative)
            .execute(&mut *tx)
            .await
            .map_err(error)?;
    }
    sqlx::query(&format!("PRAGMA user_version={SCHEMA_VERSION}"))
        .execute(&mut *tx)
        .await
        .map_err(error)?;
    tx.commit().await.map_err(error)
}

async fn open_library(base: &Path) -> Result<(SqlitePool, File)> {
    fs::create_dir_all(base).map_err(error)?;
    let lock = OpenOptions::new()
        .create(true)
        .truncate(false)
        .read(true)
        .write(true)
        .open(base.join(".acg.lock"))
        .map_err(error)?;
    lock.try_lock()
        .map_err(|_| "资料库已被其他实例占用，请关闭其他窗口后重试".to_string())?;
    let path = base.join("acg.db");
    if path.exists() {
        validate_database(&path).await?;
        let mut conn = connect(&path, false, true).await?;
        let version: i64 = sqlx::query_scalar("PRAGMA user_version")
            .fetch_one(&mut conn)
            .await
            .map_err(error)?;
        conn.close().await.map_err(error)?;
        if version < SCHEMA_VERSION {
            backup_at(base, "safety-schema-").await?;
        }
    }
    let options = SqliteConnectOptions::new()
        .filename(path)
        .create_if_missing(true)
        .journal_mode(SqliteJournalMode::Delete)
        .synchronous(SqliteSynchronous::Full)
        .foreign_keys(true)
        .busy_timeout(Duration::from_secs(10));
    let pool = SqlitePoolOptions::new()
        .max_connections(1)
        .connect_with(options)
        .await
        .map_err(error)?;
    if let Err(e) = migrate(base, &pool).await {
        pool.close().await;
        return Err(e);
    }
    Ok((pool, lock))
}

async fn copy_library(source: &Path, target: &Path, include_backups: bool) -> Result<()> {
    fs::create_dir_all(target).map_err(error)?;
    let canonical_source = source.canonicalize().map_err(error)?;
    let canonical_target = target.canonicalize().map_err(error)?;
    if canonical_target.starts_with(&canonical_source)
        || canonical_source.starts_with(&canonical_target)
    {
        return Err("源目录与目标目录不能相同或互相包含".into());
    }
    if target.join("acg.db").exists() {
        return Err("目标目录已有资料库，拒绝覆盖；请使用“打开已有资料库”".into());
    }
    let staging = target.join(format!(".acg-stage-{}", stamp()));
    fs::create_dir(&staging).map_err(error)?;
    snapshot_database(&source.join("acg.db"), &staging.join("acg.db")).await?;
    for name in ["covers", "backgrounds", "calendar_cache", "backups"] {
        if name == "backups" && !include_backups {
            continue;
        }
        if target.join(name).exists() {
            return Err(format!("目标已有 {name}，拒绝覆盖；源资料库未改变"));
        }
        copy_tree(&source.join(name), &staging.join(name))?;
    }
    let (pool, lock) = open_library(&staging).await?;
    pool.close().await;
    drop(lock);
    fs::write(
        staging.join("library.json"),
        serde_json::to_vec_pretty(
            &json!({"app":"acg-tracker","formatVersion":2,"schemaVersion":SCHEMA_VERSION}),
        )
        .map_err(error)?,
    )
    .map_err(error)?;
    for name in [
        "covers",
        "backgrounds",
        "calendar_cache",
        "backups",
        "library.json",
    ] {
        let from = staging.join(name);
        if from.is_dir() {
            copy_tree(&from, &target.join(name))?;
        } else if from.is_file() {
            copy_file(&from, &target.join(name))?;
        }
    }
    // Commit marker last. Never delete the original library or merge target files.
    let pending = target.join(format!(".acg-database-{}.pending", stamp()));
    copy_file(&staging.join("acg.db"), &pending)?;
    replace_file(&pending, &target.join("acg.db"))?;
    cleanup_staging(target, &staging);
    Ok(())
}

async fn ensure_open(app: &tauri::AppHandle, inner: &mut Inner) -> Result<()> {
    if inner.pool.is_some() {
        return Ok(());
    }
    inner.lock.take();
    let cfg = app.path().app_config_dir().map_err(error)?;
    let custom = bootstrap(&cfg)?;
    let base = if custom.trim().is_empty() {
        default_dir(app)
    } else {
        PathBuf::from(custom.trim())
    };
    if custom.trim().is_empty() && !base.join("acg.db").exists() && cfg.join("acg.db").exists() {
        copy_library(&cfg, &base, true).await?;
    }
    if !custom.trim().is_empty() && !base.join("acg.db").exists() {
        return Err(format!(
            "配置的资料库不存在：{}。未创建空库，请找回原目录或选择已有资料库。",
            base.display()
        ));
    }
    let (pool, lock) = open_library(&base).await?;
    inner.directory = base.canonicalize().map_err(error)?;
    inner.pool = Some(pool);
    inner.lock = Some(lock);
    inner.generation += 1;
    Ok(())
}

fn string<'a>(v: &'a Value, key: &str) -> Result<&'a str> {
    v.get(key)
        .and_then(Value::as_str)
        .ok_or_else(|| format!("{key} 必须是字符串"))
}
fn integer(v: &Value, key: &str) -> Result<i64> {
    v.get(key)
        .and_then(Value::as_i64)
        .ok_or_else(|| format!("{key} 必须是整数"))
}
fn valid_date(raw: &str) -> bool {
    let parts: Vec<_> = raw.split('-').collect();
    if parts.len() != 3 || parts[0].len() != 4 || parts[1].len() != 2 || parts[2].len() != 2 {
        return false;
    }
    let (Ok(y), Ok(m), Ok(d)) = (
        parts[0].parse::<u32>(),
        parts[1].parse::<usize>(),
        parts[2].parse::<u32>(),
    ) else {
        return false;
    };
    let leap = y % 4 == 0 && (y % 100 != 0 || y % 400 == 0);
    let days = [
        31,
        if leap { 29 } else { 28 },
        31,
        30,
        31,
        30,
        31,
        31,
        30,
        31,
        30,
        31,
    ];
    y > 0 && (1..=12).contains(&m) && d > 0 && d <= days[m - 1]
}

fn normalize_work(input: &Value, base: &Path) -> Result<Value> {
    normalize_work_with_assets(input, base, true)
}

fn normalize_work_with_assets(input: &Value, base: &Path, materialize: bool) -> Result<Value> {
    let mut out = input.as_object().cloned().ok_or("作品必须是对象")?;
    let title = string(input, "title")?.trim();
    if title.is_empty() {
        return Err("作品标题不能为空".into());
    }
    out.insert("title".into(), json!(title));
    let category = input
        .get("category")
        .and_then(Value::as_str)
        .unwrap_or("anime");
    if !["anime", "manga", "light_novel", "galgame"].contains(&category) {
        return Err("作品类别无效".into());
    }
    out.insert("category".into(), json!(category));
    let status = input
        .get("status")
        .and_then(Value::as_str)
        .unwrap_or("planned");
    if !["planned", "watching", "completed", "on_hold", "dropped"].contains(&status) {
        return Err("作品状态无效".into());
    }
    out.insert("status".into(), json!(status));
    let default_unit = if category == "anime" {
        "episode"
    } else if category == "galgame" {
        "route"
    } else {
        "volume"
    };
    let unit = input
        .get("count_unit")
        .and_then(Value::as_str)
        .unwrap_or(default_unit);
    if !["episode", "volume", "chapter", "route"].contains(&unit)
        || (category == "anime" && unit != "episode")
        || (category == "galgame" && unit != "route")
        || (["manga", "light_novel"].contains(&category) && !["volume", "chapter"].contains(&unit))
    {
        return Err("进度单位与作品类别不符".into());
    }
    out.insert("count_unit".into(), json!(unit));
    for field in TEXT_FIELDS {
        let value = input.get(*field).unwrap_or(&Value::Null);
        if !value.is_null() && !value.is_string() {
            return Err(format!("{field} 必须是文本"));
        }
        out.insert(
            (*field).into(),
            json!(value
                .as_str()
                .unwrap_or(if *field == "source" { "manual" } else { "" })),
        );
    }
    for field in [
        "year",
        "total_count",
        "current_count",
        "bangumi_id",
        "mal_id",
        "anilist_id",
    ] {
        let value = input
            .get(field)
            .cloned()
            .unwrap_or(if field == "current_count" {
                json!(0)
            } else {
                Value::Null
            });
        if !value.is_null() {
            let n = value
                .as_i64()
                .ok_or_else(|| format!("{field} 必须是整数"))?;
            if n < 0 || (["bangumi_id", "mal_id", "anilist_id"].contains(&field) && n == 0) {
                return Err(format!("{field} 超出有效范围"));
            }
        }
        out.insert(field.into(), value);
    }
    for field in ["rating", "my_rating", "playtime_minutes"] {
        let value = input
            .get(field)
            .cloned()
            .unwrap_or(if field == "playtime_minutes" {
                json!(0)
            } else {
                Value::Null
            });
        if !value.is_null() {
            let n = value
                .as_f64()
                .ok_or_else(|| format!("{field} 必须是数值"))?;
            if !n.is_finite()
                || n < 0.0
                || (field != "playtime_minutes" && n > 10.0)
                || n > 100_000_000.0
            {
                return Err(format!("{field} 超出有效范围"));
            }
        }
        out.insert(
            field.into(),
            if field == "playtime_minutes" && value.is_null() {
                json!(0)
            } else {
                value
            },
        );
    }
    let season = input
        .get("season")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .map(|s| if s == "fall" { "autumn" } else { s });
    if season.is_some_and(|s| !["winter", "spring", "summer", "autumn"].contains(&s)) {
        return Err("季度无效".into());
    }
    out.insert(
        "season".into(),
        if category == "anime" {
            json!(season)
        } else {
            Value::Null
        },
    );
    for field in ["start_date", "end_date"] {
        let date = input
            .get(field)
            .filter(|v| !v.is_null())
            .map(|v| v.as_str().ok_or_else(|| format!("{field} 必须是日期")))
            .transpose()?;
        // MAL uses 0000-00-00 for unknown dates; retain meaning as null.
        let date = date.filter(|v| !v.is_empty() && *v != "0000-00-00");
        if date.is_some_and(|v| !valid_date(v)) {
            return Err(format!("{field} 不是有效日期"));
        }
        out.insert(field.into(), json!(date));
    }
    let vndb = out["vndb_id"].as_str().unwrap_or("");
    if !vndb.is_empty()
        && (!vndb.starts_with('v') || vndb[1..].parse::<u64>().ok().filter(|v| *v > 0).is_none())
    {
        return Err("VNDB ID 无效".into());
    }
    let cover = reference_with_copy(
        base,
        out["cover_path"].as_str().unwrap_or(""),
        "covers",
        materialize,
    )?;
    if cover.starts_with("https://") || cover.starts_with("http://") {
        if out["cover_url"].as_str().unwrap_or("").is_empty() {
            out.insert("cover_url".into(), json!(cover));
        }
        out.insert(
            "cover_path".into(),
            if out["cover_url"] == cover {
                json!("")
            } else {
                json!(cover)
            },
        );
    } else {
        out.insert("cover_path".into(), json!(cover));
    }
    for field in ["created_at", "updated_at"] {
        if let Some(value) = input.get(field).filter(|v| !v.is_null()) {
            if !value.is_string() || value.as_str().unwrap_or("").len() < 10 {
                return Err(format!("{field} 格式无效"));
            }
        }
    }
    Ok(Value::Object(out))
}

fn present_work(mut work: Value, base: &Path, library_id: &str, generation: u64) -> Value {
    for field in TEXT_FIELDS {
        if work[*field].is_null() {
            work[*field] = json!("");
        }
    }
    if work["count_unit"].is_null() {
        work["count_unit"] = json!(if work["category"] == "anime" {
            "episode"
        } else if work["category"] == "galgame" {
            "route"
        } else {
            "volume"
        });
    }
    if work["season"] == "fall" {
        work["season"] = json!("autumn");
    }
    work["cover_path"] = json!(display_reference(
        base,
        work["cover_path"].as_str().unwrap_or("")
    ));
    work["library_id"] = json!(library_id);
    work["library_generation"] = json!(generation);
    work
}

async fn work_by_id(conn: &mut SqliteConnection, id: i64) -> Result<Value> {
    query(conn, "SELECT * FROM works WHERE id=?", &[json!(id)])
        .await?
        .into_iter()
        .next()
        .ok_or("作品不存在或已删除".into())
}

async fn find_match(
    conn: &mut SqliteConnection,
    input: &Value,
    exclude: Option<i64>,
) -> Result<Option<Value>> {
    let mut found = std::collections::BTreeSet::new();
    for field in ["bangumi_id", "vndb_id", "mal_id", "anilist_id"] {
        let value = &input[field];
        if value.is_null() || value.as_str() == Some("") {
            continue;
        }
        let mut sql = format!("SELECT id FROM works WHERE {field}=?");
        let mut values = vec![value.clone()];
        if field == "mal_id" {
            sql.push_str(" AND (category='anime')=?");
            values.push(json!(if input["category"] == "anime" { 1 } else { 0 }));
        }
        if let Some(id) = exclude {
            sql.push_str(" AND id!=?");
            values.push(json!(id));
        }
        for row in query(conn, &sql, &values).await? {
            found.insert(row["id"].as_i64().ok_or("作品 ID 无效")?);
        }
    }
    if found.len() > 1 {
        return Err("来源 ID 指向多条历史作品，已停止合并以保护数据，请先人工检查".into());
    }
    if let Some(id) = found.first() {
        Ok(Some(work_by_id(conn, *id).await?))
    } else {
        Ok(None)
    }
}

async fn activity(
    conn: &mut SqliteConnection,
    id: Option<i64>,
    action: &str,
    detail: &str,
) -> Result<()> {
    execute(conn,"INSERT INTO activity_log(work_id,action,detail,created_at) VALUES (?,?,?,strftime('%Y-%m-%dT%H:%M:%fZ','now'))",&[json!(id),json!(action),json!(detail)]).await?;
    Ok(())
}

async fn insert_work(conn: &mut SqliteConnection, input: &Value) -> Result<i64> {
    if find_match(conn, input, None).await?.is_some() {
        return Err("同源作品已存在，请通过导入合并".into());
    }
    let now = iso(conn).await?;
    let values: Vec<Value> = WORK_FIELDS
        .iter()
        .map(|key| {
            input
                .get(*key)
                .filter(|v| !v.is_null())
                .cloned()
                .unwrap_or_else(|| {
                    if ["created_at", "updated_at"].contains(key) {
                        json!(now)
                    } else {
                        Value::Null
                    }
                })
        })
        .collect();
    let sql = format!(
        "INSERT INTO works ({},playtime_seconds) VALUES ({},?)",
        WORK_FIELDS.join(","),
        vec!["?"; WORK_FIELDS.len()].join(",")
    );
    let mut values = values;
    values.push(json!(
        (input["playtime_minutes"].as_f64().unwrap_or(0.0) * 60.0).round() as i64
    ));
    let id = execute(conn, &sql, &values).await?.last_insert_rowid();
    activity(
        conn,
        Some(id),
        "add",
        &format!("添加了《{}》", input["title"].as_str().unwrap_or("")),
    )
    .await?;
    Ok(id)
}

async fn prepare_work_update(
    conn: &mut SqliteConnection,
    id: i64,
    patch: &Value,
    expected: Option<i64>,
    base: &Path,
    materialize: bool,
) -> Result<(Value, Value, Vec<&'static str>)> {
    let old = work_by_id(conn, id).await?;
    if expected.is_some_and(|v| old["revision"].as_i64() != Some(v)) {
        return Err("作品已被其他操作更新，当前修改尚未保存，请重新加载后重试".into());
    }
    let mut combined = old.as_object().cloned().ok_or("作品格式无效")?;
    let patch = patch.as_object().ok_or("修改内容必须是对象")?;
    for (key, value) in patch {
        if WORK_FIELDS.contains(&key.as_str())
            && !["created_at", "updated_at"].contains(&key.as_str())
        {
            combined.insert(key.clone(), value.clone());
        }
    }
    if patch.contains_key("category") && !patch.contains_key("count_unit") {
        combined.remove("count_unit");
    }
    let normalized = normalize_work_with_assets(
        &Value::Object(combined),
        base,
        materialize && patch.contains_key("cover_path"),
    )?;
    progress::guard_summary_update(conn, id, &old, &normalized).await?;
    let identity_changed = ["bangumi_id", "vndb_id", "mal_id", "anilist_id"]
        .iter()
        .any(|key| {
            patch.contains_key(*key)
                && if *key == "vndb_id" {
                    normalized[*key].as_str().unwrap_or("") != old[*key].as_str().unwrap_or("")
                } else {
                    normalized[*key] != old[*key]
                }
        })
        || ((normalized["category"] == "anime") != (old["category"] == "anime")
            && !normalized["mal_id"].is_null());
    if identity_changed && find_match(conn, &normalized, Some(id)).await?.is_some() {
        return Err("修改后的来源 ID 与其他作品冲突，原记录未改变".into());
    }
    let fields: Vec<_> = WORK_FIELDS
        .iter()
        .filter(|f| {
            (patch.contains_key(**f)
                || (["season", "count_unit"].contains(f) && patch.contains_key("category")))
                && !["created_at", "updated_at"].contains(f)
        })
        .copied()
        .collect();
    Ok((old, normalized, fields))
}

async fn update_work(
    conn: &mut SqliteConnection,
    id: i64,
    patch: &Value,
    expected: Option<i64>,
    base: &Path,
) -> Result<()> {
    let (_, normalized, fields) =
        prepare_work_update(conn, id, patch, expected, base, true).await?;
    if fields.is_empty() {
        return Ok(());
    }
    let mut values: Vec<Value> = fields.iter().map(|key| normalized[*key].clone()).collect();
    let mut setters = fields
        .iter()
        .map(|key| format!("{key}=?"))
        .collect::<Vec<_>>();
    if fields.contains(&"playtime_minutes") {
        setters.push("playtime_seconds=?".into());
        values.push(json!(
            (normalized["playtime_minutes"].as_f64().unwrap_or(0.0) * 60.0).round() as i64
        ));
    }
    values.push(json!(id));
    execute(conn,&format!("UPDATE works SET {},revision=revision+1,updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id=?",setters.join(",")),&values).await?;
    activity(
        conn,
        Some(id),
        "update",
        &format!("编辑了《{}》", normalized["title"].as_str().unwrap_or("")),
    )
    .await
}

async fn import_work(conn: &mut SqliteConnection, input: &Value, base: &Path) -> Result<Value> {
    if let Some(existing) = find_match(conn, input, None).await? {
        let id = existing["id"].as_i64().ok_or("作品 ID 无效")?;
        let mut patch = Map::new();
        // Preserve user progress, ratings, notes and existing metadata. Fill absent fields only.
        for field in [
            "year",
            "season",
            "total_count",
            "rating",
            "synopsis",
            "tags",
            "cover_path",
            "cover_url",
            "links",
            "bangumi_id",
            "vndb_id",
            "mal_id",
            "anilist_id",
        ] {
            if field == "total_count" {
                let existing_unit =
                    existing["count_unit"]
                        .as_str()
                        .unwrap_or(if existing["category"] == "anime" {
                            "episode"
                        } else if existing["category"] == "galgame" {
                            "route"
                        } else {
                            "volume"
                        });
                if input["count_unit"] != existing_unit {
                    continue;
                }
            }
            if (existing[field].is_null() || existing[field].as_str() == Some(""))
                && !input[field].is_null()
                && input[field].as_str() != Some("")
            {
                patch.insert(field.into(), input[field].clone());
            }
        }
        if !patch.is_empty() {
            update_work(conn, id, &Value::Object(patch), None, base).await?;
        }
        return Ok(json!({"id":id,"result":"merged"}));
    }
    let candidates = query(
        conn,
        "SELECT id,title FROM works WHERE category=? AND (year=? OR (year IS NULL AND ? IS NULL))",
        &[
            input["category"].clone(),
            input["year"].clone(),
            input["year"].clone(),
        ],
    )
    .await?;
    let normalize = |s: &str| {
        s.split_whitespace()
            .collect::<Vec<_>>()
            .join(" ")
            .to_lowercase()
    };
    if let Some(existing) = candidates.iter().find(|w| {
        normalize(w["title"].as_str().unwrap_or(""))
            == normalize(input["title"].as_str().unwrap_or(""))
    }) {
        return Ok(json!({"id":existing["id"],"result":"skipped"}));
    }
    Ok(json!({"id":insert_work(conn,input).await?,"result":"inserted"}))
}

async fn finish_session(
    conn: &mut SqliteConnection,
    id: i64,
    start: &str,
    end: &str,
    seconds: i64,
    key: &str,
) -> Result<()> {
    let work = work_by_id(conn, id).await?;
    if seconds < 0 || key.is_empty() {
        return Err("游玩时长或会话标识无效".into());
    }
    let range = sqlx::query("SELECT julianday(?) AS first,julianday(?) AS last")
        .bind(start)
        .bind(end)
        .fetch_one(&mut *conn)
        .await
        .map_err(error)?;
    let first: Option<f64> = range.try_get("first").map_err(error)?;
    let last: Option<f64> = range.try_get("last").map_err(error)?;
    if first.is_none() || last.is_none() || last < first {
        return Err("游玩会话日期无效或结束早于开始".into());
    }
    if seconds as f64 > (last.unwrap_or(0.0) - first.unwrap_or(0.0)) * 86400.0 + 1.0 {
        return Err("会话游玩时长超过起止时间范围".into());
    }
    let previous=query(conn,"SELECT work_id,started_at,ended_at,duration_seconds FROM play_sessions WHERE session_key=?",&[json!(key)]).await?;
    if let Some(previous) = previous.first() {
        if previous["work_id"] == id
            && previous["started_at"] == start
            && previous["ended_at"] == end
            && previous["duration_seconds"] == seconds
        {
            return Ok(());
        }
        return Err("游玩会话标识冲突，未重复累计".into());
    }
    let inserted=execute(conn,"INSERT OR IGNORE INTO play_sessions(work_id,started_at,ended_at,duration_seconds,session_key) VALUES (?,?,?,?,?)",&[json!(id),json!(start),json!(end),json!(seconds),json!(key)]).await?;
    if inserted.rows_affected() == 0 {
        return Ok(());
    }
    execute(conn,"UPDATE works SET playtime_seconds=playtime_seconds+?,playtime_minutes=(playtime_seconds+?)/60.0,revision=revision+1,updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id=?",&[json!(seconds),json!(seconds),json!(id)]).await?;
    activity(
        conn,
        Some(id),
        "play",
        &format!(
            "《{}》游玩 {} 秒",
            work["title"].as_str().unwrap_or(""),
            seconds
        ),
    )
    .await
}

async fn timer_tick(conn: &mut SqliteConnection, args: &Value, time: i64) -> Result<Value> {
    let observer = string(args, "observerId")?;
    let running = args["runningIds"].as_array().ok_or("运行列表无效")?;
    let candidates = query(
        conn,
        "SELECT id,game_path FROM works WHERE category='galgame' AND COALESCE(game_path,'')!=''",
        &[],
    )
    .await?;
    let active = query(conn, "SELECT * FROM active_timers", &[]).await?;
    for timer in active {
        let id = timer["work_id"].as_i64().ok_or("计时作品 ID 无效")?;
        let work = candidates
            .iter()
            .find(|w| w["id"] == timer["work_id"] && w["game_path"] == timer["game_path"]);
        if work.is_some() && running.contains(&json!(id)) {
            let delta = time - timer["last_seen_ms"].as_i64().unwrap_or(time);
            let counted = if timer["observer_id"] == observer && (0..=15_000).contains(&delta) {
                delta
            } else {
                0
            };
            execute(conn,"UPDATE active_timers SET elapsed_ms=elapsed_ms+?,last_seen_ms=?,observer_id=? WHERE work_id=?",&[json!(counted),json!(time.max(timer["last_seen_ms"].as_i64().unwrap_or(time))),json!(observer),json!(id)]).await?;
        } else {
            let exists = query(conn, "SELECT id FROM works WHERE id=?", &[json!(id)]).await?;
            let seconds = timer["elapsed_ms"].as_i64().unwrap_or(0) / 1000;
            if !exists.is_empty() && seconds > 0 {
                let end: String = sqlx::query_scalar(
                    "SELECT strftime('%Y-%m-%dT%H:%M:%fZ',?/1000.0,'unixepoch')",
                )
                .bind(timer["last_seen_ms"].as_i64().unwrap_or(time))
                .fetch_one(&mut *conn)
                .await
                .map_err(error)?;
                finish_session(
                    conn,
                    id,
                    timer["started_at"].as_str().unwrap_or(""),
                    &end,
                    seconds,
                    timer["session_key"].as_str().unwrap_or(""),
                )
                .await?;
            }
            execute(
                conn,
                "DELETE FROM active_timers WHERE work_id=?",
                &[json!(id)],
            )
            .await?;
        }
    }
    for work in candidates.iter().filter(|w| running.contains(&w["id"])) {
        execute(conn,"INSERT OR IGNORE INTO active_timers(work_id,session_key,game_path,started_at,last_seen_ms,elapsed_ms,observer_id) VALUES (?,lower(hex(randomblob(16))),?,strftime('%Y-%m-%dT%H:%M:%fZ',?/1000.0,'unixepoch'),?,0,?)",&[work["id"].clone(),work["game_path"].clone(),json!(time),json!(time),json!(observer)]).await?;
    }
    Ok(json!(
        query(conn, "SELECT work_id,elapsed_ms FROM active_timers", &[]).await?
    ))
}

async fn switch_library(
    app: &tauri::AppHandle,
    inner: &mut Inner,
    target: &Path,
    copy: bool,
) -> Result<Value> {
    if !target.is_absolute() {
        return Err("数据目录必须使用绝对路径".into());
    }
    fs::create_dir_all(target).map_err(error)?;
    let target = target.canonicalize().map_err(error)?;
    if target == inner.directory {
        return Ok(json!(friendly_path(&target)));
    }
    if target.starts_with(&inner.directory) || inner.directory.starts_with(&target) {
        return Err("两个资料库目录不能互相包含".into());
    }
    if copy {
        backup_at(&inner.directory, "safety-move-").await?;
        copy_library(&inner.directory, &target, true).await?;
    } else if !target.join("acg.db").exists() {
        return Err("所选目录中没有 acg.db，未创建空库".into());
    }
    let (pool, lock) = open_library(&target).await?;
    let cfg = app.path().app_config_dir().map_err(error)?;
    if let Err(e) = write_bootstrap(&cfg, &friendly_path(&target)) {
        pool.close().await;
        return Err(e);
    }
    if let Some(previous) = inner.pool.replace(pool) {
        previous.close().await;
    }
    inner.lock = Some(lock);
    inner.directory = target;
    inner.generation += 1;
    Ok(json!(friendly_path(&inner.directory)))
}

async fn restore_at(inner: &mut Inner, backup: &Path) -> Result<()> {
    backup::verify(backup)?;
    validate_database(backup).await?;
    let base = inner.directory.clone();
    let recovery = backup_at(&base, "safety-restore-").await?;
    let stage = base.join(format!(".restore-{}", stamp()));
    fs::create_dir(&stage).map_err(error)?;
    snapshot_database(backup, &stage.join("acg.db")).await?;
    let assets = backup.with_extension("assets");
    if backup::mode(backup)? != "database" {
        for name in ["covers", "backgrounds"] {
            copy_tree(&assets.join(name), &stage.join(name))?;
        }
    }
    let (pool, lock) = open_library(&stage).await?;
    let staged_result = async {
        let mut tx = pool.begin().await.map_err(error)?;
        // Restore resource versions under new names; never overwrite current originals.
        let works = query(&mut tx, "SELECT id,cover_path FROM works", &[]).await?;
        for work in works {
            let raw = work["cover_path"].as_str().unwrap_or("");
            let relative = portable_reference(&stage, raw, "covers")?;
            if let Some(p) = safe_relative(&relative).filter(|p| stage.join(p).is_file()) {
                let restored = format!(
                    "covers/restored_{}_{}",
                    stamp(),
                    p.file_name().unwrap_or_default().to_string_lossy()
                );
                copy_file(&stage.join(p), &base.join(&restored))?;
                execute(
                    &mut tx,
                    "UPDATE works SET cover_path=? WHERE id=?",
                    &[json!(restored), work["id"].clone()],
                )
                .await?;
            }
        }
        let bg: Option<String> =
            sqlx::query_scalar("SELECT value FROM settings WHERE key='background_image'")
                .fetch_optional(&mut *tx)
                .await
                .map_err(error)?;
        if let Some(raw) = bg {
            let relative = portable_reference(&stage, &raw, "backgrounds")?;
            if let Some(p) = safe_relative(&relative).filter(|p| stage.join(p).is_file()) {
                let restored = format!(
                    "backgrounds/restored_{}_{}",
                    stamp(),
                    p.file_name().unwrap_or_default().to_string_lossy()
                );
                copy_file(&stage.join(p), &base.join(&restored))?;
                sqlx::query("UPDATE settings SET value=? WHERE key='background_image'")
                    .bind(restored)
                    .execute(&mut *tx)
                    .await
                    .map_err(error)?;
            }
        }
        // Preserve confirmed heartbeat time, but never resume the unknown offline gap.
        let active = query(&mut tx, "SELECT * FROM active_timers", &[]).await?;
        for timer in active {
            let seconds = timer["elapsed_ms"].as_i64().unwrap_or(0) / 1000;
            if seconds > 0 {
                let ended: String = sqlx::query_scalar(
                    "SELECT strftime('%Y-%m-%dT%H:%M:%fZ',?/1000.0,'unixepoch')",
                )
                .bind(timer["last_seen_ms"].as_i64().ok_or("计时心跳无效")?)
                .fetch_one(&mut *tx)
                .await
                .map_err(error)?;
                finish_session(
                    &mut tx,
                    timer["work_id"].as_i64().ok_or("计时作品无效")?,
                    timer["started_at"].as_str().ok_or("计时开始时间无效")?,
                    &ended,
                    seconds,
                    timer["session_key"].as_str().ok_or("计时会话无效")?,
                )
                .await?;
            }
        }
        sqlx::query("DELETE FROM active_timers")
            .execute(&mut *tx)
            .await
            .map_err(error)?;
        tx.commit().await.map_err(error)
    }
    .await;
    pool.close().await;
    drop(lock);
    staged_result?;
    validate_database(&stage.join("acg.db")).await?;
    if let Some(pool) = inner.pool.take() {
        pool.close().await;
    }
    let replacement = replace_file(&stage.join("acg.db"), &base.join("acg.db"));
    if let Err(e) = replacement {
        let options = SqliteConnectOptions::new()
            .filename(base.join("acg.db"))
            .create_if_missing(false)
            .journal_mode(SqliteJournalMode::Delete)
            .synchronous(SqliteSynchronous::Full)
            .foreign_keys(true);
        inner.pool = Some(
            SqlitePoolOptions::new()
                .max_connections(1)
                .connect_with(options)
                .await
                .map_err(error)?,
        );
        return Err(format!("恢复未提交，原数据库仍保留：{e}"));
    }
    // Retain the library lock while reopening the replaced file.
    let options = SqliteConnectOptions::new()
        .filename(base.join("acg.db"))
        .create_if_missing(false)
        .journal_mode(SqliteJournalMode::Delete)
        .synchronous(SqliteSynchronous::Full)
        .foreign_keys(true);
    match SqlitePoolOptions::new()
        .max_connections(1)
        .connect_with(options)
        .await
    {
        Ok(pool) => inner.pool = Some(pool),
        Err(e) => {
            let rollback = base.join(format!(".rollback-{}.db", stamp()));
            copy_file(&recovery, &rollback)?;
            replace_file(&rollback, &base.join("acg.db"))?;
            return Err(format!(
                "恢复后重连失败，已回滚；安全备份：{}；{e}",
                recovery.display()
            ));
        }
    }
    inner.generation += 1;
    cleanup_staging(&base, &stage);
    Ok(())
}

#[tauri::command]
pub async fn storage_command(
    app: tauri::AppHandle,
    state: tauri::State<'_, Storage>,
    operation: String,
    args: Value,
) -> Result<Value> {
    match operation.as_str() {
        "backup_status" => return Ok(state.backup.status()),
        "cancel_backup" => {
            state.backup.cancel();
            return Ok(Value::Null);
        }
        "start_backup" => return backup::start(app, args).await,
        "health_check" => return health::scan(&app, &state).await,
        _ => {}
    }
    // File maintenance is serialized, while a background resource copy permits SQL reads/writes.
    let _maintenance = if matches!(
        operation.as_str(),
        "open_library"
            | "move_library"
            | "backup"
            | "restore"
            | "export_library"
            | "clear_works"
            | "delete_asset"
            | "clear_cover_files"
            | "delete_backup"
            | "apply_repair"
            | "export_json_library"
            | "preview_json_library"
            | "import_json_library"
    ) {
        Some(state.maintenance.lock().await)
    } else {
        None
    };
    let mut inner = state.inner.lock().await;
    // Opening an existing directory is also a recovery route for a missing bootstrap target.
    if operation == "open_library" && inner.pool.is_none() {
        inner.lock.take();
        let target = PathBuf::from(string(&args, "directory")?);
        if !target.is_absolute() || !target.join("acg.db").exists() {
            return Err("请选择包含 acg.db 的已有资料库目录".into());
        }
        let target = target.canonicalize().map_err(error)?;
        let (pool, lock) = open_library(&target).await?;
        let cfg = app.path().app_config_dir().map_err(error)?;
        if let Err(e) = write_bootstrap(&cfg, &friendly_path(&target)) {
            pool.close().await;
            return Err(e);
        }
        inner.directory = target;
        inner.pool = Some(pool);
        inner.lock = Some(lock);
        inner.generation += 1;
    }
    ensure_open(&app, &mut inner).await?;
    if args.get("expectedLibraryId").is_some() || args.get("expectedGeneration").is_some() {
        let id: String =
            sqlx::query_scalar("SELECT value FROM library_meta WHERE key='library_id'")
                .fetch_one(inner.pool.as_ref().ok_or("资料库未打开")?)
                .await
                .map_err(error)?;
        if args
            .get("expectedLibraryId")
            .is_some_and(|v| v != &json!(id))
            || args
                .get("expectedGeneration")
                .is_some_and(|v| v.as_u64() != Some(inner.generation))
        {
            return Err("资料库已切换，旧页面操作未写入，请在当前资料库重试".into());
        }
    }
    match operation.as_str() {
        "export_json_library" => return json_library::export(&inner.directory).await,
        "preview_json_library" => {
            return json_library::preview(&inner.directory, &args["payload"]).await
        }
        "import_json_library" => return json_library::import(&inner.directory, &args).await,
        _ => {}
    }
    if operation == "list_backups" {
        return backup::list(&inner.directory);
    }
    if operation == "preview_backup" {
        let path = backup::selected(&inner.directory, string(&args, "path")?)?;
        let mut preview = backup::preview(&inner.directory, &path).await?;
        preview["libraryId"] = json!(sqlx::query_scalar::<_, String>(
            "SELECT value FROM library_meta WHERE key='library_id'"
        )
        .fetch_one(inner.pool.as_ref().ok_or("资料库未打开")?)
        .await
        .map_err(error)?);
        preview["generation"] = json!(inner.generation);
        return Ok(preview);
    }
    if operation == "delete_backup" {
        let path = backup::selected(&inner.directory, string(&args, "path")?)?;
        if !path
            .file_name()
            .unwrap_or_default()
            .to_string_lossy()
            .starts_with("acg_")
        {
            return Err("安全快照受保护，请通过完整资料库导出后自行归档".into());
        }
        backup::remove(&path)?;
        return Ok(Value::Null);
    }
    if operation == "move_library" || operation == "open_library" {
        let target = PathBuf::from(string(&args, "directory")?);
        return switch_library(&app, &mut inner, &target, operation == "move_library").await;
    }
    if operation == "backup" {
        let mode = backup::Mode::from_args(&args)?;
        let prepared = backup::prepare(&inner.directory, "acg_", mode).await?;
        let backup = backup::publish(prepared, &backup::Runtime::default())?;
        let keep = args["keep"].as_u64().unwrap_or(3).clamp(1, 20) as usize;
        backup::prune(&inner.directory, keep)?;
        return Ok(json!(backup.to_string_lossy()));
    }
    if operation == "restore" {
        let backup = backup::selected(&inner.directory, string(&args, "path")?)?;
        restore_at(&mut inner, &backup).await?;
        return Ok(Value::Null);
    }
    if operation == "export_library" {
        let parent = PathBuf::from(string(&args, "directory")?);
        if !parent.is_absolute() {
            return Err("导出目录必须是绝对路径".into());
        }
        fs::create_dir_all(&parent).map_err(error)?;
        let parent = parent.canonicalize().map_err(error)?;
        let target = parent.join(format!("ACG-Library-{}", stamp()));
        if target.starts_with(&inner.directory) {
            return Err("请导出到当前资料库之外的目录".into());
        }
        copy_library(&inner.directory, &target, false).await?;
        return Ok(json!(friendly_path(&target)));
    }
    if operation == "clear_works" {
        backup_at(&inner.directory, "safety-clear-").await?;
    }
    if operation == "apply_repair" {
        let pool = inner.pool.as_ref().ok_or("资料库未打开")?;
        let mut conn = pool.acquire().await.map_err(error)?;
        let library_id: String =
            sqlx::query_scalar("SELECT value FROM library_meta WHERE key='library_id'")
                .fetch_one(&mut *conn)
                .await
                .map_err(error)?;
        let plan = health::preview(
            &mut conn,
            &args,
            &inner.directory,
            &library_id,
            inner.generation,
        )
        .await?;
        if args["previewToken"] != plan["token"] {
            return Err("修复内容已变化，请重新预览后确认".into());
        }
        drop(conn);
        backup_at(&inner.directory, "safety-repair-").await?;
    }
    let pool = inner.pool.as_ref().ok_or("资料库未打开")?.clone();
    let base = inner.directory.clone();
    let mut tx = pool.begin().await.map_err(error)?;
    match dispatch(&mut tx, &operation, &args, &base, inner.generation).await {
        Ok(result) => {
            tx.commit().await.map_err(error)?;
            Ok(result)
        }
        Err(e) => {
            tx.rollback()
                .await
                .map_err(|rollback| format!("操作失败：{e}；回滚失败：{rollback}"))?;
            Err(e)
        }
    }
}

async fn dispatch(
    conn: &mut SqliteConnection,
    operation: &str,
    args: &Value,
    base: &Path,
    generation: u64,
) -> Result<Value> {
    let library_id: String =
        sqlx::query_scalar("SELECT value FROM library_meta WHERE key='library_id'")
            .fetch_one(&mut *conn)
            .await
            .map_err(error)?;
    if args
        .get("expectedLibraryId")
        .is_some_and(|v| v != &json!(library_id))
        || args
            .get("expectedGeneration")
            .is_some_and(|v| v.as_u64() != Some(generation))
    {
        return Err("资料库已切换，旧页面操作未写入，请在当前资料库重试".into());
    }
    match operation {
        "get_progress"
        | "init_progress"
        | "update_progress_item"
        | "add_progress_item"
        | "delete_progress_item"
        | "move_progress_item"
        | "fill_progress" => {
            progress::dispatch(conn, operation, args, &library_id, generation).await
        }
        "get_relations"
        | "add_relation"
        | "delete_relation"
        | "list_series"
        | "get_series"
        | "save_series"
        | "delete_series"
        | "add_series_member"
        | "update_series_member"
        | "remove_series_member"
        | "move_series_member" => {
            series::dispatch(conn, operation, args, base, &library_id, generation).await
        }
        "list_trash" | "restore_work" | "list_changes" | "undo_change" | "batch_update"
        | "list_saved_views" | "save_view" | "delete_view" | "search_activity" => {
            organize::dispatch(conn, operation, args, base).await
        }
        "info" => {
            let id: String =
                sqlx::query_scalar("SELECT value FROM library_meta WHERE key='library_id'")
                    .fetch_one(&mut *conn)
                    .await
                    .map_err(error)?;
            Ok(
                json!({"libraryId":id,"directory":friendly_path(base),"generation":generation,"schemaVersion":SCHEMA_VERSION}),
            )
        }
        "list_works" => Ok(json!(query(
            conn,
            "SELECT * FROM works ORDER BY created_at DESC,id DESC",
            &[]
        )
        .await?
        .into_iter()
        .map(|w| present_work(w, base, &library_id, generation))
        .collect::<Vec<_>>())),
        "list_work_cards" => read_models::cards(conn, base, &library_id, generation).await,
        "work_stats" => read_models::stats(conn).await,
        "preview_repair" => health::preview(conn, args, base, &library_id, generation).await,
        "apply_repair" => {
            let plan = health::preview(conn, args, base, &library_id, generation).await?;
            if args["previewToken"] != plan["token"] {
                return Err("修复预览已失效，请重新预览".into());
            }
            update_work(
                conn,
                integer(args, "id")?,
                &args["patch"],
                args["expectedRevision"].as_i64(),
                base,
            )
            .await?;
            Ok(Value::Null)
        }
        "get_work" => {
            let rows = query(
                conn,
                "SELECT *,EXISTS(SELECT 1 FROM progress_tracks WHERE work_id=works.id) AS progress_detail FROM works WHERE id=?",
                &[json!(integer(args, "id")?)],
            )
            .await?;
            Ok(rows
                .into_iter()
                .next()
                .map(|w| present_work(w, base, &library_id, generation))
                .unwrap_or(Value::Null))
        }
        "list_activity" => {
            let limit = args["limit"].as_i64().unwrap_or(300).clamp(1, 1000);
            if let Some(id) = args["workId"].as_i64() {
                Ok(json!(query(conn,"SELECT * FROM activity_log WHERE work_id=? ORDER BY created_at DESC,id DESC LIMIT ?",&[json!(id),json!(limit)]).await?))
            } else {
                Ok(json!(
                    query(
                        conn,
                        "SELECT * FROM activity_log ORDER BY created_at DESC,id DESC LIMIT ?",
                        &[json!(limit)]
                    )
                    .await?
                ))
            }
        }
        "list_sessions" => Ok(json!(
            query(
                conn,
                "SELECT * FROM play_sessions WHERE work_id=? ORDER BY id DESC LIMIT ?",
                &[
                    json!(integer(args, "workId")?),
                    json!(args["limit"].as_i64().unwrap_or(10).clamp(1, 100))
                ]
            )
            .await?
        )),
        "get_setting" => {
            let key = string(args, "key")?;
            let result: Option<String> =
                sqlx::query_scalar("SELECT value FROM settings WHERE key=?")
                    .bind(key)
                    .fetch_optional(&mut *conn)
                    .await
                    .map_err(error)?;
            Ok(json!(result.map(|s| if key == "background_image" {
                display_reference(base, &s)
            } else {
                s
            })))
        }
        "get_settings" => {
            let rows = query(conn, "SELECT key,value FROM settings", &[]).await?;
            let mut values = Map::new();
            for row in rows {
                let key = row["key"].as_str().ok_or("设置 key 无效")?;
                let value = row["value"].as_str().ok_or("设置 value 无效")?;
                values.insert(
                    key.into(),
                    json!(if key == "background_image" {
                        display_reference(base, value)
                    } else {
                        value.into()
                    }),
                );
            }
            Ok(json!({"values":values,"directory":friendly_path(base)}))
        }
        "delete_asset" => {
            let kind = string(args, "kind")?;
            if !["covers", "backgrounds"].contains(&kind) {
                return Err("资源类别无效".into());
            }
            let path = PathBuf::from(string(args, "path")?);
            if !path.exists() {
                return Ok(Value::Null);
            }
            let target = path.canonicalize().map_err(error)?;
            let directory = base.join(kind).canonicalize().map_err(error)?;
            if !target.starts_with(&directory) {
                return Err("只能删除当前资料库资源目录内的文件".into());
            }
            let references = query(
                conn,
                if kind == "covers" {
                    "SELECT cover_path AS path FROM works UNION ALL SELECT json_extract(payload,'$.work.cover_path') FROM work_trash UNION ALL SELECT json_extract(j.value,'$.before.cover_path') FROM work_changes c,json_each(c.payload) j WHERE c.undone_at IS NULL"
                } else {
                    "SELECT value AS path FROM settings WHERE key='background_image'"
                },
                &[],
            )
            .await?;
            if references.iter().any(|r| {
                reference_key(Path::new(&display_reference(
                    base,
                    r["path"].as_str().unwrap_or(""),
                ))) == reference_key(&target)
            }) {
                return Err("资源仍被资料库引用，文件已保留".into());
            }
            fs::remove_file(target).map_err(error)?;
            Ok(Value::Null)
        }
        "clear_cover_files" => {
            let directory = base.join("covers");
            if !directory.exists() {
                return Ok(json!(0));
            }
            let works = query(conn, organize::COVER_REFERENCES, &[]).await?;
            let referenced: std::collections::HashSet<_> = works
                .iter()
                .map(|w| {
                    reference_key(Path::new(&display_reference(
                        base,
                        w["cover_path"].as_str().unwrap_or(""),
                    )))
                })
                .collect();
            let mut removed = 0;
            for entry in fs::read_dir(directory).map_err(error)? {
                let entry = entry.map_err(error)?;
                let path = entry.path();
                if entry.file_type().map_err(error)?.is_file()
                    && !referenced.contains(&reference_key(&path))
                {
                    fs::remove_file(path).map_err(error)?;
                    removed += 1;
                }
            }
            Ok(json!(removed))
        }
        "set_settings" => {
            let values = args["values"].as_object().ok_or("设置格式无效")?;
            for (key, value) in values {
                if key == "data_dir" {
                    continue;
                }
                let value = value.as_str().ok_or("设置必须是文本")?;
                let value = if key == "background_image" {
                    portable_reference(base, value, "backgrounds")?
                } else {
                    value.into()
                };
                execute(conn,"INSERT INTO settings(key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",&[json!(key),json!(value)]).await?;
            }
            Ok(Value::Null)
        }
        "insert_work" => {
            let work = normalize_work(&args["input"], base)?;
            Ok(json!(insert_work(conn, &work).await?))
        }
        "update_work" => {
            let before = work_by_id(conn, integer(args, "id")?).await?;
            update_work(
                conn,
                integer(args, "id")?,
                &args["patch"],
                args["expectedRevision"].as_i64(),
                base,
            )
            .await?;
            organize::remember(conn, "编辑作品", &[before]).await?;
            Ok(Value::Null)
        }
        "import_work" => {
            let work = normalize_work(&args["input"], base)?;
            import_work(conn, &work, base).await
        }
        "import_records" => {
            let payload = &args["payload"];
            if payload["version"].as_i64().is_some_and(|v| v > 2) {
                return Err("JSON 来自较新版本，已拒绝导入以避免丢失未知字段".into());
            }
            let works = payload["works"].as_array().ok_or("文件缺少 works 数组")?;
            if works.len() > 100_000 {
                return Err("导入记录超过限制".into());
            }
            let normalized: Vec<Value> = works
                .iter()
                .enumerate()
                .map(|(i, w)| {
                    normalize_work(w, base).map_err(|e| format!("第 {} 条记录：{e}", i + 1))
                })
                .collect::<Result<_>>()?;
            let mut counts = json!({"inserted":0,"merged":0,"skipped":0});
            for work in normalized {
                let result = import_work(conn, &work, base).await?;
                let key = result["result"].as_str().ok_or("导入结果无效")?;
                counts[key] = json!(counts[key].as_i64().unwrap_or(0) + 1);
            }
            Ok(counts)
        }
        "delete_work" => {
            let id = integer(args, "id")?;
            let work = work_by_id(conn, id).await?;
            organize::trash(conn, &work, args).await?;
            execute(conn, "DELETE FROM works WHERE id=?", &[json!(id)]).await?;
            activity(
                conn,
                None,
                "delete",
                &format!("删除了《{}》", work["title"].as_str().unwrap_or("")),
            )
            .await?;
            Ok(Value::Null)
        }
        "clear_works" => {
            for table in [
                "active_timers",
                "play_sessions",
                "activity_log",
                "works",
                "work_trash",
                "work_changes",
            ] {
                execute(conn, &format!("DELETE FROM {table}"), &[]).await?;
            }
            Ok(Value::Null)
        }
        "increment_progress" => {
            let id = integer(args, "id")?;
            if progress::enabled(conn, id).await? {
                return progress::increment(conn, id).await;
            }
            let work = work_by_id(conn, id).await?;
            execute(conn,"UPDATE works SET current_count=CASE WHEN total_count IS NULL THEN COALESCE(current_count,0)+1 ELSE MIN(total_count,COALESCE(current_count,0)+1) END,revision=revision+1,updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id=?",&[json!(id)]).await?;
            activity(
                conn,
                Some(id),
                "progress",
                &format!("《{}》进度 +1", work["title"].as_str().unwrap_or("")),
            )
            .await?;
            organize::remember(conn, "更新进度", &[work]).await?;
            Ok(Value::Null)
        }
        "finish_session" => {
            finish_session(
                conn,
                integer(args, "workId")?,
                string(args, "startedAt")?,
                string(args, "endedAt")?,
                integer(args, "durationSeconds")?,
                string(args, "sessionKey")?,
            )
            .await?;
            Ok(Value::Null)
        }
        "timer_candidates" => {
            let id: String =
                sqlx::query_scalar("SELECT value FROM library_meta WHERE key='library_id'")
                    .fetch_one(&mut *conn)
                    .await
                    .map_err(error)?;
            Ok(
                json!({"libraryId":id,"generation":generation,"games":query(conn,"SELECT id,game_path FROM works WHERE category='galgame' AND COALESCE(game_path,'')!=''",&[]).await?}),
            )
        }
        "timer_tick" => {
            let id: String =
                sqlx::query_scalar("SELECT value FROM library_meta WHERE key='library_id'")
                    .fetch_one(&mut *conn)
                    .await
                    .map_err(error)?;
            if args["libraryId"] != id || args["generation"].as_u64() != Some(generation) {
                return Err("资料库已切换，本轮旧检测结果已丢弃".into());
            }
            timer_tick(conn, args, now_ms()).await
        }
        "export_records" => Ok(
            json!({"app":"acg-tracker","version":2,"exportedAt":iso(conn).await?,"works":query(conn,"SELECT * FROM works ORDER BY id",&[]).await?}),
        ),
        _ => Err(format!("未知数据库操作：{operation}")),
    }
}

#[cfg(test)]
mod tests;

#[cfg(test)]
mod installed_tests;
