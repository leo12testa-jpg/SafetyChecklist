'use strict';
const assert=require('node:assert/strict');
const {makeServer,guard,playwright}=require('./qa-support.cjs');
const {jsPDF}=require('../js/vendor/jspdf.umd.min.js');
const server=makeServer({raw:true});
(async()=>{
 const base=await server.start();const browser=await playwright('chromium').chromium.launch({headless:true,args:['--no-sandbox']});
 try{
  const c=await browser.newContext({viewport:{width:1024,height:768},acceptDownloads:true});
  await guard(c,new URL(base).origin);const p=await c.newPage();
  await p.goto(base+'index.html',{waitUntil:'domcontentloaded'});
  await p.evaluate(async()=>{await navigator.serviceWorker.register('./service-worker.js');await navigator.serviceWorker.ready;});
  await p.waitForFunction(async()=>!!await caches.match(new URL('planimetrie/index.html',location.href)));
  await p.waitForFunction(()=>!!navigator.serviceWorker.controller);
  await c.setOffline(true);
  await p.goto(base+'planimetrie/index.html');
  await p.locator('#bDati').click();
  const pdf=new jsPDF();pdf.rect(10,10,180,270);
  await p.locator('#fPianta').setInputFiles({name:'offline.pdf',mimeType:'application/pdf',buffer:Buffer.from(pdf.output('arraybuffer'))});
  await p.waitForFunction(()=>document.querySelector('#prog').textContent.includes('Pianta salvata'));
  await p.locator('#bDatiOk').click();await p.waitForFunction(()=>document.querySelector('#img').naturalWidth>0);
  const b=await p.locator('#img').boundingBox();await p.mouse.click(b.x+b.width*.5,b.y+b.height*.5);
  await p.reload();await p.waitForFunction(()=>document.querySelector('#img').naturalWidth>0);assert.match(await p.locator('#info').textContent(),/1 presidi/);
  console.log('PASS: offline launch, offline PDF render, local annotation, persistence after reload');
 }finally{await browser.close();server.close();}
})().catch(e=>{console.error(e);server.close();process.exitCode=1;});
