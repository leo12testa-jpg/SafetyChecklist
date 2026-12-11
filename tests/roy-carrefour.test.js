const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const root = path.resolve(__dirname, '..');
const read = p => JSON.parse(fs.readFileSync(path.join(root,p),'utf8'));
const ids = ['carrefour_sopralluogo','roy_carrefour_daily_sopralluogo','roy_carrefour_express_sopralluogo'];
const modelli = ids.map(id=>read('checklists/'+id+'.json'));
test('ROY Daily ed Express: 75 domande, nessun dato di sopralluogo, manifest e cliente coerenti',()=>{
  const manifest=read('checklists/index.json').checklists;
  const clienti=read('checklists/clients.json').clienti;
  assert.deepEqual(clienti.find(c=>c.nome==='ROY Carrefour').checklist_ids,ids.slice(1));
  assert.deepEqual(clienti.find(c=>c.nome==='Carrefour').checklist_ids,[ids[0]]);
  for(const modello of modelli){
    assert.deepEqual(modello.sezioni,modelli[0].sezioni);
    assert.deepEqual(modello.sezioni.flatMap(s=>s.domande.map(d=>d.id)),Array.from({length:75},(_,i)=>i+1));
    for(const domanda of modello.sezioni.flatMap(s=>s.domande)){
      assert.deepEqual(Object.keys(domanda).sort(),['foto','id','note','testo','tipo']);
    }
    const voce=manifest.find(v=>v.id===modello.id);
    assert.equal(voce.titolo,modello.titolo);
    assert.equal(voce.versione,modello.versione);
    assert.equal(voce.categoria,'audit');
  }
});
test('Importazione PDF: distingue Daily/Express espliciti e mantiene il generico senza indicazione',()=>{
  const context=vm.createContext({});
  vm.runInContext(fs.readFileSync(path.join(root,'js/import-matching.js'),'utf8')+'\nglobalThis.im=importMatching;',context);
  const elenco=modelli.map(checklist=>({id:checklist.id,titolo:checklist.titolo,checklist}));
  const righe=modelli[0].sezioni.flatMap(s=>s.domande).map(d=>({id_originale:d.id,testo_originale:d.testo}));
  for(const [pv,id] of [['Carrefour Daily - Sede A',ids[1]],['ROY Carrefour Express - Sede B',ids[2]],['Sede A',ids[0]],['Carrefour Daily / Carrefour Express',ids[0]]]){
    const esito=context.im.rilevaChecklist(righe,elenco,{punto_vendita:pv});
    assert.equal(esito.checklistId,id);
    assert.equal(esito.automatico,true);
  }
});
