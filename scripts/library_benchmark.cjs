const fs=require('node:fs');
const path=require('node:path');
const assert=require('node:assert/strict');
const config=JSON.parse(fs.readFileSync(process.argv[2],'utf8'));
const label=process.argv[3],count=Number(process.argv[4]);
assert.match(config.identifier,/^com\.acg\.qa\d{14}$/);
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
async function wait(fn) {const end=Date.now()+90000;while(Date.now()<end){const value=await fn();if(value)return value;await sleep(40);}throw Error('Benchmark timeout');}
(async()=>{
  const target=await wait(async()=>{try{return(await(await fetch(`http://127.0.0.1:${config.port}/json/list`)).json()).find(t=>t.type==='page'&&/tauri|localhost/i.test(t.url));}catch{return null;}});
  const ws=new WebSocket(target.webSocketDebuggerUrl);await new Promise((r,j)=>{ws.onopen=r;ws.onerror=j;});
  let seq=0;const pending=new Map();ws.onmessage=e=>{const m=JSON.parse(e.data);if(m.id){const p=pending.get(m.id);pending.delete(m.id);m.error?p.reject(Error(JSON.stringify(m.error))):p.resolve(m.result);}};
  const send=(method,params={})=>new Promise((resolve,reject)=>{const id=++seq;pending.set(id,{resolve,reject});ws.send(JSON.stringify({id,method,params}));});
  const evaluate=async expression=>{const r=await send('Runtime.evaluate',{expression,awaitPromise:true,returnByValue:true});if(r.exceptionDetails)throw Error(JSON.stringify(r.exceptionDetails));return r.result.value;};
  await wait(()=>evaluate("!!document.querySelector('.library-filters')"));
  await send('Page.enable');
  await evaluate('sessionStorage.clear()');
  await send('Page.addScriptToEvaluateOnNewDocument',{source:"window.__benchmarkFirstCard=null;new MutationObserver(()=>{if(window.__benchmarkFirstCard===null&&document.querySelector('.work-card'))window.__benchmarkFirstCard=performance.now();}).observe(document,{childList:true,subtree:true});"});
  await send('Page.reload',{ignoreCache:true});
  let firstCardMs;
  try { firstCardMs=await wait(()=>evaluate('window.__benchmarkFirstCard')); }
  catch(error) { console.error(await evaluate("({mark:window.__benchmarkFirstCard,cards:document.querySelectorAll('.work-card').length,url:location.href,body:document.body?.innerText.slice(0,1200)})"));throw error; }
  await sleep(100);
  const cards=await evaluate("document.querySelectorAll('.work-card').length");
  const reads=await evaluate(`(async()=>{const result=[];for(let i=0;i<3;i++){const start=performance.now();const rows=await window.__TAURI_INTERNALS__.invoke('storage_command',{operation:${JSON.stringify(label==='baseline'?'list_works':'list_work_cards')},args:{}});result.push({ms:performance.now()-start,rows:rows.length,bytes:new TextEncoder().encode(JSON.stringify(rows)).length});}return result;})()`);
  assert.ok(reads.every(r=>r.rows===count));
  const searchStart=performance.now();
  await evaluate("(()=>{const e=document.querySelector('[aria-label=搜索作品]');Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(e,'性能验收0001');e.dispatchEvent(new Event('input',{bubbles:true}));})()");
  await wait(()=>evaluate("document.querySelectorAll('.work-card').length===1"));
  const report={label,works:count,firstCardMs,renderedCards:cards,searchObservedMs:performance.now()-searchStart,reads,fixture:'synthetic works with long synopsis and notes; no user data modified'};
  fs.writeFileSync(path.join(config.case,`benchmark-${label}-${count}.json`),JSON.stringify(report,null,2));console.log(JSON.stringify(report));ws.close();
})().catch(e=>{console.error(e);process.exit(1);});
