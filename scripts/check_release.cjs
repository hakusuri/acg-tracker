const fs=require('node:fs');
const path=require('node:path');
const assert=require('node:assert/strict');
const crypto=require('node:crypto');
const {execFileSync}=require('node:child_process');
const root=path.resolve(__dirname,'..');
const read=file=>fs.readFileSync(path.join(root,file),'utf8').replace(/^\uFEFF/,'');

function peVersion(data) {
  const marker=Buffer.from('bd04effe','hex');
  for(let offset=data.indexOf(marker);offset>=0;offset=data.indexOf(marker,offset+4)) {
    // NSIS emits structure version 0; Tauri emits 0x10000. Windows accepts both.
    if(offset+24>data.length||![0,0x10000].includes(data.readUInt32LE(offset+4)))continue;
    const ms=data.readUInt32LE(offset+8),ls=data.readUInt32LE(offset+12);
    if(ms!==data.readUInt32LE(offset+16)||ls!==data.readUInt32LE(offset+20))continue;
    return `${ms>>>16}.${ms&65535}.${ls>>>16}`;
  }
  throw Error('Executable lacks fixed Windows version information');
}
function main() {
  const pkg=JSON.parse(read('package.json')),lock=JSON.parse(read('package-lock.json')),config=JSON.parse(read('src-tauri/tauri.conf.json'));
  const version=pkg.version;
  assert.match(version,/^\d+\.\d+\.\d+$/);
  for(const actual of [lock.version,lock.packages[''].version,config.version,read('src-tauri/Cargo.toml').match(/^version = "([^"]+)"/m)?.[1],read('src-tauri/Cargo.lock').match(/name = "acg-tracker"\s+version = "([^"]+)"/)?.[1]])assert.equal(actual,version,'Versions must match');
  assert.equal(config.identifier,'com.acg.tracker');
  if(process.env.GITHUB_REF_TYPE==='tag')assert.equal(process.env.GITHUB_REF_NAME,`v${version}`,'Release tag must match the source version');
  assert.ok(!(config.app.windows||[]).some(window=>window.additionalBrowserArgs||window.visible===false),'Production window cannot inherit QA options');
  const tracked=execFileSync('git',['-c','core.quotepath=false','ls-files','-z'],{cwd:root,encoding:'utf8'}).split('\0').filter(Boolean);
  const excluded=tracked.filter(file=>/^(outputs\/|save_data\/|node_modules\/|src-tauri\/target\/)|\.db(?:-(?:wal|shm|journal))?$|(^|\/)__pycache__\/|(^|\/)架构说明\.md$|^docs\/archive\/outputs-architecture\.md$/.test(file));
  assert.deepEqual(excluded,[],'Private libraries, local architecture documents and build caches must stay out of source commits');
  const report={version,identifier:config.identifier,sourceCommit:execFileSync('git',['rev-parse','HEAD'],{cwd:root,encoding:'utf8'}).trim(),workingTreeDirty:!!execFileSync('git',['status','--porcelain'],{cwd:root,encoding:'utf8'}).trim(),artifacts:{}};
  if(process.argv.includes('--artifacts')) {
    const nsis=read('src-tauri/target/release/nsis/x64/installer.nsi');
    assert.ok(nsis.includes(`!define VERSION "${version}"`)&&nsis.includes('!define BUNDLEID "com.acg.tracker"'),'Installer template identity or version mismatch');
    for(const name of [`ACG-Tracker-${version}-portable.exe`,`ACG Tracker_${version}_x64-setup.exe`]) {
      const data=fs.readFileSync(path.join(root,'outputs',name));assert.equal(data.subarray(0,2).toString(),'MZ');
      assert.equal(peVersion(data),version,`${name} embeds a stale version`);
      assert.ok(!/com\.acg\.qa\d{14}/.test(data.toString('latin1')),'QA identity in executable');
      for(const phrase of ['--remote-debugging-port','ACG Tracker QA '])for(const encoding of ['utf8','utf16le'])assert.ok(!data.includes(Buffer.from(phrase,encoding)),`QA option in ${name}`);
      report.artifacts[name]={bytes:data.length,sha256:crypto.createHash('sha256').update(data).digest('hex')};
    }
    if(process.argv.includes('--manifest')) {
      fs.writeFileSync(path.join(root,'outputs',`${version}-SHA256SUMS.txt`),Object.entries(report.artifacts).map(([name,value])=>`${value.sha256}  ${name}\n`).join(''));
      fs.writeFileSync(path.join(root,'outputs',`${version}-artifacts.json`),JSON.stringify(report,null,2));
    }
  }
  console.log(JSON.stringify({passed:true,...report}));
}
module.exports={peVersion};
if(require.main===module)main();
