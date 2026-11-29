"""Run presentation checks in an invisible, uniquely identified QA WebView.

Create a case with installer_acceptance.py init, build using its qa-config.json,
then run this script. Only copies beneath outputs/acceptance-*/review are edited.
"""
import http.server
import json
import shutil
import sqlite3
import subprocess
import sys
import threading
import time
from pathlib import Path

import installer_acceptance as qa

ROOT, CASE = qa.ROOT, qa.CASE
directory = qa.DIRECTORY / 'review'
assert directory.resolve().parent == qa.DIRECTORY
if directory.exists():
    directory.rename(qa.DIRECTORY / f'retained-review-{time.time_ns()}')
directory.mkdir()
binary = Path(sys.argv[1]).resolve() if len(sys.argv) > 1 else ROOT / 'src-tauri/target/release/acg-tracker.exe'
if len(sys.argv) > 1:
    assert binary.is_relative_to(qa.DIRECTORY), 'Use an archived binary belonging to this private QA case'
assert CASE['identifier'].encode() in binary.read_bytes(), 'Build the matching QA configuration first'
executable = directory / f"{CASE['binaryName']}.exe"
shutil.copy2(binary, executable)
data = directory / 'data'
data.mkdir()
snapshot = Path(CASE['snapshot'])
shutil.copy2(snapshot / 'acg.db', data / 'acg.db')
for kind in ['covers', 'backgrounds']:
    if (snapshot / kind).exists():
        shutil.copytree(snapshot / kind, data / kind)
with sqlite3.connect(data / 'acg.db') as db:
    settings = {'auto_backup': 'false', 'download_covers': 'false', 'close_behavior': 'exit',
                'theme': 'light', 'view_mode': 'grid', 'density': 'comfortable',
                'bangumi_api_base': f"http://127.0.0.1:{CASE['mockPort']}",
                'vndb_api_base': f"http://127.0.0.1:{CASE['mockPort']}", 'proxy_mode': 'direct'}
    db.executemany('INSERT INTO settings(key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value', settings.items())
    db.execute("UPDATE works SET game_path='',cover_url='' WHERE category='galgame' OR COALESCE(cover_path,'')=''")
    db.execute("UPDATE works SET cover_url=''")
    mine_id = db.execute("SELECT bangumi_id FROM works WHERE category='anime' AND bangumi_id IS NOT NULL LIMIT 1").fetchone()[0]
db.close()
cover_requests = {'good': 0, 'bad': 0}


class Mock(http.server.BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def respond(self, value):
        payload = json.dumps(value, ensure_ascii=False).encode()
        self.send_response(200)
        self.send_header('Content-Type', 'application/json')
        self.send_header('Content-Length', str(len(payload)))
        self.end_headers()
        self.wfile.write(payload)

    def do_GET(self):
        if self.path == '/qa-stats':
            self.respond(cover_requests)
        elif self.path in ['/qa-cover-good.png', '/qa-cover-bad.png']:
            good = self.path == '/qa-cover-good.png'
            cover_requests['good' if good else 'bad'] += 1
            payload = qa.PNG if good else b'not found'
            self.send_response(200 if good else 404)
            self.send_header('Content-Type', 'image/png' if good else 'text/plain')
            self.end_headers()
            self.wfile.write(payload)
        elif self.path == '/calendar':
            self.respond([{'weekday': {'id': day, 'en': 'Day', 'cn': f'星期{day}'}, 'items': [
                {'id': mine_id if day == 2 and i == 0 else 990000 + day * 10 + i,
                 'name': f'Preview {day}-{i}', 'name_cn': f'本周番剧 {day}-{i}：记录一段新的故事',
                 'type': 2, 'eps': 12, 'rating': {'score': 8.1}, 'air_date': '2026-11-14'}
                for i in range(3)]} for day in range(1, 8)])
        elif self.path.startswith('/v0/subjects/'):
            self.respond({'id': 980001, 'name': 'Preview anime', 'name_cn': '界面搜索验收作品', 'type': 2,
                          'summary': '仅在验收副本中使用的作品简介。', 'date': '2026-10-01', 'total_episodes': 12, 'rating': {'score': 8.5}})
        else:
            self.send_error(404)

    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers.get('Content-Length', 0))) or '{}')
        if self.path.startswith('/v0/search/subjects'):
            if body.get('keyword') in ['slow', 'old-error']:
                time.sleep(1.2)
            if body.get('keyword') == 'old-error':
                self.send_error(500)
                return
            self.respond({'data': [] if body.get('keyword') == 'empty' else [
                {'id': 980001, 'name_cn': '过期搜索结果' if body.get('keyword') == 'slow' else '界面搜索验收作品', 'name': 'Preview anime', 'type': 2, 'date': '2026-10-01', 'rating': {'score': 8.5}},
                {'id': 980002, 'name_cn': '用于检查长标题的作品：' + '很长的作品名称' * 8, 'name': 'Long title', 'type': 4, 'date': '2024-01-01'}]})
        elif self.path in ['/vn', '/kana/vn']:
            self.respond({'results': [{'id': 'v980003', 'title': 'Galgame 界面验收作品', 'released': '2024-01-01', 'rating': 85}]})
        else:
            self.send_error(404)


source = Path(r'D:\ACG Tracker\data\acg.db')
before = qa.sha(source) if source.exists() else None
server = http.server.ThreadingHTTPServer(('127.0.0.1', CASE['mockPort']), Mock)
threading.Thread(target=server.serve_forever, daemon=True).start()
app = subprocess.Popen([str(executable)], cwd=directory, creationflags=subprocess.CREATE_NO_WINDOW)
try:
    subprocess.run(['node', str(ROOT / 'scripts/pages_acceptance.cjs'), str(qa.DIRECTORY / 'case.json')], cwd=ROOT, check=True, timeout=240)
    report = {'passed': True, 'scope': 'private snapshot and uniquely identified QA WebView',
              'sourceMainFileUnchanged': (qa.sha(source) if source.exists() else None) == before,
              'sourceShaBefore': before, 'sourceShaAfter': qa.sha(source) if source.exists() else None}
    (qa.DIRECTORY / 'review-safety.json').write_text(json.dumps(report, indent=2), encoding='utf-8')
    print(json.dumps(report), flush=True)
finally:
    if app.poll() is None:
        app.terminate()
        app.wait(timeout=10)
    server.shutdown()
