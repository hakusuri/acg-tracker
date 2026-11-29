use super::*;

#[tokio::test]
async fn version_one_upgrade_is_additive_idempotent_and_creates_a_safety_snapshot() {
    let f = tests::Fixture::new().await;
    let id = f.insert("v1 原数据").await;
    let before = f.call("get_work", json!({"id":id})).await.unwrap();
    let base = f.base.clone();
    for table in ["work_trash", "work_changes", "saved_views"] {
        sqlx::query(&format!("DROP TABLE {table}"))
            .execute(&f.pool)
            .await
            .unwrap();
    }
    sqlx::query("PRAGMA user_version=1")
        .execute(&f.pool)
        .await
        .unwrap();
    f.pool.close().await;
    drop(f);
    let (pool, lock) = open_library(&base).await.unwrap();
    let mut conn = pool.acquire().await.unwrap();
    assert_eq!(
        dispatch(&mut conn, "get_work", &json!({"id":id}), &base, 1)
            .await
            .unwrap(),
        before
    );
    assert_eq!(
        sqlx::query_scalar::<_, i64>("PRAGMA user_version")
            .fetch_one(&mut *conn)
            .await
            .unwrap(),
        SCHEMA_VERSION
    );
    assert_eq!(
        query(&mut conn, "SELECT count(*) AS n FROM saved_views", &[])
            .await
            .unwrap()[0]["n"],
        0
    );
    drop(conn);
    migrate(&base, &pool).await.unwrap();
    assert!(fs::read_dir(base.join("backups")).unwrap().any(|e| e
        .unwrap()
        .file_name()
        .to_string_lossy()
        .starts_with("safety-schema-")));
    pool.close().await;
    drop(lock);
}

#[tokio::test]
async fn progress_undo_journal_does_not_duplicate_long_personal_notes() {
    let f = tests::Fixture::new().await;
    let id=f.call("insert_work",json!({"input":{"title":"Long notes","category":"anime","notes":"private".repeat(10000)}})).await.unwrap();
    f.call("increment_progress", json!({"id":id}))
        .await
        .unwrap();
    let row = sqlx::query_scalar::<_, String>("SELECT payload FROM work_changes")
        .fetch_one(&f.pool)
        .await
        .unwrap();
    assert!(row.len() < 300);
    assert!(!row.contains("private"));
}

#[tokio::test]
async fn trash_restores_legacy_columns_sessions_activity_ids_and_keeps_cover() {
    let f = tests::Fixture::new().await;
    let id = f.insert("保留所有历史").await;
    fs::create_dir_all(f.base.join("covers")).unwrap();
    fs::write(f.base.join("covers/keep.png"), b"cover bytes").unwrap();
    sqlx::query("ALTER TABLE works ADD COLUMN custom_legacy_column TEXT")
        .execute(&f.pool)
        .await
        .unwrap();
    sqlx::query("UPDATE works SET custom_legacy_column='unknown value',notes='personal note',cover_path='covers/keep.png' WHERE id=?").bind(id).execute(&f.pool).await.unwrap();
    f.call("finish_session",json!({"workId":id,"startedAt":"2026-01-01T00:00:00Z","endedAt":"2026-01-01T01:00:00Z","durationSeconds":3600,"sessionKey":"restore-session"})).await.unwrap();
    let before = f.call("get_work", json!({"id":id})).await.unwrap();
    let sessions = f.call("list_sessions", json!({"workId":id})).await.unwrap();
    let activities = f.call("list_activity", json!({"workId":id})).await.unwrap();
    f.call(
        "delete_work",
        json!({"id":id,"expectedRevision":before["revision"]}),
    )
    .await
    .unwrap();
    assert!(f
        .call("get_work", json!({"id":id}))
        .await
        .unwrap()
        .is_null());
    assert_eq!(f.call("clear_cover_files", json!({})).await.unwrap(), 0);
    assert!(f
        .call(
            "delete_asset",
            json!({"kind":"covers","path":f.base.join("covers/keep.png")})
        )
        .await
        .is_err());
    let trash = f.call("list_trash", json!({})).await.unwrap();
    f.call("restore_work", json!({"id":trash[0]["id"]}))
        .await
        .unwrap();
    let after = f.call("get_work", json!({"id":id})).await.unwrap();
    for (key, value) in before.as_object().unwrap() {
        if key != "revision" {
            assert_eq!(&after[key], value, "{key}");
        }
    }
    assert!(after["revision"].as_i64() > before["revision"].as_i64());
    assert_eq!(
        f.call("list_sessions", json!({"workId":id})).await.unwrap(),
        sessions
    );
    let restored = f.call("list_activity", json!({"workId":id})).await.unwrap();
    for a in activities.as_array().unwrap() {
        assert!(restored.as_array().unwrap().contains(a));
    }
    assert_eq!(
        fs::read(f.base.join("covers/keep.png")).unwrap(),
        b"cover bytes"
    );
    assert!(f
        .call("list_trash", json!({}))
        .await
        .unwrap()
        .as_array()
        .unwrap()
        .is_empty());
}

