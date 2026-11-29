use super::*;

pub(super) async fn scan(conn: &mut SqliteConnection) -> Result<Vec<Value>> {
    let mut issues = Vec::new();
    let mut add = |code: &str, message: &str, id: Option<i64>, title: &str, field: &str| {
        issues.push(json!({"code":code,"severity":"warning","message":message,"workId":id,"title":title,"field":field,"relatedWorkIds":[]}));
    };
    for r in query(conn, "PRAGMA foreign_key_check", &[]).await? {
        add(
            "foreign_key",
            "发现外键关联异常，原记录未修改",
            None,
            "关联检查",
            r["table"].as_str().unwrap_or("database"),
        );
    }
    for r in query(conn,"SELECT w.id,w.title,w.category,w.count_unit,w.current_count,w.total_count,t.kind,COUNT(p.id) AS total,COALESCE(SUM(p.completed),0) AS done FROM progress_tracks t JOIN works w ON w.id=t.work_id LEFT JOIN progress_items p ON p.work_id=t.work_id GROUP BY w.id",&[]).await? {
        if r["current_count"].as_i64().unwrap_or(0)!=r["done"].as_i64().unwrap_or(0)||r["total_count"]!=r["total"] {add("detail_summary","明细完成数量或总数与作品汇总不一致",r["id"].as_i64(),r["title"].as_str().unwrap_or(""),"progress");}
        let k=r["kind"].as_str().unwrap_or("");
        let valid=match r["category"].as_str(){Some("anime")=>k=="episode",Some("galgame")=>k=="route",_=>["volume","chapter"].contains(&k)};
        if !valid||r["count_unit"]!=r["kind"] {add("detail_unit","明细单位与作品类别／汇总单位不一致",r["id"].as_i64(),r["title"].as_str().unwrap_or(""),"progress");}
    }
    for r in query(conn,"SELECT p.work_id,w.title FROM progress_items p LEFT JOIN works w ON w.id=p.work_id WHERE typeof(p.position)!='integer' OR p.position<1 OR p.completed NOT IN (0,1) OR (p.completed=0 AND p.completed_at IS NOT NULL) OR (p.completed_at IS NOT NULL AND datetime(p.completed_at) IS NULL) GROUP BY p.work_id",&[]).await? {add("detail_item","明细顺序、完成状态或日期异常",r["work_id"].as_i64(),r["title"].as_str().unwrap_or("进度清单"),"progress");}
    for r in query(
        conn,
        "SELECT work_id FROM progress_items GROUP BY work_id,position HAVING COUNT(*)>1",
        &[],
    )
    .await?
    {
        add(
            "detail_order",
            "同一清单中存在重复顺序编号",
            r["work_id"].as_i64(),
            "进度清单",
            "progress",
        );
    }
    for r in query(conn,"SELECT s.id,s.name FROM series_members m JOIN series_groups s ON s.id=m.series_id GROUP BY s.id,m.position HAVING COUNT(*)>1 OR MIN(m.position)<1 OR typeof(MIN(m.position))!='integer'",&[]).await? {add("series_order","系列顺序重复或编号异常",None,r["name"].as_str().unwrap_or("系列"),"series");}
    let edges = query(
        conn,
        "SELECT from_work_id,to_work_id,kind FROM work_relations WHERE kind!='related'",
        &[],
    )
    .await?;
    let mut graph = std::collections::HashMap::<i64, Vec<i64>>::new();
    for r in edges {
        if let (Some(a), Some(b)) = (r["from_work_id"].as_i64(), r["to_work_id"].as_i64()) {
            graph.entry(a).or_default().push(b);
        }
    }
    let mut color = std::collections::HashMap::<i64, u8>::new();
    let mut cyclic = std::collections::BTreeSet::new();
    for &start in graph.keys() {
        if color.get(&start).copied().unwrap_or(0) != 0 {
            continue;
        }
        color.insert(start, 1);
        let mut stack = vec![(start, 0usize)];
        while let Some((node, index)) = stack.last_mut() {
            let node_id = *node;
            let neighbors = graph.get(&node_id).map(Vec::as_slice).unwrap_or(&[]);
            if *index >= neighbors.len() {
                color.insert(node_id, 2);
                stack.pop();
                continue;
            }
            let next = neighbors[*index];
            *index += 1;
            match color.get(&next).copied().unwrap_or(0) {
                0 => {
                    color.insert(next, 1);
                    stack.push((next, 0));
                }
                1 => {
                    if let Some(begin) = stack.iter().position(|(n, _)| *n == next) {
                        for (n, _) in &stack[begin..] {
                            cyclic.insert(*n);
                        }
                    }
                }
                _ => {}
            }
        }
    }
    for id in cyclic {
        add(
            "relation_cycle",
            "前后作／衍生关系存在循环，请人工核对方向",
            Some(id),
            "作品关联",
            "relations",
        );
    }
    for r in query(
        conn,
        "SELECT id,title,payload,restored_at FROM work_trash",
        &[],
    )
    .await?
    {
        match serde_json::from_str::<Value>(r["payload"].as_str().unwrap_or("")) {
            Err(_) => add(
                "recovery_payload",
                "回收站或暂存关联内容无法解析，原文保留",
                None,
                r["title"].as_str().unwrap_or("恢复记录"),
                "recovery",
            ),
            Ok(v) => {
                let restored = !r["restored_at"].is_null();
                let valid = if restored {
                    v["relations"].is_array() && v["members"].is_array()
                } else {
                    v["work"].is_object() && v["sessions"].is_array() && v["activities"].is_array()
                };
                if !valid {
                    add(
                        "recovery_payload",
                        "恢复记录结构异常，原内容保留",
                        None,
                        r["title"].as_str().unwrap_or("恢复记录"),
                        "recovery",
                    );
                } else if restored
                    && ["relations", "members"]
                        .iter()
                        .any(|k| v[k].as_array().is_some_and(|a| !a.is_empty()))
                {
                    add(
                        "pending_relation",
                        "存在暂未接回的作品关联或系列成员，需核对作品及关系冲突",
                        None,
                        r["title"].as_str().unwrap_or("恢复记录"),
                        "recovery",
                    );
                }
            }
        }
    }
    for r in query(
        conn,
        "SELECT id,payload FROM work_changes WHERE undone_at IS NULL",
        &[],
    )
    .await?
    {
        let valid = serde_json::from_str::<Value>(r["payload"].as_str().unwrap_or(""))
            .ok()
            .is_some_and(|v| {
                v.as_array().is_some_and(|a| {
                    !a.is_empty()
                        && a.iter()
                            .all(|item| item.is_object() && item["before"].is_object())
                })
            });
        if !valid {
            add(
                "recovery_payload",
                "撤销记录结构异常，原内容保留",
                None,
                "撤销记录",
                "recovery",
            );
        }
    }
    Ok(issues)
}
pub(super) fn merge(report: &mut Value, issues: Vec<Value>) {
    for issue in issues {
        let code = issue["code"].as_str().unwrap_or("graph").to_owned();
        if code == "foreign_key" {
            report["integrityOk"] = json!(false);
        }
        let count = report["issueCounts"][&code].as_u64().unwrap_or(0) + 1;
        report["issueCounts"][&code] = json!(count);
        report["issueCount"] = json!(report["issueCount"].as_u64().unwrap_or(0) + 1);
        if let Some(items) = report["issues"].as_array_mut() {
            if items.len() < 10000 {
                items.push(issue);
            } else {
                report["truncated"] = json!(true);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    async fn graph_health_is_readonly_and_reports_inconsistent_details_cycles_and_recovery() {
        let f = super::super::tests::Fixture::new().await;
        let a = f.insert("主篇").await;
        let b = f.insert("续篇").await;
        let work = f.call("get_work", json!({"id":a})).await.unwrap();
        f.call(
            "init_progress",
            json!({"id":a,"count":2,"expectedRevision":work["revision"]}),
        )
        .await
        .unwrap();
        let mut conn = f.pool.acquire().await.unwrap();
        assert!(scan(&mut conn).await.unwrap().is_empty());
        execute(&mut conn, "DROP TRIGGER works_detail_consistency", &[])
            .await
            .unwrap();
        execute(
            &mut conn,
            "UPDATE works SET current_count=1 WHERE id=?",
            &[json!(a)],
        )
        .await
        .unwrap();
        for (from, to) in [(a, b), (b, a)] {
            execute(
                &mut conn,
                "INSERT INTO work_relations(from_work_id,to_work_id,kind) VALUES(?,?,'sequel')",
                &[json!(from), json!(to)],
            )
            .await
            .unwrap();
        }
        execute(&mut conn,"INSERT INTO work_trash(work_id,title,payload,deleted_at,restored_at) VALUES(1,'暂存系列',?,'2026-01-01','2026-01-02')",&[json!(json!({"relations":[],"members":[{"series_id":99}]}).to_string())]).await.unwrap();
        execute(&mut conn,"INSERT INTO work_trash(work_id,title,payload,deleted_at) VALUES(2,'损坏的恢复记录','{}','2026-01-01')",&[]).await.unwrap();
        execute(&mut conn,"INSERT INTO work_changes(label,payload,created_at) VALUES('无效撤销','[]','2026-01-01')",&[]).await.unwrap();
        execute(&mut conn, "PRAGMA ignore_check_constraints=ON", &[])
            .await
            .unwrap();
        execute(
            &mut conn,
            "UPDATE progress_items SET position=0 WHERE id=(SELECT MIN(id) FROM progress_items)",
            &[],
        )
        .await
        .unwrap();
        execute(&mut conn, "PRAGMA ignore_check_constraints=OFF", &[])
            .await
            .unwrap();
        execute(&mut conn, "PRAGMA foreign_keys=OFF", &[])
            .await
            .unwrap();
        execute(
            &mut conn,
            "INSERT INTO progress_tracks(work_id,kind,created_at) VALUES(999999,'episode','2026-01-01')",
            &[],
        )
        .await
        .unwrap();
        execute(&mut conn, "PRAGMA foreign_keys=ON", &[])
            .await
            .unwrap();
        let before = fs::read(f.base.join("acg.db")).unwrap();
        execute(&mut conn, "PRAGMA query_only=ON", &[])
            .await
            .unwrap();
        let issues = scan(&mut conn).await.unwrap();
        for code in [
            "foreign_key",
            "detail_summary",
            "detail_item",
            "relation_cycle",
            "pending_relation",
            "recovery_payload",
        ] {
            assert!(
                issues.iter().any(|i| i["code"] == code),
                "{code}: {issues:?}"
            );
        }
        assert_eq!(before, fs::read(f.base.join("acg.db")).unwrap());
        let mut report = json!({"issues":[],"issueCount":0,"issueCounts":{},"integrityOk":true});
        merge(&mut report, issues);
        assert_eq!(report["issueCounts"]["relation_cycle"], 2);
        assert_eq!(report["issueCounts"]["recovery_payload"], 2);
        assert_eq!(report["integrityOk"], false);
        execute(&mut conn, "PRAGMA query_only=OFF", &[])
            .await
            .unwrap();
    }
}
