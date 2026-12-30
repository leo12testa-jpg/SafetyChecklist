'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path');
const root=path.join(__dirname,'..');
const read=f=>fs.readFileSync(path.join(root,f),'utf8');
test('live document generator contains only Planimetrie; retired DUVRI controllers never mount',()=>{
 const html=read('index.html');
 const screen=html.slice(html.indexOf('<section id="screen-document-generation"'),html.indexOf('<section id="screen-history"'));
 assert.match(screen,/href="planimetrie\/index.html"/);
 assert.doesNotMatch(screen,/DUVRI|dg-auto-files|dg-form/);
 assert.doesNotMatch(html,/<script src="js\/document-(?:generation|intake|intake-ui|generation-action|local-intake)\.js"/);
 assert.doesNotMatch(read('service-worker.js'),/\.\/js\/document-(?:generation|intake|intake-ui|generation-action|local-intake)\.js/);
});
test('editor uses local PDF worker, original interchange format and parent offline shell',()=>{
 const html=read('planimetrie/index.html');
 assert.match(html,/href="\.\.\/index.html#document-generation"/);
 assert.match(html,/colligo-sopralluogo-pem\/1/);
 assert.match(html,/isEvalSupported:false/);
 assert.match(html,/\.\.\/js\/vendor\/pdf\.worker\.min\.js/);
 assert.match(html,/BOZZA/);
 assert.doesNotMatch(html,/assets\.upload|db\.doc|serviceWorker\.register\(/);
 assert.match(read('service-worker.js'),/'\.\/planimetrie\/index.html'/);
});

test('rotatable arrow preserves exact centre and normalized endpoints; export path is vector',()=>{
 const html=read('planimetrie/index.html');
 const vm=require('node:vm');
 const src=html.slice(html.indexOf('function misureFreccia('),html.indexOf('function disegna(){'));
 const api=vm.runInNewContext(src+';({misureFreccia,impostaFreccia,puntiFreccia})');
 const W=4000,H=2000; const f={};
 for(const angle of [0,45,90,135,180,225,270,315]){
  assert.equal(api.impostaFreccia(f,.5,.5,angle,150,W,H),true);
  const m=api.misureFreccia(f,W,H);assert.ok(Math.abs(m.u-.5)<1e-12&&Math.abs(m.v-.5)<1e-12);assert.ok(Math.abs(m.lunghezza-150)<1e-8);assert.ok(Math.abs(m.angolo-angle)<1e-8);
  const pts=api.puntiFreccia(f.u1*W,f.v1*H,f.u2*W,f.v2*H);assert.equal(pts.length,7);assert.ok(Math.abs(pts[3][0]-f.u2*W)<1e-8&&Math.abs(pts[3][1]-f.v2*H)<1e-8);
 }
 assert.equal(api.impostaFreccia(f,.005,.5,0,150,W,H),true);assert.ok(f.u1>=0&&f.u2<=1);assert.ok(Math.abs((f.u1+f.u2)/2-.005)<1e-12);
 assert.match(html,/pdf\.lines\(pts\.slice\(1\)/);assert.match(html,/colligo-rilievo-pem\/1:/);assert.match(html,/Scarica PDF per Claude/);
});
