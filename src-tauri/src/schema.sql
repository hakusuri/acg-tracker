-- Additive v2 tables; existing works and legacy columns remain intact.
CREATE TABLE IF NOT EXISTS work_trash (
  id INTEGER PRIMARY KEY AUTOINCREMENT, work_id INTEGER NOT NULL,
  title TEXT NOT NULL, payload TEXT NOT NULL, deleted_at TEXT NOT NULL, restored_at TEXT
);
CREATE TABLE IF NOT EXISTS work_changes (
  id INTEGER PRIMARY KEY AUTOINCREMENT, label TEXT NOT NULL, payload TEXT NOT NULL,
  created_at TEXT NOT NULL, undone_at TEXT
);
CREATE TABLE IF NOT EXISTS saved_views (
  id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL UNIQUE,
  filters TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS works (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  title TEXT NOT NULL,
  category TEXT NOT NULL,
  year INTEGER,
  season TEXT,
  status TEXT NOT NULL DEFAULT 'planned',
  total_count INTEGER,
  current_count INTEGER DEFAULT 0,
  count_unit TEXT,
  rating REAL,
  my_rating REAL,
  synopsis TEXT,
  tags TEXT,
  notes TEXT,
  cover_path TEXT,
  cover_url TEXT,
  links TEXT,
  source TEXT DEFAULT 'manual',
  start_date TEXT,
  end_date TEXT,
  playtime_minutes REAL DEFAULT 0,
  game_path TEXT,
  bangumi_id INTEGER,
  vndb_id TEXT,
  mal_id INTEGER,
  anilist_id INTEGER,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 0,
  playtime_seconds INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS progress_tracks (
  work_id INTEGER PRIMARY KEY REFERENCES works(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK(kind IN ('episode','volume','chapter','route')),
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS progress_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  work_id INTEGER NOT NULL REFERENCES progress_tracks(work_id) ON DELETE CASCADE,
  position INTEGER NOT NULL CHECK(position>0), title TEXT NOT NULL,
  group_title TEXT NOT NULL DEFAULT '', notes TEXT NOT NULL DEFAULT '',
  completed INTEGER NOT NULL DEFAULT 0 CHECK(completed IN (0,1)),
  completed_at TEXT, completion_source TEXT NOT NULL DEFAULT 'manual' CHECK(completion_source IN ('legacy','manual')),
  UNIQUE(work_id,position), CHECK(completed=1 OR completed_at IS NULL)
);
CREATE TABLE IF NOT EXISTS series_groups (
  id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL UNIQUE,
  description TEXT NOT NULL DEFAULT '', revision INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS series_members (
  series_id INTEGER NOT NULL REFERENCES series_groups(id) ON DELETE CASCADE,
  work_id INTEGER NOT NULL REFERENCES works(id) ON DELETE CASCADE,
  position INTEGER NOT NULL CHECK(position>0), note TEXT NOT NULL DEFAULT '',
  PRIMARY KEY(series_id,work_id), UNIQUE(series_id,position)
);
CREATE TABLE IF NOT EXISTS work_relations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  from_work_id INTEGER NOT NULL REFERENCES works(id) ON DELETE CASCADE,
  to_work_id INTEGER NOT NULL REFERENCES works(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK(kind IN ('sequel','adaptation','side_story','fd','related')),
  note TEXT NOT NULL DEFAULT '', CHECK(from_work_id!=to_work_id),
  UNIQUE(from_work_id,to_work_id,kind)
);
CREATE INDEX IF NOT EXISTS idx_relation_target ON work_relations(to_work_id);
CREATE INDEX IF NOT EXISTS idx_members_work ON series_members(work_id);
CREATE TRIGGER IF NOT EXISTS works_detail_consistency BEFORE UPDATE ON works
WHEN EXISTS(SELECT 1 FROM progress_tracks WHERE work_id=NEW.id) BEGIN
  SELECT RAISE(ABORT, 'detailed progress summary mismatch') WHERE
    NEW.category IS NOT OLD.category OR NEW.count_unit IS NOT (SELECT kind FROM progress_tracks WHERE work_id=NEW.id)
    OR COALESCE(NEW.current_count,0)!=(SELECT COALESCE(SUM(completed),0) FROM progress_items WHERE work_id=NEW.id)
    OR COALESCE(NEW.total_count,-1)!=(SELECT COUNT(*) FROM progress_items WHERE work_id=NEW.id);
END;
CREATE TABLE IF NOT EXISTS activity_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT, work_id INTEGER,
  action TEXT NOT NULL, detail TEXT, created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS play_sessions (
  id INTEGER PRIMARY KEY AUTOINCREMENT, work_id INTEGER NOT NULL,
  started_at TEXT NOT NULL, ended_at TEXT, duration_seconds INTEGER, session_key TEXT
);
CREATE TABLE IF NOT EXISTS library_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS active_timers (
  work_id INTEGER PRIMARY KEY REFERENCES works(id) ON DELETE CASCADE,
  session_key TEXT NOT NULL UNIQUE, game_path TEXT NOT NULL,
  started_at TEXT NOT NULL, last_seen_ms INTEGER NOT NULL,
  elapsed_ms INTEGER NOT NULL DEFAULT 0 CHECK (elapsed_ms >= 0), observer_id TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_works_category ON works(category);
CREATE INDEX IF NOT EXISTS idx_works_year ON works(year);
CREATE INDEX IF NOT EXISTS idx_works_status ON works(status);
CREATE INDEX IF NOT EXISTS idx_works_bangumi ON works(bangumi_id);
CREATE INDEX IF NOT EXISTS idx_works_vndb ON works(vndb_id);
CREATE INDEX IF NOT EXISTS idx_works_mal ON works(mal_id, category);
CREATE INDEX IF NOT EXISTS idx_works_anilist ON works(anilist_id);
CREATE INDEX IF NOT EXISTS idx_activity_created ON activity_log(created_at);
CREATE INDEX IF NOT EXISTS idx_activity_cursor ON activity_log(created_at DESC,id DESC);
CREATE INDEX IF NOT EXISTS idx_sessions_work ON play_sessions(work_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_session_key ON play_sessions(session_key) WHERE session_key IS NOT NULL;
CREATE TRIGGER IF NOT EXISTS works_delete_relations AFTER DELETE ON works BEGIN
  DELETE FROM play_sessions WHERE work_id = OLD.id;
  DELETE FROM active_timers WHERE work_id = OLD.id;
  UPDATE activity_log SET work_id = NULL WHERE work_id = OLD.id;
END;
CREATE TRIGGER IF NOT EXISTS works_legacy_minutes_sync AFTER UPDATE OF playtime_minutes ON works
WHEN NEW.playtime_minutes IS NOT OLD.playtime_minutes AND NEW.playtime_seconds=OLD.playtime_seconds BEGIN
  UPDATE works SET playtime_seconds=CAST(ROUND(COALESCE(NEW.playtime_minutes,0)*60) AS INTEGER) WHERE id=NEW.id;
END;
CREATE TRIGGER IF NOT EXISTS works_legacy_revision_sync AFTER UPDATE ON works
WHEN NEW.revision=OLD.revision BEGIN
  UPDATE works SET revision=revision+1 WHERE id=NEW.id;
END;
CREATE TRIGGER IF NOT EXISTS sessions_require_work BEFORE INSERT ON play_sessions BEGIN
  SELECT RAISE(ABORT, 'session work does not exist') WHERE NOT EXISTS (SELECT 1 FROM works WHERE id=NEW.work_id);
  SELECT RAISE(ABORT, 'invalid session duration') WHERE NEW.duration_seconds IS NOT NULL AND (NEW.duration_seconds < 0 OR typeof(NEW.duration_seconds) != 'integer');
END;
CREATE TRIGGER IF NOT EXISTS activity_require_work BEFORE INSERT ON activity_log BEGIN
  SELECT RAISE(ABORT, 'activity work does not exist') WHERE NEW.work_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM works WHERE id=NEW.work_id);
END;
CREATE TRIGGER IF NOT EXISTS works_validate_insert BEFORE INSERT ON works BEGIN
  SELECT RAISE(ABORT, 'invalid progress unit') WHERE NEW.count_unit IS NOT NULL AND NEW.count_unit NOT IN ('episode','volume','chapter','route');
  SELECT RAISE(ABORT, 'invalid work title') WHERE typeof(NEW.title)!='text' OR length(trim(NEW.title))=0;
  SELECT RAISE(ABORT, 'invalid category') WHERE NEW.category NOT IN ('anime','manga','light_novel','galgame');
  SELECT RAISE(ABORT, 'invalid status') WHERE NEW.status NOT IN ('planned','watching','completed','on_hold','dropped');
  SELECT RAISE(ABORT, 'invalid season') WHERE NEW.season IS NOT NULL AND (NEW.category!='anime' OR NEW.season NOT IN ('winter','spring','summer','autumn'));
  SELECT RAISE(ABORT, 'invalid rating') WHERE (NEW.rating IS NOT NULL AND (typeof(NEW.rating) NOT IN ('integer','real') OR NEW.rating<0 OR NEW.rating>10)) OR (NEW.my_rating IS NOT NULL AND (typeof(NEW.my_rating) NOT IN ('integer','real') OR NEW.my_rating<0 OR NEW.my_rating>10));
  SELECT RAISE(ABORT, 'invalid progress') WHERE (NEW.current_count IS NOT NULL AND (typeof(NEW.current_count)!='integer' OR NEW.current_count<0)) OR (NEW.total_count IS NOT NULL AND (typeof(NEW.total_count)!='integer' OR NEW.total_count<0));
  SELECT RAISE(ABORT, 'invalid playtime') WHERE NEW.playtime_minutes<0 OR NEW.playtime_seconds<0;
  SELECT RAISE(ABORT, 'duplicate Bangumi ID') WHERE NEW.bangumi_id IS NOT NULL AND EXISTS(SELECT 1 FROM works WHERE bangumi_id=NEW.bangumi_id);
  SELECT RAISE(ABORT, 'duplicate VNDB ID') WHERE COALESCE(NEW.vndb_id,'')!='' AND EXISTS(SELECT 1 FROM works WHERE vndb_id=NEW.vndb_id);
  SELECT RAISE(ABORT, 'duplicate MAL ID in media scope') WHERE NEW.mal_id IS NOT NULL AND EXISTS(SELECT 1 FROM works WHERE mal_id=NEW.mal_id AND (category='anime')=(NEW.category='anime'));
  SELECT RAISE(ABORT, 'duplicate AniList ID') WHERE NEW.anilist_id IS NOT NULL AND EXISTS(SELECT 1 FROM works WHERE anilist_id=NEW.anilist_id);
END;
-- Check changed fields only: preserve irregular historical values for manual review.
CREATE TRIGGER IF NOT EXISTS works_validate_update BEFORE UPDATE ON works BEGIN
  SELECT RAISE(ABORT, 'invalid progress unit') WHERE NEW.count_unit IS NOT OLD.count_unit AND NEW.count_unit IS NOT NULL AND NEW.count_unit NOT IN ('episode','volume','chapter','route');
  SELECT RAISE(ABORT, 'invalid work title') WHERE NEW.title IS NOT OLD.title AND (typeof(NEW.title)!='text' OR length(trim(NEW.title))=0);
  SELECT RAISE(ABORT, 'invalid category') WHERE NEW.category IS NOT OLD.category AND NEW.category NOT IN ('anime','manga','light_novel','galgame');
  SELECT RAISE(ABORT, 'invalid status') WHERE NEW.status IS NOT OLD.status AND NEW.status NOT IN ('planned','watching','completed','on_hold','dropped');
  SELECT RAISE(ABORT, 'invalid season') WHERE NEW.season IS NOT OLD.season AND NEW.season IS NOT NULL AND (NEW.category!='anime' OR NEW.season NOT IN ('winter','spring','summer','autumn'));
  SELECT RAISE(ABORT, 'invalid rating') WHERE (NEW.rating IS NOT OLD.rating AND NEW.rating IS NOT NULL AND (typeof(NEW.rating) NOT IN ('integer','real') OR NEW.rating<0 OR NEW.rating>10)) OR (NEW.my_rating IS NOT OLD.my_rating AND NEW.my_rating IS NOT NULL AND (typeof(NEW.my_rating) NOT IN ('integer','real') OR NEW.my_rating<0 OR NEW.my_rating>10));
  SELECT RAISE(ABORT, 'invalid progress') WHERE (NEW.current_count IS NOT OLD.current_count AND NEW.current_count IS NOT NULL AND (typeof(NEW.current_count)!='integer' OR NEW.current_count<0)) OR (NEW.total_count IS NOT OLD.total_count AND NEW.total_count IS NOT NULL AND (typeof(NEW.total_count)!='integer' OR NEW.total_count<0));
  SELECT RAISE(ABORT, 'invalid playtime') WHERE (NEW.playtime_minutes IS NOT OLD.playtime_minutes AND NEW.playtime_minutes<0) OR (NEW.playtime_seconds IS NOT OLD.playtime_seconds AND NEW.playtime_seconds<0);
  SELECT RAISE(ABORT, 'duplicate Bangumi ID') WHERE NEW.bangumi_id IS NOT OLD.bangumi_id AND NEW.bangumi_id IS NOT NULL AND EXISTS(SELECT 1 FROM works WHERE bangumi_id=NEW.bangumi_id AND id!=NEW.id);
  SELECT RAISE(ABORT, 'duplicate VNDB ID') WHERE NEW.vndb_id IS NOT OLD.vndb_id AND COALESCE(NEW.vndb_id,'')!='' AND EXISTS(SELECT 1 FROM works WHERE vndb_id=NEW.vndb_id AND id!=NEW.id);
  SELECT RAISE(ABORT, 'duplicate MAL ID in media scope') WHERE (NEW.mal_id IS NOT OLD.mal_id OR (NEW.category='anime')!=(OLD.category='anime')) AND NEW.mal_id IS NOT NULL AND EXISTS(SELECT 1 FROM works WHERE mal_id=NEW.mal_id AND (category='anime')=(NEW.category='anime') AND id!=NEW.id);
  SELECT RAISE(ABORT, 'duplicate AniList ID') WHERE NEW.anilist_id IS NOT OLD.anilist_id AND NEW.anilist_id IS NOT NULL AND EXISTS(SELECT 1 FROM works WHERE anilist_id=NEW.anilist_id AND id!=NEW.id);
END;
