"""Opt-in, isolated NSIS acceptance. Never installs with the production identity.

Prepare after building with outputs/active-acceptance.json's qa-config.json:
  python scripts/installer_acceptance.py prepare
Then run outside a sandbox that cannot execute cached 32-bit NSIS:
  python scripts/installer_acceptance.py run
Artifacts, fixture changes and test installation remain under outputs/acceptance-*.
The only registry writes belong to the unique ACG Tracker QA <run> product.
"""
import base64
import ctypes
import datetime
import hashlib
import http.server
import json
import re
import shutil
import sqlite3
import subprocess
import sys
import threading
import time
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
if len(sys.argv) == 3 and sys.argv[1] == 'init':
    snapshot = Path(sys.argv[2]).resolve()
    assert snapshot.is_relative_to(ROOT/'outputs') and (snapshot/'acg.db').is_file(), 'Use an existing private workspace snapshot'
    run_id = datetime.datetime.now().strftime('%Y%m%d%H%M%S')
    directory = ROOT/'outputs'/f'acceptance-{run_id}'
    directory.mkdir()
    case = {'run':run_id,'case':str(directory),'identifier':f'com.acg.qa{run_id}','productName':f'ACG Tracker QA {run_id}',
            'binaryName':f'acg-tracker-qa-{run_id}','snapshot':str(snapshot),'installDir':str(directory/'安装 验收目录'),'port':19441,'mockPort':19442}
    case['crossDriveDir'] = str(Path(tempfile.gettempdir())/'ACG-Tracker-QA'/run_id/'跨盘 资料库')
    config = {'identifier':case['identifier'],'productName':case['productName'],'app':{'windows':[{'label':'main','title':case['productName'],'width':1280,'height':840,'visible':False,'additionalBrowserArgs':'--remote-debugging-port=19441 --remote-debugging-address=127.0.0.1'}]}}
    for path, value in [(directory/'qa-config.json',config),(directory/'case.json',case),(ROOT/'outputs/active-acceptance.json',case)]:
        path.write_text(json.dumps(value,ensure_ascii=False,indent=2),encoding='utf-8')
    print(directory/'qa-config.json')
    raise SystemExit(0)
CASE = json.loads((ROOT / 'outputs/active-acceptance.json').read_text(encoding='utf-8'))
DIRECTORY = Path(CASE['case']).resolve()
assert DIRECTORY.parent == ROOT / 'outputs' and re.fullmatch(r'acceptance-\d{14}', DIRECTORY.name)
assert CASE['productName'] == f"ACG Tracker QA {CASE['run']}"
assert CASE['identifier'] == f"com.acg.qa{CASE['run']}"
assert CASE['binaryName'] == f"acg-tracker-qa-{CASE['run']}"
INSTALL = Path(CASE['installDir']).resolve()
assert INSTALL.parent == DIRECTORY and not INSTALL.is_symlink()
assert Path(CASE['snapshot']).resolve().is_relative_to(ROOT / 'outputs')
CONFIG = json.loads((DIRECTORY / 'qa-config.json').read_text(encoding='utf-8'))
assert CONFIG['identifier'] == CASE['identifier'] and CONFIG['productName'] == CASE['productName']

def sha(path):
    digest = hashlib.sha256()
    with path.open('rb') as file:
        for block in iter(lambda: file.read(1024*1024), b''): digest.update(block)
    return digest.hexdigest()

def inventory(root):
    return {p.relative_to(root).as_posix(): sha(p) for p in root.rglob('*') if p.is_file()}

def prepare():
    # The source filename is significant: NSIS File installs its basename.
    for label, source in [('old', ROOT / 'outputs/ACG-Tracker-0.3.4-portable.exe'), ('new', ROOT / 'src-tauri/target/release/acg-tracker.exe')]:
        if label == 'new':
            assert CASE['identifier'].encode() in source.read_bytes(), 'Rebuild with the matching QA config before preparing installers'
        directory = DIRECTORY / label
        directory.mkdir(exist_ok=True)
        target = directory / f"{CASE['binaryName']}.exe"
        shutil.copy2(source, target)
    template = ROOT / 'src-tauri/target/release/nsis/x64'
    for p in template.iterdir():
        if p.suffix == '.nsh': shutil.copy2(p, DIRECTORY / p.name)
    text = (template / 'installer.nsi').read_text(encoding='utf-8')
    for label, version in [('old', '0.3.4'), ('new', json.loads((ROOT/'package.json').read_text(encoding='utf-8'))['version'])]:
        definitions = {'MANUFACTURER':'acg-qa', 'PRODUCTNAME':CASE['productName'], 'BUNDLEID':CASE['identifier'],
                       'VERSION':version, 'VERSIONWITHBUILD':version+'.0', 'MAINBINARYNAME':CASE['binaryName'],
                       'MAINBINARYSRCPATH':str(DIRECTORY / label / f"{CASE['binaryName']}.exe"),
                       'OUTFILE':str(DIRECTORY / f'{label}-setup.exe'), 'INSTALLWEBVIEW2MODE':'skip'}
        script = text
        for key, value in definitions.items():
            script, count = re.subn(r'^!define '+key+r' ".*"$', lambda m: f'!define {key} "{value}"', script, flags=re.M)
            assert count == 1, key
        assert '!define BUNDLEID "com.acg.tracker"' not in script
        assert '!define PRODUCTNAME "ACG Tracker"' not in script
        assert '!define MAINBINARYNAME "acg-tracker"' not in script
        (DIRECTORY / f'{label}.nsi').write_text(script, encoding='utf-8')
    print(json.dumps({'prepared':str(DIRECTORY),'identity':CASE['identifier']}))

