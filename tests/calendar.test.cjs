const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const ts = require('typescript');
const compiled = ts.transpileModule(fs.readFileSync('src/lib/calendarCache.ts', 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
const exportsCache = {};
vm.runInThisContext(`(function(exports){${compiled}\n})`)(exportsCache);
const { createCalendarCache } = exportsCache;
const deferred = () => { let resolve, reject; const promise = new Promise((a,b) => { resolve=a; reject=b; }); return { promise, resolve, reject }; };
const tick = () => new Promise(resolve => setImmediate(resolve));
const days = (n=1) => [{ weekday: 1, en: 'Mon', cn:'一', ja:'月', items: Array.from({length:n}, (_,i) => ({id:i+1,name:`Work ${i}`,nameCn:'',image:`https://images/${i}.png`})) }];
function fixture(overrides={}) {
  const writes = [];
  let requests=0;
  const deps = {source:'https://api.bgm.tv', directory:'D:/test/data', now:()=>Date.parse('2026-11-11T12:00:00Z'), read:async()=>null, write:async json=>{writes.push(JSON.parse(json));}, fetch:async()=>{requests++;return days();}, cover:async()=> 'D:/test/data/calendar_cache/covers/1.png', ...overrides};
  return {service:createCalendarCache(deps), writes, requests:()=>requests};
}
test('metadata is available before slow covers and downloads have at most four workers', async()=>{
  let active=0, peak=0;
  const waiting=[];
  const f=fixture({fetch:async()=>days(12),cover:async()=>{active++;peak=Math.max(peak,active);const d=deferred();waiting.push(d);await d.promise;active--;return 'D:/test/data/calendar_cache/covers/x.png';}});
  const off=f.service.useCovers();
  await f.service.load(); await tick();
  assert.equal(f.service.getSnapshot().days[0].items.length,12);
  assert.equal(f.service.getSnapshot().loading,false);
  assert.equal(active,4);
  for(let i=0;i<3;i++){waiting.splice(0).forEach(d=>d.resolve());await tick();}
  assert.equal(peak,4); off();
});
test('concurrent consumers share one metadata request',async()=>{
  const d=deferred();let requests=0;
  const f=fixture({fetch:()=>{requests++;return d.promise;}});
  const a=f.service.load(),b=f.service.load();await tick();
  assert.equal(requests,1); d.resolve(days()); await Promise.all([a,b]);
});
test('fresh matching cache avoids the network and discards foreign local cover paths',async()=>{
  const data=days();data[0].items[0].coverPath='D:/another-library/calendar_cache/covers/a.png';
  const f=fixture({read:async()=>JSON.stringify({source:'https://api.bgm.tv',fetchedAt:'2026-11-11T11:30:00Z',days:data})});
  await f.service.load();assert.equal(f.requests(),0);assert.equal(f.service.getSnapshot().days[0].items[0].coverPath,undefined);
});
test('stale cache stays visible during refresh and offline failure',async()=>{
  const d=deferred();
  const f=fixture({read:async()=>JSON.stringify({source:'https://api.bgm.tv',fetchedAt:'2026-11-10T11:30:00Z',days:days()}),fetch:()=>d.promise});
  const load=f.service.load();await tick();
  assert.equal(f.service.getSnapshot().days[0].items.length,1);assert.equal(f.service.getSnapshot().loading,false);
  d.reject(Error('offline'));await load;
  assert.equal(f.service.getSnapshot().days[0].items.length,1);assert.match(f.service.getSnapshot().error,/保留/);
});
test('week boundary expires cache even within the one hour TTL',async()=>{
  const f=fixture({now:()=>Date.parse('2026-11-09T00:05:00'),read:async()=>JSON.stringify({source:'https://api.bgm.tv',fetchedAt:'2026-11-08T23:50:00',days:days()})});
  await f.service.load();assert.equal(f.requests(),1);
});
test('malformed and wrong-source caches are rebuilt',async()=>{
  for(const raw of ['{bad',JSON.stringify({source:'https://other.example',days:days()}),JSON.stringify({source:'https://api.bgm.tv',days:[{items:[{}]}]})]) {
    const f=fixture({read:async()=>raw});await f.service.load();assert.equal(f.requests(),1);
  }
});
test('invalidated library ignores late network results and late reads',async()=>{
  const d=deferred();const f=fixture({fetch:()=>d.promise});
  const load=f.service.load();await tick();f.service.invalidate();d.resolve(days());await load;await tick();
  assert.equal(f.service.getSnapshot().days,null);assert.equal(f.writes.length,0);
  const read=deferred();const other=fixture({read:()=>read.promise});const loadOther=other.service.load();other.service.invalidate();read.resolve(null);await loadOther;
  assert.equal(other.requests(),0);
});
test('metadata-only consumer never downloads covers and write errors do not hide data',async()=>{
  let covers=0;const f=fixture({cover:async()=>{covers++;return 'x';},write:async()=>{throw Error('disk full');}});
  await f.service.load();await tick();assert.equal(covers,0);assert.equal(f.service.getSnapshot().days.length,1);
});
test('stopping calendar cover consumption stops queued downloads',async()=>{
  const d=deferred();let covers=0;
  const f=fixture({fetch:async()=>days(20),cover:async()=>{covers++;await d.promise;return 'x';}});
  const off=f.service.useCovers();await f.service.load();await tick();off();d.resolve();await tick();
  assert.equal(covers,4);assert.ok(f.service.getSnapshot().days[0].items.every(i=>!i.coverPath));
});
test('library invalidation followed by component cleanup cannot restart cover work or persist old cache',async()=>{
  let covers=0;const d=deferred();
  const f=fixture({fetch:()=>d.promise,cover:async()=>{covers++;return 'x';}});
  const off=f.service.useCovers();const load=f.service.load();await tick();f.service.invalidate();off();d.resolve(days());await load;await tick();
  assert.equal(covers,0);assert.equal(f.writes.length,0);
});
