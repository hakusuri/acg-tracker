const {test}=require('node:test');
const assert=require('node:assert/strict');
const {peVersion}=require('../scripts/check_release.cjs');

test('Windows version reader handles both Tauri and NSIS fixed-info layouts',()=>{
 const tauri=Buffer.from('bd04effe0000010003000000000006000300000000000600','hex');
 const nsis=Buffer.from('bd04effe0000000003000000000006000300000000000600','hex');
 assert.equal(peVersion(tauri),'0.3.6');assert.equal(peVersion(nsis),'0.3.6');
});
test('truncated and inconsistent fixed version blocks fail release validation',()=>{
 assert.throws(()=>peVersion(Buffer.from('bd04effe','hex')),/version information/);
 assert.throws(()=>peVersion(Buffer.from('bd04effe0000010003000000000006000300000000000500','hex')),/version information/);
});