def production_registry():
    import winreg
    result = {}
    for name in [r'Software\acg\ACG Tracker', r'Software\Microsoft\Windows\CurrentVersion\Uninstall\ACG Tracker']:
        try:
            with winreg.OpenKey(winreg.HKEY_CURRENT_USER, name, 0, winreg.KEY_READ | winreg.KEY_WOW64_64KEY) as key:
                values = []
                for i in range(winreg.QueryInfoKey(key)[1]): values.append(winreg.EnumValue(key,i))
                result[name] = values
        except FileNotFoundError: result[name] = None
    return result

COUNTERS = {'calendar':0,'nativeImages':0,'browserImages':0,'activeNative':0,'maxActiveNative':0,'finishedNative':0}
PNG = base64.b64decode('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==')
class Mock(http.server.BaseHTTPRequestHandler):
    def log_message(self, *args): pass
    def do_GET(self):
        if self.path == '/stats': data=json.dumps(COUNTERS).encode(); kind='application/json'
        elif self.path == '/calendar':
            COUNTERS['calendar'] += 1
            data=json.dumps([{'weekday':{'id':1,'en':'Mon','cn':'星期一'},'items':[{'id':900000+i,'name':f'QA item {i}','name_cn':f'测试番剧 {i}','type':2,'images':{'large':f"http://127.0.0.1:{CASE['mockPort']}/images/{i}.png"}} for i in range(12)]}]).encode(); kind='application/json'
        elif self.path.startswith('/images/'):
            native = 'acg-tracker' in self.headers.get('User-Agent','').lower()
            if native:
                COUNTERS['nativeImages'] += 1; COUNTERS['activeNative'] += 1
                COUNTERS['maxActiveNative'] = max(COUNTERS['maxActiveNative'],COUNTERS['activeNative'])
                time.sleep(1.5)
                COUNTERS['activeNative'] -= 1; COUNTERS['finishedNative'] += 1
            else: COUNTERS['browserImages'] += 1
            data=PNG; kind='image/png'
        else:
            self.send_error(404); return
        self.send_response(200);self.send_header('Content-Type',kind);self.send_header('Access-Control-Allow-Origin','*');self.send_header('Content-Length',str(len(data)));self.end_headers()
        try: self.wfile.write(data)
        except (BrokenPipeError,ConnectionResetError): pass

