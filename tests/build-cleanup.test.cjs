const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path');
const {cleanup}=require('../scripts/clean_build.cjs');
const outputs=path.resolve(__dirname,'../outputs');
function fixture(t) {
 fs.mkdirSync(outputs,{recursive:true});const root=fs.mkdtempSync(path.join(outputs,'cleanup-test-'));
 const write=(name,text='fixture')=>{const p=path.join(root,name);fs.mkdirSync(path.dirname(p),{recursive:true});fs.writeFileSync(p,text);return p;};
 write('package.json',JSON.stringify({name:'acg-tracker'}));
 t.after(()=>{const resolved=fs.realpathSync(root);assert.equal(path.dirname(resolved),fs.realpathSync(outputs));assert.match(path.basename(resolved),/^cleanup-test-/);fs.rmSync(resolved,{recursive:true,force:true});});
 return {root,write,exists:name=>fs.existsSync(path.join(root,name))};
}
test('cleanup removes project intermediates and retains source, libraries, packages and dependency caches',t=>{
 const f=fixture(t);
 const removed=['src-tauri/target/debug/incremental/unit/a.o','src-tauri/target/debug/deps/acg_tracker_lib-abc.exe','src-tauri/target/release/deps/libacg_tracker_lib-abc.rlib','src-tauri/target/debug/build/acg-tracker-a123/out/resource.res','src-tauri/target/release/.fingerprint/acg-tracker-a123/output','src-tauri/target/release/acg_tracker_lib.lib','src-tauri/target/release/acg_tracker_lib.dll.lib','src-tauri/target/release/acg_tracker_lib.dll.exp','src-tauri/target/debug/acg-tracker.pdb','src-tauri/target/release/acg_tracker.pdb','node_modules/.vite-temp/config.mjs','tsconfig.node.tsbuildinfo'];
 const retained=['src/main.tsx','save_data/acg.db','src-tauri/target/debug/data/acg.db','src-tauri/target/release/data/covers/image.png','outputs/portable.exe','outputs/backups/acg.db','src-tauri/target/release/acg-tracker.exe','src-tauri/target/release/bundle/nsis/setup.exe','src-tauri/target/release/nsis/x64/installer.nsi','src-tauri/target/.tauri/NSIS/makensis.exe','src-tauri/target/release/deps/libsqlx-123.rlib','src-tauri/target/debug/build/libsqlite3-sys-123/library.lib','dist/index.html'];
 for(const name of [...removed,...retained])f.write(name);
 const result=cleanup(f.root);assert.equal(result.files,removed.length);
 for(const name of removed)assert.equal(f.exists(name),false,name);
 for(const name of retained)assert.equal(f.exists(name),true,name);
 assert.equal(cleanup(f.root).files,0);
});
test('frontend cleanup keeps native compiler inputs available for the following Tauri build',t=>{
 const f=fixture(t);f.write('node_modules/.vite-temp/config.mjs');f.write('src-tauri/target/debug/deps/acg_tracker_lib-123.rlib');f.write('dist/index.html');
 assert.equal(cleanup(f.root,'frontend').files,1);assert.ok(f.exists('src-tauri/target/debug/deps/acg_tracker_lib-123.rlib'));assert.ok(f.exists('dist/index.html'));
});
test('library markers inside an otherwise disposable cache protect the entire directory',t=>{
 const f=fixture(t);f.write('src-tauri/target/debug/incremental/user-library/acg.db');f.write('src-tauri/target/debug/incremental/a.o');
 const result=cleanup(f.root);assert.ok(result.protected.includes('src-tauri/target/debug/incremental'));assert.ok(f.exists('src-tauri/target/debug/incremental/user-library/acg.db'));assert.ok(f.exists('src-tauri/target/debug/incremental/a.o'));
});
test('cleanup does not follow directory junctions or symlinks',t=>{
 const f=fixture(t);const outside=fixture(t);outside.write('acg_tracker_lib-abc.rlib','keep outside');
 const deps=path.join(f.root,'src-tauri/target/release/deps');fs.mkdirSync(path.dirname(deps),{recursive:true});
 try {fs.symlinkSync(outside.root,deps,process.platform==='win32'?'junction':'dir');} catch(e) {if(['EPERM','EACCES'].includes(e.code)){t.skip('creating links is not permitted');return;}throw e;}
 t.after(()=>{if(fs.existsSync(deps))fs.unlinkSync(deps);});
 const result=cleanup(f.root);assert.ok(result.protected.includes('src-tauri/target/release/deps'));assert.equal(fs.readFileSync(path.join(outside.root,'acg_tracker_lib-abc.rlib'),'utf8'),'keep outside');
});
test('cleanup refuses unknown stages or a directory without the project identity',t=>{
 const f=fixture(t);assert.throws(()=>cleanup(f.root,'all'),/stage/);f.write('package.json',JSON.stringify({name:'another-project'}));assert.throws(()=>cleanup(f.root),/workspace/);
});
