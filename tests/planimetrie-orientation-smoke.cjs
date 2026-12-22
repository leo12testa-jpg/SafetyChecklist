'use strict';
const assert=require('node:assert/strict'),fs=require('node:fs/promises'),path=require('node:path'),http=require('node:http');
const {playwright}=require('./qa-support.cjs');
const {jsPDF}=require('../js/vendor/jspdf.umd.min.js');
const root=path.resolve(__dirname,'..');
const server=http.createServer(async(req,res)=>{
  try {const u=new URL(req.url,'http://127.0.0.1'); const file=path.resolve(root,'.'+u.pathname); if(!file.startsWith(root+path.sep))throw Error('path');
    res.setHeader('content-type',file.endsWith('.html')?'text/html; charset=utf-8':file.endsWith('.js')?'application/javascript':'application/octet-stream');res.end(await fs.readFile(file));}
  catch {res.statusCode=404;res.end();}
});
const DIRECTIONS=['su','su-destra','destra','giu-destra','giu','giu-sinistra','sinistra','su-sinistra'];
(async()=>{
  await new Promise(ok=>server.listen(0,'127.0.0.1',ok));const origin='http://127.0.0.1:'+server.address().port;
  const engine=process.env.PLANIMETRIE_BROWSER||'chromium';
  const browser=await playwright(engine)[engine].launch({headless:true,...(engine==='chromium'?{args:['--no-sandbox']}: {})});
  try {
    const c=await browser.newContext({viewport:{width:1024,height:768},acceptDownloads:true});
    await c.route('**/*',r=>r.request().url().startsWith(origin)||r.request().url().startsWith('blob:')?r.continue():r.abort());
    const p=await c.newPage(),errors=[];p.on('pageerror',e=>errors.push(String(e)));
    await p.goto(origin+'/planimetrie/index.html');
    const doc=new jsPDF({orientation:'landscape',format:'a4'});doc.rect(15,15,250,175);doc.setProperties({subject:'colligo-ritaglio=0,0,10000,5000'});
    await p.locator('#fPiantaRapida').setInputFiles({name:'prova.pdf',mimeType:'application/pdf',buffer:Buffer.from(doc.output('arraybuffer'))});
    await p.waitForFunction(()=>document.querySelector('#img').naturalWidth>0);
    const b=await p.locator('#img').boundingBox();
    for(let i=0;i<8;i++){
      await p.locator('[data-m="VSQ"]').click();
      await p.mouse.click(b.x+b.width*(.2+.2*(i%4)),b.y+b.height*(i<4?.3:.7));
      assert.equal(await p.locator('#sDir button').count(),8);
      await p.locator('[data-d="'+DIRECTIONS[i]+'"]').click();
      assert.equal(await p.locator('[data-d="'+DIRECTIONS[i]+'"]').getAttribute('aria-pressed'),'true');
      await p.locator('#sOk').click();
    }
    await p.reload();await p.waitForFunction(()=>document.querySelector('#img').naturalWidth>0&&document.querySelectorAll('[data-vsq-dir]').length===8);
    assert.deepEqual(await p.locator('[data-vsq-dir]').evaluateAll(nodes=>nodes.map(n=>n.dataset.vsqDir)),DIRECTIONS);
    await p.locator('#bInvia').click();
    const [download]=await Promise.all([p.waitForEvent('download'),p.locator('#bEsporta').click()]);
    const jsonBytes=await fs.readFile(await download.path()),survey=JSON.parse(jsonBytes);
    assert.deepEqual(survey.vsq.map(q=>q.rotazione),[0,45,90,135,180,225,270,315]);
    const [pdfDownload]=await Promise.all([p.waitForEvent('download'),p.locator('#bPdf').click()]);
    const pdfBytes=await fs.readFile(await pdfDownload.path());
    const qa=await p.evaluate(async({bytes,survey})=>{
      await new Promise((ok,ko)=>{const s=document.createElement('script');s.src='../js/vendor/pdf.min.js';s.onload=ok;s.onerror=ko;document.head.append(s)});
      pdfjsLib.GlobalWorkerOptions.workerSrc='../js/vendor/pdf.worker.min.js';
      const doc=await pdfjsLib.getDocument({data:Uint8Array.from(bytes),isEvalSupported:false}).promise;
      const meta=await doc.getMetadata(),pg=await doc.getPage(1),text=(await pg.getTextContent()).items.map(x=>x.str).join(' ');
      const viewport=pg.getViewport({scale:3}),canvas=document.createElement('canvas');canvas.width=Math.ceil(viewport.width);canvas.height=Math.ceil(viewport.height);
      const ctx=canvas.getContext('2d');await pg.render({canvasContext:ctx,viewport}).promise;
      const W=pg.view[2]*25.4/72,H=pg.view[3]*25.4/72,cw=survey.pianta.w,ch=survey.pianta.h,scale=Math.min((W-24)/cw,(H-51)/ch),pw=cw*scale,ph=ch*scale,x=(W-pw)/2,y=32,k=72/25.4*3;
      const blue=(x,y)=>{const pix=ctx.getImageData(Math.round(x*k),Math.round(y*k),1,1).data;return pix[2]>130&&pix[0]<100&&pix[1]<140};
      const orientations=survey.vsq.map(q=>{const a=(q.rotazione-90)*Math.PI/180,xx=x+q.u*pw,yy=y+q.v*ph,dx=3.15*Math.cos(a),dy=3.15*Math.sin(a);return [blue(xx+dx,yy+dy),blue(xx-dx,yy-dy)]});
      return {subject:meta.info.Subject,text,orientations};
    },{bytes:[...pdfBytes],survey});
    assert.deepEqual(qa.orientations,Array.from({length:8},()=>[true,false]),'Each PDF arrow must visibly point in the chosen direction');
    const payload=JSON.parse(decodeURIComponent(qa.subject.split('colligo-rilievo-pem/1:')[1]));
    assert.deepEqual(payload.vsq,survey.vsq.map(({u,v,dir,rotazione})=>({u,v,dir,rotazione})));
    for(let i=0;i<8;i++)assert.ok(qa.text.includes('VSQ '+i*45+'°'),qa.text);
    if(process.env.COLLIGO_QA_PDF)await fs.writeFile(process.env.COLLIGO_QA_PDF,pdfBytes);
    await p.locator('#bFineOk').click();await p.locator('#bElenco').click();
    await p.locator('#fImporta').setInputFiles({name:'rilievo.json',mimeType:'application/json',buffer:jsonBytes});await p.waitForSelector('#fElenco',{state:'hidden'});
    await p.waitForFunction(()=>document.querySelector('#img').naturalWidth>0&&document.querySelectorAll('[data-vsq-dir]').length===8);
    assert.deepEqual(await p.locator('[data-vsq-dir]').evaluateAll(nodes=>nodes.map(n=>n.dataset.vsqDir)),DIRECTIONS);
    await p.setViewportSize({width:390,height:844});
    assert.equal(await p.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+2),true);
    assert.deepEqual(errors,[]);
    console.log('PASS: 8 directions, persistence, SVG, rendered PDF arrows, angle labels, exact PDF metadata, JSON reimport, mobile viewport');
  }finally{await browser.close()}
})().catch(e=>{console.error(e);process.exitCode=1;}).finally(()=>server.close());
