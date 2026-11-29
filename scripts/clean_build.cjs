// Only known, regenerable project artifacts are candidates. Never remove target itself.
const fs=require('node:fs'),path=require('node:path');
const appArtifact=/^(?:lib)?acg_tracker(?:_lib)?(?:[-.]).*\.(?:exe|dll|lib|rlib|rmeta|pdb|exp|o|obj|d|ilk)$/i;
const packageCache=/^acg-tracker-[0-9a-f]+$/i;
const inside=(parent,child)=>{const relative=path.relative(parent,child);return relative!==''&&!relative.startsWith(`..${path.sep}`)&&relative!=='..'&&!path.isAbsolute(relative);};

function cleanup(root,mode='native') {
 root=fs.realpathSync(root);
 if(JSON.parse(fs.readFileSync(path.join(root,'package.json'),'utf8')).name!=='acg-tracker')throw Error('Cleanup requires the ACG Tracker workspace');
 if(!['frontend','native'].includes(mode))throw Error('Unknown cleanup stage');
 const report={mode,files:0,bytes:0,removed:[],protected:[]};
 const safePath=relative=>{
  const absolute=path.resolve(root,relative);if(!inside(root,absolute))throw Error('Cleanup path escapes workspace');
  let cursor=root;
  for(const part of path.relative(root,absolute).split(path.sep)) {
   cursor=path.join(cursor,part);
   if(fs.existsSync(cursor)&&fs.lstatSync(cursor).isSymbolicLink())return null;
  }
  return absolute;
 };
 const inspect=absolute=>{
  const stat=fs.lstatSync(absolute);
  if(stat.isSymbolicLink())return null;
  if(!inside(root,fs.realpathSync(absolute)))return null;
  if(!stat.isDirectory())return {files:1,bytes:stat.size};
  let files=0,bytes=0;
  for(const name of fs.readdirSync(absolute)) {
   // A configured library inside a cache location still takes priority over cleanup.
   if(['acg.db','acg.db-wal','acg.db-shm','acg.db-journal','.acg.lock','data_dir.json'].includes(name.toLowerCase()))return null;
   const item=inspect(path.join(absolute,name));if(!item)return null;
   files+=item.files;bytes+=item.bytes;
  }
  return {files,bytes};
 };
 const remove=relative=>{
  const absolute=safePath(relative);
  if(!absolute){report.protected.push(relative);return;}
  if(!fs.existsSync(absolute))return;
  const stats=inspect(absolute);
  if(!stats){report.protected.push(relative);return;}
  fs.rmSync(absolute,{recursive:true,force:true,maxRetries:3,retryDelay:200});
  report.files+=stats.files;report.bytes+=stats.bytes;report.removed.push(relative);
 };
 for(const relative of ['node_modules/.vite-temp','node_modules/.vite','tsconfig.tsbuildinfo','tsconfig.node.tsbuildinfo'])remove(relative);
 if(mode==='native') {
  for(const profile of ['debug','release']) {
   const base=`src-tauri/target/${profile}`;
   remove(`${base}/incremental`);
   for(const area of ['deps','build','.fingerprint']) {
    const relative=`${base}/${area}`,directory=safePath(relative);
    if(!directory){report.protected.push(relative);continue;}
    if(!fs.existsSync(directory))continue;
    for(const name of fs.readdirSync(directory))if(area==='deps'?appArtifact.test(name):packageCache.test(name))remove(`${relative}/${name}`);
   }
   const directory=safePath(base);
   if(directory&&fs.existsSync(directory))for(const name of fs.readdirSync(directory)) {
    if(/^(?:lib)?acg_tracker_lib\.(?:dll(?:\.(?:lib|exp))?|lib|rlib|rmeta|pdb|exp|d)$/i.test(name)||/^acg[-_]tracker\.(?:pdb|d|ilk)$/i.test(name))remove(`${base}/${name}`);
   }
  }
 }
 return report;
}
module.exports={cleanup};
if(require.main===module) {
 const root=path.resolve(__dirname,'..');
 const report=cleanup(root,process.argv.includes('--frontend')?'frontend':'native');
 report.version=JSON.parse(fs.readFileSync(path.join(root,'package.json'),'utf8')).version;
 report.completedAt=new Date().toISOString();
 const outputs=path.join(root,'outputs');fs.mkdirSync(outputs,{recursive:true});
 fs.writeFileSync(path.join(outputs,'build-cleanup-last.json'),JSON.stringify(report,null,2));
 fs.appendFileSync(path.join(outputs,'build-cleanup-history.jsonl'),JSON.stringify(report)+'\n');
 console.log(JSON.stringify({cleanup:true,mode:report.mode,files:report.files,bytes:report.bytes,protected:report.protected,report:'outputs/build-cleanup-last.json'}));
}
