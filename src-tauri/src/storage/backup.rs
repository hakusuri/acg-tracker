use super::*;
use sha2::{Digest, Sha256};
use std::{
    io::Read,
    sync::{
        atomic::{AtomicBool, Ordering},
        Mutex,
    },
};

#[derive(Clone, Copy, Default, PartialEq)]
pub(super) enum Mode {
    Database,
    #[default]
    Full,
}
impl Mode {
    pub(super) fn from_args(args: &Value) -> Result<Self> {
        match args.get("mode").and_then(Value::as_str) {
            Some("database") => Ok(Self::Database),
            Some("full") => Ok(Self::Full),
            None if args.get("mode").is_none() || args["mode"].is_null() => Ok(Self::Full),
            _ => Err("备份范围无效，请选择仅数据库或数据库与封面".into()),
        }
    }
    fn name(self) -> &'static str {
        match self {
            Self::Database => "database",
            Self::Full => "full",
        }
    }
}

#[derive(Default)]
pub(super) struct Runtime {
    value: Mutex<Value>,
    cancelled: AtomicBool,
}
impl Runtime {
    pub(super) fn status(&self) -> Value {
        self.value.lock().unwrap().clone()
    }
    fn set(&self, value: Value) {
        *self.value.lock().unwrap() = value;
    }
    pub(super) fn cancel(&self) {
        self.cancelled.store(true, Ordering::Relaxed);
    }
    fn check(&self) -> Result<()> {
        if self.cancelled.load(Ordering::Relaxed) {
            Err("备份已取消".into())
        } else {
            Ok(())
        }
    }
    fn progress(&self, phase: &str, done: u64, total: u64) {
        let mut status = self.value.lock().unwrap();
        status["phase"] = json!(phase);
        status["done"] = json!(done);
        status["total"] = json!(total);
    }
}

fn digest(path: &Path) -> Result<String> {
    let mut file = File::open(path).map_err(error)?;
    let mut hash = Sha256::new();
    let mut buffer = [0; 64 * 1024];
    loop {
        let n = file.read(&mut buffer).map_err(error)?;
        if n == 0 {
            break;
        }
        hash.update(&buffer[..n]);
    }
    Ok(format!("{:x}", hash.finalize()))
}
fn inventory(base: &Path, path: &Path, files: &mut Vec<PathBuf>) -> Result<()> {
    if !path.exists() {
        return Ok(());
    }
    let meta = fs::symlink_metadata(path).map_err(error)?;
    if meta.file_type().is_symlink() {
        return Err("备份资源中存在符号链接，已停止".into());
    }
    if meta.is_file() {
        files.push(path.strip_prefix(base).map_err(error)?.to_path_buf());
    } else if meta.is_dir() {
        for entry in fs::read_dir(path).map_err(error)? {
            inventory(base, &entry.map_err(error)?.path(), files)?;
        }
    }
    Ok(())
}
async fn summary(path: &Path) -> Result<Value> {
    let mut conn =
        SqliteConnection::connect_with(&SqliteConnectOptions::new().filename(path).read_only(true))
            .await
            .map_err(error)?;
    let mut counts = Map::new();
    for table in ["works", "activity_log", "play_sessions", "settings"] {
        let exists: i64 =
            sqlx::query_scalar("SELECT count(*) FROM sqlite_master WHERE type='table' AND name=?")
                .bind(table)
                .fetch_one(&mut conn)
                .await
                .map_err(error)?;
        let count: i64 = if exists > 0 {
            sqlx::query_scalar(&format!("SELECT count(*) FROM {table}"))
                .fetch_one(&mut conn)
                .await
                .map_err(error)?
        } else {
            0
        };
        counts.insert(table.into(), json!(count));
    }
    conn.close().await.map_err(error)?;
    Ok(json!(counts))
}

