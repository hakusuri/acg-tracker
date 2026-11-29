use super::*;
use std::collections::HashMap;

pub(super) async fn scan(app: &tauri::AppHandle, state: &Storage) -> Result<Value> {
    let (rows, base, library_id, generation, integrity, orphans, graph_issues) = {
        let mut inner = state.inner.lock().await;
        ensure_open(app, &mut inner).await?;
        // A dedicated read-only connection makes this boundary explicit.
        let mut conn = connect(&inner.directory.join("acg.db"), false, true).await?;
        execute(&mut conn, "PRAGMA query_only=ON", &[]).await?;
        let mut tx = conn.begin().await.map_err(error)?;
        let integrity = query(&mut tx, "PRAGMA quick_check", &[]).await?;
        let library_id: String =
            sqlx::query_scalar("SELECT value FROM library_meta WHERE key='library_id'")
                .fetch_one(&mut *tx)
                .await
                .map_err(error)?;
        let rows=query(&mut tx,"SELECT id,revision,title,category,status,year,season,total_count,current_count,count_unit,rating,my_rating,start_date,end_date,cover_path,cover_url,bangumi_id,vndb_id,mal_id,anilist_id,playtime_minutes FROM works ORDER BY id",&[]).await?;
        let orphans=query(&mut tx,"SELECT 'play_sessions' AS source,COUNT(*) AS value FROM play_sessions p LEFT JOIN works w ON w.id=p.work_id WHERE w.id IS NULL UNION ALL SELECT 'activity_log',COUNT(*) FROM activity_log a LEFT JOIN works w ON w.id=a.work_id WHERE a.work_id IS NOT NULL AND w.id IS NULL",&[]).await?;
        let graph_issues = health_graph::scan(&mut tx).await?;
        tx.rollback().await.map_err(error)?;
        conn.close().await.map_err(error)?;
        (
            rows,
            inner.directory.clone(),
            library_id,
            inner.generation,
            integrity,
            orphans,
            graph_issues,
        )
    };
    let checked_generation = generation;
    let mut report = tauri::async_runtime::spawn_blocking(move || {
        analyze(rows, &base, &library_id, generation, integrity, orphans)
    })
    .await
    .map_err(error)?;
    health_graph::merge(&mut report, graph_issues);
    let inner = state.inner.lock().await;
    if inner.generation != checked_generation || inner.pool.is_none() {
        return Err("资料库已切换，请重新体检".into());
    }
    Ok(report)
}

