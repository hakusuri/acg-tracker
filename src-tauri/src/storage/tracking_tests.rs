use super::*;

async fn progress_call(f: &tests::Fixture, op: &str, id: i64, mut args: Value) -> Result<Value> {
    let w = f.call("get_work", json!({"id":id})).await?;
    args["id"] = json!(id);
    args["expectedRevision"] = w["revision"].clone();
    f.call(op, args).await
}
async fn state(f: &tests::Fixture, id: i64) -> Value {
    f.call("get_progress", json!({"id":id})).await.unwrap()
}
async fn series_call(f: &tests::Fixture, op: &str, id: i64, mut args: Value) -> Result<Value> {
    let g = f.call("get_series", json!({"id":id})).await?;
    args["seriesId"] = json!(id);
    args["expectedRevision"] = g["group"]["revision"].clone();
    f.call(op, args).await
}
async fn new_work(f: &tests::Fixture, title: &str) -> i64 {
    f.call(
        "insert_work",
        json!({"input":{"title":title,"category":"anime","status":"watching"}}),
    )
    .await
    .unwrap()
    .as_i64()
    .unwrap()
}

#[tokio::test]
async fn granular_progress_keeps_legacy_dates_syncs_out_of_order_and_home_increment_and_undo() {
    let f = tests::Fixture::new().await;
    let id=f.call("insert_work",json!({"input":{"title":"Legacy progress","category":"anime","current_count":2,"total_count":5,"notes":"private notes","my_rating":9,"start_date":"2020-01-01"}})).await.unwrap().as_i64().unwrap();
    let before = f.call("get_work", json!({"id":id})).await.unwrap();
    progress_call(&f, "init_progress", id, json!({"count":5}))
        .await
        .unwrap();
    let p = state(&f, id).await;
    assert_eq!(p["current"], 2);
    assert_eq!(p["items"][0]["completed"], 1);
    assert_eq!(p["items"][1]["completion_source"], "legacy");
    assert!(p["items"][0]["completed_at"].is_null());
    progress_call(
        &f,
        "update_progress_item",
        id,
        json!({"itemId":p["items"][4]["id"],"patch":{"completed":true}}),
    )
    .await
    .unwrap();
    assert_eq!(state(&f, id).await["current"], 3);
    f.call("increment_progress", json!({"id":id}))
        .await
        .unwrap();
    let p = state(&f, id).await;
    assert_eq!(p["current"], 4);
    assert_eq!(p["items"][2]["completed"], 1);
    assert_eq!(p["items"][3]["completed"], 0);
    let changes = f.call("list_changes", json!({})).await.unwrap();
    f.call("undo_change", json!({"id":changes[0]["id"]}))
        .await
        .unwrap();
    let p = state(&f, id).await;
    assert_eq!(p["current"], 3);
    assert_eq!(p["items"][2]["completed"], 0);
    let after = f.call("get_work", json!({"id":id})).await.unwrap();
    for k in ["notes", "my_rating", "start_date", "status", "created_at"] {
        assert_eq!(after[k], before[k], "{k}");
    }
    assert!(f
        .call("update_work", json!({"id":id,"patch":{"current_count":4}}))
        .await
        .is_err());
    f.call(
        "update_work",
        json!({"id":id,"patch":{"notes":"metadata still editable"}}),
    )
    .await
    .unwrap();
    assert!(sqlx::query("UPDATE works SET current_count=99 WHERE id=?")
        .bind(id)
        .execute(&f.pool)
        .await
        .is_err());
}

