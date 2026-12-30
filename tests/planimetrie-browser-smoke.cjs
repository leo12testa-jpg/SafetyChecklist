'use strict';
const assert=require('node:assert/strict'),fs=require('node:fs/promises');
const {makeServer,guard,playwright}=require('./qa-support.cjs');
const {jsPDF}=require('../js/vendor/jspdf.umd.min.js');
const server=makeServer({raw:true});
(async()=>{
 const base=await server.start();
 const engine=process.env.PLANIMETRIE_BROWSER||'chromium';
 const browser=await playwright(engine)[engine].launch({headless:true,...(engine==='chromium'?{args:['--no-sandbox']}: {})});
 try{
  const c=await browser.newContext({viewport:{width:1024,height:768},acceptDownloads:true});
  const blocked=await guard(c,new URL(base).origin);
  const p=await c.newPage(),errors=[];p.on('pageerror',e=>errors.push(String(e)));
  await p.goto(base+'index.html#document-generation',{waitUntil:'domcontentloaded'});
  await p.waitForSelector('#screen-document-generation',{state:'attached'});
  // Verify the real destination without spoofing authentication. The editor
  // smoke runs on a local server; authenticated UI is covered by isolated QA.
  assert.equal(await p.locator('#screen-document-generation .document-module-card').count(),1);
  assert.equal(await p.locator('#screen-document-generation').getByText('DUVRI',{exact:false}).count(),0);
  const href=await p.locator('.document-module-open').getAttribute('href');
  assert.equal(href,'planimetrie/index.html');
  await p.goto(new URL(href,p.url()).href);
  await p.waitForURL('**/planimetrie/index.html');
  const doc=new jsPDF({orientation:'landscape',format:'a4'});doc.rect(15,15,250,175);doc.line(150,15,150,190);doc.text('BASE DI PROVA',25,30);doc.setProperties({subject:'colligo-ritaglio=0,0,10000,5000'});
  const file={name:'sintetica.pdf',mimeType:'application/pdf',buffer:Buffer.from(doc.output('arraybuffer'))};
  const [chooser]=await Promise.all([p.waitForEvent('filechooser'),p.locator('#bCaricaVuoto').click()]);await chooser.setFiles(file);
  try{await p.waitForFunction(()=>document.querySelector('#img').naturalWidth>0||document.querySelector('#caricamento').classList.contains('errore'));}
  catch(e){throw Error('PDF upload timeout: '+await p.locator('#prog').textContent()+' | '+errors.join('; ')+' | '+e.message);}
  assert.ok(await p.locator('#img').evaluate(i=>i.naturalWidth>0),await p.locator('#prog').textContent());
  assert.equal(await p.locator('#fDati').isVisible(),false);
  assert.equal(await p.locator('#piede').isVisible(),true);
  const plan=()=>p.locator('#img').boundingBox();
  async function mark(mode,u,v){await p.locator('[data-m="'+mode+'"]').click();const b=await plan();await p.mouse.click(b.x+b.width*u,b.y+b.height*v)}
  await mark('E',.25,.25);
  assert.equal(await p.locator('[data-m="E"] .cnt').textContent(),'1');
  await p.locator('#cercaPresidio').fill('defibrillatore');await mark('DAE',.85,.65);
  assert.equal(await p.locator('[data-m="DAE"] .cnt').textContent(),'1');
  await p.locator('#bAnnulla').click();assert.equal(await p.locator('[data-m="DAE"] .cnt').textContent(),'0');
  await p.locator('[data-cat="esodo"]').click();await mark('U',.75,.25);await mark('VSQ',.5,.65);await p.locator('#sOk').click();
  await p.locator('[data-m="FRECCIA"]').click();let b=await plan();await p.mouse.click(b.x+b.width*.32,b.y+b.height*.48);await p.locator('#sGradi').fill('90');await p.locator('#sOk').click();assert.equal(await p.locator('[data-freccia]').count(),1);
  await p.locator('#bDati').click();
  for(const [id,val] of Object.entries({dCliente:'Cliente QA',dSede:'Sede di prova',dIndirizzo:'Via Test 1',dPiano:'Terra'}))await p.locator('#'+id).fill(val);
  await p.locator('#bDatiOk').click();
  if(engine==='chromium'){
   // Existing RC2 surveys have an IndexedDB Blob rather than an ArrayBuffer record.
   await p.evaluate(async()=>{
    const id=JSON.parse(localStorage.getItem('pem_corrente'));
    const db=await new Promise((ok,ko)=>{const r=indexedDB.open('pem_sopralluogo',1);r.onsuccess=()=>ok(r.result);r.onerror=()=>ko(r.error)});
    const key='img_'+id;
    const value=await new Promise((ok,ko)=>{const r=db.transaction('img').objectStore('img').get(key);r.onsuccess=()=>ok(r.result);r.onerror=()=>ko(r.error)});
    await new Promise((ok,ko)=>{const t=db.transaction('img','readwrite');t.objectStore('img').put(new Blob([value.bytes],{type:value.type}),key);t.oncomplete=ok;t.onerror=()=>ko(t.error);t.onabort=()=>ko(t.error)});
    db.close();
   });
  }
  await p.reload();await p.waitForFunction(()=>document.querySelector('#img').naturalWidth>0);
  assert.match(await p.locator('#info').textContent(),/2 presidi.*1 frecce.*1/);
  await p.locator('#bInvia').click();assert.equal(await p.locator('#fFine h3').textContent(),'Rilievo pronto');
  let d=await Promise.all([p.waitForEvent('download'),p.locator('#bEsporta').click()]);let bytes=await fs.readFile(await d[0].path());const survey=JSON.parse(bytes.toString());
  assert.equal(survey.presidi.length,2);assert.equal(survey.vsq.length,1);assert.equal(survey.frecce.length,1);assert.ok(Math.abs(survey.frecce[0].u1-survey.frecce[0].u2)<1e-10);assert.ok(survey.frecce[0].v2>survey.frecce[0].v1);assert.deepEqual(survey.pianta.ritaglio,[0,0,10000,5000]);assert.match(survey.pianta.dataUrl,/^data:image\//);
  d=await Promise.all([p.waitForEvent('download'),p.locator('#bPdf').click()]);assert.match((await fs.readFile(await d[0].path())).subarray(0,5).toString(),/%PDF-/);
  await p.locator('#bFineOk').click();await p.locator('#bElenco').click();await p.locator('#fImporta').setInputFiles({name:'rilievo.json',mimeType:'application/json',buffer:bytes});await p.waitForSelector('#fElenco',{state:'hidden'});
  await p.waitForFunction(()=>document.querySelector('#img').naturalWidth>0);assert.match(await p.locator('#info').textContent(),/2 presidi/);
  if(process.env.COLLIGO_QA_SCREENSHOTS)await p.screenshot({path:process.env.COLLIGO_QA_SCREENSHOTS+'/planimetrie-tablet.png'});
  await p.setViewportSize({width:390,height:844});await p.waitForTimeout(100);
  assert.equal(await p.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+2),true);
  if(process.env.COLLIGO_QA_SCREENSHOTS)await p.screenshot({path:process.env.COLLIGO_QA_SCREENSHOTS+'/planimetrie-mobile.png'});
  await p.locator('#fPiantaRapida').setInputFiles({name:'non-valida.pdf',mimeType:'application/pdf',buffer:Buffer.from('not a PDF')});
  await p.waitForFunction(()=>document.querySelector('#caricamento').classList.contains('errore'));
  assert.match(await p.locator('#info').textContent(),/2 presidi/);
  await p.locator('#fPiantaRapida').setInputFiles({...file,name:'seconda.pdf'});
  await p.waitForFunction(()=>document.querySelector('#titolo').textContent.includes('seconda.pdf')&&document.querySelector('#img').naturalWidth>0);
  assert.match(await p.locator('#info').textContent(),/0 presidi/);assert.equal(await p.locator('#fDati').isVisible(),false);
  await mark('E',.4,.4);assert.match(await p.locator('#info').textContent(),/1 presidi/);
  await p.locator('#bElenco').click();assert.equal(await p.locator('#eLista button').count(),3);await p.locator('#eCerca').fill('seconda');assert.equal(await p.locator('#eLista button').count(),1);await p.locator('#eCerca').fill('Sede di prova');assert.equal(await p.locator('#eLista button').count(),2);await p.locator('#eStato').selectOption('bozza');assert.equal(await p.locator('#eLista button').count(),0);await p.locator('#eStato').selectOption('pronto');assert.equal(await p.locator('#eLista button').count(),2);
  await p.locator('#eLista button').filter({hasText:'Sede di prova'}).first().click();
  await p.waitForFunction(()=>document.querySelector('#img').naturalWidth>0);assert.match(await p.locator('#info').textContent(),/2 presidi/);
  assert.deepEqual(errors,[]);
  console.log('PASS: direct PDF upload without data form, category/search/count/undo, 4 annotations, reload, JSON & PDF downloads, reimport, mobile placement, archived previous surveys. Blocked requests: '+blocked.length);
 }finally{await browser.close();server.close();}
})().then(()=>{
  // Keep the orientation/visual PDF contract in the existing cross-browser CI gate.
  require('node:child_process').execFileSync(process.execPath,[require('node:path').join(__dirname,'planimetrie-orientation-smoke.cjs')],{stdio:'inherit'});
}).catch(e=>{console.error(e);server.close();process.exitCode=1;});
