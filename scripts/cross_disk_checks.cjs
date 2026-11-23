const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const crypto=require('node:crypto');
function files(root,onlyAssets=false) {
  const result={};
  function walk(dir) { for(const item of fs.readdirSync(dir,{withFileTypes:true})) {
    const file=path.join(dir,item.name);
    if(item.isDirectory())walk(file);
    else if(item.isFile())result[path.relative(root,file)]=crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  }}
  if(onlyAssets){for(const name of ['covers','backgrounds'])if(fs.existsSync(path.join(root,name)))walk(path.join(root,name));}
  else walk(root);
  return result;
}
module.exports=async function({storage,evaluate,settings,wait,phase}) {
  const target=settings.crossDriveDir;
  assert.ok(target && path.isAbsolute(target));
  assert.match(target,/ACG-Tracker-QA/);
  assert.notEqual(path.parse(target).root.toLowerCase(),path.parse(settings.installDir).root.toLowerCase(),'Must exercise two physical drive letters');
  const directory=path.join(settings.installDir,'data');
  const canonical = value => fs.realpathSync.native(value).replace(/^\\\\\?\\/,'').toLowerCase();
  const sameDirectory = (a,b) => canonical(a)===canonical(b);
  const verify = expected => {
    assert.deepEqual(files(target,true),expected.artwork);
    assert.deepEqual(files(directory,true),expected.artwork,'Source artwork must remain intact');
    assert.notEqual(path.parse(canonical(target)).root,path.parse(canonical(directory)).root,'Must cross actual volumes, including redirected temporary directories');
  };
  if(phase==='cross-move') {
    const info=await storage('info');
    if(fs.existsSync(target) && sameDirectory(info.directory,target)) {
      const expected=JSON.parse(fs.readFileSync(path.join(settings.case,'cross-disk-expected.json'),'utf8'));
      assert.deepEqual((await storage('export_records')).works,expected.works); verify(expected);
      fs.writeFileSync(path.join(settings.case,'cross-disk-moved.json'),JSON.stringify({passed:true,source:directory,target,works:expected.works.length,artworkFiles:Object.keys(expected.artwork).length}));
      return;
    }
    assert.ok(sameDirectory(info.directory,directory));
    const original=(await storage('export_records')).works;
    const artwork=files(directory,true);
    fs.writeFileSync(path.join(settings.case,'cross-disk-expected.json'),JSON.stringify({works:original,artwork}));
    await storage('set_settings',{values:{auto_backup:'false'}});
    await storage('move_library',{directory:target});
    assert.ok(sameDirectory((await storage('info')).directory,target));
    assert.deepEqual((await storage('export_records')).works,original);
    verify({artwork});
    fs.writeFileSync(path.join(settings.case,'cross-disk-moved.json'),JSON.stringify({passed:true,source:directory,target,works:original.length,artworkFiles:Object.keys(artwork).length}));
  } else {
    await wait(async()=>sameDirectory((await storage('info')).directory,target));
    const expected=JSON.parse(fs.readFileSync(path.join(settings.case,'cross-disk-expected.json'),'utf8'));
    assert.deepEqual((await storage('export_records')).works,expected.works);
    assert.deepEqual(files(target,true),expected.artwork);
    await storage('open_library',{directory});
    assert.deepEqual((await storage('export_records')).works,expected.works);
    await evaluate("window.dispatchEvent(new Event('library-changed'))");
    fs.writeFileSync(path.join(settings.case,'cross-disk-inventory.json'),JSON.stringify(files(target)));
    fs.writeFileSync(path.join(settings.case,'cross-disk-report.json'),JSON.stringify({passed:true,sourceDirectory:directory,migratedDirectory:target,actualSourceDirectory:fs.realpathSync.native(directory),actualMigratedDirectory:fs.realpathSync.native(target),works:expected.works.length,artworkFiles:Object.keys(expected.artwork).length,crossDriveMove:true,restartUsesMigratedLibrary:true,reopenSource:true,sourcePreserved:true},null,2));
  }
};