pub(super) struct Prepared {
    base: PathBuf,
    stage: PathBuf,
    target: PathBuf,
    files: Vec<PathBuf>,
    manifest: Value,
}
pub(super) async fn prepare(base: &Path, prefix: &str, mode: Mode) -> Result<Prepared> {
    // Safety snapshots must remain complete regardless of the user's regular backup preference.
    let mode = if prefix == "acg_" { mode } else { Mode::Full };
    let directory = base.join("backups");
    fs::create_dir_all(&directory).map_err(error)?;
    let name = format!("{prefix}{}", stamp());
    let stage = directory.join(format!(".acg-stage-{name}"));
    fs::create_dir(&stage).map_err(error)?;
    let result = async {
        snapshot_database(&base.join("acg.db"), &stage.join("acg.db")).await?;
        let mut files = Vec::new();
        if mode == Mode::Full {
            for kind in ["covers", "backgrounds"] { inventory(base, &base.join(kind), &mut files)?; }
        }
        files.sort();
        let mut snapshot = connect(&stage.join("acg.db"), false, true).await?;
        let schema: i64 = sqlx::query_scalar("PRAGMA user_version").fetch_one(&mut snapshot).await.map_err(error)?;
        snapshot.close().await.map_err(error)?;
        let manifest = json!({"app":"acg-tracker", "formatVersion":3, "mode":mode.name(), "appVersion":env!("CARGO_PKG_VERSION"), "schemaVersion":schema, "createdAt":now_ms(), "kind": if prefix == "acg_" {"regular"} else {"safety"}, "counts":summary(&stage.join("acg.db")).await?, "files":{}});
        Ok(Prepared {base:base.into(),stage:stage.clone(),target:directory.join(format!("{name}.db")),files,manifest})
    }.await;
    if result.is_err() {
        cleanup_staging(&directory, &stage);
    }
    result
}
pub(super) fn publish(mut prepared: Prepared, runtime: &Runtime) -> Result<PathBuf> {
    let directory = prepared.target.parent().ok_or("备份目录无效")?;
    let mut published_assets = false;
    let result = (|| {
        let total = prepared.files.iter().try_fold(0u64, |sum, p| {
            fs::metadata(prepared.base.join(p))
                .map(|m| sum + m.len())
                .map_err(error)
        })?;
        let mut done = 0;
        for relative in &prepared.files {
            runtime.check()?;
            let source = prepared.base.join(relative);
            let destination = prepared.stage.join(relative);
            copy_file(&source, &destination)?;
            let size = fs::metadata(&destination).map_err(error)?.len();
            prepared.manifest["files"][relative.to_string_lossy().replace('\\', "/")] =
                json!({"size":size,"sha256":digest(&destination)?});
            done += size;
            runtime.progress("resources", done, total);
        }
        runtime.check()?;
        let db = prepared.stage.join("acg.db");
        prepared.manifest["files"]["acg.db"] =
            json!({"size":fs::metadata(&db).map_err(error)?.len(),"sha256":digest(&db)?});
        let manifest = prepared.stage.join("manifest.json");
        fs::write(
            &manifest,
            serde_json::to_vec_pretty(&prepared.manifest).map_err(error)?,
        )
        .map_err(error)?;
        OpenOptions::new()
            .write(true)
            .open(&manifest)
            .map_err(error)?
            .sync_all()
            .map_err(error)?;
        runtime.check()?;
        runtime.progress("finishing", done, total);
        let pending = directory.join(format!(
            ".{}.pending",
            prepared
                .target
                .file_name()
                .unwrap_or_default()
                .to_string_lossy()
        ));
        copy_file(&db, &pending)?;
        // Publish the database last. Incomplete jobs never appear as usable backups.
        fs::rename(&prepared.stage, prepared.target.with_extension("assets")).map_err(error)?;
        published_assets = true;
        replace_file(&pending, &prepared.target)?;
        Ok(prepared.target.clone())
    })();
    if result.is_err() && !published_assets {
        cleanup_staging(directory, &prepared.stage);
    }
    result
}
fn manifest(path: &Path) -> Result<Option<Value>> {
    let assets = path.with_extension("assets");
    if assets.exists()
        && fs::symlink_metadata(&assets)
            .map_err(error)?
            .file_type()
            .is_symlink()
    {
        return Err("备份资源目录不能是符号链接".into());
    }
    let p = assets.join("manifest.json");
    if !p.exists() {
        return Ok(None);
    }
    serde_json::from_slice(&fs::read(p).map_err(error)?)
        .map(Some)
        .map_err(error)
}
pub(super) fn mode(path: &Path) -> Result<Value> {
    Ok(manifest(path)?
        .map(|m| manifest_mode(&m))
        .unwrap_or(Value::Null))
}
fn manifest_mode(m: &Value) -> Value {
    // All v3 backups made before the selector existed included managed artwork.
    m.get("mode").cloned().unwrap_or_else(|| {
        if m["formatVersion"] == 3 {
            json!("full")
        } else {
            Value::Null
        }
    })
}
pub(super) fn verify(path: &Path) -> Result<bool> {
    let Some(m) = manifest(path)? else {
        return Ok(false);
    };
    let version = m["formatVersion"].as_u64().ok_or("备份格式无效")?;
    if version < 3 {
        return Ok(false);
    }
    if version != 3 {
        return Err("此备份格式较新，请使用新版应用恢复".into());
    }
    let files = m["files"].as_object().ok_or("备份缺少文件校验信息")?;
    let mode = manifest_mode(&m);
    if mode != "database" && mode != "full" {
        return Err("备份范围无效".into());
    }
    if mode == "database" && files.keys().any(|key| key != "acg.db") {
        return Err("仅数据库备份中存在不一致的资源清单".into());
    }
    if !files.contains_key("acg.db") {
        return Err("备份缺少数据库校验信息".into());
    }
    for (relative, expected) in files {
        let safe = safe_relative(relative).ok_or("备份包含不安全的资源路径")?;
        if relative != "acg.db" && !safe.starts_with("covers") && !safe.starts_with("backgrounds") {
            return Err("备份资源类别无效".into());
        }
        let root = path
            .with_extension("assets")
            .canonicalize()
            .map_err(error)?;
        let file = root.join(&safe).canonicalize().map_err(error)?;
        if !file.starts_with(&root)
            || fs::metadata(&file).map_err(error)?.len()
                != expected["size"].as_u64().ok_or("备份文件大小无效")?
            || digest(&file)? != expected["sha256"].as_str().ok_or("备份校验值无效")?
        {
            return Err(format!("备份文件校验失败：{relative}，当前资料库未改动"));
        }
        if relative == "acg.db" && digest(path)? != expected["sha256"].as_str().unwrap_or("") {
            return Err("备份数据库校验失败，当前资料库未改动".into());
        }
    }
    Ok(true)
}
pub(super) fn selected(base: &Path, raw: &str) -> Result<PathBuf> {
    let directory = base.join("backups").canonicalize().map_err(error)?;
    let input = PathBuf::from(raw);
    if fs::symlink_metadata(&input)
        .map_err(error)?
        .file_type()
        .is_symlink()
    {
        return Err("备份不能是符号链接".into());
    }
    let path = input.canonicalize().map_err(error)?;
    if path.parent() != Some(directory.as_path())
        || path.extension().and_then(|s| s.to_str()) != Some("db")
    {
        return Err("请选择当前资料库备份目录中的数据库备份".into());
    }
    Ok(path)
}
pub(super) fn list(base: &Path) -> Result<Value> {
    let directory = base.join("backups");
    if !directory.exists() {
        return Ok(json!([]));
    }
    let mut entries = Vec::new();
    for entry in fs::read_dir(&directory).map_err(error)? {
        let path = entry.map_err(error)?.path();
        let name = path
            .file_name()
            .unwrap_or_default()
            .to_string_lossy()
            .to_string();
        if path.extension().and_then(|s| s.to_str()) != Some("db")
            || !(name.starts_with("acg_") || name.starts_with("safety-"))
        {
            continue;
        }
        let path = selected(base, &friendly_path(&path))?;
        let info = fs::metadata(&path).map_err(error)?;
        let m = manifest(&path).unwrap_or(None).unwrap_or(Value::Null);
        let mut files = Vec::new();
        inventory(
            &path.with_extension("assets"),
            &path.with_extension("assets"),
            &mut files,
        )?;
        let total = files.into_iter().try_fold(info.len(), |sum, p| {
            fs::metadata(path.with_extension("assets").join(p))
                .map(|m| sum + m.len())
                .map_err(error)
        })?;
        entries.push(json!({"name":name,"path":friendly_path(&path),"size":info.len(),"totalSize":total,"modified":info.modified().map_err(error)?.duration_since(UNIX_EPOCH).unwrap_or_default().as_secs().to_string(),"kind":if name.starts_with("safety-") {"safety"} else {"regular"},"mode":manifest_mode(&m),"appVersion":m["appVersion"],"schemaVersion":m["schemaVersion"],"counts":m["counts"],"checksummed":m["formatVersion"] == 3}));
    }
    entries.sort_by_key(|e| {
        std::cmp::Reverse(
            e["modified"]
                .as_str()
                .unwrap_or("0")
                .parse::<u64>()
                .unwrap_or(0),
        )
    });
    Ok(json!(entries))
}
pub(super) fn remove(path: &Path) -> Result<()> {
    let base = path.parent().and_then(Path::parent).ok_or("备份路径无效")?;
    let path = selected(base, &friendly_path(path))?;
    let assets = path.with_extension("assets");
    if assets.exists() {
        let parent = path.parent().ok_or("备份目录无效")?;
        let canonical = assets.canonicalize().map_err(error)?;
        if fs::symlink_metadata(&assets)
            .map_err(error)?
            .file_type()
            .is_symlink()
            || canonical.parent() != Some(parent)
        {
            return Err("备份资源目录越界，未删除".into());
        }
        // Check the whole tree before deleting anything.
        inventory(&assets, &assets, &mut Vec::new())?;
    }
    fs::remove_file(&path).map_err(error)?;
    if assets.exists() {
        fs::remove_dir_all(assets).map_err(error)?;
    }
    Ok(())
}
pub(super) fn prune(base: &Path, keep: usize) -> Result<()> {
    let entries = list(base)?;
    let mut regular: Vec<_> = entries
        .as_array()
        .ok_or("备份列表无效")?
        .iter()
        .filter(|e| e["kind"] == "regular")
        .collect();
    regular.sort_by_key(|e| std::cmp::Reverse(e["name"].as_str().unwrap_or("")));
    for entry in regular.into_iter().skip(keep.clamp(1, 20)) {
        remove(Path::new(entry["path"].as_str().ok_or("备份路径无效")?))?;
    }
    Ok(())
}
pub(super) async fn preview(base: &Path, path: &Path) -> Result<Value> {
    let checked = verify(path)?;
    validate_database(path).await?;
    let mode = mode(path)?;
    let resources = if mode == "database" {
        "此备份仅含数据库，不含封面和背景文件；恢复后会沿用当前目录中仍存在的图片，无法找回已删除的图片。"
    } else if mode == "full" {
        "包含备份时的本地封面和背景，恢复时保留当前图片文件。"
    } else {
        "旧格式备份的图片范围未知，可能不含封面和背景。"
    };
    let warning = format!(
        "{} {resources} 恢复前会保留当前资料库完整安全快照。",
        if checked {
            "文件校验通过。"
        } else {
            "旧格式无文件校验值，已检查数据库结构。"
        }
    );
    Ok(
        json!({"current":summary(&base.join("acg.db")).await?,"backup":summary(path).await?,"mode":mode,"verified":checked,"warning":warning}),
    )
}

