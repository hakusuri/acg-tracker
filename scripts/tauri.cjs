const {spawnSync}=require('node:child_process');
const path=require('node:path');
const root=path.resolve(__dirname,'..');
const args=process.argv.slice(2);
const builds=['build','bundle'].includes(args[0]);
const result=spawnSync(process.execPath,[path.join(root,'node_modules/@tauri-apps/cli/tauri.js'),...args],{
 cwd:root,stdio:'inherit',env:{...process.env,...(builds?{CARGO_INCREMENTAL:'0'}:{})}
});
let status=result.status??1;
if(result.error)console.error(result.error.message);
// The child has finished: no frontend assets or compiler inputs are removed mid-build.
if(builds) {
 const cleaned=spawnSync(process.execPath,[path.join(__dirname,'clean_build.cjs')],{cwd:root,stdio:'inherit'});
 if(cleaned.status!==0){console.error('构建清理未完成，请检查上方错误。');status=status||1;}
}
process.exitCode=status;
