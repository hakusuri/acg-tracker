"""Make non-destructive, consistent copies before working on existing libraries."""
import hashlib
import json
import os
from pathlib import Path
import shutil
import sqlite3
import sys
import time
from datetime import datetime, timezone

root = Path(__file__).resolve().parent.parent
destination = root / "outputs" / ("safety-" + datetime.now().strftime("%Y%m%d-%H%M%S"))
destination.mkdir(parents=True, exist_ok=False)
candidates = [root / "save_data", root / "outputs/data", root / "src-tauri/target/release/data", root / "src-tauri/target/debug/data"]
config = Path(os.environ.get("APPDATA", "")) / "com.acg.tracker"
candidates.append(config)
bootstrap = config / "data_dir.json"
if bootstrap.exists():
    shutil.copy2(bootstrap, destination / "data_dir.json")
    custom = json.loads(bootstrap.read_text(encoding="utf-8")).get("dataDir")
    if custom:
        candidates.append(Path(custom))
if len(sys.argv) > 1:
    # Explicit directories are read-only sources; all copies stay under workspace outputs.
    candidates = [Path(argument) for argument in sys.argv[1:]]
manifest = {"createdAt": datetime.now(timezone.utc).isoformat(), "libraries": []}
seen = set()

def stable_capture(source: Path, target: Path):
    """Copy main DB plus recovery logs without creating sidecars in a read-only source.

    SQLite may need writable WAL sidecars even for a read-only database. Capture a
    stable set, then let SQLite recover/check only our private working copy.
    """
    names = ("acg.db", "acg.db-wal", "acg.db-journal")
    def signature():
        return {name: hashlib.sha256((source / name).read_bytes()).hexdigest()
                for name in names if (source / name).is_file()}
    for attempt in range(5):
        capture = target / f"source-capture-{attempt}"
        capture.mkdir()
        before = signature()
        for name in before:
            shutil.copy2(source / name, capture / name)
        after = signature()
        copied = {name: hashlib.sha256((capture / name).read_bytes()).hexdigest() for name in before}
        if before == after == copied:
            return capture, before
        time.sleep(0.2)
    raise RuntimeError("Source database is changing; pause the old application before retrying the backup")

for candidate in candidates:
    source = candidate.resolve()
    if source in seen or not (source / "acg.db").is_file():
        continue
    seen.add(source)
    target = destination / f"library-{len(seen)}"
    target.mkdir()
    before = hashlib.sha256((source / "acg.db").read_bytes()).hexdigest()
    capture, captured_hashes = stable_capture(source, target)
    with sqlite3.connect(capture / "acg.db") as src:
        with sqlite3.connect(target / "acg.db") as dst:
            src.backup(dst)
            dst.execute("PRAGMA journal_mode=DELETE")
            integrity = dst.execute("PRAGMA quick_check").fetchone()[0]
            if integrity != "ok":
                raise RuntimeError(f"Backup integrity check failed: {source}")
            tables = {row[0] for row in dst.execute("SELECT name FROM sqlite_master WHERE type='table'")}
            counts = {table: dst.execute(f'SELECT COUNT(*) FROM "{table}"').fetchone()[0]
                      for table in ("works", "settings", "activity_log", "play_sessions") if table in tables}
    for folder in ("covers", "backgrounds", "backups", "calendar_cache"):
        if (source / folder).is_dir():
            shutil.copytree(source / folder, target / folder)
    after = hashlib.sha256((source / "acg.db").read_bytes()).hexdigest()
    manifest["libraries"].append({"source": str(source), "backup": str(target), "counts": counts,
                                  "sourceMainFileUnchanged": before == after,
                                  "sourceMainSha256Before": before, "sourceMainSha256After": after,
                                  "capturedDatabaseFiles": captured_hashes,
                                  "backupSha256": hashlib.sha256((target / "acg.db").read_bytes()).hexdigest()})
(destination / "manifest.json").write_text(json.dumps(manifest, ensure_ascii=False, indent=2), encoding="utf-8")
print(json.dumps({"backup": str(destination), "libraries": manifest["libraries"]}, ensure_ascii=False, indent=2))