def run():
    assert sys.platform == 'win32'
    initial_registry=production_registry()
    source=Path(r'D:\ACG Tracker\data\acg.db')
    before_sha=sha(source) if source.exists() else None
    if (INSTALL/'data').exists():
        previous = (INSTALL/'data').resolve()
        assert previous.parent == INSTALL and not (INSTALL/'data').is_symlink()
        # Retain failed test attempts intact instead of deleting their data.
        previous.rename(DIRECTORY/f'retained-attempt-{time.time_ns()}')
    compiler=ROOT / 'src-tauri/target/.tauri/NSIS/makensis.exe'
    env=dict(__import__('os').environ, NSISDIR=str(compiler.parent))
    for label in ['old','new']:
        with (DIRECTORY/f'{label}-compile.log').open('w',encoding='utf-8') as log:
            subprocess.run([str(compiler),'/V2',str(DIRECTORY/f'{label}.nsi')],cwd=DIRECTORY,env=env,stdout=log,stderr=subprocess.STDOUT,check=True,timeout=60,creationflags=subprocess.CREATE_NO_WINDOW)
    for label in ['old','new']:
        subprocess.run(f'"{DIRECTORY / (label+"-setup.exe")}" /S /NS /D={INSTALL}',cwd=DIRECTORY,check=True,timeout=60,creationflags=subprocess.CREATE_NO_WINDOW)
        installed=INSTALL/f"{CASE['binaryName']}.exe"
        assert sha(installed)==sha(DIRECTORY/label/installed.name), f'{label} installation binary mismatch'
        if label=='old':
            assert not (INSTALL/'data').exists(), 'Test installation unexpectedly already has data'
            shutil.copytree(CASE['snapshot'],INSTALL/'data',ignore=shutil.ignore_patterns('source-capture-*','backups','calendar_cache'))
            # Retain a legacy backup entry, without multiplying hundreds of MB
            # of historical resource snapshots in this disposable installation.
            historical = list((Path(CASE['snapshot'])/'backups').glob('*.db'))
            if historical:
                (INSTALL/'data/backups').mkdir(exist_ok=True)
                shutil.copy2(historical[0],INSTALL/'data/backups'/historical[0].name)
            pre_upgrade=inventory(INSTALL/'data')
        else: assert inventory(INSTALL/'data')==pre_upgrade, 'NSIS upgrade modified fixture data'
    print('Isolated NSIS install and upgrade passed',flush=True)
    # Only configure the private fixture for deterministic, offline UI acceptance.
    with sqlite3.connect(INSTALL/'data/acg.db') as db:
        settings={'bangumi_api_base':f"http://127.0.0.1:{CASE['mockPort']}",'proxy_mode':'direct','proxy_url':'','auto_backup':'true','download_covers':'true','close_behavior':'tray'}
        db.executemany('INSERT INTO settings(key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value',settings.items())
    db.close()  # sqlite3's context manager commits but does not close Windows file handles.
    cache=INSTALL/'data/calendar_cache/calendar.json'
    if cache.exists(): cache.unlink()
    report={'scope':'isolated NSIS identity; real Windows WebView2; no production installer executed','identity':CASE['identifier'],'installDirectory':str(INSTALL),'nsisInstallPassed':True,'nsisUpgradePreservesEveryFixtureFile':True,'fixtureOmitsHistoricalResourceBackupCopiesAndCalendarCache':True,'sourceShaBefore':before_sha}
    exercise(installed, report, initial_registry, source, before_sha)


def exercise(installed, report, initial_registry, source, before_sha, run_ui=True):
    server=http.server.ThreadingHTTPServer(('127.0.0.1',CASE['mockPort']),Mock)
    threading.Thread(target=server.serve_forever,daemon=True).start()
    app=subprocess.Popen([str(installed)],cwd=INSTALL,creationflags=subprocess.CREATE_NO_WINDOW)
    (DIRECTORY/'qa-pid.txt').write_text(str(app.pid))
    try:
        if run_ui:
            subprocess.run(['node',str(ROOT/'scripts/ui_acceptance.cjs'),str(DIRECTORY/'case.json')],cwd=ROOT,check=True,timeout=240)
        subprocess.run(['node',str(ROOT/'scripts/ui_acceptance.cjs'),str(DIRECTORY/'case.json'),'cross-move'],cwd=ROOT,check=True,timeout=600)
        app.terminate()
        app.wait(timeout=15)
        app=subprocess.Popen([str(installed)],cwd=INSTALL,creationflags=subprocess.CREATE_NO_WINDOW)
        subprocess.run(['node',str(ROOT/'scripts/ui_acceptance.cjs'),str(DIRECTORY/'case.json'),'cross-restart'],cwd=ROOT,check=True,timeout=120)
        report['crossDriveMigrationAndRestart']=json.loads((DIRECTORY/'cross-disk-report.json').read_text(encoding='utf-8'))
        # Exercise the actual CloseRequested handler against this exact QA process only.
        user32=ctypes.windll.user32
        enum=ctypes.WINFUNCTYPE(ctypes.c_bool,ctypes.c_void_p,ctypes.c_void_p)
        windows=[]
        def visit(hwnd,_):
            pid=ctypes.c_ulong();user32.GetWindowThreadProcessId(ctypes.c_void_p(hwnd),ctypes.byref(pid))
            if pid.value==app.pid: windows.append(hwnd)
            return True
        user32.EnumWindows(enum(visit),0)
        assert windows, 'QA native window missing'
        hwnd=next((w for w in windows if user32.GetWindowTextLengthW(ctypes.c_void_p(w))>0),windows[0])
        user32.PostMessageW(ctypes.c_void_p(hwnd),0x0010,0,0)
        time.sleep(0.8)
        assert app.poll() is None, 'Tray close unexpectedly exited the QA app'
        report['trayClosePassed']=True
        subprocess.run(['node',str(ROOT/'scripts/ui_acceptance.cjs'),str(DIRECTORY/'case.json'),'set-exit'],cwd=ROOT,check=True,timeout=15)
        user32.PostMessageW(ctypes.c_void_p(hwnd),0x0010,0,0)
        app.wait(timeout=15)
        report['exitClosePassed']=True
        data_after=inventory(INSTALL/'data')
        subprocess.run(f'"{INSTALL / "uninstall.exe"}" /S _?={INSTALL}',cwd=DIRECTORY,check=True,timeout=40,creationflags=subprocess.CREATE_NO_WINDOW)
        assert not installed.exists(), 'QA executable remains after uninstall'
        assert inventory(INSTALL/'data')==data_after, 'Uninstall changed the private library'
        cross_data=Path(CASE['crossDriveDir'])
        expected_cross=json.loads((DIRECTORY/'cross-disk-inventory.json').read_text(encoding='utf-8'))
        assert inventory(cross_data)=={k.replace('\\','/'):v for k,v in expected_cross.items()}, 'Uninstall changed the migrated library'
        report['uninstallPreservesEveryLibraryFile']=True
        assert production_registry()==initial_registry, 'Production registration changed'
        report['productionRegistryUnchanged']=True
        report['sourceShaAfter']=sha(source) if source.exists() else None
        report['sourceMainFileUnchangedDuringAcceptance']=report['sourceShaAfter']==before_sha
        report['mockStats']=COUNTERS
        report['passed']=True
    finally:
        if app.poll() is None: app.terminate(); app.wait(timeout=10)
        server.shutdown()
        (DIRECTORY/'installer-report.json').write_text(json.dumps(report,ensure_ascii=False,indent=2),encoding='utf-8')
    print(json.dumps(report,ensure_ascii=True),flush=True)