pub(super) fn analyze(
    rows: Vec<Value>,
    base: &Path,
    library_id: &str,
    generation: u64,
    integrity: Vec<Value>,
    orphans: Vec<Value>,
) -> Value {
    let mut issues = Vec::new();
    let mut counts: HashMap<String, usize> = HashMap::new();
    let mut total = 0;
    let mut push = |code: &str,
                    severity: &str,
                    message: &str,
                    work: Option<&Value>,
                    field: &str,
                    related: Vec<i64>| {
        total += 1;
        *counts.entry(code.into()).or_default() += 1;
        if issues.len() < 10_000 {
            issues.push(json!({"code":code,"severity":severity,"message":message,"workId":work.and_then(|w|w["id"].as_i64()),"title":work.and_then(|w|w["title"].as_str()).unwrap_or("历史记录"),"field":field,"relatedWorkIds":related}));
        }
    };
    let mut sources: HashMap<String, Vec<&Value>> = HashMap::new();
    let mut file_checks = HashMap::new();
    let canonical_base = base.canonicalize().unwrap_or_else(|_| base.to_path_buf());
    for work in &rows {
        let category = work["category"].as_str().unwrap_or("");
        if work["title"].as_str().is_none_or(|v| v.trim().is_empty()) {
            push(
                "title",
                "error",
                "作品标题为空或格式异常",
                Some(work),
                "title",
                vec![],
            );
        }
        if !["anime", "manga", "light_novel", "galgame"].contains(&category) {
            push(
                "category",
                "error",
                "作品类别不受支持",
                Some(work),
                "category",
                vec![],
            );
        }
        if !["planned", "watching", "completed", "on_hold", "dropped"]
            .contains(&work["status"].as_str().unwrap_or(""))
        {
            push(
                "status",
                "error",
                "作品状态不受支持",
                Some(work),
                "status",
                vec![],
            );
        }
        if !work["year"].is_null()
            && work["year"]
                .as_i64()
                .is_none_or(|n| !(1..=9999).contains(&n))
        {
            push(
                "year",
                "warning",
                "年份不在有效范围内",
                Some(work),
                "year",
                vec![],
            );
        }
        if !work["season"].is_null()
            && (category != "anime"
                || !["winter", "spring", "summer", "autumn"]
                    .contains(&work["season"].as_str().unwrap_or("")))
        {
            push(
                "season",
                "warning",
                "季度使用旧格式或与类别不匹配",
                Some(work),
                "season",
                vec![],
            );
        }
        for field in ["total_count", "current_count"] {
            if !work[field].is_null() && work[field].as_i64().is_none_or(|n| n < 0) {
                push(
                    "progress",
                    "error",
                    "进度必须是非负整数",
                    Some(work),
                    field,
                    vec![],
                );
            }
        }
        if let (Some(current), Some(total)) =
            (work["current_count"].as_i64(), work["total_count"].as_i64())
        {
            if current > total {
                push(
                    "progress_exceeds_total",
                    "warning",
                    "当前进度大于总量，请核对实际总量",
                    Some(work),
                    "total_count",
                    vec![],
                );
            }
        }
        if !work["count_unit"].is_null()
            && (!["episode", "volume", "chapter", "route"]
                .contains(&work["count_unit"].as_str().unwrap_or(""))
                || category == "anime" && work["count_unit"] != "episode"
                || category == "galgame" && work["count_unit"] != "route"
                || ["manga", "light_novel"].contains(&category)
                    && !["volume", "chapter"].contains(&work["count_unit"].as_str().unwrap_or("")))
        {
            push(
                "count_unit",
                "error",
                "进度单位不受支持",
                Some(work),
                "count_unit",
                vec![],
            );
        }
        for field in ["rating", "my_rating"] {
            if !work[field].is_null()
                && work[field]
                    .as_f64()
                    .is_none_or(|n| !(0.0..=10.0).contains(&n))
            {
                push(
                    "rating",
                    "error",
                    "评分必须位于 0–10 分之间",
                    Some(work),
                    field,
                    vec![],
                );
            }
        }
        for field in ["start_date", "end_date"] {
            if !work[field].is_null() && work[field].as_str().is_none_or(|v| !valid_date(v)) {
                push(
                    "date",
                    "warning",
                    "日期不是有效的 YYYY-MM-DD 日期",
                    Some(work),
                    field,
                    vec![],
                );
            }
        }
        if let (Some(start), Some(end)) = (work["start_date"].as_str(), work["end_date"].as_str()) {
            if valid_date(start) && valid_date(end) && end < start {
                push(
                    "date_order",
                    "warning",
                    "结束日期早于开始日期",
                    Some(work),
                    "end_date",
                    vec![],
                );
            }
        }
        if !work["playtime_minutes"].is_null()
            && work["playtime_minutes"].as_f64().is_none_or(|v| v < 0.0)
        {
            push(
                "playtime",
                "error",
                "游玩时长无效",
                Some(work),
                "playtime_minutes",
                vec![],
            );
        }
        let raw = work["cover_path"].as_str().unwrap_or("");
        if !raw.is_empty() && !raw.starts_with("http://") && !raw.starts_with("https://") {
            let path = PathBuf::from(display_reference(base, raw));
            let exists = *file_checks
                .entry(path.clone())
                .or_insert_with(|| path.is_file());
            if !exists {
                push(
                    "missing_cover",
                    "warning",
                    "本地封面文件缺失；记录和在线地址均保留",
                    Some(work),
                    "cover_path",
                    vec![],
                );
            } else if !path
                .canonicalize()
                .is_ok_and(|actual| actual.starts_with(&canonical_base))
            {
                push(
                    "external_cover",
                    "warning",
                    "封面位于资料库外，迁移前需核对",
                    Some(work),
                    "cover_path",
                    vec![],
                );
            }
        }
        for field in ["bangumi_id", "mal_id", "anilist_id", "vndb_id"] {
            let value = &work[field];
            if value.is_null() || value.as_str() == Some("") {
                continue;
            }
            let valid = if field == "vndb_id" {
                value.as_str().is_some_and(|v| {
                    v.starts_with('v') && v[1..].parse::<u64>().is_ok_and(|n| n > 0)
                })
            } else {
                value.as_i64().is_some_and(|n| n > 0)
            };
            if !valid {
                push(
                    "source_id",
                    "error",
                    "作品来源 ID 格式无效",
                    Some(work),
                    field,
                    vec![],
                );
            }
            let scope = if field == "mal_id" && category == "anime" {
                "anime"
            } else {
                "other"
            };
            sources
                .entry(format!("{field}:{scope}:{value}"))
                .or_default()
                .push(work);
        }
    }
    for (source_key, group) in sources.iter().filter(|(_, g)| g.len() > 1) {
        let ids = group
            .iter()
            .filter_map(|w| w["id"].as_i64())
            .collect::<Vec<_>>();
        let sample = group[0];
        let field = source_key.split(':').next().unwrap_or("");
        push(
            "duplicate_source",
            "warning",
            "多个作品共享同源 ID；请逐项核对，不会自动合并或删除",
            Some(sample),
            field,
            ids,
        );
    }
    for row in orphans {
        if row["value"].as_i64().unwrap_or(0) > 0 {
            push(
                "orphan_history",
                "warning",
                "存在作品已缺失的历史记录，原记录保留",
                None,
                row["source"].as_str().unwrap_or(""),
                vec![],
            );
        }
    }
    let healthy = integrity.iter().all(|row| {
        row.as_object()
            .is_some_and(|o| o.values().all(|v| v == "ok"))
    });
    if !healthy {
        push(
            "integrity",
            "error",
            "数据库完整性检查发现异常，请先保留完整备份",
            None,
            "database",
            vec![],
        );
    }
    json!({"libraryId":library_id,"generation":generation,"checkedAt":now_ms(),"works":rows.len(),"integrityOk":healthy,"issueCount":total,"issueCounts":counts,"truncated":total>issues.len(),"issues":issues,"readOnly":true})
}

