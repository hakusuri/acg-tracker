//! Directed work relations and manually ordered series, with independent revisions.
use super::*;

fn text(args: &Value, key: &str, max: usize, required: bool) -> Result<String> {
    let s = args[key].as_str().unwrap_or("").trim();
    if (required && s.is_empty()) || s.chars().count() > max {
        return Err(format!("{key} 为空或过长"));
    }
    Ok(s.into())
}
async fn group(conn: &mut SqliteConnection, id: i64) -> Result<Value> {
    query(conn, "SELECT * FROM series_groups WHERE id=?", &[json!(id)])
        .await?
        .into_iter()
        .next()
        .ok_or("系列不存在，请重新加载".into())
}
async fn group_check(conn: &mut SqliteConnection, args: &Value) -> Result<Value> {
    let g = group(conn, integer(args, "seriesId")?).await?;
    if integer(args, "expectedRevision")? != g["revision"].as_i64().unwrap_or(0) {
        return Err("系列已被更新，请重新加载后重试".into());
    }
    Ok(g)
}
pub(super) async fn touch(conn: &mut SqliteConnection, id: i64) -> Result<()> {
    execute(conn,"UPDATE series_groups SET revision=revision+1,updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id=?",&[json!(id)]).await?;
    Ok(())
}
pub(super) async fn validate_relation(
    conn: &mut SqliteConnection,
    from: i64,
    to: i64,
    kind: &str,
) -> Result<()> {
    if from == to || !["sequel", "adaptation", "side_story", "fd", "related"].contains(&kind) {
        return Err("作品关系无效，不能关联自身".into());
    }
    work_by_id(conn, from).await?;
    work_by_id(conn, to).await?;
    if kind != "related" {
        let cycle: i64=sqlx::query_scalar("WITH RECURSIVE reachable(id) AS (SELECT to_work_id FROM work_relations WHERE from_work_id=? AND kind!='related' UNION SELECT r.to_work_id FROM work_relations r JOIN reachable p ON r.from_work_id=p.id WHERE r.kind!='related') SELECT EXISTS(SELECT 1 FROM reachable WHERE id=?)").bind(to).bind(from).fetch_one(&mut *conn).await.map_err(error)?;
        if cycle != 0 {
            return Err("这条前后作／衍生关系会形成循环，请核对方向".into());
        }
    }
    Ok(())
}
fn edge(work: i64, target: i64, kind: &str) -> Result<(i64, i64, &str)> {
    Ok(match kind {
        "prequel" => (target, work, "sequel"),
        "original" => (target, work, "adaptation"),
        "main_story" => (target, work, "side_story"),
        "main_game" => (target, work, "fd"),
        "sequel" | "adaptation" | "side_story" | "fd" => (work, target, kind),
        "related" => (work.min(target), work.max(target), "related"),
        _ => return Err("未知关系类型".into()),
    })
}
pub(super) async fn snapshot(conn: &mut SqliteConnection, id: i64) -> Result<Value> {
    Ok(json!({
        "track":query(conn,"SELECT * FROM progress_tracks WHERE work_id=?",&[json!(id)]).await?,
        "items":progress::rows(conn,id).await?,
        "relations":query(conn,"SELECT * FROM work_relations WHERE from_work_id=? OR to_work_id=?",&[json!(id),json!(id)]).await?,
        "members":query(conn,"SELECT * FROM series_members WHERE work_id=?",&[json!(id)]).await?
    }))
}
pub(super) async fn restore_progress(conn: &mut SqliteConnection, payload: &Value) -> Result<()> {
    if let Some(track) = payload["extras"]["track"].as_array() {
        for row in track {
            organize::restore_row(conn, "progress_tracks", row).await?;
        }
    }
    if let Some(items) = payload["extras"]["items"].as_array() {
        for row in items {
            organize::restore_row(conn, "progress_items", row).await?;
        }
    }
    Ok(())
}
/// Keep unavailable edges in a compact recovery payload, and reconcile on later restores.
/// Successfully restored edges are removed so explicit later removals never reappear.
pub(super) async fn reconcile(conn: &mut SqliteConnection) -> Result<usize> {
    let archives = query(
        conn,
        "SELECT id,payload FROM work_trash WHERE restored_at IS NOT NULL",
        &[],
    )
    .await?;
    let mut pending = 0;
    for archive in archives {
        let payload: Value =
            serde_json::from_str(archive["payload"].as_str().ok_or("关联恢复记录损坏")?)
                .map_err(error)?;
        let mut relations = Vec::new();
        let mut members = Vec::new();
        for row in payload["relations"].as_array().into_iter().flatten() {
            let from = integer(row, "from_work_id")?;
            let to = integer(row, "to_work_id")?;
            let kind = string(row, "kind")?;
            let existing = query(
                conn,
                "SELECT id FROM work_relations WHERE from_work_id=? AND to_work_id=? AND kind=?",
                &[json!(from), json!(to), json!(kind)],
            )
            .await?;
            if !existing.is_empty() {
                continue;
            }
            if validate_relation(conn, from, to, kind).await.is_err() {
                relations.push(row.clone());
                continue;
            }
            // Allocate a fresh relation ID if the original number was reused elsewhere.
            execute(
                conn,
                "INSERT INTO work_relations(from_work_id,to_work_id,kind,note) VALUES (?,?,?,?)",
                &[json!(from), json!(to), json!(kind), row["note"].clone()],
            )
            .await?;
        }
        for row in payload["members"].as_array().into_iter().flatten() {
            let series_id = integer(row, "series_id")?;
            let work_id = integer(row, "work_id")?;
            if group(conn, series_id).await.is_err() || work_by_id(conn, work_id).await.is_err() {
                members.push(row.clone());
                continue;
            }
            if !query(
                conn,
                "SELECT work_id FROM series_members WHERE series_id=? AND work_id=?",
                &[json!(series_id), json!(work_id)],
            )
            .await?
            .is_empty()
            {
                continue;
            }
            let mut position = integer(row, "position")?;
            if !query(
                conn,
                "SELECT work_id FROM series_members WHERE series_id=? AND position=?",
                &[json!(series_id), json!(position)],
            )
            .await?
            .is_empty()
            {
                position = sqlx::query_scalar(
                    "SELECT COALESCE(MAX(position),0)+1 FROM series_members WHERE series_id=?",
                )
                .bind(series_id)
                .fetch_one(&mut *conn)
                .await
                .map_err(error)?;
            }
            execute(
                conn,
                "INSERT INTO series_members(series_id,work_id,position,note) VALUES (?,?,?,?)",
                &[
                    json!(series_id),
                    json!(work_id),
                    json!(position),
                    row["note"].clone(),
                ],
            )
            .await?;
            touch(conn, series_id).await?;
        }
        pending += relations.len() + members.len();
        if relations.is_empty() && members.is_empty() {
            execute(
                conn,
                "DELETE FROM work_trash WHERE id=?",
                &[archive["id"].clone()],
            )
            .await?;
        } else {
            execute(
                conn,
                "UPDATE work_trash SET payload=? WHERE id=?",
                &[
                    json!(json!({"relations":relations,"members":members}).to_string()),
                    archive["id"].clone(),
                ],
            )
            .await?;
        }
    }
    Ok(pending)
}

