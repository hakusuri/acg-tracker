use super::*;

pub(super) async fn cards(
    conn: &mut SqliteConnection,
    base: &Path,
    library_id: &str,
    generation: u64,
) -> Result<Value> {
    let rows=query(conn,"SELECT id,revision,title,category,year,season,status,total_count,current_count,count_unit,rating,my_rating,tags,cover_path,cover_url,created_at,updated_at,bangumi_id FROM works ORDER BY created_at DESC,id DESC",&[]).await?;
    Ok(json!(rows
        .into_iter()
        .map(|row| present_work(row, base, library_id, generation))
        .collect::<Vec<_>>()))
}

pub(super) async fn stats(conn: &mut SqliteConnection) -> Result<Value> {
    let totals=query(conn,"SELECT COUNT(*) AS total,COALESCE(SUM(status='watching'),0) AS watching,COALESCE(SUM(status='completed'),0) AS completed,AVG(COALESCE(my_rating,rating)) AS avg FROM works",&[]).await?;
    let categories=query(conn,"SELECT category,COUNT(*) AS value,COALESCE(SUM(CASE WHEN count_unit='chapter' THEN 0 WHEN category='anime' THEN 24*COALESCE(CASE WHEN status='completed' THEN total_count ELSE current_count END,current_count,0) WHEN category='manga' THEN 150*COALESCE(CASE WHEN status='completed' THEN total_count ELSE current_count END,0) WHEN category='light_novel' THEN 240*COALESCE(CASE WHEN status='completed' THEN total_count ELSE current_count END,0) ELSE COALESCE(playtime_minutes,0) END),0) AS minutes FROM works GROUP BY category",&[]).await?;
    let states = query(
        conn,
        "SELECT status,COUNT(*) AS value FROM works GROUP BY status",
        &[],
    )
    .await?;
    let years=query(conn,"SELECT year,COUNT(*) AS value FROM works WHERE year IS NOT NULL GROUP BY year ORDER BY year DESC",&[]).await?;
    let seasons=query(conn,"SELECT year,CASE WHEN season='fall' THEN 'autumn' ELSE season END AS season,COUNT(*) AS value FROM works WHERE category='anime' AND year IS NOT NULL AND season IS NOT NULL AND season!='' GROUP BY year,CASE WHEN season='fall' THEN 'autumn' ELSE season END",&[]).await?;
    Ok(
        json!({"totals":totals.first(),"categories":categories,"states":states,"years":years,"seasons":seasons}),
    )
}