pub(super) const REPAIR_FIELDS: &[&str] = &[
    "title",
    "category",
    "status",
    "year",
    "season",
    "count_unit",
    "current_count",
    "total_count",
    "rating",
    "my_rating",
    "start_date",
    "end_date",
    "playtime_minutes",
    "cover_path",
    "cover_url",
    "bangumi_id",
    "vndb_id",
    "mal_id",
    "anilist_id",
];

pub(super) async fn preview(
    conn: &mut SqliteConnection,
    args: &Value,
    base: &Path,
    library_id: &str,
    generation: u64,
) -> Result<Value> {
    use sha2::{Digest, Sha256};
    if args["expectedLibraryId"].as_str() != Some(library_id)
        || args["expectedGeneration"].as_u64() != Some(generation)
        || args["expectedRevision"].as_i64().is_none()
    {
        return Err("修复需要当前资料库和作品版本，请重新打开预览".into());
    }
    let id = integer(args, "id")?;
    let patch = args["patch"].as_object().ok_or("修复内容必须是对象")?;
    if patch
        .keys()
        .any(|key| !REPAIR_FIELDS.contains(&key.as_str()))
    {
        return Err("修复包含不支持的字段".into());
    }
    if let Some(raw) = patch
        .get("cover_path")
        .and_then(Value::as_str)
        .filter(|v| !v.is_empty() && !v.starts_with("https://") && !v.starts_with("http://"))
    {
        let path = PathBuf::from(display_reference(base, raw));
        if !path.is_file()
            || !path
                .canonicalize()
                .map_err(error)?
                .starts_with(base.canonicalize().map_err(error)?)
        {
            return Err("封面需指向当前资料库内已有文件；新图片请在作品详情的编辑器中选择".into());
        }
    }
    let (old, normalized, fields) = prepare_work_update(
        conn,
        id,
        &args["patch"],
        args["expectedRevision"].as_i64(),
        base,
        false,
    )
    .await?;
    let mut changes = Vec::new();
    let mut selected = Map::new();
    for field in fields {
        if old[field] != normalized[field] {
            changes.push(json!({"field":field,"before":old[field],"after":normalized[field]}));
            selected.insert(field.into(), normalized[field].clone());
        }
    }
    if changes.is_empty() {
        return Err("没有需要修改的字段".into());
    }
    let token = format!(
        "{:x}",
        Sha256::digest(
            serde_json::to_vec(&json!([
                library_id,
                generation,
                id,
                old["revision"],
                selected
            ]))
            .map_err(error)?
        )
    );
    Ok(
        json!({"id":id,"title":old["title"],"patch":selected,"changes":changes,"token":token,"revision":old["revision"]}),
    )
}