#[tokio::test]
async fn volumes_chapters_and_routes_keep_units_and_validate_dates_and_stale_edits() {
    let f = tests::Fixture::new().await;
    for (category, unit) in [
        ("manga", "volume"),
        ("manga", "chapter"),
        ("light_novel", "volume"),
        ("galgame", "route"),
    ] {
        let id=f.call("insert_work",json!({"input":{"title":format!("{category}-{unit}"),"category":category,"count_unit":unit,"current_count":1}})).await.unwrap().as_i64().unwrap();
        progress_call(&f, "init_progress", id, json!({"count":3}))
            .await
            .unwrap();
        let p = state(&f, id).await;
        assert_eq!(p["kind"], unit);
        let item = p["items"][1]["id"].clone();
        progress_call(&f,"update_progress_item",id,json!({"itemId":item,"patch":{"title":"角色线 / 特别篇","group_title":"第一部分","notes":"ending notes","completed":true,"completed_at":"2024-02-29"}})).await.unwrap();
        assert!(f.call("update_progress_item",json!({"id":id,"itemId":item,"expectedRevision":p["revision"],"patch":{"title":"stale"}})).await.is_err());
        let before = state(&f, id).await;
        assert!(progress_call(
            &f,
            "update_progress_item",
            id,
            json!({"itemId":item,"patch":{"title":"should roll back","completed_at":"2026-02-30"}})
        )
        .await
        .is_err());
        assert_eq!(state(&f, id).await, before);
        assert!(f
            .call("get_progress", json!({"id":id,"expectedLibraryId":"other"}))
            .await
            .is_err());
    }
}

#[tokio::test]
async fn item_add_remove_reorder_and_metadata_undo_keep_summary_and_unknown_dates() {
    let f = tests::Fixture::new().await;
    let id = new_work(&f, "Operations").await;
    progress_call(&f, "init_progress", id, json!({"count":3}))
        .await
        .unwrap();
    let original = state(&f, id).await;
    progress_call(
        &f,
        "move_progress_item",
        id,
        json!({"itemId":original["items"][2]["id"],"direction":-1}),
    )
    .await
    .unwrap();
    assert_eq!(
        state(&f, id).await["items"][1]["id"],
        original["items"][2]["id"]
    );
    let h = f.call("list_changes", json!({})).await.unwrap();
    f.call("undo_change", json!({"id":h[0]["id"]}))
        .await
        .unwrap();
    assert_eq!(state(&f, id).await["items"], original["items"]);
    progress_call(
        &f,
        "fill_progress",
        id,
        json!({"count":2,"completed_at":null}),
    )
    .await
    .unwrap();
    let filled = state(&f, id).await;
    assert_eq!(filled["current"], 2);
    assert!(filled["items"][1]["completed_at"].is_null());
    progress_call(
        &f,
        "delete_progress_item",
        id,
        json!({"itemId":filled["items"][0]["id"]}),
    )
    .await
    .unwrap();
    assert_eq!(state(&f, id).await["current"], 1);
    assert_eq!(state(&f, id).await["total"], 2);
    let h = f.call("list_changes", json!({})).await.unwrap();
    f.call("undo_change", json!({"id":h[0]["id"]}))
        .await
        .unwrap();
    assert_eq!(state(&f, id).await["items"], filled["items"]);
    progress_call(
        &f,
        "add_progress_item",
        id,
        json!({"title":"Extra","group_title":"OVA","notes":"note"}),
    )
    .await
    .unwrap();
    assert_eq!(state(&f, id).await["total"], 4);
    let h = f.call("list_changes", json!({})).await.unwrap();
    f.call("undo_change", json!({"id":h[0]["id"]}))
        .await
        .unwrap();
    assert_eq!(state(&f, id).await["total"], 3);
    let item = filled["items"][0]["id"].clone();
    progress_call(
        &f,
        "update_progress_item",
        id,
        json!({"itemId":item,"patch":{"notes":"new note"}}),
    )
    .await
    .unwrap();
    let h = f.call("list_changes", json!({})).await.unwrap();
    f.call("undo_change", json!({"id":h[0]["id"]}))
        .await
        .unwrap();
    assert_eq!(state(&f, id).await["items"][0]["notes"], "");
}

