//! Per-item progress, synchronized with the legacy counters in the same transaction.
use super::*;

pub(super) async fn enabled(conn: &mut SqliteConnection, id: i64) -> Result<bool> {
    Ok(
        sqlx::query_scalar::<_, i64>(
            "SELECT EXISTS(SELECT 1 FROM progress_tracks WHERE work_id=?)",
        )
        .bind(id)
        .fetch_one(conn)
        .await
        .map_err(error)?
            != 0,
    )
}
pub(super) async fn guard_summary_update(
    conn: &mut SqliteConnection,
    id: i64,
    old: &Value,
    new: &Value,
) -> Result<()> {
    if ["category", "count_unit", "current_count", "total_count"]
        .iter()
        .any(|k| old[*k] != new[*k])
        && enabled(conn, id).await?
    {
        return Err(
            "此作品已启用明细进度，请在详情页的进度清单中调整数量；分类与计量单位需保持一致".into(),
        );
    }
    Ok(())
}
fn kind(work: &Value) -> &str {
    work["count_unit"]
        .as_str()
        .filter(|s| !s.is_empty())
        .unwrap_or(if work["category"] == "anime" {
            "episode"
        } else if work["category"] == "galgame" {
            "route"
        } else {
            "volume"
        })
}
fn unit(kind: &str) -> &str {
    match kind {
        "episode" => "集",
        "chapter" => "话",
        "route" => "路线",
        _ => "卷",
    }
}
pub(super) async fn rows(conn: &mut SqliteConnection, id: i64) -> Result<Vec<Value>> {
    query(
        conn,
        "SELECT * FROM progress_items WHERE work_id=? ORDER BY position,id",
        &[json!(id)],
    )
    .await
}
async fn sync(conn: &mut SqliteConnection, id: i64) -> Result<()> {
    execute(conn,"UPDATE works SET current_count=(SELECT COALESCE(SUM(completed),0) FROM progress_items WHERE work_id=?),total_count=(SELECT COUNT(*) FROM progress_items WHERE work_id=?),revision=revision+1,updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id=?",&[json!(id),json!(id),json!(id)]).await?;
    Ok(())
}
async fn journal(
    conn: &mut SqliteConnection,
    label: &str,
    before: &Value,
    old: &[Value],
    new: &[Value],
) -> Result<()> {
    let id = before["id"].as_i64().ok_or("作品 ID 无效")?;
    let after = work_by_id(conn, id).await?;
    let mut prior = json!({"id":id});
    let mut next = json!({});
    let mut fields = Vec::new();
    for k in ["current_count", "total_count"] {
        if before[k] != after[k] {
            prior[k] = before[k].clone();
            next[k] = after[k].clone();
            fields.push(k);
        }
    }
    let changes = json!([{"before":prior,"after":next,"fields":fields,"title":after["title"],"progress":{"before":old,"after":new}}]);
    let time = iso(conn).await?;
    execute(
        conn,
        "INSERT INTO work_changes(label,payload,created_at) VALUES (?,?,?)",
        &[json!(label), json!(changes.to_string()), json!(time)],
    )
    .await?;
    Ok(())
}
fn short(args: &Value, key: &str, maximum: usize, empty: bool) -> Result<String> {
    let value = string(args, key)?.trim();
    if (!empty && value.is_empty()) || value.chars().count() > maximum {
        return Err(format!("{key} 为空或过长"));
    }
    Ok(value.into())
}
async fn date(conn: &mut SqliteConnection, value: &Value) -> Result<Value> {
    if value.is_null() || value == "" {
        return Ok(Value::Null);
    }
    let value = value
        .as_str()
        .filter(|s| s.len() == 10 && s.as_bytes()[4] == b'-' && s.as_bytes()[7] == b'-')
        .ok_or("完成日期应为 YYYY-MM-DD")?;
    let normalized: Option<String> = sqlx::query_scalar("SELECT date(?, '+0 days')")
        .bind(value)
        .fetch_one(conn)
        .await
        .map_err(error)?;
    if normalized.as_deref() != Some(value) {
        return Err("完成日期无效".into());
    }
    Ok(json!(value))
}
async fn record_item(conn: &mut SqliteConnection, id: i64, item_id: i64) -> Result<Value> {
    query(
        conn,
        "SELECT * FROM progress_items WHERE id=? AND work_id=?",
        &[json!(item_id), json!(id)],
    )
    .await?
    .into_iter()
    .next()
    .ok_or("进度项已被移除，请刷新后重试".into())
}
pub(super) async fn undo_rows(
    conn: &mut SqliteConnection,
    work_id: i64,
    change: &Value,
) -> Result<()> {
    if !enabled(conn, work_id).await? {
        return Err("明细进度已变化，无法撤销".into());
    }
    let old = change["before"].as_array().ok_or("进度撤销记录无效")?;
    let new = change["after"].as_array().ok_or("进度撤销记录无效")?;
    for row in new {
        let current = record_item(conn, work_id, integer(row, "id")?).await?;
        if &current != row {
            return Err("进度项已有后续修改，未覆盖现有数据".into());
        }
    }
    for row in old {
        if row["work_id"] != work_id {
            return Err("进度撤销记录所属作品无效".into());
        }
        if !new.iter().any(|n| n["id"] == row["id"])
            && !query(
                conn,
                "SELECT id FROM progress_items WHERE id=?",
                &[row["id"].clone()],
            )
            .await?
            .is_empty()
        {
            return Err("进度项 ID 已被占用，未覆盖原记录".into());
        }
    }
    // Moving affected rows away first permits swaps under the unique order constraint.
    for row in new {
        execute(
            conn,
            "UPDATE progress_items SET position=position+1000000 WHERE id=?",
            &[row["id"].clone()],
        )
        .await?;
    }
    for row in new {
        execute(
            conn,
            "DELETE FROM progress_items WHERE id=?",
            &[row["id"].clone()],
        )
        .await?;
    }
    for row in old {
        organize::restore_row(conn, "progress_items", row).await?;
    }
    Ok(())
}
pub(super) async fn increment(conn: &mut SqliteConnection, id: i64) -> Result<Value> {
    let work = work_by_id(conn, id).await?;
    if let Some(old) = query(
        conn,
        "SELECT * FROM progress_items WHERE work_id=? AND completed=0 ORDER BY position,id LIMIT 1",
        &[json!(id)],
    )
    .await?
    .into_iter()
    .next()
    {
        let time = iso(conn).await?;
        execute(conn,"UPDATE progress_items SET completed=1,completed_at=?,completion_source='manual' WHERE id=?",&[json!(time),old["id"].clone()]).await?;
        let new = record_item(conn, id, integer(&old, "id")?).await?;
        sync(conn, id).await?;
        journal(conn, "明细进度", &work, std::slice::from_ref(&old), &[new]).await?;
        activity(
            conn,
            Some(id),
            "progress",
            &format!(
                "《{}》完成了{}",
                work["title"].as_str().unwrap_or(""),
                old["title"].as_str().unwrap_or("进度项")
            ),
        )
        .await?;
    }
    Ok(Value::Null)
}

