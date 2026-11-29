const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs'),vm=require('node:vm'),ts=require('typescript');
const exported={};
const js=ts.transpileModule(fs.readFileSync('src/lib/organize.ts','utf8'),{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2020}}).outputText;
vm.runInThisContext(`(function(exports,require){${js}\n})`)(exported,()=>({}));
test('activity date range includes the whole selected local day and rejects inverted or invalid dates',()=>{
 const range=exported.activityDateRange('2026-11-01','2026-11-02');
 const start=new Date(range.from),end=new Date(range.to);
 assert.equal(start.getDate(),1);assert.equal(start.getHours(),0);assert.equal(end.getDate(),3);assert.equal(end.getHours(),0);
 assert.deepEqual(exported.activityDateRange('',''),{from:'',to:''});
 for(const [from,to] of [['2026-11-02','2026-11-01'],['2026-02-30',''],['2026-13-01',''],['2026-1-1','']])assert.throws(()=>exported.activityDateRange(from,to));
});
test('batch mutations reject cards from a different library or generation before sending writes',async()=>{
 const info={libraryId:'a',generation:2};
 await assert.rejects(exported.batchUpdate(info,[{id:1,library_id:'b',library_generation:2}],{status:'completed'},''),/资料库/);
 await assert.rejects(exported.batchUpdate(info,[{id:1,library_id:'a',library_generation:1}],{status:'completed'},''),/资料库/);
});
