use super::*;

#[tokio::test]
async fn card_projection_omits_long_text_and_retains_detail_and_concurrency_context() {
    let f = tests::Fixture::new().await;
    let id=f.call("insert_work",json!({"input":{"title":"Large","category":"anime","status":"watching","synopsis":"简介".repeat(5000),"notes":"笔记".repeat(5000)}})).await.unwrap().as_i64().unwrap();
    let cards = f.call("list_work_cards", json!({})).await.unwrap();
    assert_eq!(cards[0]["id"], id);
    assert!(cards[0]["library_id"].is_string());
    assert_eq!(cards[0]["library_generation"], 1);
    assert!(serde_json::to_vec(&cards).unwrap().len() < 1500);
    let detail = f.call("get_work", json!({"id":id})).await.unwrap();
    assert_eq!(
        detail["synopsis"].as_str().unwrap().len(),
        "简介".repeat(5000).len()
    );
    assert_eq!(
        detail["notes"].as_str().unwrap().len(),
        "笔记".repeat(5000).len()
    );
}

#[tokio::test]
async fn server_statistics_preserve_ratings_units_unknown_totals_and_completed_rules() {
    let f = tests::Fixture::new().await;
    for input in [
        json!({"title":"Anime","category":"anime","status":"completed","current_count":3,"total_count":null,"rating":9,"my_rating":7,"year":2025,"season":"autumn"}),
        json!({"title":"Chapters","category":"manga","status":"watching","current_count":200,"count_unit":"chapter","rating":8}),
        json!({"title":"Novel","category":"light_novel","status":"watching","current_count":2}),
        json!({"title":"Completed unknown manga","category":"manga","status":"completed","current_count":2}),
        json!({"title":"Game","category":"galgame","status":"planned","playtime_minutes":30}),
    ] {
        f.call("insert_work", json!({"input":input})).await.unwrap();
    }
    let stats = f.call("work_stats", json!({})).await.unwrap();
    assert_eq!(stats["totals"]["total"], 5);
    assert_eq!(stats["totals"]["watching"], 2);
    assert_eq!(stats["totals"]["completed"], 2);
    assert_eq!(stats["totals"]["avg"], 7.5);
    let categories = stats["categories"].as_array().unwrap();
    for (name, minutes) in [
        ("anime", 72),
        ("manga", 0),
        ("light_novel", 480),
        ("galgame", 30),
    ] {
        assert_eq!(
            categories.iter().find(|r| r["category"] == name).unwrap()["minutes"]
                .as_f64()
                .unwrap(),
            f64::from(minutes)
        );
    }
    assert_eq!(stats["seasons"][0]["season"], "autumn");
}

#[tokio::test]
async fn health_preview_is_read_only_even_with_external_legacy_assets_and_rejects_unsafe_paths() {
    let f = tests::Fixture::new().await;
    let id = f.insert("Legacy asset").await;
    let outside = tests::test_directory().join("outside.png");
    fs::write(&outside, b"original image").unwrap();
    sqlx::query("UPDATE works SET cover_path=? WHERE id=?")
        .bind(outside.to_string_lossy().as_ref())
        .bind(id)
        .execute(&f.pool)
        .await
        .unwrap();
    let original = f.call("get_work", json!({"id":id})).await.unwrap();
    let args = json!({"id":id,"patch":{"title":"Reviewed"},"expectedRevision":original["revision"],"expectedLibraryId":original["library_id"],"expectedGeneration":1});
    let mut readonly = connect(&f.base.join("acg.db"), false, true).await.unwrap();
    execute(&mut readonly, "PRAGMA query_only=ON", &[])
        .await
        .unwrap();
    let plan = health::preview(
        &mut readonly,
        &args,
        &f.base,
        original["library_id"].as_str().unwrap(),
        1,
    )
    .await
    .unwrap();
    assert_eq!(plan["changes"][0]["after"], "Reviewed");
    readonly.close().await.unwrap();
    assert_eq!(
        f.call("get_work", json!({"id":id})).await.unwrap(),
        original
    );
    assert!(!f.base.join("covers").exists());
    let mut unsafe_args = args;
    unsafe_args["patch"] = json!({"cover_path":outside});
    assert!(f.call("preview_repair", unsafe_args).await.is_err());
    assert_eq!(fs::read(outside).unwrap(), b"original image");
}

