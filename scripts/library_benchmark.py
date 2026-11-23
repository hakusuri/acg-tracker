"""Benchmark synthetic libraries in a uniquely identified QA WebView only."""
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

label = sys.argv[1]
assert label in ['baseline', 'optimized']
binary = qa.ROOT / 'src-tauri/target/release/acg-tracker.exe'
assert qa.CASE['identifier'].encode() in binary.read_bytes(), 'Build the matching QA identity first'
archived = qa.DIRECTORY / f'benchmark-{label}.exe'
shutil.copy2(binary, archived)

class Mock(http.server.BaseHTTPRequestHandler):
    def log_message(self, *args): pass
    def do_GET(self):
        self.send_response(200)
        self.send_header('Content-Type', 'application/json')
        self.end_headers()
        self.wfile.write(b'[]')

server = http.server.ThreadingHTTPServer(('127.0.0.1', qa.CASE['mockPort']), Mock)
threading.Thread(target=server.serve_forever, daemon=True).start()
try:
    for count in [1000, 5000]:
        directory = qa.DIRECTORY / f'benchmark-{label}-{count}-{time.time_ns()}'
        data = directory / 'data'
        data.mkdir(parents=True)
        executable = directory / f"{qa.CASE['binaryName']}.exe"
        shutil.copy2(archived, executable)
        shutil.copy2(Path(qa.CASE['snapshot']) / 'acg.db', data / 'acg.db')
        with sqlite3.connect(data / 'acg.db') as db:
            for table in ['active_timers','play_sessions','activity_log','works']:
                db.execute(f'DELETE FROM {table}')
            settings = {'auto_backup':'false','download_covers':'false','close_behavior':'exit','theme':'light','density':'comfortable','view_mode':'grid',
                        'bangumi_api_base':f"http://127.0.0.1:{qa.CASE['mockPort']}",'proxy_mode':'direct'}
            db.executemany('INSERT INTO settings(key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value', settings.items())
            rows = [(f'性能验收{i:04d}', ['anime','manga','light_novel','galgame'][i%4], ['planned','watching','completed','on_hold','dropped'][i%5],
                     2000+i%26, i%12, 12, '简介'+('用于性能验收的完整作品简介。'*240), '笔记'+('保留用户的长篇记录。'*240), f'2026-01-{1+i%28:02d}T00:00:00Z', f'2026-01-{1+i%28:02d}T00:00:00Z') for i in range(1,count+1)]
            db.executemany('INSERT INTO works(title,category,status,year,current_count,total_count,synopsis,notes,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?)', rows)
        db.close()
        app = subprocess.Popen([str(executable)],cwd=directory,creationflags=subprocess.CREATE_NO_WINDOW)
        try:
            subprocess.run(['node',str(qa.ROOT/'scripts/library_benchmark.cjs'),str(qa.DIRECTORY/'case.json'),label,str(count)],cwd=qa.ROOT,check=True,timeout=180)
        finally:
            if app.poll() is None: app.terminate();app.wait(timeout=10)
finally:
    server.shutdown()
