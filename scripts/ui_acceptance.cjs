// Drives only the uniquely configured QA WebView on a loopback debugging port.
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const settings = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
assert.match(settings.identifier, /^com\.acg\.qa\d{14}$/);
assert.equal(path.resolve(settings.case), path.dirname(path.resolve(process.argv[2])));
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function wait(fn, timeout = 20000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) { const value = await fn(); if (value) return value; await sleep(30); }
  throw Error('Acceptance wait timed out');
}
(async () => {
  const target = await wait(async () => {
    try { return (await (await fetch(`http://127.0.0.1:${settings.port}/json/list`)).json()).find(t => t.type === 'page' && /tauri|localhost/i.test(t.url)); }
    catch { return null; }
  });
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve,reject) => { ws.onopen=resolve;ws.onerror=reject; });
  let sequence = 0;
  const callbacks = new Map();
  ws.onmessage = event => { const msg=JSON.parse(event.data);if(msg.id){const cb=callbacks.get(msg.id);callbacks.delete(msg.id);msg.error?cb.reject(Error(JSON.stringify(msg.error))):cb.resolve(msg.result);} };
  const send = (method,params={}) => new Promise((resolve,reject)=>{const id=++sequence;callbacks.set(id,{resolve,reject});ws.send(JSON.stringify({id,method,params}));});
  const evaluate = async expression => {
    const result=await send('Runtime.evaluate',{expression,awaitPromise:true,returnByValue:true});
    if(result.exceptionDetails) throw Error(JSON.stringify(result.exceptionDetails));
    return result.result.value;
  };
  const storage = (operation,args={}) => evaluate(`window.__TAURI_INTERNALS__.invoke('storage_command',${JSON.stringify({operation,args})})`);
  const click = text => evaluate(`(()=>{const button=[...document.querySelectorAll('button')].find(b=>b.textContent.trim()===${JSON.stringify(text)});if(!button || button.disabled)return false;button.click();return true;})()`);
  const settingsNav = label => evaluate(`(()=>{const button=[...document.querySelectorAll('.settings-nav-item')].find(b=>b.querySelector('strong')?.textContent===${JSON.stringify(label)});if(!button)return false;button.click();return true;})()`);
  const screenshotTo = async name => {
    await sleep(180);
    const screenshot = await send('Page.captureScreenshot',{format:'png',captureBeyondViewport:false});
    fs.writeFileSync(path.join(settings.case,name),Buffer.from(screenshot.data,'base64'));
  };
  await wait(()=>evaluate("!!window.__TAURI_INTERNALS__"));
  if(process.argv[3]==='set-exit') {
    await storage('set_settings',{values:{close_behavior:'exit',auto_backup:'false'}});
    ws.close();return;
  }
  if(process.argv[3]?.startsWith('cross-')) {
    await require('./cross_disk_checks.cjs')({storage,evaluate,settings,wait,phase:process.argv[3]});
    ws.close();return;
  }
  await wait(()=>evaluate("!!document.querySelector('.work-card')"));
  await send('Page.enable');
  await wait(async()=>!(await storage('backup_status'))?.running);
  const previous=(await storage('backup_status'))?.id;
  await send('Page.addScriptToEvaluateOnNewDocument',{source:`window.__qaRender={firstWorks:null};new MutationObserver(()=>{if(window.__qaRender.firstWorks===null && document.querySelector('.work-card'))window.__qaRender.firstWorks=performance.now();}).observe(document,{childList:true,subtree:true});`});
  await send('Page.reload',{ignoreCache:true});
  const firstWorks = await wait(()=>evaluate('window.__qaRender?.firstWorks'));
  const firstBackup = await wait(async()=>{const b=await storage('backup_status');return b?.id && b.id!==previous ? b : null;});
  const backupObserved=await evaluate('performance.now()');
  assert.ok(firstWorks<backupObserved,'First work rendering waited for the new automatic backup');
  await wait(async()=>!(await storage('backup_status'))?.running);
  const info=await storage('info');
  assert.equal(path.resolve(info.directory),path.join(settings.installDir,'data'));
  const originalWorks=await storage('list_works');
  const expectedCount=originalWorks.length;
  assert.ok(expectedCount>0);
  const testFile=path.join(info.directory,'backgrounds','qa-cancellation.bin');
  fs.mkdirSync(path.dirname(testFile),{recursive:true});fs.writeFileSync(testFile,Buffer.alloc(1024*1024,7));
  await storage('start_backup',{keep:1});
  const readStart=performance.now();
  assert.equal((await storage('list_works')).length,expectedCount);
  const readDuringBackupMs=performance.now()-readStart;
  let job=await wait(async()=>{const b=await storage('backup_status');return b && !b.running ? b : null;});
  assert.equal(job.phase,'completed',JSON.stringify(job));
  const preview=await storage('preview_backup',{path:job.path});
  assert.equal(preview.verified,true);assert.equal(preview.backup.works,expectedCount);
  await storage('start_backup',{keep:1});await storage('cancel_backup');
  const cancelled=await wait(async()=>{const b=await storage('backup_status');return b && !b.running ? b : null;});
  assert.equal(cancelled.phase,'cancelled',JSON.stringify(cancelled));
  fs.unlinkSync(testFile);
  // Prove that restoration is scoped to the selected library, and that the UI
  // shows an actual before/after count before allowing the destructive action.
  await storage('insert_work',{input:{title:'QA temporary work',category:'anime',status:'planned'}});
  await evaluate("location.hash='#/settings'");
  await wait(()=>settingsNav('备份与恢复'));
  // Exercise the actual saved choice and manual backup button, rather than only IPC.
  await wait(()=>evaluate("!!document.querySelector('input[name=backupMode]')"));
  await evaluate("document.querySelector('.backup-policy').open=true");
  await evaluate("document.querySelector('input[name=backupMode][value=database]').click()");
  await wait(async()=>(await storage('get_settings')).values.backup_mode==='database');
  // Turning off automatic backups makes subsequent manual checks deterministic.
  await wait(()=>evaluate("(()=>{const b=document.querySelector('button[aria-label=启动时自动备份]');if(!b)return false;if(b.getAttribute('aria-pressed')==='true')b.click();return true;})()"));
  await wait(async()=>(await storage('get_settings')).values.auto_backup==='false');
  await evaluate("document.querySelector('.backup-policy').open=false");
  await wait(async()=>!(await storage('backup_status'))?.running);
  // Remove the temporary work before creating the selected database-only snapshot.
  const temporary=(await storage('list_works')).find(w=>w.title==='QA temporary work');
  await storage('delete_work',{id:temporary.id,expectedRevision:temporary.revision,expectedLibraryId:info.libraryId,expectedGeneration:info.generation});
  const beforeDatabaseJob=(await storage('backup_status'))?.id;
  await wait(()=>click('立即备份'));
  job=await wait(async()=>{const b=await storage('backup_status');return b?.id!==beforeDatabaseJob && !b?.running ? b : null;},90000);
  assert.equal(job.phase,'completed',JSON.stringify(job));assert.equal(job.mode,'database');
  assert.ok(!fs.existsSync(job.path.replace(/\.db$/,'.assets/covers')));
  assert.ok(!fs.existsSync(job.path.replace(/\.db$/,'.assets/backgrounds')));
  const databasePreview=await storage('preview_backup',{path:job.path});
  assert.equal(databasePreview.mode,'database');assert.equal(databasePreview.verified,true);assert.equal(databasePreview.backup.works,expectedCount);
  assert.match(databasePreview.warning,/不含封面和背景文件/);
  await wait(()=>evaluate("document.querySelector('.settings-action-bar button')?.textContent==='立即备份'"));
  await evaluate("document.documentElement.dataset.theme='light'");
  await screenshotTo('settings-backup-light.png');
  const artwork = new Map();
  const crypto=require('node:crypto');
  for (const work of originalWorks) if(work.cover_path && fs.existsSync(work.cover_path)) artwork.set(work.cover_path,crypto.createHash('sha256').update(fs.readFileSync(work.cover_path)).digest('hex'));
  await storage('insert_work',{input:{title:'QA temporary work',category:'anime',status:'planned'}});
  await wait(()=>evaluate("!![...document.querySelectorAll('button')].find(b=>b.textContent.trim()==='恢复')"));
  await wait(()=>evaluate(`[...document.querySelectorAll('option')].some(o=>o.value===${JSON.stringify(job.path)})`));
  await evaluate(`(()=>{const select=[...document.querySelectorAll('select')].find(s=>[...s.options].some(o=>o.value===${JSON.stringify(job.path)}));if(!select)throw Error('Backup option missing');Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype,'value').set.call(select,${JSON.stringify(job.path)});select.dispatchEvent(new Event('change',{bubbles:true}));})()`);
  assert.ok(await wait(()=>click('恢复')));
  await wait(()=>evaluate(`document.querySelector('.modal-body table')?.textContent.includes('${expectedCount+1}')`));
  const modal=await evaluate("document.querySelector('.modal-body').innerText");
  assert.ok(modal.includes(String(expectedCount+1)));assert.ok(modal.includes(String(expectedCount)));
  await evaluate("(()=>{const style=document.createElement('style');style.textContent='*{animation:none!important;transition:none!important}';document.head.appendChild(style);})()");
  await sleep(150);
  const screenshot=await send('Page.captureScreenshot',{format:'png',captureBeyondViewport:false});
  fs.writeFileSync(path.join(settings.case,'restore-preview.png'),Buffer.from(screenshot.data,'base64'));
  assert.ok(await click('确认恢复'));
  try {
    await wait(async()=>!(await evaluate("!!document.querySelector('.modal-overlay')")) && (await storage('list_works')).length===expectedCount,90000);
  } catch(error) { throw Error(`${error.message}; restore UI: ${await evaluate("[...document.querySelectorAll('.msg')].map(n=>n.innerText).join('\\n')")}`); }
  const afterRestore=await storage('list_works');
  assert.deepEqual(afterRestore.map(w=>w.id).sort((a,b)=>a-b),originalWorks.map(w=>w.id).sort((a,b)=>a-b));
  for(const [file,hash] of artwork) assert.equal(crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex'),hash);
  const backups=await storage('list_backups');assert.ok(backups.some(b=>b.name.startsWith('safety-restore-')));
  assert.ok(backups.filter(b=>b.kind==='safety').every(b=>b.mode===null || b.mode==='full'));
  // Verify all categories, both color schemes, and the minimum supported window width.
  await wait(()=>settingsNav('备份与恢复'));
  await evaluate("document.querySelector('input[name=backupMode][value=full]').click()");
  await wait(async()=>(await storage('get_settings')).values.backup_mode==='full');
  const beforeFullJob=(await storage('backup_status'))?.id;
  await wait(()=>click('立即备份'));
  const fullJob=await wait(async()=>{const b=await storage('backup_status');return b?.id!==beforeFullJob && !b?.running ? b : null;},90000);
  assert.equal(fullJob.phase,'completed',JSON.stringify(fullJob));assert.equal(fullJob.mode,'full');
  assert.ok(fs.existsSync(fullJob.path.replace(/\.db$/,'.assets/covers')));
  await wait(()=>evaluate("document.querySelector('.settings-action-bar button')?.textContent==='立即备份'"));
  await evaluate("document.documentElement.dataset.theme='dark'");
  await send('Emulation.setDeviceMetricsOverride',{width:960,height:720,deviceScaleFactor:1,mobile:false});
  await screenshotTo('settings-backup-dark-960.png');
  const categories=['外观与体验','记录偏好','备份与恢复','资料库与迁移','网络与图片','关于应用'];
  for (const category of categories) {
    assert.ok(await settingsNav(category));
    assert.equal(await evaluate('document.documentElement.scrollWidth <= innerWidth'),true,`Overflow: ${category}`);
  }
  await settingsNav('资料库与迁移');
  await screenshotTo('settings-library-dark-960.png');
  await evaluate("document.documentElement.dataset.theme='light'");
  await send('Emulation.setDeviceMetricsOverride',{width:1280,height:840,deviceScaleFactor:1,mobile:false});
  await screenshotTo('settings-library-light.png');
  await evaluate("location.hash='#/calendar'");
  await wait(()=>evaluate("document.body.innerText.includes('测试番剧 0')"));
  const visibleStats=await (await fetch(`http://127.0.0.1:${settings.mockPort}/stats`)).json();
  assert.ok(visibleStats.finishedNative<12,'Calendar metadata waited for every cover');
  await wait(async()=>{const s=await(await fetch(`http://127.0.0.1:${settings.mockPort}/stats`)).json();return s.finishedNative>=12;},15000);
  const finalStats=await(await fetch(`http://127.0.0.1:${settings.mockPort}/stats`)).json();
  assert.equal(finalStats.maxActiveNative,4);
  assert.equal(finalStats.calendar,1,'Home and Calendar fetched duplicate metadata');
  const report={passed:true,works:expectedCount,firstWorksRenderMs:firstWorks,newStartupBackupObservedMs:backupObserved,firstRenderBeforeNewAutomaticBackup:true,readDuringBackupMs,verifiedBackup:true,cancelledBackup:true,restorePreviewCounts:[expectedCount+1,expectedCount],restoreReturnedOriginalWorkIds:true,databaseOnlyBackupFromUi:true,fullBackupFromUi:true,backupChoicePersisted:true,databaseRestorePreservesCoverFiles:artwork.size,settingsCategoriesWithoutOverflow:categories,calendarVisibleBeforeAllCovers:true,calendarMaxNativeDownloads:finalStats.maxActiveNative,sharedMetadataRequests:finalStats.calendar};
  fs.writeFileSync(path.join(settings.case,'ui-report.json'),JSON.stringify(report,null,2));
  console.log(JSON.stringify(report));ws.close();
})().catch(error=>{console.error(error);process.exit(1);});
