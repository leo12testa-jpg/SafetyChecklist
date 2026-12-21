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
