const assert=require('node:assert/strict');
module.exports=async function({evaluate,send,storage,click,input,route,capture,wait}) {
 const id=await storage('insert_work',{input:{title:'QA弹窗定位与滚动',category:'anime',status:'watching',total_count:12}});
 for(let i=0;i<24;i++)await storage('insert_work',{input:{title:`QA弹窗候选${String(i).padStart(2,'0')}`,category:'anime',status:'planned'}});
 const pointer=async expression=>{
  const point=await evaluate(`(()=>{const el=${expression};if(!el||el.disabled)throw Error('Missing or disabled pointer target');el.scrollIntoView({block:'nearest'});const r=el.getBoundingClientRect();const x=r.left+r.width/2,y=r.top+r.height/2;const hit=document.elementFromPoint(x,y);return{x,y,visible:r.width>0&&r.height>0&&x>=0&&x<innerWidth&&y>=0&&y<innerHeight&&!!hit&&(hit===el||el.contains(hit))};})()`);
  assert.ok(point.visible,`Button must be visible and receive pointer input: ${JSON.stringify(point)}`);
  await send('Input.dispatchMouseEvent',{type:'mousePressed',x:point.x,y:point.y,button:'left',clickCount:1});
  await send('Input.dispatchMouseEvent',{type:'mouseReleased',x:point.x,y:point.y,button:'left',clickCount:1});
 };
 const buttons=text=>`[...document.querySelectorAll('.modal button')].find(b=>b.textContent.trim()===${JSON.stringify(text)})`;
 const results=[];
 for(const [index,size] of [[0,[960,640,1]],[1,[1280,840,1.5]],[2,[1920,1000,1]]]) {
  const [width,height,scale]=size;
  await send('Emulation.setDeviceMetricsOverride',{width,height,deviceScaleFactor:scale,mobile:false});
  await route(`/work/${id}`,'.relations-panel');
  await evaluate("document.querySelector('.relations-panel').scrollIntoView({block:'start'})");
  const before=await evaluate('({scroll:scrollY,overflow:document.body.style.overflow})');assert.ok(before.scroll>100);
  await pointer("[...document.querySelectorAll('button')].find(b=>b.textContent==='添加作品关联')");
  await wait(()=>evaluate("!!document.querySelector('.work-picker-item')"),'work picker for modal positioning');
  await wait(()=>evaluate("Math.abs(document.querySelector('.modal-overlay').getBoundingClientRect().top)<0.5"),'dialog entry animation settled');
  const bounds=await evaluate("(()=>{const o=document.querySelector('.modal-overlay'),m=document.querySelector('.modal'),b=document.querySelector('.modal-body'),f=document.querySelector('.modal-footer-region');const r=m.getBoundingClientRect(),or=o.getBoundingClientRect();return{portal:o.parentElement===document.body,top:r.top,bottom:r.bottom,left:r.left,right:r.right,overlayTop:or.top,overlayBottom:or.bottom,width:innerWidth,height:innerHeight,footerOutsideScroller:f?.parentElement===m,bodyScrollable:b.scrollHeight>b.clientHeight,locked:document.body.style.overflow==='hidden'};})()");
  assert.ok(bounds.portal&&bounds.footerOutsideScroller&&bounds.locked,JSON.stringify(bounds));
  assert.ok(bounds.top>=0&&bounds.bottom<=height&&bounds.left>=0&&bounds.right<=width,JSON.stringify(bounds));
  assert.ok(Math.abs(bounds.overlayTop)<1&&Math.abs(bounds.overlayBottom-height)<1,JSON.stringify(bounds));
  await pointer(buttons('取消'));await wait(()=>evaluate("!document.querySelector('.modal-overlay')"),'cancel button receives real mouse click');
  assert.equal(await evaluate('document.body.style.overflow'),before.overflow);
  await pointer("[...document.querySelectorAll('button')].find(b=>b.textContent==='添加作品关联')");
  await input('[aria-label="搜索要关联的作品"]',`QA弹窗候选${String(index).padStart(2,'0')}`);
  await wait(()=>evaluate("document.querySelectorAll('.work-picker-item').length===1"),'specific relation candidate');
  await pointer("document.querySelector('.work-picker-item')");
  await input('[aria-label="作品关联备注"]','按钮在视口内，可用鼠标点击');
  await capture(`modal-position-${width}-${height}-${scale}`);
  await pointer(buttons('保存作品关联'));await wait(()=>evaluate("!document.querySelector('.modal-overlay')"),'save button receives real mouse click');
  assert.equal((await storage('get_relations',{workId:id})).relations.length,index+1);
  await pointer("[...document.querySelectorAll('button')].find(b=>b.textContent==='添加作品关联')");
  await send('Input.dispatchKeyEvent',{type:'keyDown',key:'Escape',code:'Escape',windowsVirtualKeyCode:27});
  await send('Input.dispatchKeyEvent',{type:'keyUp',key:'Escape',code:'Escape',windowsVirtualKeyCode:27});
  await wait(()=>evaluate("!document.querySelector('.modal-overlay')"),'escape closes portaled dialog');
  assert.equal(await evaluate('document.body.style.overflow'),before.overflow);
  results.push({width,height,scale,...bounds,realCancelAndSaveClicks:true});
 }
 return {passed:true,cases:results};
};
