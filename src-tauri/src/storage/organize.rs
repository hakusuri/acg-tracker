//! Library-owned organization data. Every mutation uses the caller's transaction.
use super::*;

fn quoted(name: &str) -> String {
    format!("\"{}\"", name.replace('"', "\"\""))
}

pub(super) async fn remember(
    conn: &mut SqliteConnection,
    label: &str,
    before: &[Value],
) -> Result<()> {
    let mut changes = Vec::new();
    for old in before {
        let after = work_by_id(conn, old["id"].as_i64().ok_or("作品 ID 无效")?).await?;
        let mut fields: Vec<&str> = WORK_FIELDS
            .iter()
            .copied()
            .filter(|k| !["created_at", "updated_at"].contains(k) && old[*k] != after[*k])
            .collect();
        if old["playtime_seconds"] != after["playtime_seconds"] {
            fields.push("playtime_seconds");
        }
        if !fields.is_empty() {
            // Store only changed values: progress clicks must not duplicate long notes/covers.
            let mut prior = Map::new();
            let mut next = Map::new();
            prior.insert("id".into(), old["id"].clone());
            for field in &fields {
                prior.insert((*field).into(), old[*field].clone());
                next.insert((*field).into(), after[*field].clone());
            }
            changes
                .push(json!({"before":prior,"after":next,"fields":fields,"title":after["title"]}));
        }
    }
    if !changes.is_empty() {
        let time = iso(conn).await?;
        execute(
            conn,
            "INSERT INTO work_changes(label,payload,created_at) VALUES (?,?,?)",
            &[
                json!(label),
                json!(serde_json::to_string(&changes).map_err(error)?),
                json!(time),
            ],
        )
        .await?;
    }
    Ok(())
}

pub(super) async fn trash(conn: &mut SqliteConnection, work: &Value, args: &Value) -> Result<()> {
    if args["expectedRevision"]
        .as_i64()
        .is_some_and(|r| work["revision"] != r)
    {
        return Err("作品已有更新，请刷新后再删除".into());
    }
    let id = work["id"].clone();
    if !query(
        conn,
        "SELECT work_id FROM active_timers WHERE work_id=?",
        std::slice::from_ref(&id),
    )
    .await?
    .is_empty()
    {
        return Err("游戏正在计时，请关闭游戏并等待计时结算后再删除".into());
    }
    let sessions = query(
        conn,
        "SELECT * FROM play_sessions WHERE work_id=?",
        std::slice::from_ref(&id),
    )
    .await?;
    let activities = query(
        conn,
        "SELECT id FROM activity_log WHERE work_id=?",
        std::slice::from_ref(&id),
    )
    .await?;
    let extras = series::snapshot(conn, id.as_i64().ok_or("作品 ID 无效")?).await?;
    for member in extras["members"].as_array().into_iter().flatten() {
        series::touch(conn, integer(member, "series_id")?).await?;
    }
    let payload = json!({"work":work,"sessions":sessions,"activities":activities,"extras":extras});
    let time = iso(conn).await?;
    execute(
        conn,
        "INSERT INTO work_trash(work_id,title,payload,deleted_at) VALUES (?,?,?,?)",
        &[
            id,
            work["title"].clone(),
            json!(payload.to_string()),
            json!(time),
        ],
    )
    .await?;
    Ok(())
}

pub(super) async fn restore_row(
    conn: &mut SqliteConnection,
    table: &str,
    row: &Value,
) -> Result<()> {
    // Column names come from this database, never from UI input. Keep legacy columns too.
    let columns = query(conn, &format!("PRAGMA table_info({})", quoted(table)), &[]).await?;
    let keys: Vec<&str> = columns
        .iter()
        .filter_map(|c| c["name"].as_str())
        .filter(|k| row.get(*k).is_some())
        .collect();
    let values: Vec<Value> = keys.iter().map(|k| row[*k].clone()).collect();
    execute(
        conn,
        &format!(
            "INSERT INTO {} ({}) VALUES ({})",
            quoted(table),
            keys.iter().map(|k| quoted(k)).collect::<Vec<_>>().join(","),
            vec!["?"; keys.len()].join(",")
        ),
        &values,
    )
    .await?;
    Ok(())
}

pub(super) const COVER_REFERENCES: &str = "SELECT cover_path FROM works UNION ALL SELECT json_extract(payload,'$.work.cover_path') FROM work_trash UNION ALL SELECT json_extract(j.value,'$.before.cover_path') FROM work_changes c,json_each(c.payload) j WHERE c.undone_at IS NULL";