pub(super) async fn dispatch(
    conn: &mut SqliteConnection,
    op: &str,
    args: &Value,
    library_id: &str,
    generation: u64,
) -> Result<Value> {
    let id = integer(args, "id")?;
    let work = work_by_id(conn, id).await?;
    if op == "get_progress" {
        return Ok(
            json!({"enabled":enabled(conn,id).await?,"workId":id,"kind":kind(&work),"current":work["current_count"],"total":work["total_count"],"revision":work["revision"],"libraryId":library_id,"generation":generation,"items":rows(conn,id).await?}),
        );
    }
    if integer(args, "expectedRevision")? != work["revision"].as_i64().unwrap_or(0) {
        return Err("作品进度已有更新，请重新加载后重试".into());
    }
    if op == "init_progress" {
        if enabled(conn, id).await? {
            return Err("明细进度已启用，请刷新".into());
        }
        let count = integer(args, "count")?;
        let current = work["current_count"].as_i64().unwrap_or(0);
        if !(0..=10000).contains(&count) || current < 0 || count < current {
            return Err("清单数量应在 0 至 10000 之间，且不能小于已有完成数量".into());
        }
        let k = kind(&work);
        let valid = match work["category"].as_str() {
            Some("anime") => k == "episode",
            Some("galgame") => k == "route",
            _ => ["volume", "chapter"].contains(&k),
        };
        if !valid {
            return Err("原记录的计量单位异常，请先核对并修复后启用明细".into());
        }
        let time = iso(conn).await?;
        execute(
            conn,
            "INSERT INTO progress_tracks(work_id,kind,created_at) VALUES (?,?,?)",
            &[json!(id), json!(k), json!(time)],
        )
        .await?;
        for n in 1..=count {
            execute(conn,"INSERT INTO progress_items(work_id,position,title,completed,completion_source) VALUES (?,?,?,?,?)",&[json!(id),json!(n),json!(format!("第 {n} {}",unit(k))),json!(if n<=current {1}else{0}),json!(if n<=current {"legacy"}else{"manual"})]).await?;
        }
        execute(conn,"UPDATE works SET current_count=?,total_count=?,count_unit=?,revision=revision+1,updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id=?",&[json!(current),json!(count),json!(k),json!(id)]).await?;
        activity(
            conn,
            Some(id),
            "progress",
            &format!(
                "《{}》启用了{}明细；原有 {} 项完成记录的日期保持未知",
                work["title"].as_str().unwrap_or(""),
                unit(k),
                current
            ),
        )
        .await?;
        return Ok(Value::Null);
    }
    if !enabled(conn, id).await? {
        return Err("请先启用明细进度".into());
    }
    let mut before = Vec::new();
    let mut after = Vec::new();
    match op {
        "add_progress_item" => {
            let count: i64 =
                sqlx::query_scalar("SELECT COUNT(*) FROM progress_items WHERE work_id=?")
                    .bind(id)
                    .fetch_one(&mut *conn)
                    .await
                    .map_err(error)?;
            if count >= 10000 {
                return Err("每部作品最多 10000 项进度".into());
            }
            let title = short(args, "title", 200, false)?;
            let position: i64 = sqlx::query_scalar(
                "SELECT COALESCE(MAX(position),0)+1 FROM progress_items WHERE work_id=?",
            )
            .bind(id)
            .fetch_one(&mut *conn)
            .await
            .map_err(error)?;
            let result=execute(conn,"INSERT INTO progress_items(work_id,position,title,group_title,notes) VALUES (?,?,?,?,?)",&[json!(id),json!(position),json!(title),json!(short(args,"group_title",100,true)?),json!(short(args,"notes",5000,true)?)]).await?;
            after.push(record_item(conn, id, result.last_insert_rowid()).await?);
        }
        "update_progress_item" => {
            let item_id = integer(args, "itemId")?;
            let old = record_item(conn, id, item_id).await?;
            let mut new = old.clone();
            let patch = args["patch"].as_object().ok_or("进度修改格式无效")?;
            if patch.keys().any(|k| {
                !["title", "group_title", "notes", "completed", "completed_at"]
                    .contains(&k.as_str())
            }) {
                return Err("进度修改包含未知字段".into());
            }
            for (key, max, empty) in [
                ("title", 200, false),
                ("group_title", 100, true),
                ("notes", 5000, true),
            ] {
                if patch.contains_key(key) {
                    new[key] = json!(short(&args["patch"], key, max, empty)?);
                }
            }
            if let Some(value) = patch.get("completed") {
                let done = value.as_bool().ok_or("完成状态无效")?;
                new["completed"] = json!(if done { 1 } else { 0 });
                if !done {
                    new["completed_at"] = Value::Null;
                    new["completion_source"] = json!("manual");
                } else if old["completed"] == 0 {
                    new["completed_at"] = json!(iso(conn).await?);
                    new["completion_source"] = json!("manual");
                }
            }
            if patch.contains_key("completed_at") {
                if new["completed"] != 1 && !args["patch"]["completed_at"].is_null() {
                    return Err("未完成的进度项不能设置完成日期".into());
                }
                new["completed_at"] = date(conn, &args["patch"]["completed_at"]).await?;
                new["completion_source"] = json!(if new["completed_at"].is_null() {
                    "legacy"
                } else {
                    "manual"
                });
            }
            if new == old {
                return Ok(Value::Null);
            }
            execute(conn,"UPDATE progress_items SET title=?,group_title=?,notes=?,completed=?,completed_at=?,completion_source=? WHERE id=?",&[new["title"].clone(),new["group_title"].clone(),new["notes"].clone(),new["completed"].clone(),new["completed_at"].clone(),new["completion_source"].clone(),json!(item_id)]).await?;
            before.push(old);
            after.push(new);
        }
        "delete_progress_item" => {
            let item_id = integer(args, "itemId")?;
            let old = record_item(conn, id, item_id).await?;
            execute(
                conn,
                "DELETE FROM progress_items WHERE id=?",
                &[json!(item_id)],
            )
            .await?;
            before.push(old);
        }
        "move_progress_item" => {
            let item_id = integer(args, "itemId")?;
            let direction = integer(args, "direction")?;
            if ![-1, 1].contains(&direction) {
                return Err("移动方向无效".into());
            }
            let old = record_item(conn, id, item_id).await?;
            let sql = if direction < 0 {
                "SELECT * FROM progress_items WHERE work_id=? AND position<? ORDER BY position DESC LIMIT 1"
            } else {
                "SELECT * FROM progress_items WHERE work_id=? AND position>? ORDER BY position LIMIT 1"
            };
            if let Some(other) = query(conn, sql, &[json!(id), old["position"].clone()])
                .await?
                .into_iter()
                .next()
            {
                execute(
                    conn,
                    "UPDATE progress_items SET position=position+1000000 WHERE id=?",
                    &[old["id"].clone()],
                )
                .await?;
                execute(
                    conn,
                    "UPDATE progress_items SET position=? WHERE id=?",
                    &[old["position"].clone(), other["id"].clone()],
                )
                .await?;
                execute(
                    conn,
                    "UPDATE progress_items SET position=? WHERE id=?",
                    &[other["position"].clone(), old["id"].clone()],
                )
                .await?;
                after.push(record_item(conn, id, item_id).await?);
                after.push(record_item(conn, id, integer(&other, "id")?).await?);
                before.extend([old, other]);
            } else {
                return Ok(Value::Null);
            }
        }
        "fill_progress" => {
            let count = integer(args, "count")?;
            let all = rows(conn, id).await?;
            if count < 0 || count as usize > all.len() {
                return Err("补录数量超出清单范围".into());
            }
            let completed_at = date(conn, &args["completed_at"]).await?;
            for old in all
                .into_iter()
                .take(count as usize)
                .filter(|r| r["completed"] == 0)
            {
                execute(conn,"UPDATE progress_items SET completed=1,completed_at=?,completion_source=? WHERE id=?",&[completed_at.clone(),json!(if completed_at.is_null(){"legacy"}else{"manual"}),old["id"].clone()]).await?;
                after.push(record_item(conn, id, integer(&old, "id")?).await?);
                before.push(old);
            }
            if before.is_empty() {
                return Ok(Value::Null);
            }
        }
        _ => return Err("未知进度操作".into()),
    }
    sync(conn, id).await?;
    journal(conn, "明细进度", &work, &before, &after).await?;
    activity(
        conn,
        Some(id),
        "progress",
        &format!(
            "《{}》更新了{}进度清单",
            work["title"].as_str().unwrap_or(""),
            unit(kind(&work))
        ),
    )
    .await?;
    Ok(Value::Null)
}