#[tokio::test]
async fn trash_rejects_running_timer_stale_delete_and_source_conflict_without_loss() {
    let f = tests::Fixture::new().await;
    let id = f
        .call(
            "insert_work",
            json!({"input":{"title":"A","category":"galgame","bangumi_id":888}}),
        )
        .await
        .unwrap();
    assert!(f
        .call("delete_work", json!({"id":id,"expectedRevision":99}))
        .await
        .is_err());
    sqlx::query("INSERT INTO active_timers(work_id,session_key,game_path,started_at,last_seen_ms,elapsed_ms,observer_id) VALUES (?,'active','game.exe','2026-01-01T00:00:00Z',1000,200,'test')").bind(id.as_i64().unwrap()).execute(&f.pool).await.unwrap();
    assert!(f.call("delete_work", json!({"id":id})).await.is_err());
    sqlx::query("DELETE FROM active_timers")
        .execute(&f.pool)
        .await
        .unwrap();
    f.call("delete_work", json!({"id":id})).await.unwrap();
    f.call(
        "insert_work",
        json!({"input":{"title":"B","category":"galgame","bangumi_id":888}}),
    )
    .await
    .unwrap();
    let trash = f.call("list_trash", json!({})).await.unwrap();
    assert!(f
        .call("restore_work", json!({"id":trash[0]["id"]}))
        .await
        .is_err());
    assert_eq!(f.call("list_trash", json!({})).await.unwrap(), trash);
}

#[tokio::test]
async fn batch_is_atomic_undoable_and_preserves_personal_fields_and_later_edits() {
    let f = tests::Fixture::new().await;
    let a = f.insert("A").await;
    let b = f.insert("B").await;
    f.call(
        "update_work",
        json!({"id":a,"patch":{"notes":"keep","tags":"原标签"}}),
    )
    .await
    .unwrap();
    let first = f.call("get_work", json!({"id":a})).await.unwrap();
    let second = f.call("get_work", json!({"id":b})).await.unwrap();
    let mut args = json!({"items":[{"id":a,"revision":first["revision"]},{"id":b,"revision":-1}],"patch":{"status":"completed"},"tags":"新标签,原标签"});
    assert!(f.call("batch_update", args.clone()).await.is_err());
    assert_eq!(f.call("get_work", json!({"id":a})).await.unwrap(), first);
    args["items"][1]["revision"] = second["revision"].clone();
    f.call("batch_update", args).await.unwrap();
    let updated = f.call("get_work", json!({"id":a})).await.unwrap();
    assert_eq!(updated["notes"], "keep");
    assert_eq!(updated["tags"], "原标签,新标签");
    let history = f.call("list_changes", json!({})).await.unwrap();
    assert_eq!(history[0]["count"], 2);
    f.call(
        "update_work",
        json!({"id":a,"patch":{"notes":"later unrelated note"}}),
    )
    .await
    .unwrap();
    f.call("undo_change", json!({"id":history[0]["id"]}))
        .await
        .unwrap();
    let undone = f.call("get_work", json!({"id":a})).await.unwrap();
    assert_eq!(undone["status"], first["status"]);
    assert_eq!(undone["tags"], first["tags"]);
    assert_eq!(undone["notes"], "later unrelated note");
    assert_eq!(
        f.call("get_work", json!({"id":b})).await.unwrap()["status"],
        second["status"]
    );
    assert!(f
        .call("undo_change", json!({"id":history[0]["id"]}))
        .await
        .is_err());
}

#[tokio::test]
async fn undo_conflict_rolls_back_all_members_and_progress_can_be_undone() {
    let f = tests::Fixture::new().await;
    let a = f.insert("A").await;
    let b = f.insert("B").await;
    f.call("batch_update",json!({"items":[{"id":a,"revision":0},{"id":b,"revision":0}],"patch":{"status":"completed"}})).await.unwrap();
    let history = f.call("list_changes", json!({})).await.unwrap();
    f.call("update_work", json!({"id":b,"patch":{"status":"dropped"}}))
        .await
        .unwrap();
    let before = f.call("list_works", json!({})).await.unwrap();
    assert!(f
        .call("undo_change", json!({"id":history[0]["id"]}))
        .await
        .is_err());
    assert_eq!(f.call("list_works", json!({})).await.unwrap(), before);
    f.call("increment_progress", json!({"id":a})).await.unwrap();
    let h = f.call("list_changes", json!({})).await.unwrap();
    f.call("undo_change", json!({"id":h[0]["id"]}))
        .await
        .unwrap();
    assert_eq!(
        f.call("get_work", json!({"id":a})).await.unwrap()["current_count"],
        0
    );
}