#[tokio::test]
async fn old_counter_undo_cannot_desynchronize_new_details_and_item_conflicts_preserve_input() {
    let f = tests::Fixture::new().await;
    let id = new_work(&f, "Old undo").await;
    f.call("increment_progress", json!({"id":id}))
        .await
        .unwrap();
    let old = f.call("list_changes", json!({})).await.unwrap();
    progress_call(&f, "init_progress", id, json!({"count":3}))
        .await
        .unwrap();
    assert!(f
        .call("undo_change", json!({"id":old[0]["id"]}))
        .await
        .is_err());
    let p = state(&f, id).await;
    progress_call(
        &f,
        "update_progress_item",
        id,
        json!({"itemId":p["items"][1]["id"],"patch":{"completed":true}}),
    )
    .await
    .unwrap();
    let h = f.call("list_changes", json!({})).await.unwrap();
    progress_call(
        &f,
        "update_progress_item",
        id,
        json!({"itemId":p["items"][1]["id"],"patch":{"title":"later title"}}),
    )
    .await
    .unwrap();
    let before = state(&f, id).await;
    assert!(f
        .call("undo_change", json!({"id":h[0]["id"]}))
        .await
        .is_err());
    assert_eq!(state(&f, id).await, before);
}

#[tokio::test]
async fn typed_relations_are_directional_unique_and_cannot_form_derivation_cycles() {
    let f = tests::Fixture::new().await;
    let a = new_work(&f, "Original").await;
    let b = new_work(&f, "Adaptation").await;
    let c = new_work(&f, "Sequel").await;
    f.call(
        "add_relation",
        json!({"workId":b,"targetId":a,"kind":"original","note":"adapted volumes 1-3"}),
    )
    .await
    .unwrap();
    f.call(
        "add_relation",
        json!({"workId":b,"targetId":c,"kind":"sequel"}),
    )
    .await
    .unwrap();
    let r = f.call("get_relations", json!({"workId":a})).await.unwrap();
    assert_eq!(r["relations"][0]["from_work_id"], a);
    assert_eq!(r["relations"][0]["target_id"], b);
    assert!(f
        .call(
            "add_relation",
            json!({"workId":c,"targetId":a,"kind":"sequel"})
        )
        .await
        .is_err());
    assert!(f
        .call(
            "add_relation",
            json!({"workId":a,"targetId":b,"kind":"adaptation"})
        )
        .await
        .is_err());
    assert!(f
        .call(
            "add_relation",
            json!({"workId":a,"targetId":a,"kind":"related"})
        )
        .await
        .is_err());
    f.call(
        "add_relation",
        json!({"workId":a,"targetId":c,"kind":"related"}),
    )
    .await
    .unwrap();
    assert!(f
        .call(
            "add_relation",
            json!({"workId":c,"targetId":a,"kind":"related"})
        )
        .await
        .is_err());
}

#[tokio::test]
async fn series_order_is_independent_revision_checked_and_membership_removal_keeps_works() {
    let f = tests::Fixture::new().await;
    let a = new_work(&f, "A").await;
    let b = new_work(&f, "B").await;
    let id=f.call("save_series",json!({"name":"Custom watching order","description":"OVA before season two","workId":a})).await.unwrap().as_i64().unwrap();
    series_call(
        &f,
        "add_series_member",
        id,
        json!({"workId":b,"note":"watch second"}),
    )
    .await
    .unwrap();
    let before = f.call("get_series", json!({"id":id})).await.unwrap();
    series_call(
        &f,
        "move_series_member",
        id,
        json!({"workId":b,"direction":-1}),
    )
    .await
    .unwrap();
    assert_eq!(
        f.call("get_series", json!({"id":id})).await.unwrap()["members"][0]["id"],
        b
    );
    assert!(f
        .call(
            "remove_series_member",
            json!({"seriesId":id,"workId":a,"expectedRevision":before["group"]["revision"]})
        )
        .await
        .is_err());
    assert!(series_call(&f, "delete_series", id, json!({}))
        .await
        .is_err());
    series_call(&f, "remove_series_member", id, json!({"workId":a}))
        .await
        .unwrap();
    assert!(!f.call("get_work", json!({"id":a})).await.unwrap().is_null());
    series_call(
        &f,
        "update_series_member",
        id,
        json!({"workId":b,"note":"new order note"}),
    )
    .await
    .unwrap();
    assert_eq!(
        f.call("get_series", json!({"id":id})).await.unwrap()["members"][0]["note"],
        "new order note"
    );
}