pub(super) async fn start(app: tauri::AppHandle, args: Value) -> Result<Value> {
    let mode = Mode::from_args(&args)?;
    let state = app.state::<Storage>();
    let mut inner = state.inner.lock().await;
    ensure_open(&app, &mut inner).await?;
    let base = inner.directory.clone();
    let generation = inner.generation;
    drop(inner);
    {
        let mut status = state.backup.value.lock().unwrap();
        if status["running"] == true {
            return Ok(status.clone());
        }
        state.backup.cancelled.store(false, Ordering::Relaxed);
        *status = json!({"id":stamp(),"running":true,"phase":"queued","mode":mode.name(),"directory":friendly_path(&base),"done":0,"total":0});
    }
    let initial = state.backup.status();
    tauri::async_runtime::spawn(async move {
        let state = app.state::<Storage>();
        let _maintenance = state.maintenance.lock().await;
        let result: Result<Value> = async {
            state.backup.check()?;
            let inner = state.inner.lock().await;
            if inner.generation != generation || inner.directory != base { return Err("资料库已切换，已取消旧资料库的备份".into()); }
            state.backup.progress("database", 0, 0);
            let prepared = prepare(&base, "acg_", mode).await?;
            // A consistent SQLite snapshot is complete. Resource files are protected by maintenance.
            drop(inner);
            let handle = app.clone();
            let path = tauri::async_runtime::spawn_blocking(move || publish(prepared, &handle.state::<Storage>().backup)).await.map_err(error)??;
            let inner = state.inner.lock().await;
            let pool = inner.pool.as_ref().ok_or("资料库未打开")?;
            sqlx::query("INSERT INTO settings(key,value) VALUES('last_backup_at',strftime('%Y-%m-%dT%H:%M:%fZ','now')) ON CONFLICT(key) DO UPDATE SET value=excluded.value").execute(pool).await.map_err(error)?;
            let keep = args["keep"].as_u64().unwrap_or(3).clamp(1,20) as usize;
            let warning = prune(&base, keep).err();
            Ok(json!({"path":friendly_path(&path),"warning":warning}))
        }.await;
        let mut status = state.backup.status();
        status["running"] = json!(false);
        match result {
            Ok(result) => {
                status["phase"] = json!("completed");
                status["path"] = result["path"].clone();
                status["warning"] = result["warning"].clone();
            }
            Err(e) => {
                status["phase"] = json!(if e == "备份已取消" {
                    "cancelled"
                } else {
                    "failed"
                });
                status["error"] = json!(e);
            }
        }
        state.backup.set(status);
    });
    Ok(initial)
}