async fn restore(conn: &mut SqliteConnection, args: &Value, base: &Path) -> Result<Value> {
    let trash_id = integer(args, "id")?;
    let row = query(
        conn,
        "SELECT payload FROM work_trash WHERE id=? AND restored_at IS NULL",
        &[json!(trash_id)],
    )
    .await?
    .into_iter()
    .next()
    .ok_or("回收站记录不存在或已恢复")?;
    let payload: Value =
        serde_json::from_str(row["payload"].as_str().ok_or("回收站记录损坏")?).map_err(error)?;
    let work = &payload["work"];
    let id = work["id"].clone();
    if !query(
        conn,
        "SELECT id FROM works WHERE id=?",
        std::slice::from_ref(&id),
    )
    .await?
    .is_empty()
        || find_match(conn, work, None).await?.is_some()
    {
        return Err("资料库已有相同 ID 或来源的作品，已停止恢复以避免覆盖；请先核对重复项".into());
    }
    // Original rows bypass normalization so legacy timestamps and unknown columns survive.
    // Validation triggers still enforce consistency; failure rolls back the whole restoration.
    let mut restored = work.clone();
    restored["revision"] = json!(work["revision"].as_i64().unwrap_or(0) + 1);
    restore_row(conn, "works", &restored).await?;
    for session in payload["sessions"].as_array().ok_or("游玩记录损坏")? {
        restore_row(conn, "play_sessions", session).await?;
    }
    for a in payload["activities"].as_array().ok_or("动态记录损坏")? {
        execute(
            conn,
            "UPDATE activity_log SET work_id=? WHERE id=? AND work_id IS NULL",
            &[id.clone(), a["id"].clone()],
        )
        .await?;
    }
    series::restore_progress(conn, &payload).await?;
    let pending = json!({"relations":payload["extras"]["relations"].as_array().cloned().unwrap_or_default(),"members":payload["extras"]["members"].as_array().cloned().unwrap_or_default()});
    execute(conn,"UPDATE work_trash SET payload=?,restored_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id=?",&[json!(pending.to_string()),json!(trash_id)]).await?;
    let pending_count = series::reconcile(conn).await?;
    activity(
        conn,
        id.as_i64(),
        "restore",
        &format!("从回收站恢复了《{}》", work["title"].as_str().unwrap_or("")),
    )
    .await?;
    let _ = base;
    Ok(json!({"id":id,"pending":pending_count}))
}

async fn undo(conn: &mut SqliteConnection, args: &Value) -> Result<Value> {
    let id = integer(args, "id")?;
    let row = query(
        conn,
        "SELECT payload,label FROM work_changes WHERE id=? AND undone_at IS NULL",
        &[json!(id)],
    )
    .await?
    .into_iter()
    .next()
    .ok_or("操作不存在或已经撤销")?;
    let changes: Vec<Value> =
        serde_json::from_str(row["payload"].as_str().ok_or("撤销记录损坏")?).map_err(error)?;
    for change in &changes {
        let old = &change["before"];
        let work_id = old["id"].as_i64().ok_or("作品 ID 无效")?;
        let current = work_by_id(conn, work_id).await?;
        let fields = change["fields"].as_array().ok_or("撤销字段无效")?;
        let mut restored = current.clone();
        for field in fields {
            if let Some(k) = field.as_str() {
                restored[k] = old[k].clone();
            }
        }
        if fields.iter().any(|f| {
            ["category", "bangumi_id", "vndb_id", "mal_id", "anilist_id"]
                .iter()
                .any(|k| f == k)
        }) && find_match(conn, &restored, Some(work_id)).await?.is_some()
        {
            return Err("撤销后的来源 ID 与其他作品冲突，原记录未改变".into());
        }
        let mut values = Vec::new();
        let mut setters = Vec::new();
        for field in fields {
            let k = field.as_str().ok_or("撤销字段无效")?;
            if (!WORK_FIELDS.contains(&k) && k != "playtime_seconds")
                || ["created_at", "updated_at"].contains(&k)
            {
                return Err("撤销字段无效".into());
            }
            if current[k] != change["after"][k] {
                return Err(format!(
                    "《{}》的相关字段已有后续修改，未覆盖现有数据",
                    current["title"].as_str().unwrap_or("")
                ));
            }
            if ["playtime_minutes", "playtime_seconds"].contains(&k)
                && !query(
                    conn,
                    "SELECT work_id FROM active_timers WHERE work_id=?",
                    &[json!(work_id)],
                )
                .await?
                .is_empty()
            {
                return Err("游戏正在计时，请结束计时后再撤销时长修改".into());
            }
            setters.push(format!("{}=?", quoted(k)));
            values.push(old[k].clone());
        }
        if let Some(detail) = change.get("progress") {
            progress::undo_rows(conn, work_id, detail).await?;
        } else {
            progress::guard_summary_update(conn, work_id, &current, &restored).await?;
        }
        setters.push("revision=revision+1".into());
        setters.push("updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now')".into());
        values.push(json!(work_id));
        execute(
            conn,
            &format!("UPDATE works SET {} WHERE id=?", setters.join(",")),
            &values,
        )
        .await?;
        activity(
            conn,
            Some(work_id),
            "undo",
            &format!(
                "撤销了《{}》的{}",
                current["title"].as_str().unwrap_or(""),
                row["label"].as_str().unwrap_or("修改")
            ),
        )
        .await?;
    }
    execute(
        conn,
        "UPDATE work_changes SET undone_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id=?",
        &[json!(id)],
    )
    .await?;
    Ok(Value::Null)
}