#[tokio::test]
async fn recycle_bin_restores_details_and_deferred_edges_without_overwriting_changed_order() {
    let f = tests::Fixture::new().await;
    let a = new_work(&f, "A").await;
    let b = new_work(&f, "B").await;
    let c = new_work(&f, "C").await;
    progress_call(&f, "init_progress", a, json!({"count":3}))
        .await
        .unwrap();
    progress_call(
        &f,
        "fill_progress",
        a,
        json!({"count":2,"completed_at":"2020-01-02"}),
    )
    .await
    .unwrap();
    let p = state(&f, a).await;
    f.call(
        "add_relation",
        json!({"workId":a,"targetId":b,"kind":"sequel","note":"keep this edge"}),
    )
    .await
    .unwrap();
    let g = f
        .call("save_series", json!({"name":"Franchise","workId":a}))
        .await
        .unwrap()
        .as_i64()
        .unwrap();
    for work in [b, c] {
        series_call(
            &f,
            "add_series_member",
            g,
            json!({"workId":work,"note":"keep order note"}),
        )
        .await
        .unwrap();
    }
    f.call("delete_work", json!({"id":a})).await.unwrap();
    series_call(
        &f,
        "move_series_member",
        g,
        json!({"workId":c,"direction":-1}),
    )
    .await
    .unwrap();
    f.call("delete_work", json!({"id":b})).await.unwrap();
    let trash = f.call("list_trash", json!({})).await.unwrap();
    let a_trash = trash
        .as_array()
        .unwrap()
        .iter()
        .find(|r| r["work_id"] == a)
        .unwrap();
    let report = f
        .call("restore_work", json!({"id":a_trash["id"]}))
        .await
        .unwrap();
    assert_eq!(report["pending"], 1);
    assert_eq!(state(&f, a).await["items"], p["items"]);
    assert_eq!(state(&f, a).await["current"], 2);
    let b_trash = trash
        .as_array()
        .unwrap()
        .iter()
        .find(|r| r["work_id"] == b)
        .unwrap();
    f.call("restore_work", json!({"id":b_trash["id"]}))
        .await
        .unwrap();
    let relation = f.call("get_relations", json!({"workId":a})).await.unwrap();
    assert_eq!(relation["relations"][0]["note"], "keep this edge");
    assert_eq!(relation["pending"], 0);
    let order = f.call("get_series", json!({"id":g})).await.unwrap();
    assert_eq!(order["members"][0]["id"], a);
    assert_eq!(order["members"][1]["id"], c);
    assert_eq!(order["members"][2]["id"], b);
    f.call(
        "delete_relation",
        json!({"workId":a,"relationId":relation["relations"][0]["id"]}),
    )
    .await
    .unwrap();
    f.call("delete_work", json!({"id":c})).await.unwrap();
    let t = f.call("list_trash", json!({})).await.unwrap();
    f.call("restore_work", json!({"id":t[0]["id"]}))
        .await
        .unwrap();
    assert!(
        f.call("get_relations", json!({"workId":a})).await.unwrap()["relations"]
            .as_array()
            .unwrap()
            .is_empty()
    );
    assert!(sqlx::query("PRAGMA foreign_key_check")
        .fetch_all(&f.pool)
        .await
        .unwrap()
        .is_empty());
}