#[tokio::test]
async fn repair_preview_and_apply_reject_stale_versions_and_changed_tokens() {
    let f = tests::Fixture::new().await;
    let id = f.insert("Original").await;
    let original = f.call("get_work", json!({"id":id})).await.unwrap();
    let args = json!({"id":id,"patch":{"title":"Reviewed"},"expectedRevision":original["revision"],"expectedLibraryId":original["library_id"],"expectedGeneration":1});
    let plan = f.call("preview_repair", args.clone()).await.unwrap();
    let mut apply = args.clone();
    apply["previewToken"] = json!("tampered");
    assert!(f.call("apply_repair", apply.clone()).await.is_err());
    apply["previewToken"] = plan["token"].clone();
    apply["patch"] = plan["patch"].clone();
    f.call("apply_repair", apply.clone()).await.unwrap();
    assert_eq!(
        f.call("get_work", json!({"id":id})).await.unwrap()["title"],
        "Reviewed"
    );
    assert!(f.call("apply_repair", apply).await.is_err());
    assert!(f.call("preview_repair", args).await.is_err());
}

#[tokio::test]
async fn health_analysis_reports_historical_conflicts_without_deduplicating_or_modifying_rows() {
    let base = tests::test_directory();
    let rows = vec![
        json!({"id":1,"title":"Old one","category":"anime","status":"planned","bangumi_id":7,"mal_id":1,"season":"fall","start_date":"2025-02-30","current_count":14,"total_count":12,"cover_path":"covers/missing.png"}),
        json!({"id":2,"title":"Old two","category":"anime","status":"planned","bangumi_id":7,"mal_id":2}),
        json!({"id":3,"title":"Manga","category":"manga","status":"planned","mal_id":1}),
    ];
    let original = rows.clone();
    let report = health::analyze(
        rows,
        &base,
        "library",
        1,
        vec![json!({"quick_check":"ok"})],
        vec![],
    );
    assert_eq!(report["works"], 3);
    assert_eq!(report["readOnly"], true);
    assert_eq!(report["issueCounts"]["duplicate_source"], 1);
    for code in ["season", "date", "progress_exceeds_total", "missing_cover"] {
        assert_eq!(report["issueCounts"][code], 1);
    }
    assert_eq!(original[0]["bangumi_id"], 7);
    assert!(!base.join("covers").exists());
}

#[test]
fn health_managed_covers_use_canonical_paths_and_units_match_their_category() {
    let base = tests::test_directory();
    fs::create_dir_all(base.join("covers")).unwrap();
    fs::write(base.join("covers/local.png"), b"image").unwrap();
    let row = json!({"id":1,"title":"Managed","category":"anime","status":"planned","cover_path":"covers/local.png","count_unit":"episode"});
    let good = health::analyze(
        vec![row.clone()],
        &base.canonicalize().unwrap(),
        "library",
        1,
        vec![json!({"quick_check":"ok"})],
        vec![],
    );
    assert_eq!(good["issueCount"], 0);
    let mut mismatched = row;
    mismatched["count_unit"] = json!("volume");
    let report = health::analyze(
        vec![mismatched],
        &base,
        "library",
        1,
        vec![json!({"quick_check":"ok"})],
        vec![],
    );
    assert_eq!(report["issueCounts"]["count_unit"], 1);
    assert!(report["issueCounts"]["external_cover"].is_null());
}

#[tokio::test]
async fn legacy_empty_season_is_unassigned_in_aggregated_statistics() {
    let f = tests::Fixture::new().await;
    let id=f.call("insert_work",json!({"input":{"title":"Legacy unknown season","category":"anime","status":"planned","year":2024}})).await.unwrap();
    // Simulate a historical row without weakening constraints outside this fixture.
    sqlx::query("DROP TRIGGER works_validate_update")
        .execute(&f.pool)
        .await
        .unwrap();
    sqlx::query("UPDATE works SET season='' WHERE id=?")
        .bind(id.as_i64().unwrap())
        .execute(&f.pool)
        .await
        .unwrap();
    let stats = f.call("work_stats", json!({})).await.unwrap();
    assert_eq!(stats["totals"]["total"], 1);
    assert!(stats["seasons"].as_array().unwrap().is_empty());
}
