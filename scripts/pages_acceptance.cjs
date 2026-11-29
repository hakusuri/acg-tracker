// UI review against a real private QA WebView. Never addresses a production app.
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const config = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
assert.match(config.identifier, /^com\.acg\.qa\d{14}$/);
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
async function wait(fn, label, timeout = 20000) {
  const until = Date.now() + timeout;
  while (Date.now() < until) { const result = await fn(); if (result) return result; await sleep(40); }
  throw Error(`Timed out: ${label}`);
}
(async () => {
  const target = await wait(async () => {
    try { return (await (await fetch(`http://127.0.0.1:${config.port}/json/list`)).json()).find(t => t.type === 'page' && /tauri|localhost/i.test(t.url)); }
    catch { return null; }
  }, 'QA WebView');
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
  let sequence = 0;
  const callbacks = new Map();
  const exceptions = [];
  ws.onmessage = event => {
    const message = JSON.parse(event.data);
    if (message.method === 'Runtime.exceptionThrown') exceptions.push(message.params.exceptionDetails.text);
    if (message.id) {
      const pending = callbacks.get(message.id); callbacks.delete(message.id);
      message.error ? pending.reject(Error(JSON.stringify(message.error))) : pending.resolve(message.result);
    }
  };
  const send = (method, params = {}) => new Promise((resolve, reject) => { const id = ++sequence; callbacks.set(id, { resolve, reject }); ws.send(JSON.stringify({ id, method, params })); });
  const evaluate = async expression => {
    const result = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (result.exceptionDetails) throw Error(JSON.stringify(result.exceptionDetails));
    return result.result.value;
  };
  const storage = (operation, args = {}) => evaluate(`window.__TAURI_INTERNALS__.invoke('storage_command',${JSON.stringify({ operation, args })})`);
  const click = text => evaluate(`(()=>{const b=[...document.querySelectorAll('button')].find(b=>b.textContent.trim()===${JSON.stringify(text)});if(!b||b.disabled)return false;b.click();return true;})()`);
  const input = (selector, value, tag = 'input') => evaluate(`(()=>{const el=document.querySelector(${JSON.stringify(selector)});if(!el)throw Error('Missing control');const type=el.tagName==='SELECT'?HTMLSelectElement:el.tagName==='TEXTAREA'?HTMLTextAreaElement:HTMLInputElement;Object.getOwnPropertyDescriptor(type.prototype,'value').set.call(el,${JSON.stringify(value)});el.dispatchEvent(new Event(el.tagName==='SELECT'?'change':'input',{bubbles:true}));})()`);
  const route = async (url, selector) => {
    await evaluate(`location.hash=${JSON.stringify(`#${url}`)};window.scrollTo(0,0)`);
    await wait(() => evaluate(`!!document.querySelector(${JSON.stringify(selector)})`), url);
    await sleep(100);
  };
  const capture = async name => {
    await sleep(160);
    const result = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
    fs.writeFileSync(path.join(config.case, `${name}.png`), Buffer.from(result.data, 'base64'));
  };
  const noOverflow = async label => {
    const result = await evaluate(`({width:innerWidth,scroll:document.documentElement.scrollWidth,offenders:[...document.querySelectorAll('.workspace-page *')].filter(e=>e.getBoundingClientRect().right>innerWidth+1 && getComputedStyle(e).position!=='fixed').slice(0,5).map(e=>e.className)})`);
    assert.ok(result.scroll <= result.width, `${label}: ${JSON.stringify(result)}`);
  };
  await send('Runtime.enable');
  await wait(() => evaluate("!!document.querySelector('.library-filters')"), 'library');
  await evaluate('sessionStorage.clear()');
  await send('Page.enable');
  await send('Page.reload', { ignoreCache: true });
  await wait(() => evaluate("!!document.querySelector('.work-card')"), 'library after clearing QA browsing state');
  await evaluate("Object.keys(localStorage).filter(k=>k.startsWith('acg:work-draft:')).forEach(k=>localStorage.removeItem(k))");
  await route('/', '.work-card');
  const info = await storage('info');
  assert.equal(path.resolve(info.directory), path.join(config.case, 'review', 'data'));
  const originals = await storage('list_works');
  const report = { passed: false, originalWorks: originals.length, layouts: [], interactions: [] };
  const record = name => report.interactions.push(name);

  await input('[aria-label="作品状态"]', 'watching', 'select');
  await wait(() => evaluate("document.querySelectorAll('.work-card').length") .then(n => n === Math.min(120, originals.filter(w => w.status === 'watching').length)), 'status count');
  record('status filter matches database records');
  await click('重置筛选');
  await input('[aria-label="搜索作品"]', 'no-match-ui-qa-92837');
  await wait(() => evaluate("document.body.innerText.includes('没有符合条件的作品')"), 'empty search');
  await click('清除筛选');
  await wait(() => evaluate("document.querySelectorAll('.work-card').length").then(n => n === Math.min(120, originals.length)), 'reset');
  record('empty state and resetting filters');
  await evaluate("document.querySelector('[aria-label=列表视图]').click()");
  await wait(() => evaluate("document.querySelectorAll('.list-card').length").then(n => n === Math.min(120, originals.length)), 'list');
  await capture('home-list-light');
  await evaluate("document.querySelector('[aria-label=网格视图]').click()");
  await wait(() => evaluate("!!document.querySelector('.work-card')"), 'grid');
  record('grid and list toggle');

  const qaTitle = '界面验收长标题：' + '一段值得记录的故事' .repeat(8);
  const qaId = await storage('insert_work', { input: { title: qaTitle, category: 'anime', status: 'watching', total_count: 2, current_count: 0, synopsis: '长简介换行检查。'.repeat(80), notes: '不应丢失的笔记。'.repeat(20) } });
  await evaluate("window.dispatchEvent(new Event('works-changed'))");
  await input('[aria-label="搜索作品"]', '界面验收长标题');
  await wait(() => evaluate("document.querySelectorAll('.work-card').length===1"), 'synthetic card');
  await evaluate("document.querySelector('.quick-plus').dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true}))");
  assert.equal(await evaluate('location.hash'), '#/');
  await evaluate("document.querySelector('.quick-plus').click()");
  await wait(async () => (await storage('get_work', { id: qaId })).current_count === 1, 'quick progress');
  record('quick progress and keyboard event does not open card');
  await route(`/work/${qaId}`, '.detail-card');
  await noOverflow('long detail title');
  await evaluate("document.querySelector('.synopsis-expand summary').click()");
  assert.ok(await evaluate("document.querySelector('.synopsis-expand').open"));
  await click('编辑');
  await wait(() => evaluate("document.querySelectorAll('.form-section-heading').length===3"), 'editor sections');
  assert.ok(await evaluate("[...document.querySelectorAll('.work-form label[for]')].every(l=>document.getElementById(l.htmlFor))"));
  const editorControlsVisible = () => evaluate("(()=>{const modal=document.querySelector('.modal').getBoundingClientRect();return [...document.querySelectorAll('.work-form .modal-foot button')].every(b=>{const r=b.getBoundingClientRect();return r.top>=modal.top&&r.bottom<=modal.bottom&&r.bottom<=innerHeight;});})()");
  await sleep(250);
  if (!await editorControlsVisible()) {
    console.error(await evaluate("[...document.querySelectorAll('.modal,.modal-body,.work-form,.work-form>.form-grid,.work-form>.modal-foot,.work-form .modal-foot button')].map(e=>({className:e.className,rect:e.getBoundingClientRect().toJSON(),flex:getComputedStyle(e).flex,minHeight:getComputedStyle(e).minHeight}))"));
    await capture('work-editor-failure');
  }
  assert.ok(await editorControlsVisible(), 'editor buttons fully visible');
  await evaluate("document.querySelector('.work-form>.form-grid').scrollTop=10000");
  assert.ok(await editorControlsVisible(), 'editor buttons visible after scrolling');
  await evaluate("document.querySelector('.work-form>.form-grid').scrollTop=0");
  await capture('work-editor-light');
  await send('Emulation.setDeviceMetricsOverride', { width: 960, height: 640, deviceScaleFactor: 1, mobile: false });
  await evaluate("document.documentElement.dataset.theme='dark'");
  assert.ok(await editorControlsVisible(), 'editor buttons visible in minimum window');
  await noOverflow('minimum-size work editor');
  await capture('work-editor-dark-960');
  await click('取消');
  record('long detail text, expanded synopsis and grouped editor');

  const detail = originals.find(w => w.category === 'anime' && w.cover_path) || originals[0];
  const pages = [ ['home','/','.work-card'], ['calendar','/calendar','.cal-col'], ['activity','/activity','.activity-item'], ['stats','/stats','.stats-grid'], ['import','/import','.import-source-card'], ['detail',`/work/${detail.id}`,'.detail-card'], ['series','/series','.series-page'] ];
  for (const theme of ['light','dark']) {
    const width = theme === 'light' ? 1280 : 960;
    await send('Emulation.setDeviceMetricsOverride', { width, height: theme === 'light' ? 840 : 720, deviceScaleFactor: 1, mobile: false });
    for (const [name, url, selector] of pages) {
      await route(url, selector);
      await evaluate(`document.documentElement.dataset.theme='${theme}'`);
      await noOverflow(`${name} ${theme}`);
      await capture(`${name}-${theme}-${width}`);
      report.layouts.push({ page: name, theme, width, noHorizontalOverflow: true });
    }
  }
  await send('Emulation.setDeviceMetricsOverride', { width: 1920, height: 1080, deviceScaleFactor: 1, mobile: false });
  await route('/', '.work-card');
  await noOverflow('wide library');
  assert.ok(await evaluate("document.querySelector('.work-card').getBoundingClientRect().width<250"));
  record('wide screen library keeps readable card widths');
  await send('Emulation.setDeviceMetricsOverride', { width: 960, height: 720, deviceScaleFactor: 1, mobile: false });
  await route('/calendar','.cal-col');
  assert.equal(await evaluate("document.querySelectorAll('.cal-col').length"), 7);
  const weekday = new Date().getDay() || 7;
  assert.ok(await evaluate(`document.querySelector('.cal-today .cal-day-label')?.textContent===["周一","周二","周三","周四","周五","周六","周日"][${weekday-1}]`));
  await click('回到今天');
  assert.equal(await evaluate("document.querySelectorAll('.cal-col').length"), 1);
  await evaluate("document.querySelector('.weekday-button').click();document.querySelector('.calendar-filter-row input[type=checkbox]').click()");
  await wait(() => evaluate("document.querySelectorAll('.cal-item').length===1"), 'calendar collection intersection');
  record('calendar today uses weekday identity and collection matches this week');
  await route('/activity','.activity-item');
  const action = await evaluate("document.querySelectorAll('.activity-filters button')[1].textContent");
  await evaluate("document.querySelectorAll('.activity-filters button')[1].click()");
  await wait(()=>evaluate("new Set([...document.querySelectorAll('.activity-action')].map(e=>e.textContent)).size===1"),'server-filtered activity');
  record(`activity filter: ${action}`);

  await route('/import','.import-source-card');
  await click('在线搜索');
  await input('[aria-label="搜索在线作品"]','preview');
  await click('搜索');
  await wait(() => evaluate("document.querySelectorAll('.api-row').length===2"), 'API search');
  await capture('import-search-dark-960');
  await noOverflow('API results');
  await evaluate("document.querySelector('.api-row button').click()");
  await wait(() => evaluate("!!document.querySelector('.work-form')"), 'API prefill');
  assert.ok(await evaluate("[...document.querySelectorAll('.work-form input')].some(i=>i.value==='界面搜索验收作品')"));
  await click('取消');
  await input('[aria-label="搜索在线作品"]','empty');
  await click('搜索');
  await wait(() => evaluate("document.body.innerText.includes('没有找到相关结果')"), 'API empty state');
  record('API search, prefill and no results');

  await click('文件导入');
  // Only replace the native file picker and its file read; all parsing and database IPC remain real.
  const csv = '标题,类别,状态,年份\nUI验收导入条目,番剧,计划,2025\n';
  await evaluate(`(()=>{window.__qaOriginalFetch=window.fetch;window.__qaFileCalls=[];const mock=async(url,options)=>{const command=decodeURIComponent(String(url)).split('/').pop();if(command==='plugin:dialog|open'||command==='plugin:fs|read_text_file'){window.__qaFileCalls.push(command);const picker=command==='plugin:dialog|open';return new Response(picker?JSON.stringify('qa-preview.csv'):${JSON.stringify(csv)},{headers:{'Tauri-Response':'ok','Content-Type':picker?'application/json':'application/octet-stream'}});}return window.__qaOriginalFetch(url,options);};window.fetch=mock;if(window.fetch!==mock)throw Error('Cannot install file picker transport mock');})()`);
  await evaluate("document.querySelector('[aria-label=\"选择 Bangumi CSV 文件\"]').click()");
  try { await wait(() => evaluate("document.querySelectorAll('.import-preview tbody tr').length===1"), 'file preview'); }
  catch (error) { console.error(await evaluate("({text:document.querySelector('.import-page')?.innerText,calls:window.__qaFileCalls})")); await capture('import-preview-failure'); throw error; }
  await noOverflow('preview table');
  await capture('import-preview-dark-960');
  await evaluate("window.fetch=window.__qaOriginalFetch;delete window.__qaOriginalFetch;delete window.__qaFileCalls");
  const importButton = await evaluate("[...document.querySelectorAll('button')].find(b=>b.textContent.includes('导入所选'))?.textContent");
  assert.ok(importButton);
  await click(importButton.trim());
  await wait(async () => (await storage('list_works')).some(w=>w.title==='UI验收导入条目'), 'file import into private library');
  record('CSV preview selection and real transactional import into QA copy');

  await route('/settings','.settings-nav');
  assert.equal(await evaluate("document.querySelectorAll('.settings-nav-item').length"),6);
  await evaluate("[...document.querySelectorAll('.settings-nav-item')].find(b=>b.innerText.includes('备份与恢复')).click()");
  assert.equal(await evaluate("document.querySelectorAll('input[name=backupMode]').length"),2);
  record('settings classification and backup options preserved');
  const after = await storage('list_works');
  assert.ok(originals.every(w=>after.some(a=>a.id===w.id && a.title===w.title)));
  report.reliability = await require('./reliability_checks.cjs')({evaluate, send, storage, click, input, route, capture, wait, sleep, config, qaId, originals});
  report.libraryWorkflow = await require('./library_workflow_checks.cjs')({evaluate,send,storage,click,input,route,capture,wait,sleep,config});
  report.organization = await require('./organization_checks.cjs')({evaluate,send,storage,click,input,route,capture,wait,sleep,config});
  report.tracking = await require('./tracking_checks.cjs')({evaluate,send,storage,click,input,route,capture,wait,sleep,config});
  report.modalPosition = await require('./modal_position_checks.cjs')({evaluate,send,storage,click,input,route,capture,wait,sleep,config});
  report.optimization = await require('./optimization_checks.cjs')({evaluate,send,storage,click,input,route,capture,wait,sleep,config});
  const originalsAfterWorkflows=await storage('list_works');
  assert.ok(originals.every(w=>originalsAfterWorkflows.some(a=>a.id===w.id&&a.title===w.title)));
  // All original IDs/titles were checked above. Only clear the private, disposable QA fixture.
  const privateInfo = await storage('info');
  assert.equal(path.resolve(privateInfo.directory), path.join(config.case, 'review', 'data'));
  await storage('clear_works', { expectedLibraryId: privateInfo.libraryId, expectedGeneration: privateInfo.generation });
  await evaluate("window.dispatchEvent(new Event('works-changed'))");
  await route('/', '.empty');
  await wait(() => evaluate("document.body.innerText.includes('还没有任何作品')"), 'empty library');
  await capture('home-empty-dark-960');
  await route('/stats', '.stats-grid');
  assert.equal(await evaluate("document.querySelectorAll('.chart-empty').length"),5);
  await capture('stats-empty-dark-960');
  await route('/activity', '.empty');
  assert.ok(await evaluate("document.body.innerText.includes('没有符合条件的动态')"));
  record('empty library, zero-data statistics and activity states');
  assert.deepEqual(exceptions, []);
  report.passed = true; report.uncaughtExceptions = exceptions; report.originalWorkIdsAndTitlesPreservedBeforeEmptyFixture = true;
  fs.writeFileSync(path.join(config.case,'pages-report.json'),JSON.stringify(report,null,2));
  console.log(JSON.stringify(report)); ws.close();
})().catch(error => { console.error(error); process.exit(1); });