pub(super) async fn dispatch(
    conn: &mut SqliteConnection,
    op: &str,
    args: &Value,
    base: &Path,
    library_id: &str,
    generation: u64,
) -> Result<Value> {
    match op {
        "get_relations" => {
            let id=integer(args,"workId")?;work_by_id(conn,id).await?;
            let rows=query(conn,"SELECT r.*,w.id AS target_id,w.title,w.category,w.status FROM work_relations r JOIN works w ON w.id=CASE WHEN r.from_work_id=? THEN r.to_work_id ELSE r.from_work_id END WHERE r.from_work_id=? OR r.to_work_id=? ORDER BY r.kind,w.title,r.id",&[json!(id),json!(id),json!(id)]).await?;
            let groups=query(conn,"SELECT s.* FROM series_groups s JOIN series_members m ON m.series_id=s.id WHERE m.work_id=? ORDER BY s.name",&[json!(id)]).await?;
            let pending=query(conn,"SELECT COUNT(*) AS n FROM work_trash t,json_each(t.payload,'$.relations') j WHERE t.restored_at IS NOT NULL AND (json_extract(j.value,'$.from_work_id')=? OR json_extract(j.value,'$.to_work_id')=?)",&[json!(id),json!(id)]).await?;
            Ok(json!({"relations":rows,"series":groups,"pending":pending[0]["n"]}))
        }
        "add_relation" => {
            let work=integer(args,"workId")?; let target=integer(args,"targetId")?;
            let (from,to,k)=edge(work,target,string(args,"kind")?)?;
            validate_relation(conn,from,to,k).await?;
            if !query(conn,"SELECT id FROM work_relations WHERE from_work_id=? AND to_work_id=? AND kind=?",&[json!(from),json!(to),json!(k)]).await?.is_empty() {return Err("这条关联已存在".into());}
            execute(conn,"INSERT INTO work_relations(from_work_id,to_work_id,kind,note) VALUES (?,?,?,?)",&[json!(from),json!(to),json!(k),json!(text(args,"note",2000,false)?)]).await?;
            activity(conn,Some(work),"relation","更新了作品关联").await?;Ok(Value::Null)
        }
        "delete_relation" => {
            let work=integer(args,"workId")?;work_by_id(conn,work).await?;
            let result=execute(conn,"DELETE FROM work_relations WHERE id=? AND (from_work_id=? OR to_work_id=?)",&[json!(integer(args,"relationId")?),json!(work),json!(work)]).await?;
            if result.rows_affected()!=1 {return Err("关联已被修改或移除，请刷新".into());}
            activity(conn,Some(work),"relation","移除了一条作品关联").await?;Ok(Value::Null)
        }
        "list_series" => Ok(json!(query(conn,"SELECT s.*,COUNT(m.work_id) AS count FROM series_groups s LEFT JOIN series_members m ON m.series_id=s.id GROUP BY s.id ORDER BY s.updated_at DESC,s.id DESC",&[]).await?)),
        "get_series" => {
            let id=integer(args,"id")?; let g=group(conn,id).await?;
            let members=query(conn,"SELECT w.id,w.title,w.category,w.status,w.cover_path,w.cover_url,m.position,m.note FROM series_members m JOIN works w ON w.id=m.work_id WHERE m.series_id=? ORDER BY m.position,w.id",&[json!(id)]).await?.into_iter().map(|w|present_work(w,base,library_id,generation)).collect::<Vec<_>>();
            Ok(json!({"group":g,"members":members}))
        }
        "save_series" => {
            let name=text(args,"name",100,true)?;let desc=text(args,"description",5000,false)?;
            let time=iso(conn).await?;
            let id=if let Some(id)=args["seriesId"].as_i64() {
                group_check(conn,args).await?;
                execute(conn,"UPDATE series_groups SET name=?,description=?,revision=revision+1,updated_at=? WHERE id=?",&[json!(name),json!(desc),json!(time),json!(id)]).await?;id
            } else {
                let result=execute(conn,"INSERT INTO series_groups(name,description,updated_at) VALUES (?,?,?)",&[json!(name),json!(desc),json!(time)]).await.map_err(|e|if e.contains("UNIQUE") {"系列名称已存在".into()}else{e})?;
                let id=result.last_insert_rowid();
                if let Some(work_id)=args["workId"].as_i64() {work_by_id(conn,work_id).await?;execute(conn,"INSERT INTO series_members(series_id,work_id,position) VALUES (?,?,1)",&[json!(id),json!(work_id)]).await?;}
                id
            };
            activity(conn,None,"series",&format!("保存了系列《{name}》")).await?;Ok(json!(id))
        }
        "delete_series" => {
            let g=group_check(conn,args).await?;let id=integer(&g,"id")?;
            let members=query(conn,"SELECT work_id FROM series_members WHERE series_id=?",&[json!(id)]).await?;
            let recovery=query(conn,"SELECT t.id FROM work_trash t,json_each(t.payload,CASE WHEN t.restored_at IS NULL THEN '$.extras.members' ELSE '$.members' END) j WHERE json_extract(j.value,'$.series_id')=? LIMIT 1",&[json!(id)]).await?;
            if !members.is_empty() || !recovery.is_empty() {return Err("请先移出系列中的作品；回收站仍有成员时需先恢复，以保留观看顺序".into());}
            execute(conn,"DELETE FROM series_groups WHERE id=?",&[json!(id)]).await?;Ok(Value::Null)
        }
        "add_series_member" | "update_series_member" | "remove_series_member" | "move_series_member" => {
            let g=group_check(conn,args).await?;let series_id=integer(&g,"id")?;let work_id=integer(args,"workId")?;work_by_id(conn,work_id).await?;
            if op=="add_series_member" {
                let position: i64=sqlx::query_scalar("SELECT COALESCE(MAX(position),0)+1 FROM series_members WHERE series_id=?").bind(series_id).fetch_one(&mut *conn).await.map_err(error)?;
                execute(conn,"INSERT INTO series_members(series_id,work_id,position,note) VALUES (?,?,?,?)",&[json!(series_id),json!(work_id),json!(position),json!(text(args,"note",2000,false)?)]).await.map_err(|e|if e.contains("UNIQUE"){"该作品已在系列中".into()}else{e})?;
            } else {
                let old=query(conn,"SELECT * FROM series_members WHERE series_id=? AND work_id=?",&[json!(series_id),json!(work_id)]).await?.into_iter().next().ok_or("该成员已被移除")?;
                if op=="remove_series_member" {execute(conn,"DELETE FROM series_members WHERE series_id=? AND work_id=?",&[json!(series_id),json!(work_id)]).await?;}
                else if op=="update_series_member" {execute(conn,"UPDATE series_members SET note=? WHERE series_id=? AND work_id=?",&[json!(text(args,"note",2000,false)?),json!(series_id),json!(work_id)]).await?;}
                else {
                    let direction=integer(args,"direction")?;
                    if ![-1,1].contains(&direction) {return Err("移动方向无效".into());}
                    let sql=if direction<0 {"SELECT * FROM series_members WHERE series_id=? AND position<? ORDER BY position DESC LIMIT 1"} else {"SELECT * FROM series_members WHERE series_id=? AND position>? ORDER BY position LIMIT 1"};
                    if let Some(other)=query(conn,sql,&[json!(series_id),old["position"].clone()]).await?.into_iter().next() {
                        execute(conn,"UPDATE series_members SET position=position+1000000 WHERE series_id=? AND work_id=?",&[json!(series_id),json!(work_id)]).await?;
                        execute(conn,"UPDATE series_members SET position=? WHERE series_id=? AND work_id=?",&[old["position"].clone(),json!(series_id),other["work_id"].clone()]).await?;
                        execute(conn,"UPDATE series_members SET position=? WHERE series_id=? AND work_id=?",&[other["position"].clone(),json!(series_id),json!(work_id)]).await?;
                    } else {return Ok(Value::Null);}
                }
            }
            touch(conn,series_id).await?;
            activity(conn,None,"series",&format!("调整了系列《{}》的观看顺序／成员",g["name"].as_str().unwrap_or(""))).await?;
            Ok(Value::Null)
        }
        _=>Err("未知系列操作".into()),
    }
}