def resume():
    report=json.loads((DIRECTORY/'installer-report.json').read_text(encoding='utf-8'))
    assert report['identity']==CASE['identifier'] and report['nsisUpgradePreservesEveryFixtureFile']
    assert json.loads((DIRECTORY/'ui-report.json').read_text(encoding='utf-8'))['passed']
    installed=INSTALL/f"{CASE['binaryName']}.exe"
    assert sha(installed)==sha(DIRECTORY/'new'/installed.name)
    source=Path(r'D:\ACG Tracker\data\acg.db')
    before=sha(source) if source.exists() else None
    assert before==report['sourceShaBefore'], 'Source changed since the initial acceptance'
    exercise(installed,report,production_registry(),source,before,run_ui=False)


def verify_uninstall():
    # Recheck the final installer/uninstaller with normalized manifest paths.
    report=json.loads((DIRECTORY/'installer-report.json').read_text(encoding='utf-8'))
    assert report['identity']==CASE['identifier'] and report['crossDriveMigrationAndRestart']['passed']
    assert report['trayClosePassed'] and report['exitClosePassed']
    source=Path(r'D:\ACG Tracker\data\acg.db')
    assert sha(source)==report['sourceShaBefore']
    registry=production_registry()
    cross=Path(CASE['crossDriveDir'])
    expected=json.loads((DIRECTORY/'cross-disk-inventory.json').read_text(encoding='utf-8'))
    assert inventory(cross)=={k.replace('\\','/'):v for k,v in expected.items()}
    before_source=inventory(INSTALL/'data')
    before_target=inventory(cross)
    (DIRECTORY/'uninstall-before.json').write_text(json.dumps({'source':before_source,'migrated':before_target}),encoding='utf-8')
    subprocess.run(f'"{DIRECTORY / "new-setup.exe"}" /S /NS /D={INSTALL}',cwd=DIRECTORY,check=True,timeout=60,creationflags=subprocess.CREATE_NO_WINDOW)
    installed=INSTALL/f"{CASE['binaryName']}.exe"
    assert sha(installed)==sha(DIRECTORY/'new'/installed.name)
    assert inventory(INSTALL/'data')==before_source and inventory(cross)==before_target
    subprocess.run(f'"{INSTALL / "uninstall.exe"}" /S _?={INSTALL}',cwd=DIRECTORY,check=True,timeout=60,creationflags=subprocess.CREATE_NO_WINDOW)
    assert not installed.exists()
    assert inventory(INSTALL/'data')==before_source
    assert inventory(cross)==before_target
    assert production_registry()==registry
    report.update({'uninstallPreservesEveryLibraryFile':True,'uninstallPreservesMigratedLibrary':True,'productionRegistryUnchanged':True,'productionRegistryComparisonScope':'final reinstall and uninstall phase','sourceShaAfter':sha(source),'sourceMainFileUnchangedDuringAcceptance':sha(source)==report['sourceShaBefore'],'passed':True})
    (DIRECTORY/'installer-report.json').write_text(json.dumps(report,ensure_ascii=False,indent=2),encoding='utf-8')
    print(json.dumps(report,ensure_ascii=True),flush=True)

if __name__ == '__main__':
    if len(sys.argv)!=2 or sys.argv[1] not in ['prepare','run','resume','verify-uninstall']: raise SystemExit('Expected prepare, run, resume or verify-uninstall')
    {'prepare':prepare,'run':run,'resume':resume,'verify-uninstall':verify_uninstall}[sys.argv[1]]()