#[tokio::test]
async fn undo_source_conflict_and_later_playtime_are_never_overwritten() {
    let f = tests::Fixture::new().await;
    let a = f
        .call(
            "insert_work",
            json!({"input":{"title":"A","bangumi_id":11}}),
        )
        .await
        .unwrap();
    f.call("update_work", json!({"id":a,"patch":{"bangumi_id":12}}))
        .await
        .unwrap();
    let h = f.call("list_changes", json!({})).await.unwrap();
    f.call(
        "insert_work",
        json!({"input":{"title":"B","bangumi_id":11}}),
    )
    .await
    .unwrap();
    assert!(f
        .call("undo_change", json!({"id":h[0]["id"]}))
        .await
        .is_err());
    assert_eq!(
        f.call("get_work", json!({"id":a})).await.unwrap()["bangumi_id"],
        12
    );
    f.call(
        "update_work",
        json!({"id":a,"patch":{"playtime_minutes":30}}),
    )
    .await
    .unwrap();
    let h = f.call("list_changes", json!({})).await.unwrap();
    f.call("finish_session",json!({"workId":a,"startedAt":"2026-01-01T00:00:00Z","endedAt":"2026-01-01T01:00:00Z","durationSeconds":3600,"sessionKey":"later"})).await.unwrap();
    assert!(f
        .call("undo_change", json!({"id":h[0]["id"]}))
        .await
        .is_err());
    assert_eq!(
        f.call("get_work", json!({"id":a})).await.unwrap()["playtime_minutes"],
        90.0
    );
}

#[tokio::test]
async fn saved_views_are_library_owned_validated_and_survive_backup_and_restore() {
    let f = tests::Fixture::new().await;
    f.call("save_view",json!({"name":"本季在看","filters":{"category":"anime","status":"watching","year":2026,"season":"autumn","sort":"title"}})).await.unwrap();
    assert!(f
        .call("save_view", json!({"name":"bad","filters":{"visible":999}}))
        .await
        .is_err());
    assert!(f
        .call("save_view", json!({"name":"本季在看","filters":{}}))
        .await
        .is_err());
    assert!(f
        .call(
            "save_view",
            json!({"name":"cross","filters":{},"expectedLibraryId":"other"})
        )
        .await
        .is_err());
    let views = f.call("list_saved_views", json!({})).await.unwrap();
    let a = f.insert("Archived").await;
    f.call("delete_work", json!({"id":a})).await.unwrap();
    let backup = backup_at(&f.base, "acg_").await.unwrap();
    f.call("delete_view", json!({"id":views[0]["id"]}))
        .await
        .unwrap();
    let staged = tests::test_directory();
    copy_file(Path::new(&backup), &staged.join("acg.db")).unwrap();
    let (pool, lock) = open_library(&staged).await.unwrap();
    let mut conn = pool.acquire().await.unwrap();
    assert_eq!(
        dispatch(&mut conn, "list_saved_views", &json!({}), &staged, 2)
            .await
            .unwrap(),
        views
    );
    assert_eq!(
        query(&mut conn, "SELECT count(*) AS n FROM work_trash", &[])
            .await
            .unwrap()[0]["n"],
        1
    );
    drop(conn);
    pool.close().await;
    drop(lock);
}

#[tokio::test]
async fn activity_search_reaches_old_history_with_ties_dates_actions_and_literal_keywords() {
    let f = tests::Fixture::new().await;
    let id = f.insert("History").await;
    for i in 0..625 {
        f.call("increment_progress", json!({"id":id}))
            .await
            .unwrap();
        if i == 0 {
            sqlx::query("UPDATE activity_log SET detail='old literal %_ entry',created_at='2020-01-01T16:30:00Z' WHERE action='progress'").execute(&f.pool).await.unwrap();
        }
    }
    sqlx::query("UPDATE activity_log SET created_at='2026-01-01T00:00:00Z' WHERE action='progress' AND detail!='old literal %_ entry'").execute(&f.pool).await.unwrap();
    let mut ids = std::collections::HashSet::new();
    let mut cursor = Value::Null;
    loop {
        let page = f
            .call(
                "search_activity",
                json!({"action":"progress","limit":100,"cursor":cursor}),
            )
            .await
            .unwrap();
        for item in page["items"].as_array().unwrap() {
            assert!(ids.insert(item["id"].as_i64().unwrap()));
        }
        cursor = page["next"].clone();
        if cursor.is_null() {
            break;
        }
    }
    assert_eq!(ids.len(), 625);
    let old=f.call("search_activity",json!({"search":"%_","action":"progress","from":"2020-01-01T16:00:00Z","to":"2020-01-02T16:00:00Z"})).await.unwrap();
    assert_eq!(old["items"].as_array().unwrap().len(), 1);
    assert_eq!(old["items"][0]["detail"], "old literal %_ entry");
    assert!(f
        .call("search_activity", json!({"from":"bad"}))
        .await
        .is_err());
}
