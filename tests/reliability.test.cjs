const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const ts = require('typescript');
function load(name) {
  const exports = {};
  const js = ts.transpileModule(fs.readFileSync(`src/lib/${name}.ts`, 'utf8'), {compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2020}}).outputText;
  vm.runInThisContext(`(function(exports){${js}\n})`)(exports);
  return exports;
}
const { createLatestRequest } = load('latestRequest');
const { createPathCache } = load('coverCache');
const { draftKey, draftBaseline, readDraft, writeDraft } = load('workDraft');
const tick = () => new Promise(resolve => setImmediate(resolve));
test('superseded requests cannot publish results, errors or loading completion', () => {
  const gate = createLatestRequest(); const first = gate.start(); const latest = gate.start();
  assert.equal(first(),false); assert.equal(latest(),true);
  gate.invalidate(); assert.equal(latest(),false);
  assert.equal(gate.start()(),true);
});
test('path checks share pending work and expire positives and negatives', async () => {
  let time=0, calls=0, release;
  const cache=createPathCache(()=>{calls++;return new Promise(resolve=>{release=resolve;});},()=>time);
  const a=cache.check('a'),b=cache.check('a'); await tick(); assert.equal(calls,1);
  release(true); assert.deepEqual(await Promise.all([a,b]),[true,true]);
  time=29_999; assert.equal(await cache.check('a'),true); assert.equal(calls,1);
  time=30_000; const c=cache.check('a'); await tick(); release(false); assert.equal(await c,false); assert.equal(calls,2);
  time+=3000; const d=cache.check('a'); await tick(); release(true); await d; assert.equal(calls,3);
});
test('path check errors retry and invalidation cannot republish a late result', async () => {
  let calls=0, release;
  const cache=createPathCache(()=>{calls++;if(calls===1)throw Error('temporary');return new Promise(resolve=>{release=resolve;});});
  await assert.rejects(cache.check('a'),/temporary/);
  const late=cache.check('a'); await tick(); const oldRelease=release;
  cache.clear(); const next=cache.check('a'); await tick(); release(true); oldRelease(false);
  assert.equal(await late,false); assert.equal(await next,true); assert.equal(await cache.check('a'),true); assert.equal(calls,3);
});
function store() { const values=new Map(); return { getItem:k=>values.get(k)||null, setItem:(k,v)=>values.set(k,v), removeItem:k=>values.delete(k) }; }
const base={title:'Original',category:'anime',status:'planned',notes:'原笔记',revision:2,library_id:'a',library_generation:1};
test('drafts preserve Unicode, source IDs, notes and null fields without mutating originals', () => {
  const storage=store(),key=draftKey('a',1),form={...base,title:'新标题',notes:'多行\n笔记',bangumi_id:7,year:null};
  writeDraft(storage,key,base,form);
  const draft=readDraft(storage,key); assert.deepEqual(draft.form,form); assert.equal(draft.baseline,draftBaseline(base)); assert.equal(base.notes,'原笔记');
});
test('draft namespaces distinguish libraries, work IDs and new entries', () => {
  assert.notEqual(draftKey('a',1),draftKey('b',1)); assert.notEqual(draftKey('a',1),draftKey('a')); assert.notEqual(draftKey('a',1),draftKey('a',2));
});
test('reopening an unchanged library can recover drafts but changed revisions or fields cannot', () => {
  assert.equal(draftBaseline(base),draftBaseline({...base,library_generation:9}));
  assert.notEqual(draftBaseline(base),draftBaseline({...base,revision:3}));
  assert.notEqual(draftBaseline(base),draftBaseline({...base,notes:'updated elsewhere'}));
});
test('malformed drafts are rejected without deleting their bytes; storage errors propagate', () => {
  const storage=store(); storage.setItem('a','broken'); assert.throws(()=>readDraft(storage,'a')); assert.equal(storage.getItem('a'),'broken');
  storage.setItem('a',JSON.stringify({version:1,baseline:'',updatedAt:'now',form:{...base,notes:[]}})); assert.throws(()=>readDraft(storage,'a'),/字段/);
  assert.throws(()=>writeDraft({setItem:()=>{throw Error('Quota');}},'a',base,base),/Quota/);
});