#[tokio::test]
async fn version_two_organization_and_old_trash_payloads_survive_additive_upgrade() {
    let f = tests::Fixture::new().await;
    let a = new_work(&f, "Retained").await;
    let b = new_work(&f, "Old recycled").await;
    f.call(
        "save_view",
        json!({"name":"Saved rule","filters":{"status":"watching"}}),
    )
    .await
    .unwrap();
    f.call(
        "update_work",
        json!({"id":a,"patch":{"notes":"legacy note"}}),
    )
    .await
    .unwrap();
    f.call("delete_work", json!({"id":b})).await.unwrap();
    sqlx::query("UPDATE work_trash SET payload=json_remove(payload,'$.extras')")
        .execute(&f.pool)
        .await
        .unwrap();
    let trash = f.call("list_trash", json!({})).await.unwrap();
    let views = f.call("list_saved_views", json!({})).await.unwrap();
    let base = f.base.clone();
    sqlx::query("DROP TRIGGER works_detail_consistency")
        .execute(&f.pool)
        .await
        .unwrap();
    for table in [
        "work_relations",
        "series_members",
        "series_groups",
        "progress_items",
        "progress_tracks",
    ] {
        sqlx::query(&format!("DROP TABLE {table}"))
            .execute(&f.pool)
            .await
            .unwrap();
    }
    sqlx::query("ALTER TABLE work_trash DROP COLUMN restored_at")
        .execute(&f.pool)
        .await
        .unwrap();
    sqlx::query("PRAGMA user_version=2")
        .execute(&f.pool)
        .await
        .unwrap();
    f.pool.close().await;
    drop(f);
    let (pool, lock) = open_library(&base).await.unwrap();
    let mut tx = pool.begin().await.unwrap();
    assert_eq!(
        dispatch(&mut tx, "list_saved_views", &json!({}), &base, 1)
            .await
            .unwrap(),
        views
    );
    assert_eq!(
        dispatch(&mut tx, "list_trash", &json!({}), &base, 1)
            .await
            .unwrap(),
        trash
    );
    dispatch(
        &mut tx,
        "restore_work",
        &json!({"id":trash[0]["id"]}),
        &base,
        1,
    )
    .await
    .unwrap();
    assert_eq!(
        dispatch(&mut tx, "get_work", &json!({"id":b}), &base, 1)
            .await
            .unwrap()["title"],
        "Old recycled"
    );
    let h = dispatch(&mut tx, "list_changes", &json!({}), &base, 1)
        .await
        .unwrap();
    dispatch(&mut tx, "undo_change", &json!({"id":h[0]["id"]}), &base, 1)
        .await
        .unwrap();
    assert_eq!(
        dispatch(&mut tx, "get_work", &json!({"id":a}), &base, 1)
            .await
            .unwrap()["notes"],
        ""
    );
    tx.commit().await.unwrap();
    pool.close().await;
    drop(lock);
}

#[tokio::test]
async fn database_backup_retains_progress_relations_and_series_order() {
    let f = tests::Fixture::new().await;
    let a = new_work(&f, "A").await;
    let b = new_work(&f, "B").await;
    progress_call(&f, "init_progress", a, json!({"count":2}))
        .await
        .unwrap();
    progress_call(
        &f,
        "fill_progress",
        a,
        json!({"count":1,"completed_at":null}),
    )
    .await
    .unwrap();
    let g = f
        .call("save_series", json!({"name":"Backed up series","workId":a}))
        .await
        .unwrap();
    series_call(
        &f,
        "add_series_member",
        g.as_i64().unwrap(),
        json!({"workId":b,"note":"second"}),
    )
    .await
    .unwrap();
    f.call(
        "add_relation",
        json!({"workId":a,"targetId":b,"kind":"sequel"}),
    )
    .await
    .unwrap();
    let backup = backup_at(&f.base, "acg_").await.unwrap();
    let target = tests::test_directory();
    copy_file(&backup, &target.join("acg.db")).unwrap();
    let (pool, lock) = open_library(&target).await.unwrap();
    let mut conn = pool.acquire().await.unwrap();
    let progress = dispatch(&mut conn, "get_progress", &json!({"id":a}), &target, 1)
        .await
        .unwrap();
    assert_eq!(progress["current"], 1);
    assert!(progress["items"][0]["completed_at"].is_null());
    let series = dispatch(&mut conn, "get_series", &json!({"id":g}), &target, 1)
        .await
        .unwrap();
    assert_eq!(series["members"][1]["note"], "second");
    let relation = dispatch(&mut conn, "get_relations", &json!({"workId":a}), &target, 1)
        .await
        .unwrap();
    assert_eq!(relation["relations"][0]["target_id"], b);
    drop(conn);
    pool.close().await;
    drop(lock);
}
