const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs'),vm=require('node:vm'),ts=require('typescript');
const exported={};
const js=ts.transpileModule(fs.readFileSync('src/lib/libraryView.ts','utf8'),{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2020}}).outputText;
vm.runInThisContext(`(function(exports){${js}\n})`)(exported);
const {emptyLibraryView,loadLibraryView,saveLibraryView}=exported;
const storage=()=>{const data=new Map();return{getItem:key=>data.get(key)||null,setItem:(key,value)=>data.set(key,value)};};
test('returning restores filters, sort, loaded batches and scroll per library',()=>{
 const store=storage();const view={...emptyLibraryView('created_desc'),category:'anime',status:'watching',year:2025,season:'autumn',search:'故事',tagFilter:'科幻',sort:'title',visible:360,scrollY:1530};
 saveLibraryView(store,'a',view);assert.deepEqual(loadLibraryView(store,'a','year_desc'),view);assert.deepEqual(loadLibraryView(store,'b','year_desc'),emptyLibraryView('year_desc'));
});
test('malformed, unavailable and out-of-range session state falls back safely',()=>{
 const store=storage();store.getItem=()=>'{broken';assert.deepEqual(loadLibraryView(store,'a','title'),emptyLibraryView('title'));
 assert.deepEqual(loadLibraryView(null,'a','title'),emptyLibraryView('title'));assert.doesNotThrow(()=>saveLibraryView(null,'a',emptyLibraryView('title')));
 store.getItem=()=>JSON.stringify({category:'bad',status:'bad',year:-1,season:'fall',sort:'bad',visible:-1,scrollY:-100});
 const value=loadLibraryView(store,'a','title');assert.equal(value.category,'all');assert.equal(value.sort,'title');assert.equal(value.visible,120);assert.equal(value.scrollY,0);
});