async fn batch(conn: &mut SqliteConnection, args: &Value, base: &Path) -> Result<Value> {
    let items = args["items"]
        .as_array()
        .filter(|v| !v.is_empty() && v.len() <= 1000)
        .ok_or("每次请选择 1 至 1000 部作品")?;
    let patch = args["patch"].as_object().ok_or("批量修改格式无效")?;
    if patch
        .keys()
        .any(|k| !["status", "year", "season"].contains(&k.as_str()))
    {
        return Err("批量修改包含不支持的字段".into());
    }
    let tags = args["tags"].as_str().unwrap_or("");
    if tags.len() > 2000 {
        return Err("标签过长".into());
    }
    if patch.is_empty() && tags.trim().is_empty() {
        return Err("请指定修改内容".into());
    }
    let mut seen = std::collections::HashSet::new();
    let mut before = Vec::new();
    for item in items {
        let id = integer(item, "id")?;
        if !seen.insert(id) {
            return Err("批量列表含重复作品".into());
        }
        let old = work_by_id(conn, id).await?;
        let revision = integer(item, "revision")?;
        if old["revision"] != revision {
            return Err("所选作品已有更新，请刷新后重新预览".into());
        }
        let mut p = patch.clone();
        if !tags.trim().is_empty() {
            let mut merged: Vec<String> = old["tags"]
                .as_str()
                .unwrap_or("")
                .split([',', '，', '、'])
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_owned)
                .collect();
            for tag in tags
                .split([',', '，', '、'])
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                if !merged.iter().any(|v| v == tag) {
                    merged.push(tag.into());
                }
            }
            p.insert("tags".into(), json!(merged.join(",")));
        }
        update_work(conn, id, &Value::Object(p), Some(revision), base).await?;
        before.push(old);
    }
    remember(conn, "批量整理", &before).await?;
    Ok(json!(before.len()))
}

fn filters(input: &Value) -> Result<Value> {
    let obj = input.as_object().ok_or("筛选条件无效")?;
    let mut out = Map::new();
    for (k, v) in obj {
        let valid = match k.as_str() {
            "category" => v
                .as_str()
                .is_some_and(|s| ["all", "anime", "manga", "light_novel", "galgame"].contains(&s)),
            "status" => v.as_str().is_some_and(|s| {
                [
                    "all",
                    "planned",
                    "watching",
                    "completed",
                    "on_hold",
                    "dropped",
                ]
                .contains(&s)
            }),
            "season" => v
                .as_str()
                .is_some_and(|s| ["all", "winter", "spring", "summer", "autumn"].contains(&s)),
            "year" => v == "all" || v.as_i64().is_some_and(|y| (1..=9999).contains(&y)),
            "search" | "tagFilter" => v.as_str().is_some_and(|s| s.len() <= 4000),
            "sort" => v.as_str().is_some_and(|s| {
                [
                    "created_desc",
                    "created_asc",
                    "year_desc",
                    "year_asc",
                    "rating_desc",
                    "title",
                ]
                .contains(&s)
            }),
            _ => false,
        };
        if !valid {
            return Err(format!("筛选条件 {k} 无效"));
        }
        out.insert(k.clone(), v.clone());
    }
    Ok(Value::Object(out))
}

