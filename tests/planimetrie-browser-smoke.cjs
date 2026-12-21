'use strict';
const assert=require('node:assert/strict'),fs=require('node:fs/promises');
const {makeServer,guard,playwright}=require('./qa-support.cjs');
const {jsPDF}=require('../js/vendor/jspdf.umd.min.js');
const server=makeServer({raw:true});
(async()=>{
 const base=await server.start();
 const browser=await playwright('chromium').chromium.launch({headless:true,args:['--no-sandbox']});
 try{
  const c=await browser.newContext({viewport:{width:1024,height:768},acceptDownloads:true});
  const blocked=await guard(c,new URL(base).origin);
  const p=await c.newPage(),errors=[];p.on('pageerror',e=>errors.push(String(e)));
  await p.goto(base+'index.html#document-generation',{waitUntil:'domcontentloaded'});
  await p.waitForSelector('#screen-document-generation',{state:'attached'});
  await p.evaluate(()=>{document.body.dataset.authReady='true';document.body.dataset.authenticated='true';document.body.dataset.role='admin';document.querySelector('#login-view').hidden=true;document.querySelector('#screens').hidden=false;document.querySelectorAll('.screen').forEach(s=>s.hidden=s.dataset.screen!=='document-generation');});
  assert.equal(await p.locator('#screen-document-generation .document-module-card').count(),1);
  assert.equal(await p.locator('#screen-document-generation').getByText('DUVRI',{exact:false}).count(),0);
  await p.locator('.document-module-open').click();
  await p.waitForURL('**/planimetrie/index.html');
  await p.locator('#bDati').click();
  for(const [id,val] of Object.entries({dCliente:'Cliente QA',dSede:'Sede di prova',dIndirizzo:'Via Test 1',dPiano:'Terra'}))await p.locator('#'+id).fill(val);
  const doc=new jsPDF({orientation:'landscape',format:'a4'});doc.rect(15,15,250,175);doc.line(150,15,150,190);doc.text('BASE DI PROVA',25,30);doc.setProperties({subject:'colligo-ritaglio=0,0,10000,5000'});
  await p.locator('#fPianta').setInputFiles({name:'sintetica.pdf',mimeType:'application/pdf',buffer:Buffer.from(doc.output('arraybuffer'))});
  await p.waitForFunction(()=>document.querySelector('#prog').textContent.includes('Pianta salvata'));
  await p.locator('#bDatiOk').click();
  await p.waitForFunction(()=>document.querySelector('#img').naturalWidth>0);
  const plan=()=>p.locator('#img').boundingBox();
  async function mark(mode,u,v){await p.locator('[data-m="'+mode+'"]').click();const b=await plan();await p.mouse.click(b.x+b.width*u,b.y+b.height*v)}
  await mark('E',.25,.25);await mark('U',.75,.25);await mark('VSQ',.5,.65);await p.locator('#sOk').click();
  await p.locator('[data-m="FRECCIA"]').click();let b=await plan();await p.mouse.click(b.x+b.width*.32,b.y+b.height*.48);await p.mouse.click(b.x+b.width*.65,b.y+b.height*.48);
  await p.reload();await p.waitForFunction(()=>document.querySelector('#img').naturalWidth>0);
  assert.match(await p.locator('#info').textContent(),/2 presidi.*1 frecce.*1/);
  await p.locator('#bInvia').click();assert.equal(await p.locator('#fFine h3').textContent(),'Rilievo pronto');
  let d=await Promise.all([p.waitForEvent('download'),p.locator('#bEsporta').click()]);let bytes=await fs.readFile(await d[0].path());const survey=JSON.parse(bytes.toString());
  assert.equal(survey.presidi.length,2);assert.equal(survey.vsq.length,1);assert.equal(survey.frecce.length,1);assert.deepEqual(survey.pianta.ritaglio,[0,0,10000,5000]);assert.match(survey.pianta.dataUrl,/^data:image\//);
  d=await Promise.all([p.waitForEvent('download'),p.locator('#bPdf').click()]);assert.match((await fs.readFile(await d[0].path())).subarray(0,5).toString(),/%PDF-/);
  await p.locator('#bFineOk').click();await p.locator('#bElenco').click();await p.locator('#fImporta').setInputFiles({name:'rilievo.json',mimeType:'application/json',buffer:bytes});await p.waitForSelector('#fElenco',{state:'hidden'});
  await p.waitForFunction(()=>document.querySelector('#img').naturalWidth>0);assert.match(await p.locator('#info').textContent(),/2 presidi/);
  await p.setViewportSize({width:390,height:844});await p.waitForTimeout(100);
  assert.equal(await p.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+2),true);
  assert.deepEqual(errors,[]);
  console.log('PASS: generator navigation, PDF calibrated load, 4 annotations, reload, JSON & PDF downloads, reimport, mobile layout. Blocked requests: '+blocked.length);
 }finally{await browser.close();server.close();}
})().catch(e=>{console.error(e);server.close();process.exitCode=1;});
