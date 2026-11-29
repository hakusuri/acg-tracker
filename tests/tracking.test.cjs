const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs'),vm=require('node:vm'),ts=require('typescript');
const exported={};
const js=ts.transpileModule(fs.readFileSync('src/lib/tracking.ts','utf8'),{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2020}}).outputText;
vm.runInThisContext(`(function(exports,require){${js}\n})`)(exported,()=>({}));
test('relation labels reflect the current work and preserve original/adaptation direction',()=>{
 const r={from_work_id:1,to_work_id:2,kind:'adaptation'};
 assert.equal(exported.relationLabel(r,1),'改编作品');assert.equal(exported.relationLabel(r,2),'原作');
 for(const [kind,forward,inverse] of [['sequel','续作','前作'],['side_story','外传','本篇'],['fd','FD','本篇游戏']]) {
  assert.equal(exported.relationLabel({...r,kind},1),forward);assert.equal(exported.relationLabel({...r,kind},2),inverse);
 }
});
test('unknown completion dates stay unknown and timestamps display as local calendar dates',()=>{
 assert.equal(exported.completionDate(null),'');assert.equal(exported.completionDate('invalid'),'');
 assert.equal(exported.completionDate('2020-02-29'),'2020-02-29');
 const value='2026-11-24T23:30:00Z',d=new Date(value);
 assert.equal(exported.completionDate(value),`${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')}`);
});
test('progress mutations reject old work IDs or library generations before any write',async()=>{
 const work={id:1,library_id:'a',library_generation:2};
 for(const state of [{workId:2,libraryId:'a',generation:2},{workId:1,libraryId:'b',generation:2},{workId:1,libraryId:'a',generation:1}])await assert.rejects(exported.changeProgress('update_progress_item',work,state,{}),/切换/);
 assert.throws(()=>exported.workContext({id:1}),/缺失/);
});