async fn search_activity(conn: &mut SqliteConnection, args: &Value) -> Result<Value> {
    let mut sql = String::from(
        "SELECT a.* FROM activity_log a LEFT JOIN works w ON w.id=a.work_id WHERE 1=1",
    );
    let mut values = Vec::new();
    if let Some(action) = args["action"]
        .as_str()
        .filter(|s| !s.is_empty() && *s != "all")
    {
        sql.push_str(" AND a.action=?");
        values.push(json!(action));
    }
    if let Some(s) = args["search"].as_str().filter(|s| !s.trim().is_empty()) {
        if s.len() > 4000 {
            return Err("搜索词过长".into());
        }
        sql.push_str(" AND (instr(lower(a.detail),lower(?))>0 OR instr(lower(COALESCE(w.title,'')),lower(?))>0)");
        values.extend([json!(s.trim()), json!(s.trim())]);
    }
    for (key, op) in [("from", ">="), ("to", "<")] {
        if let Some(s) = args[key].as_str().filter(|s| !s.is_empty()) {
            let valid: Option<String> = sqlx::query_scalar("SELECT datetime(?)")
                .bind(s)
                .fetch_one(&mut *conn)
                .await
                .map_err(error)?;
            if s.len() > 40 || !s.contains('T') || valid.is_none() {
                return Err("日期范围无效".into());
            }
            sql.push_str(&format!(" AND julianday(a.created_at){op}julianday(?)"));
            values.push(json!(s));
        }
    }
    if let Some(cursor) = args.get("cursor").filter(|v| !v.is_null()) {
        let date = string(cursor, "created_at")?;
        let id = integer(cursor, "id")?;
        sql.push_str(" AND (a.created_at<? OR (a.created_at=? AND a.id<?))");
        values.extend([json!(date), json!(date), json!(id)]);
    }
    let limit = args["limit"].as_i64().unwrap_or(100).clamp(1, 200);
    sql.push_str(" ORDER BY a.created_at DESC,a.id DESC LIMIT ?");
    values.push(json!(limit + 1));
    let mut items = query(conn, &sql, &values).await?;
    let more = items.len() > limit as usize;
    items.truncate(limit as usize);
    let next = if more {
        items
            .last()
            .map(|r| json!({"id":r["id"],"created_at":r["created_at"]}))
    } else {
        None
    };
    Ok(json!({"items":items,"next":next}))
}

pub(super) async fn dispatch(
    conn: &mut SqliteConnection,
    op: &str,
    args: &Value,
    base: &Path,
) -> Result<Value> {
    match op {
        "list_trash" => Ok(json!(query(conn,"SELECT id,work_id,title,deleted_at FROM work_trash WHERE restored_at IS NULL ORDER BY id DESC LIMIT ? OFFSET ?",&[json!(100),json!(args["offset"].as_i64().unwrap_or(0).max(0))]).await?)),
        "restore_work" => restore(conn,args,base).await,
        "list_changes" => Ok(json!(query(conn,"SELECT id,label,created_at,json_array_length(payload) AS count,json_extract(payload,'$[0].title') AS title FROM work_changes WHERE undone_at IS NULL ORDER BY id DESC LIMIT ? OFFSET ?",&[json!(50),json!(args["offset"].as_i64().unwrap_or(0).max(0))]).await?)),
        "undo_change" => undo(conn,args).await,
        "batch_update" => batch(conn,args,base).await,
        "list_saved_views" => {
            let mut rows=query(conn,"SELECT * FROM saved_views ORDER BY id",&[]).await?;
            for row in &mut rows { row["filters"]=serde_json::from_str(row["filters"].as_str().unwrap_or("{}")).map_err(error)?; }
            Ok(json!(rows))
        }
        "save_view" => {
            let name=string(args,"name")?.trim();
            if name.is_empty() || name.chars().count()>60 { return Err("收藏夹名称应为 1 至 60 个字".into()); }
            let value=filters(&args["filters"])?;
            let time=iso(conn).await?;
            if let Some(id)=args["id"].as_i64() {
                let result=execute(conn,"UPDATE saved_views SET name=?,filters=?,updated_at=? WHERE id=?",&[json!(name),json!(value.to_string()),json!(time),json!(id)]).await?;
                if result.rows_affected()!=1 { return Err("收藏夹不存在".into()); }
            } else { execute(conn,"INSERT INTO saved_views(name,filters,updated_at) VALUES (?,?,?)",&[json!(name),json!(value.to_string()),json!(time)]).await.map_err(|_|"名称已存在，请换一个名称".to_string())?; }
            Ok(Value::Null)
        }
        "delete_view" => { execute(conn,"DELETE FROM saved_views WHERE id=?",&[json!(integer(args,"id")?)]).await?;Ok(Value::Null) }
        "search_activity" => search_activity(conn,args).await,
        _=>Err("未知整理操作".into()),
    }
}
