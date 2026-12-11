/**
 * Router minimale a singola pagina: mostra/nasconde le sezioni "schermata"
 * già presenti nel DOM (nessun reload, nessun framework).
 */
const router = (() => {
  const screens = Array.from(document.querySelectorAll('.screen'));
  const DEFAULT_SCREEN = 'home';
  const onEnterCallbacks = {};

  function getScreen(name) {
    return screens.find((el) => el.dataset.screen === name);
  }

  /** Registra una callback da eseguire ogni volta che si entra nella schermata indicata. */
  function onEnter(name, callback) {
    onEnterCallbacks[name] = callback;
  }

  function navigate(name, { pushState = true } = {}) {
    const target = getScreen(name) ? name : DEFAULT_SCREEN;

    screens.forEach((el) => {
      el.hidden = el.dataset.screen !== target;
    });
    const modalitaAttiva = globalThis.modalitaNuovoSopralluogo === 'dvr' ? 'dvr' : 'audit';
    document.querySelectorAll('.side-nav-item[data-nav]').forEach((item) => {
      // Le due voci "Nuovo sopralluogo" / "Raccolta dati DVR" portano alla stessa schermata:
      // è attiva solo quella della modalità in uso.
      const stessaModalita = target !== 'new-inspection' || (item.dataset.modalita || 'audit') === modalitaAttiva;
      item.classList.toggle('is-active', item.dataset.nav === target && stessaModalita);
    });

    if (pushState) {
      history.pushState({ screen: target }, '', `#${target}`);
    }

    if (onEnterCallbacks[target]) {
      onEnterCallbacks[target]();
    }
  }

  function init() {
    const initial = location.hash.replace('#', '') || DEFAULT_SCREEN;
    navigate(initial, { pushState: false });
    history.replaceState({ screen: getScreen(initial) ? initial : DEFAULT_SCREEN }, '');

    window.addEventListener('popstate', (event) => {
      const screen = event.state && event.state.screen ? event.state.screen : DEFAULT_SCREEN;
      navigate(screen, { pushState: false });
    });

    document.addEventListener('click', (event) => {
      const trigger = event.target.closest('[data-nav]');
      if (!trigger) {
        return;
      }
      if (trigger.dataset.nav === 'new-inspection') {
        // "Nuovo sopralluogo" (audit) oppure "Raccolta dati DVR": la schermata di avvio è la
        // stessa, cambia solo l'elenco delle checklist e i campi mostrati (vedi
        // nuovoSopralluogoScreen). Qualunque ingresso senza data-modalita vale "audit".
        globalThis.modalitaNuovoSopralluogo = trigger.dataset.modalita === 'dvr' ? 'dvr' : 'audit';
      }
      navigate(trigger.dataset.nav);
    });
  }

  return { init, navigate, onEnter };
})();

/**
 * Id del sopralluogo appena creato via "Importa da PDF" (nuovoSopralluogoScreen), condiviso con
 * compilazioneScreen per mostrare il banner "dati importati" durante la revisione. `null` quando
 * non c'è nessuna importazione in corso o in attesa di revisione.
 */
let sopralluogoImportatoDaPdf = null;

/**
 * Anteprima di importazione PDF in attesa di conferma (nuovoSopralluogoScreen -> importPreviewScreen,
 * vedi js/pdf-import.js + js/import-matching.js). `null` quando non c'è nessuna importazione in
 * corso: finché non si preme "Conferma importazione" nello screen di anteprima, NESSUN sopralluogo
 * viene creato/salvato — questo oggetto è l'UNICO stato temporaneo dell'importazione.
 * Forma: { checklist, righe, riepilogo, clienteRilevato, rilevamentoAutomatico,
 *          conversioneStatoRilevata, bozzaAnagrafica }.
 */
let anteprimaImportazionePendente = null;

/** Normalizza risposte locali/Firestore in array senza assumere il formato ricevuto. */
function risposteComeArray(risposte) {
  if (Array.isArray(risposte)) return risposte;
  if (risposte && typeof risposte === 'object') {
    return Object.keys(risposte).map((chiave) => {
      const risposta = risposte[chiave];
      if (!risposta || typeof risposta !== 'object') return null;
      return risposta.domanda_id == null
        ? { ...risposta, domanda_id: Number.isNaN(Number(chiave)) ? chiave : Number(chiave) }
        : risposta;
    }).filter(Boolean);
  }
  return [];
}

/** Helper PDF condivisi da riepilogo e storico. */
function idFotoSopralluogo(sopralluogo) {
  const idFoto = [];
  risposteComeArray(sopralluogo && sopralluogo.risposte).forEach((risposta) => {
    (risposta.foto || []).forEach((fotoId) => idFoto.push(String(fotoId)));
  });
  ((sopralluogo && sopralluogo.altri_aspetti_foto) || []).forEach((fotoId) => idFoto.push(String(fotoId)));
  return Array.from(new Set(idFoto)).sort();
}

function firmaFotoSopralluogo(sopralluogo) {
  const ids = idFotoSopralluogo(sopralluogo);
  // Firma layout per i clienti che hanno avuto correzioni del logo: forza una sola
  // rigenerazione dei PDF locali creati prima del fix, anche quando non contengono foto.
  if (sopralluogo && sopralluogo.checklist_id === 'melluso_sopralluogo') return 'melluso-layout-3:' + ids.join('|');
  if (sopralluogo && sopralluogo.checklist_id === 'carrefour_sopralluogo') return 'carrefour-logo-2:' + ids.join('|');
  // Older signatures could also describe PDFs that silently skipped missing photos.
  return ids.length ? 'complete-v2:' + ids.join('|') : '';
}

async function contaFotoMancanti(sopralluogo) {
  const idFoto = idFotoSopralluogo(sopralluogo);
  if (!idFoto.length) {
    return 0;
  }
  const trovate = await Promise.all(idFoto.map((id) => fotoSync.risolviFoto(id, sopralluogo)));
  return trovate.filter((foto) => !foto).length;
}

/**
 * Prima di aprire/generare un PDF, quando siamo online, forza un giro di sincronizzazione.
 * È importante soprattutto su telefono: il PDF salvato in IndexedDB è locale al dispositivo
 * e può essere precedente alle foto caricate dal PC. Il giro di sync porta sul telefono sia
 * i fotoId nelle risposte sia la mappa foto_url necessaria per scaricare i blob da Supabase.
 */
const ATTESA_MASSIMA_SYNC_PDF_MS = 10000;

async function preparaDatiPdfCrossDevice() {
  // Bounded: a slow or unreachable cloud must never keep the PDF from opening.
  const attesaMassimaMs = ATTESA_MASSIMA_SYNC_PDF_MS;
  let timer;
  try {
    const giro = (async () => {
      if (typeof sync.sincronizzaCompleto === 'function') await sync.sincronizzaCompleto();
      else await sync.sincronizzaTutto();
    })();
    await Promise.race([giro, new Promise((resolve) => { timer = setTimeout(resolve, attesaMassimaMs); })]);
  } catch (errore) {
    console.warn('PDF: utilizzo i dati locali disponibili', errore);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Short retry for photos whose foto_url may still be arriving. Returns how many are still
 * missing and the freshest record read (the same object when no retry was needed).
 */
async function recuperaFotoConRetry(sopralluogo, tentativi = 2, pausaMs = 1500) {
  let mancanti = await contaFotoMancanti(sopralluogo);
  for (let i = 0; mancanti > 0 && i < tentativi && navigator.onLine; i++) {
    await new Promise((resolve) => setTimeout(resolve, pausaMs));
    sopralluogo = (await db.leggiSopralluogo(sopralluogo.id)) || sopralluogo;
    mancanti = await contaFotoMancanti(sopralluogo);
  }
  return { mancanti, sopralluogo };
}

/** Avviso non bloccante (mai alert): il PDF resta aperto e l'utente non deve confermare nulla. */
function mostraAvvisoNonBloccante(testo) {
  let el = document.getElementById('avviso-non-bloccante');
  if (!el) {
    el = document.createElement('div');
    el.id = 'avviso-non-bloccante';
    el.className = 'avviso-non-bloccante';
    el.setAttribute('role', 'status');
    el.setAttribute('aria-live', 'polite');
    document.body.appendChild(el);
  }
  el.textContent = testo;
  el.hidden = false;
  clearTimeout(mostraAvvisoNonBloccante.timer);
  mostraAvvisoNonBloccante.timer = setTimeout(() => { el.hidden = true; }, 7000);
}

function testoFotoInSincronizzazione(azione, mancanti) {
  return mancanti === 1
    ? `PDF ${azione}. 1 foto è ancora in sincronizzazione.`
    : `PDF ${azione}. ${mancanti} foto sono ancora in sincronizzazione.`;
}

function sopralluogoChiuso(sopralluogo) {
  if (!sopralluogo) return false;
  if (sopralluogo.stato_chiusura === 'chiuso') return true;
  if (sopralluogo.stato_chiusura === 'aperto') return false;
  return sopralluogo.stato === 'completato';
}

/**
 * Etichette di visualizzazione personalizzate per checklist_id: solo il testo mostrato cambia,
 * mai i nomi dei campi salvati nel sopralluogo (punto_vendita/responsabile_punto_vendita/
 * presenza_responsabile restano gli stessi ovunque). Per checklist non elencate qui, o campi non
 * elencati per una checklist, resta il testo di default già presente nell'HTML. Mappa pensata per
 * essere estesa in futuro con altre checklist/campi senza toccare la logica che la applica.
 */
const ETICHETTE_PERSONALIZZATE_PER_CHECKLIST = {
  restage_sopralluogo: {
    puntoVendita: 'Unità produttiva',
    responsabile: 'Referente unità produttiva',
    presenzaResponsabile: 'Il sopralluogo è fatto alla presenza del referente?'
  },
  interparking_sopralluogo: {
    puntoVendita: 'Struttura / Parcheggio',
    indirizzo: 'Indirizzo struttura',
    responsabile: 'Responsabile della struttura',
    presenzaResponsabile: 'Il sopralluogo è effettuato alla presenza del responsabile della struttura?'
  }
};

/**
 * true se la checklist nasconde il campo "Numero di dipendenti in forza" (Melluso non lo rileva
 * mai, Interparking non lo prevede come struttura/parcheggio): stessa gestione UI/PDF per
 * entrambe, un solo posto da estendere se in futuro se ne aggiungesse un'altra.
 */
function checklistNascondeNumeroDipendenti(checklistId) {
  return checklistId === 'melluso_sopralluogo' || checklistId === 'interparking_sopralluogo' || checklistIsDvr(checklistId);
}

/** true se la checklist nasconde il campo "Area Manager" (solo Interparking). */
function checklistNascondeAreaManager(checklistId) {
  return checklistId === 'interparking_sopralluogo' || checklistIsDvr(checklistId);
}

/** true se la checklist ammette Tecnico 3 e Tecnico 4 (facoltativi), oltre ai due di default. */
function checklistAmmetteQuattroTecnici(checklistId) {
  return checklistId === 'interparking_sopralluogo';
}

/** true se la checklist ammette il campo facoltativo "Nome RLS" (solo Interparking, e solo quando presenza_rls = "Sì"). */
function checklistAmmetteNomeRls(checklistId) {
  return checklistId === 'interparking_sopralluogo';
}

/**
 * Raccolta dati DVR: checklist "stile": "raccolta-dati" con id che inizia per "dvr_"
 * (categoria "dvr" in checklists/index.json). La categoria si ricava dall'id, così i
 * sopralluoghi già salvati e quelli sincronizzati non hanno bisogno di nessun campo nuovo.
 */
function checklistIsDvr(checklistId) {
  return typeof checklistId === 'string' && checklistId.startsWith('dvr_');
}

/** Categoria di una voce di checklists/index.json ("dvr" o "audit"), con fallback sull'id. */
function categoriaChecklist(voce) {
  if (voce && (voce.categoria === 'dvr' || voce.categoria === 'audit')) return voce.categoria;
  return checklistIsDvr(voce && voce.id) ? 'dvr' : 'audit';
}

/** Le due checklist DVR specifiche restano disponibili per raccolte già salvate, ma non per nuove raccolte. */
function checklistNelMenuNuovaRaccolta(voce, tipo) {
  if (categoriaChecklist(voce) !== tipo) return false;
  return tipo !== 'dvr' || (voce.id !== 'dvr_chimico' && voce.id !== 'dvr_mmc');
}

/** Testo della domanda senza il codice iniziale tra parentesi quadre ("[E-42] ..."), usato solo a schermo. */
function testoDomandaSenzaCodice(testo) {
  return String(testo || '').replace(/^\[[^\]]+\]\s*/, '');
}

/** Etichette dei campi anagrafici per tutte le checklist DVR. */
const ETICHETTE_DVR = {
  puntoVendita: 'Cliente (ragione sociale)',
  indirizzo: 'Sede (nome e indirizzo)'
};

/**
 * Applica le etichette personalizzate (o quelle di default, salvate la prima volta in un data-
 * attribute sull'elemento) per un dato checklist_id a un sottoinsieme degli <span> di testo-
 * etichetta elencati in ETICHETTE_PERSONALIZZATE_PER_CHECKLIST. `elementi` è un oggetto le cui
 * chiavi sono le stesse chiavi usate nella mappa (es. puntoVendita/responsabile/
 * presenzaResponsabile) e i valori gli <span> effettivi presenti in questo form/dialogo (non
 * tutti i form hanno tutti i campi: es. "Duplica" ha solo puntoVendita).
 */
function applicaEtichettePersonalizzate(checklistId, elementi) {
  const override = ETICHETTE_PERSONALIZZATE_PER_CHECKLIST[checklistId] || (checklistIsDvr(checklistId) ? ETICHETTE_DVR : {});
  Object.entries(elementi).forEach(([chiave, span]) => {
    if (!span) {
      return;
    }
    if (!span.dataset.testoDefault) {
      span.dataset.testoDefault = span.textContent;
    }
    span.textContent = override[chiave] || span.dataset.testoDefault;
  });
}

/** Riempie una <datalist> con valori unici e non vuoti (usata per tutti i campi a suggerimento libero: Cliente/Sede/Tecnico/Responsabile/Area Manager). */
function popolaDatalist(datalist, valori) {
  datalist.innerHTML = '';
  Array.from(new Set(valori.filter(Boolean))).forEach((valore) => {
    const option = document.createElement('option');
    option.value = valore;
    datalist.appendChild(option);
  });
}

/**
 * Elenco tecnici predefinito (checklists/tecnici.json). Se il file non si carica (rete assente
 * e non ancora in cache), ritorna un elenco vuoto senza far fallire il resto della schermata.
 */
async function caricaTecniciPredefiniti() {
  try {
    const risposta = await fetch('checklists/tecnici.json');
    if (!risposta.ok) {
      throw new Error(`HTTP ${risposta.status}`);
    }
    return (await risposta.json()).tecnici || [];
  } catch (errore) {
    console.error('[app.js] Impossibile caricare l\'elenco tecnici predefinito (checklists/tecnici.json):', errore);
    return [];
  }
}

/**
 * Suggerimenti condivisi dei campi anagrafici a testo libero (Cliente/Sede/Responsabile/Area
 * Manager, che suggeriscono lo storico: valori già usati in sopralluoghi precedenti). Il campo
 * Tecnico non è più tra questi: è un <select> vero e proprio, gestito da popolaSelectTecnico.
 * Usata da "Nuovo sopralluogo" e dal dialogo "Modifica dati sopralluogo" (struttura identica).
 */
async function popolaSuggerimentiAnagrafica({ listaPuntiVendita, listaIndirizzi, listaResponsabili, listaAreaManager }) {
  const sopralluoghi = await db.elencaSopralluoghi();
  popolaDatalist(listaPuntiVendita, sopralluoghi.map((s) => s.punto_vendita));
  popolaDatalist(listaIndirizzi, sopralluoghi.map((s) => s.indirizzo_punto_vendita));
  popolaDatalist(listaResponsabili, sopralluoghi.map((s) => s.responsabile_punto_vendita));
  popolaDatalist(listaAreaManager, sopralluoghi.map((s) => s.area_manager));
}

/** Valore dell'opzione "Altro (scrivi il nome)" nel <select> Tecnico: sentinella, mai un nome reale. */
const VALORE_TECNICO_ALTRO = '__altro__';

/**
 * Popola un <select> "Tecnico" con l'elenco fisso predefinito (checklists/tecnici.json),
 * inserendo le opzioni tra "Seleziona…" e "Altro (scrivi il nome)" già presenti staticamente
 * nell'HTML. Idempotente (rimuove prima le opzioni inserite da una chiamata precedente): può
 * essere richiamata ogni volta che la schermata/il dialogo si apre senza duplicarle.
 */
async function popolaSelectTecnico(select) {
  Array.from(select.options).forEach((opzione) => {
    if (opzione.value !== '' && opzione.value !== VALORE_TECNICO_ALTRO) {
      opzione.remove();
    }
  });
  const opzioneAltro = select.querySelector(`option[value="${VALORE_TECNICO_ALTRO}"]`);
  (await caricaTecniciPredefiniti()).forEach((nome) => {
    const opzione = document.createElement('option');
    opzione.value = nome;
    opzione.textContent = nome;
    select.insertBefore(opzione, opzioneAltro);
  });
}

/**
 * Solo il campo "Nome del tecnico" del dialogo Duplica è `required` nel markup statico (Nuovo
 * sopralluogo e Modifica dati sopralluogo lo lasciano facoltativo): questa mappa ricorda, per
 * ciascun elemento, quel valore originale la prima volta che lo si incontra, PRIMA che
 * aggiornaVisibilitaTecnicoAltro/precompilaTecnico lo tocchino (altrimenti da quel momento in poi
 * `hasAttribute('required')` rifletterebbe solo l'ultimo valore impostato via JS, non l'originale).
 */
const obbligatorioAltroPerElemento = new WeakMap();

function tecnicoAltroEObbligatorioPerDefault(inputAltro) {
  if (!obbligatorioAltroPerElemento.has(inputAltro)) {
    obbligatorioAltroPerElemento.set(inputAltro, inputAltro.hasAttribute('required'));
  }
  return obbligatorioAltroPerElemento.get(inputAltro);
}

/**
 * Mostra/nasconde il campo di testo libero "Nome del tecnico" in base alla scelta "Altro" nel
 * <select> Tecnico. Quando il campo è nascosto va anche reso non `required`, altrimenti il
 * browser lo considera comunque parte della validazione del form (un elemento con `hidden` su un
 * antenato NON viene escluso automaticamente dalla constraint validation) e blocca il submit senza
 * alcun errore visibile, perché non può mostrare il popup di validazione su un campo non
 * renderizzato (in console compare solo "An invalid form control ... is not focusable").
 */
function aggiornaVisibilitaTecnicoAltro(select, labelAltro, inputAltro) {
  const mostraAltro = select.value === VALORE_TECNICO_ALTRO;
  labelAltro.hidden = !mostraAltro;
  inputAltro.required = mostraAltro && tecnicoAltroEObbligatorioPerDefault(inputAltro);
  if (!mostraAltro) {
    inputAltro.value = '';
  }
}

/** Valore effettivo del campo Tecnico: il nome scelto dal <select>, o il testo libero se è stato scelto "Altro". */
function leggiValoreTecnico(select, inputAltro) {
  return select.value === VALORE_TECNICO_ALTRO ? inputAltro.value.trim() : select.value;
}

/**
 * Precompila il <select> Tecnico (+ eventuale campo "Altro") con un valore già salvato: se
 * combacia con una delle opzioni predefinite la seleziona, altrimenti seleziona "Altro" e ci
 * scrive dentro il valore così com'è (nome storico non/non più in elenco). Va chiamata SOLO dopo
 * popolaSelectTecnico (deve conoscere le opzioni disponibili per capire se il valore combacia).
 */
function precompilaTecnico(select, labelAltro, inputAltro, valore) {
  const valoreEsistente = valore || '';
  const combacia = valoreEsistente !== '' && Array.from(select.options).some((o) => o.value === valoreEsistente);

  if (combacia) {
    select.value = valoreEsistente;
    labelAltro.hidden = true;
    inputAltro.required = false;
    inputAltro.value = '';
  } else if (valoreEsistente !== '') {
    select.value = VALORE_TECNICO_ALTRO;
    labelAltro.hidden = false;
    inputAltro.required = tecnicoAltroEObbligatorioPerDefault(inputAltro);
    inputAltro.value = valoreEsistente;
  } else {
    select.value = '';
    labelAltro.hidden = true;
    inputAltro.required = false;
    inputAltro.value = '';
  }
}

/**
 * Schermata "Nuovo sopralluogo": popola i campi editabili come testo libero (valori già usati
 * in precedenza), carica tutte le Checklist disponibili da checklists/index.json,
 * poi crea il sopralluogo e avvia la compilazione (PROJECT.md §7.2). Supporta anche l'importazione
 * delle risposte da un PDF già generato da questa app (js/pdf-import.js): precompila i campi del
 * form con l'anagrafica letta dal PDF e porta le risposte estratte fino alla creazione del
 * sopralluogo, che parte comunque sempre in revisione (mai un salvataggio diretto).
 */
const nuovoSopralluogoScreen = (() => {
  const form = document.getElementById('form-nuovo-sopralluogo');
  const inputPuntoVendita = document.getElementById('input-punto-vendita');
  const inputIndirizzo = document.getElementById('input-indirizzo-punto-vendita');
  const inputNumeroDipendenti = document.getElementById('input-numero-dipendenti');
  const inputTecnico = document.getElementById('input-tecnico');
  const labelTecnicoAltro = document.getElementById('label-input-tecnico-altro');
  const inputTecnicoAltro = document.getElementById('input-tecnico-altro');
  const inputTecnico2 = document.getElementById('input-tecnico-2');
  const labelTecnico2Altro = document.getElementById('label-input-tecnico-2-altro');
  const inputTecnico2Altro = document.getElementById('input-tecnico-2-altro');
  const labelTecnico3 = document.getElementById('label-input-tecnico-3');
  const inputTecnico3 = document.getElementById('input-tecnico-3');
  const labelTecnico3Altro = document.getElementById('label-input-tecnico-3-altro');
  const inputTecnico3Altro = document.getElementById('input-tecnico-3-altro');
  const labelTecnico4 = document.getElementById('label-input-tecnico-4');
  const inputTecnico4 = document.getElementById('input-tecnico-4');
  const labelTecnico4Altro = document.getElementById('label-input-tecnico-4-altro');
  const inputTecnico4Altro = document.getElementById('input-tecnico-4-altro');
  const inputDataSopralluogo = document.getElementById('input-data-sopralluogo');
  const inputResponsabile = document.getElementById('input-responsabile');
  const inputAreaManager = document.getElementById('input-area-manager');
  const selectPresenzaResponsabile = document.getElementById('select-presenza-responsabile');
  const selectPresenzaRls = document.getElementById('select-presenza-rls');
  const labelNomeRls = document.getElementById('label-input-nome-rls');
  const inputNomeRls = document.getElementById('input-nome-rls');
  const selectChecklist = document.getElementById('select-checklist');
  const datiSopralluogoContainer = document.getElementById('dati-sopralluogo');

  const labelPuntoVenditaTesto = document.getElementById('label-input-punto-vendita-testo');
  const labelIndirizzoTesto = document.getElementById('label-input-indirizzo-testo');
  const labelResponsabileTesto = document.getElementById('label-input-responsabile-testo');
  const labelPresenzaResponsabileTesto = document.getElementById('label-select-presenza-responsabile-testo');

  const listaPuntiVendita = document.getElementById('lista-punti-vendita');
  const listaIndirizzi = document.getElementById('lista-indirizzi');
  const listaResponsabili = document.getElementById('lista-responsabili');
  const listaAreaManager = document.getElementById('lista-area-manager');

  const titoloSchermata = document.getElementById('titolo-nuovo-sopralluogo');
  const bloccoImportaPdf = document.getElementById('blocco-importa-pdf');
  const btnImportaPdf = document.getElementById('btn-importa-pdf');
  const inputImportaPdf = document.getElementById('input-importa-pdf');
  const esitoImportazione = document.getElementById('importa-pdf-esito');

  let checklistDisponibili = [];
  let associazioniClienti = [];

  /** "audit" (Nuovo sopralluogo) o "dvr" (Nuova raccolta dati DVR): impostata dal router al click. */
  function modalita() {
    return globalThis.modalitaNuovoSopralluogo === 'dvr' ? 'dvr' : 'audit';
  }

  async function popolaSuggerimenti() {
    await Promise.all([
      popolaSuggerimentiAnagrafica({ listaPuntiVendita, listaIndirizzi, listaResponsabili, listaAreaManager }),
      popolaSelectTecnico(inputTecnico),
      popolaSelectTecnico(inputTecnico2),
      popolaSelectTecnico(inputTecnico3),
      popolaSelectTecnico(inputTecnico4)
    ]);
  }

  function oggiISO() {
    const oggi = new Date();
    const mese = String(oggi.getMonth() + 1).padStart(2, '0');
    const giorno = String(oggi.getDate()).padStart(2, '0');
    return `${oggi.getFullYear()}-${mese}-${giorno}`;
  }

  /** Mostra "Nome RLS" solo per Interparking e solo quando la presenza RLS è "Sì". */
  function aggiornaVisibilitaNomeRls() {
    labelNomeRls.hidden = !(checklistAmmetteNomeRls(selectChecklist.value) && selectPresenzaRls.value === 'Sì');
  }

  /** Etichette anagrafiche (Punto vendita/Indirizzo/Responsabile/presenza responsabile) coerenti con la checklist attualmente selezionata. */
  function aggiornaEtichetteAnagrafica() {
    const checklistId = selectChecklist.value;

    // Il resto del form (tutti i campi anagrafici) resta nascosto finché non è stata scelta una
    // checklist valida: è la selezione della checklist a decidere il layout del form, non il testo
    // digitato altrove. Selezionare di nuovo "Seleziona checklist…" fa ritornare a questo stato.
    datiSopralluogoContainer.hidden = checklistId === '';

    inputNumeroDipendenti.disabled = checklistNascondeNumeroDipendenti(checklistId);
    inputNumeroDipendenti.closest('label').hidden = inputNumeroDipendenti.disabled;

    inputAreaManager.disabled = checklistNascondeAreaManager(checklistId);
    inputAreaManager.closest('label').hidden = inputAreaManager.disabled;

    const mostraQuattroTecnici = checklistAmmetteQuattroTecnici(checklistId);
    labelTecnico3.hidden = !mostraQuattroTecnici;
    labelTecnico4.hidden = !mostraQuattroTecnici;
    if (mostraQuattroTecnici) {
      aggiornaVisibilitaTecnicoAltro(inputTecnico3, labelTecnico3Altro, inputTecnico3Altro);
      aggiornaVisibilitaTecnicoAltro(inputTecnico4, labelTecnico4Altro, inputTecnico4Altro);
    } else {
      labelTecnico3Altro.hidden = true;
      labelTecnico4Altro.hidden = true;
      inputTecnico3Altro.required = false;
      inputTecnico4Altro.required = false;
    }

    aggiornaVisibilitaNomeRls();

    // Raccolta dati DVR: niente responsabile del punto vendita né presenze responsabile/RLS
    // (sono dati del sopralluogo audit). I campi restano nel DOM, vuoti e nascosti.
    const dvr = checklistIsDvr(checklistId);
    inputResponsabile.closest('label').hidden = dvr;
    selectPresenzaResponsabile.closest('label').hidden = dvr;
    selectPresenzaRls.closest('label').hidden = dvr;

    applicaEtichettePersonalizzate(checklistId, {
      puntoVendita: labelPuntoVenditaTesto,
      indirizzo: labelIndirizzoTesto,
      responsabile: labelResponsabileTesto,
      presenzaResponsabile: labelPresenzaResponsabileTesto
    });
  }

  function popolaSelectChecklist(elenco) {
    const valorePrecedente = selectChecklist.value;
    selectChecklist.innerHTML = '';
    const sceltaIniziale = document.createElement('option');
    sceltaIniziale.value = '';
    sceltaIniziale.textContent = modalita() === 'dvr' ? 'Seleziona il tipo di DVR…' : 'Seleziona checklist…';
    // NON disabled: l'utente deve poter tornare esplicitamente su questa opzione (Test 3) per far
    // ricomparire lo stato "solo checklist" e nascondere di nuovo il resto del form. Un'opzione
    // disabled verrebbe anche saltata dal browser nella selezione automatica di default, con il
    // rischio concreto che il primo elemento reale (es. Coin) risulti preselezionato da solo.
    selectChecklist.appendChild(sceltaIniziale);
    elenco.forEach(({ id, titolo }) => {
      const option = document.createElement('option');
      option.value = id;
      option.textContent = titolo;
      selectChecklist.appendChild(option);
    });
    selectChecklist.value = elenco.some((c) => c.id === valorePrecedente) ? valorePrecedente : '';
    aggiornaEtichetteAnagrafica();
  }

  async function caricaChecklistECliente() {
    const richiestaClienti = fetch('checklists/clients.json', { cache: 'no-store' });
    const risChecklist = await fetch('checklists/index.json', { cache: 'no-store' });
    checklistDisponibili = (await risChecklist.json()).checklists;
    if (!Array.isArray(checklistDisponibili) || checklistDisponibili.some((c) => !c.id || !c.versione)) {
      throw new Error('Manifest checklist non sincronizzato: id/versione mancanti.');
    }
    popolaSelectChecklist(checklistDisponibili.filter((voce) => checklistNelMenuNuovaRaccolta(voce, modalita())));
    associazioniClienti = (await (await richiestaClienti).json()).clienti;
  }

  /** Azzera lo stato di un'eventuale importazione PDF precedente (entrando di nuovo nella schermata, o cambiando checklist dopo un'importazione: l'anteprima in attesa vale solo per la checklist rilevata al momento della lettura). */
  function annullaImportazione(messaggio) {
    anteprimaImportazionePendente = null;
    if (messaggio) {
      esitoImportazione.hidden = false;
      esitoImportazione.textContent = messaggio;
    } else {
      esitoImportazione.hidden = true;
      esitoImportazione.textContent = '';
    }
  }

  /** Imposta un <select> su un valore letto dal PDF solo se corrisponde a una delle opzioni esistenti (Sì/No). */
  function impostaSelectSeValido(select, valore) {
    if (valore && Array.from(select.options).some((opzione) => opzione.value === valore)) {
      select.value = valore;
    }
  }

  /** Nome del cliente associato a un checklist_id secondo checklists/clients.json, o null se nessuno lo referenzia. */
  function clienteDiChecklist(checklistId) {
    const associazione = associazioniClienti.find((c) => c.checklist_ids.includes(checklistId));
    return associazione ? associazione.nome : null;
  }

  /**
   * Il menu "Checklist" ha sempre un valore (nessuna opzione vuota): prima di aprire il
   * selettore file avvisiamo che il PDF verrà comunque analizzato per riconoscere cliente e
   * checklist da solo (vedi js/import-matching.js#rilevaChecklist) — il valore qui selezionato è
   * solo un punto di partenza, non decide automaticamente come verrà interpretato il file.
   */
  async function onClickImportaPdf() {
    const confermato = confirm(
      'Stai per importare un PDF già compilato: il cliente e la checklist verranno riconosciuti automaticamente dal contenuto del file. ' +
      'Potrai rivedere ogni riga (e correggerla) in un\'anteprima prima che venga creato qualunque sopralluogo. Continuare?'
    );
    if (!confermato) {
      return;
    }
    inputImportaPdf.click();
  }

  /**
   * Legge il PDF, rileva cliente/checklist dal contenuto (non da quanto eventualmente già
   * selezionato nel menu) e abbina ogni riga con js/import-matching.js. NON crea ancora nessun
   * sopralluogo: prepara solo `anteprimaImportazionePendente`, che l'utente rivede nello screen
   * di anteprima (vedi importPreviewScreen) e conferma esplicitamente prima che qualcosa venga
   * salvato.
   */
  async function onFileImportaPdfSelezionato(event) {
    const file = event.target.files[0];
    event.target.value = ''; // permette di riselezionare lo stesso file in un secondo tentativo
    if (!file) {
      return;
    }

    const testoOriginale = btnImportaPdf.textContent;
    btnImportaPdf.disabled = true;
    btnImportaPdf.textContent = 'Analisi del PDF in corso…';
    esitoImportazione.hidden = true;

    try {
      const { formatoRilevato, righe, anagrafica, conversioneStatoRilevata, immagini } = await pdfImport.estraiRighe(file);

      // Rilevamento cliente/checklist DAL CONTENUTO del PDF: carica tutte le checklist
      // disponibili (non solo quella eventualmente già selezionata nel menu) e lascia che
      // rilevaChecklist scelga la più probabile, con relativa confidenza.
      const elencoChecklistConDati = await Promise.all(
        checklistDisponibili.map(async ({ id, titolo, versione }) => ({
          id,
          titolo,
          versione,
          checklist: await checklistEngine.carica(id, versione)
        }))
      );
      const rilevamento = importMatching.rilevaChecklist(righe, elencoChecklistConDati, anagrafica);
      if (!rilevamento.checklistId) {
        throw new Error('Nessuna checklist disponibile corrisponde a questo PDF: verifica di essere nella versione più recente dell\'app.');
      }

      const vociChecklist = elencoChecklistConDati.find((v) => v.id === rilevamento.checklistId);
      const puntoDivisioneGruppi = pdf.calcolaPuntoDivisioneGruppi(vociChecklist.checklist);
      const { righe: righeAbbinate, riepilogo } = importMatching.abbinaRighe(righe, vociChecklist.checklist, { puntoDivisioneGruppi });

      // La checklist sorgente può avere domande in più o in meno rispetto a quella corrente.
      // Eventuali conflitti residui NON vengono nascosti dietro un errore generico: l'anteprima
      // li mostra sulla riga esatta e la conferma finale impedisce comunque di salvare una riga
      // non risolta. In questo modo l'utente può capire/correggere il caso reale senza perdere
      // l'intera importazione.
      anteprimaImportazionePendente = {
        immagini: importMatching.collegaImmaginiAlleDomande(immagini, righeAbbinate, vociChecklist.checklist),
        formatoRilevato,
        checklist: vociChecklist.checklist,
        righe: righeAbbinate,
        riepilogo,
        clienteRilevato: clienteDiChecklist(rilevamento.checklistId),
        checklistTitolo: vociChecklist.titolo,
        rilevamentoAutomatico: rilevamento.automatico,
        rilevamentoConfidenza: rilevamento.confidenza,
        conversioneStatoRilevata,
        anagrafica: anagrafica || {}
      };

      // Il menu "Checklist" segue il rilevamento (non quanto l'utente aveva eventualmente
      // selezionato prima): è questa la checklist che verrà davvero usata per il sopralluogo.
      if (Array.from(selectChecklist.options).some((opzione) => opzione.value === rilevamento.checklistId)) {
        selectChecklist.value = rilevamento.checklistId;
        aggiornaEtichetteAnagrafica();
      }

      if (anagrafica.punto_vendita) inputPuntoVendita.value = anagrafica.punto_vendita;
      if (anagrafica.indirizzo_punto_vendita) inputIndirizzo.value = anagrafica.indirizzo_punto_vendita;
      if (anagrafica.numero_dipendenti) inputNumeroDipendenti.value = anagrafica.numero_dipendenti;
      if (anagrafica.tecnico) precompilaTecnico(inputTecnico, labelTecnicoAltro, inputTecnicoAltro, anagrafica.tecnico);
      if (anagrafica.responsabile_punto_vendita) inputResponsabile.value = anagrafica.responsabile_punto_vendita;
      if (anagrafica.area_manager) inputAreaManager.value = anagrafica.area_manager;
      impostaSelectSeValido(selectPresenzaResponsabile, anagrafica.presenza_responsabile);
      impostaSelectSeValido(selectPresenzaRls, anagrafica.presenza_rls);
      aggiornaVisibilitaNomeRls();
      // La Data del sopralluogo NON viene sovrascritta con quella letta dal PDF: il nuovo
      // sopralluogo importato riparte da oggi (di default, comunque modificabile qui sopra).

      esitoImportazione.hidden = false;
      esitoImportazione.textContent =
        `PDF analizzato (formato ${formatoRilevato === 'nostro' ? 'app' : 'storico'}): ${riepilogo.totaleRighe} righe trovate, ` +
        `checklist riconosciuta "${vociChecklist.titolo}"${rilevamento.automatico ? '' : ' (da confermare)'}. ` +
        'Premi INIZIA per passare all\'anteprima completa, dove potrai rivedere e correggere ogni riga prima di creare il sopralluogo.';
    } catch (errore) {
      annullaImportazione(`Importazione non riuscita: ${errore.message}`);
    } finally {
      btnImportaPdf.disabled = false;
      btnImportaPdf.textContent = testoOriginale;
    }
  }

  async function onEnterScreen() {
    form.reset();
    // Stato iniziale immediato, prima ancora di ricaricare l'elenco checklist (evita anche solo un
    // istante di "flash" dei campi della checklist scelta nella visita precedente): nessuna
    // checklist selezionata, resto del form nascosto. Vale per ogni ingresso manuale nella
    // schermata — l'importazione da PDF (unica eccezione) lo sovrascrive da sola quando riconosce
    // una checklist dal contenuto del file.
    selectChecklist.value = '';
    datiSopralluogoContainer.hidden = true;
    titoloSchermata.textContent = modalita() === 'dvr' ? 'Nuova raccolta dati DVR' : 'Nuovo sopralluogo';
    bloccoImportaPdf.hidden = modalita() === 'dvr';
    inputDataSopralluogo.value = oggiISO();
    aggiornaVisibilitaTecnicoAltro(inputTecnico, labelTecnicoAltro, inputTecnicoAltro);
    aggiornaVisibilitaTecnicoAltro(inputTecnico2, labelTecnico2Altro, inputTecnico2Altro);
    aggiornaVisibilitaTecnicoAltro(inputTecnico3, labelTecnico3Altro, inputTecnico3Altro);
    aggiornaVisibilitaTecnicoAltro(inputTecnico4, labelTecnico4Altro, inputTecnico4Altro);
    annullaImportazione(null);
    await Promise.all([popolaSuggerimenti(), caricaChecklistECliente()]);
  }

  /** Valori anagrafici correnti del form, nella forma richiesta da db.creaSopralluogo. */
  function leggiAnagraficaForm() {
    const checklistId = selectChecklist.value;
    return {
      punto_vendita: inputPuntoVendita.value.trim(),
      indirizzo_punto_vendita: inputIndirizzo.value.trim(),
      ...(checklistNascondeNumeroDipendenti(checklistId) ? {} : { numero_dipendenti: inputNumeroDipendenti.value }),
      tecnico: leggiValoreTecnico(inputTecnico, inputTecnicoAltro),
      tecnico_2: leggiValoreTecnico(inputTecnico2, inputTecnico2Altro) || null,
      ...(checklistAmmetteQuattroTecnici(checklistId) ? {
        tecnico_3: leggiValoreTecnico(inputTecnico3, inputTecnico3Altro) || null,
        tecnico_4: leggiValoreTecnico(inputTecnico4, inputTecnico4Altro) || null
      } : {}),
      data_sopralluogo: inputDataSopralluogo.value,
      responsabile_punto_vendita: inputResponsabile.value.trim(),
      area_manager: checklistNascondeAreaManager(checklistId) ? null : (inputAreaManager.value.trim() || null),
      presenza_responsabile: selectPresenzaResponsabile.value,
      presenza_rls: selectPresenzaRls.value,
      ...(checklistAmmetteNomeRls(checklistId) && selectPresenzaRls.value === 'Sì' ? { nome_rls: inputNomeRls.value.trim() || null } : {}),
      checklist_id: checklistId,
      checklist_version: checklistDisponibili.find((c) => c.id === checklistId)?.versione || null
    };
  }

  async function onSubmit(event) {
    event.preventDefault();

    // Importazione da PDF in corso: NESSUN sopralluogo viene creato qui. Si passa allo screen di
    // anteprima (vedi importPreviewScreen), che crea il sopralluogo solo alla conferma esplicita
    // dell'utente — "INIZIA" qui serve solo a fissare i dati anagrafici del form come bozza.
    if (anteprimaImportazionePendente) {
      anteprimaImportazionePendente.bozzaAnagrafica = leggiAnagraficaForm();
      router.navigate('import-preview');
      return;
    }

    // Blocca un doppio INIZIA (doppio tap/click prima che la prima creazione sia completata):
    // senza questa guardia ogni submit genera un id nuovo, quindi due sopralluoghi distinti.
    const bottoneInizia = form.querySelector('button[type="submit"]');
    if (bottoneInizia.disabled) {
      return;
    }
    bottoneInizia.disabled = true;

    try {
      const anagrafica = leggiAnagraficaForm();
      let checklist;
      try {
        checklist = await checklistEngine.carica(anagrafica.checklist_id, anagrafica.checklist_version || null);
      } catch (errore) {
        console.error('Caricamento checklist fallito prima della creazione del sopralluogo:', errore);
        alert('Impossibile caricare la checklist selezionata. Nessun sopralluogo è stato creato: aggiorna l\'app o riprova quando sei online.');
        return;
      }

      const numeroDomande = (checklist.sezioni || []).reduce(
        (totale, sezione) => totale + (Array.isArray(sezione.domande) ? sezione.domande.length : 0),
        0
      );
      if (numeroDomande === 0) {
        alert(`La checklist "${checklist.titolo}" è stata creata ma al momento è vuota. Aggiungiamo prima le domande, poi potrai avviare i sopralluoghi Carrefour.`);
        return;
      }

      let sopralluogo;
      try {
        sopralluogo = await db.creaSopralluogo(anagrafica);
      } catch (errore) {
        console.error('Creazione sopralluogo fallita:', errore);
        alert('Impossibile salvare il sopralluogo sul dispositivo. Nessun dato è stato perso: riprova.');
        return;
      }

      checklistEngine.avvia(checklist, sopralluogo);
      router.navigate('compilazione');
      compilazioneScreen.renderDomandaCorrente();
    } finally {
      bottoneInizia.disabled = false;
    }
  }

  function init() {
    form.addEventListener('submit', onSubmit);
    inputTecnico.addEventListener('change', () => aggiornaVisibilitaTecnicoAltro(inputTecnico, labelTecnicoAltro, inputTecnicoAltro));
    inputTecnico2.addEventListener('change', () => aggiornaVisibilitaTecnicoAltro(inputTecnico2, labelTecnico2Altro, inputTecnico2Altro));
    inputTecnico3.addEventListener('change', () => aggiornaVisibilitaTecnicoAltro(inputTecnico3, labelTecnico3Altro, inputTecnico3Altro));
    inputTecnico4.addEventListener('change', () => aggiornaVisibilitaTecnicoAltro(inputTecnico4, labelTecnico4Altro, inputTecnico4Altro));
    selectPresenzaRls.addEventListener('change', aggiornaVisibilitaNomeRls);
    btnImportaPdf.addEventListener('click', onClickImportaPdf);
    inputImportaPdf.addEventListener('change', onFileImportaPdfSelezionato);
    selectChecklist.addEventListener('change', () => {
      if (anteprimaImportazionePendente && anteprimaImportazionePendente.checklist.id !== selectChecklist.value) {
        annullaImportazione('Importazione annullata: la checklist selezionata è cambiata rispetto a quella riconosciuta nel PDF.');
      }
      aggiornaEtichetteAnagrafica();
    });
    router.onEnter('new-inspection', onEnterScreen);
  }

  return { init };
})();

/**
 * Schermata di anteprima importazione PDF (vedi js/pdf-import.js per l'estrazione e
 * js/import-matching.js per l'abbinamento). Revisione riga per riga PRIMA che qualunque
 * sopralluogo venga creato: legge/corregge esclusivamente `anteprimaImportazionePendente`
 * (popolata da nuovoSopralluogoScreen), nessuno stato proprio persistente. Finché non si preme
 * "Conferma importazione" nessuna scrittura su IndexedDB avviene — "Annulla" scarta tutto senza
 * lasciare traccia.
 */
const importPreviewScreen = (() => {
  let importazioneInCorso = false;
  const elRilevamento = document.getElementById('import-rilevamento');
  const elRiepilogo = document.getElementById('import-riepilogo');
  const elAvvisoConversione = document.getElementById('import-avviso-conversione');
  const elRighe = document.getElementById('import-righe');
  const btnAnnullaHeader = document.getElementById('btn-annulla-import-preview');
  const btnAnnullaFooter = document.getElementById('btn-annulla-import-preview-footer');
  const btnConferma = document.getElementById('btn-conferma-import');

  const ETICHETTE_STATO_RIGA = {
    sicuro: 'Sicuro',
    da_verificare: 'Da verificare',
    conflitto: 'Conflitto',
    non_riconosciuta: 'Non riconosciuta/esclusa',
    ritirata: 'Vecchia domanda rimossa'
  };
  const ETICHETTE_METODO = {
    id: 'id',
    sezione_numero: 'sezione + numero',
    testo: 'testo',
    fuzzy: 'testo (fuzzy)',
    manuale: 'scelta manuale',
    legacy_interparking: 'compatibilità Interparking storico',
    legacy_interparking_numero: 'numerazione Interparking storica',
    legacy_interparking_numero_risoluzione_conflitto: 'numerazione Interparking storica (conflitto risolto)'
  };
  const ETICHETTE_RISPOSTA = { C: 'C', PC: 'P.C', NC: 'N.C', NA: 'N.P' };

  function escapeHtml(testo) {
    const div = document.createElement('div');
    div.textContent = testo == null ? '' : String(testo);
    return div.innerHTML;
  }

  function renderRilevamento() {
    const stato = anteprimaImportazionePendente;
    const confidenzaPct = Math.round((stato.rilevamentoConfidenza || 0) * 100);
    let html =
      `<p><strong>PDF riconosciuto come:</strong><br>` +
      `Cliente: ${escapeHtml(stato.clienteRilevato || '(non determinato)')}<br>` +
      `Checklist target: ${escapeHtml(stato.checklistTitolo)} (confidenza ${confidenzaPct}%, formato ${stato.formatoRilevato === 'nostro' ? 'app' : 'storico'})</p>`;
    if (!stato.rilevamentoAutomatico) {
      html +=
        '<p class="import-rilevamento-incerto">⚠️ Rilevamento non sufficientemente sicuro: verifica che cliente e checklist siano quelli giusti (puoi cambiare checklist tornando indietro) prima di confermare.</p>' +
        '<label><input type="checkbox" id="import-conferma-rilevamento"> Confermo che cliente e checklist sono corretti</label>';
    }
    elRilevamento.innerHTML = html;
    const checkbox = document.getElementById('import-conferma-rilevamento');
    if (checkbox) {
      checkbox.addEventListener('change', aggiornaStatoBottoneConferma);
    }
  }

  function renderRiepilogo() {
    const r = anteprimaImportazionePendente.riepilogo;
    const confidenzaPct = Math.round((r.confidenzaComplessiva || 0) * 100);
    elRiepilogo.innerHTML =
      `<span class="import-badge">${r.totaleRighe} righe trovate</span>` +
      `<span class="import-badge import-badge-sicure">${r.sicure} riconosciute automaticamente</span>` +
      `<span class="import-badge import-badge-verificare">${r.daVerificare} da verificare</span>` +
      `<span class="import-badge import-badge-non-riconosciute">${r.nonRiconosciute} non riconosciute</span>` +
      `<span class="import-badge import-badge-ritirate">${r.ritirate || 0} vecchie escluse automaticamente</span>` +
      `<span class="import-badge import-badge-conflitti">${r.conflitti} conflitti</span>` +
      `<span class="import-badge">Confidenza complessiva: ${confidenzaPct}%</span>`;
  }

  function renderAvvisoConversione() {
    const conv = anteprimaImportazionePendente.conversioneStatoRilevata;
    if (!conv) {
      elAvvisoConversione.hidden = true;
      return;
    }
    elAvvisoConversione.hidden = false;
    elAvvisoConversione.textContent =
      `Nel PDF la quarta colonna di stato è etichettata "${conv.letta}": interpretata come "${conv.applicata}" ` +
      '(N.P/Non pertinente), il codice usato internamente da questa app — nessun\'altra conversione applicata.';
  }

  function opzioniDomande(checklist, domandaIdSelezionata) {
    let html = '<option value="">— nessuna (non importare questa riga) —</option>';
    checklist.sezioni.forEach((sezione) => {
      html += `<optgroup label="${escapeHtml(sezione.titolo)}">`;
      sezione.domande.forEach((domanda) => {
        const selezionata = domanda.id === domandaIdSelezionata ? ' selected' : '';
        html += `<option value="${domanda.id}"${selezionata}>${domanda.id}) ${escapeHtml(domanda.testo.split('\n')[0])}</option>`;
      });
      html += '</optgroup>';
    });
    return html;
  }

  function opzioniRisposta(rispostaSelezionata) {
    let html = `<option value=""${!rispostaSelezionata ? ' selected' : ''}>(nessuna)</option>`;
    Object.entries(ETICHETTE_RISPOSTA).forEach(([valore, etichetta]) => {
      html += `<option value="${valore}"${valore === rispostaSelezionata ? ' selected' : ''}>${etichetta}</option>`;
    });
    return html;
  }

  function renderRiga(riga) {
    const confidenzaPct = riga.confidenza != null ? `${Math.round(riga.confidenza * 100)}%` : '—';
    const metodo = riga.metodo ? (ETICHETTE_METODO[riga.metodo] || riga.metodo) : '—';
    const originaleMeta = [
      riga.originale.id_originale != null ? `id ${riga.originale.id_originale}` : (riga.originale.numero_originale != null ? `n. ${riga.originale.numero_originale}` : null),
      riga.originale.sezione_originale
    ].filter(Boolean).join(' · ');

    return `
      <div class="import-riga import-riga-${riga.stato_riga}" data-indice="${riga.indice}">
        <div class="import-riga-originale">
          <strong>Domanda vecchia:</strong> "${escapeHtml(riga.originale.testo_originale || '(testo non letto)')}"
          <span class="import-riga-meta">${escapeHtml(originaleMeta)}${riga.originale.stato_originale ? ` · stato letto: ${escapeHtml(riga.originale.stato_originale)}` : ''}</span>
        </div>
        <div class="import-riga-originale">Nota originale: ${escapeHtml(riga.originale.nota_originale || "(nessuna)")}</div>
        <label class="import-riga-campo">→ associata a
          <select class="import-riga-domanda">${opzioniDomande(anteprimaImportazionePendente.checklist, riga.domanda_id)}</select>
        </label>
        ${riga.domanda_id != null && !importMatching.rigaImportabile(riga)
          ? '<button type="button" class="btn-secondario import-riga-conferma">Conferma questa associazione</button>' : ''}
        <label class="import-riga-campo">Risposta
          <select class="import-riga-risposta">${opzioniRisposta(riga.risposta)}</select>
        </label>
        <label class="import-riga-campo">Nota
          <textarea class="import-riga-nota">${escapeHtml(riga.note || '')}</textarea>
        </label>
        <div class="import-riga-info">
          Stato: ${ETICHETTE_STATO_RIGA[riga.stato_riga] || riga.stato_riga} · Confidenza: ${confidenzaPct} · Metodo: ${metodo}
          ${riga.avviso ? `<span class="import-riga-avviso">${escapeHtml(riga.avviso)}</span>` : ''}
        </div>
      </div>
    `;
  }

  function renderRighe() {
    elRighe.innerHTML = anteprimaImportazionePendente.righe.map(renderRiga).join('');
  }

  function renderImmagini() {
    const container = document.getElementById('import-immagini');
    container.textContent = '';
    const immagini = anteprimaImportazionePendente.immagini || [];
    const domande = importMatching.appiattisciDomande(anteprimaImportazionePendente.checklist);
    const rigaPerDomanda = new Map((anteprimaImportazionePendente.righe || [])
      .filter((riga) => riga.domanda_id != null)
      .map((riga) => [Number(riga.domanda_id), riga]));
    if (!immagini.length) container.textContent = 'Nessuna immagine selezionata.';
    immagini.forEach((foto, indice) => {
      const card = document.createElement('figure');
      const img = document.createElement('img');
      img.src = foto.anteprima;
      img.alt = foto.didascalia || `Foto dalla pagina ${foto.pagina}`;

      const caption = document.createElement('figcaption');
      const voceCollegata = domande.find((voce) => Number(voce.domanda.id) === Number(foto.domanda_id_collegata));
      const rigaCollegata = voceCollegata ? rigaPerDomanda.get(Number(voceCollegata.domanda.id)) : null;
      const statoCollegato = rigaCollegata && rigaCollegata.risposta ? ` [${rigaCollegata.risposta}]` : '';
      caption.textContent = voceCollegata
        ? `Pagina ${foto.pagina} — Domanda ${voceCollegata.domanda.id}${statoCollegato}: ${voceCollegata.domanda.testo}`
        : `Pagina ${foto.pagina} — ${foto.didascalia || 'Senza didascalia riconosciuta'} — da collegare/Altri aspetti`;

      const label = document.createElement('label');
      label.className = 'import-immagine-collegamento';
      label.appendChild(document.createTextNode('Collega foto a '));
      const select = document.createElement('select');
      const opzioneAltri = document.createElement('option');
      opzioneAltri.value = '';
      opzioneAltri.textContent = 'Altri aspetti / nessuna domanda';
      select.appendChild(opzioneAltri);
      domande.forEach((voce) => {
        const option = document.createElement('option');
        option.value = String(voce.domanda.id);
        const riga = rigaPerDomanda.get(Number(voce.domanda.id));
        const stato = riga && riga.risposta ? ` [${riga.risposta}]` : '';
        option.textContent = `Domanda ${voce.domanda.id}${stato}: ${voce.domanda.testo}`;
        select.appendChild(option);
      });
      select.value = foto.domanda_id_collegata != null ? String(foto.domanda_id_collegata) : '';
      select.addEventListener('change', () => {
        const domandaId = select.value ? Number(select.value) : null;
        const voce = domande.find((item) => Number(item.domanda.id) === domandaId);
        const sorgente = anteprimaImportazionePendente.righe.find(r => Number(r.domanda_id) === domandaId);
        foto.riga_sorgente_indice = sorgente ? sorgente.indice : null;
        foto.domanda_id_collegata = domandaId;
        foto.domanda_testo_collegata = voce ? voce.domanda.testo : null;
        foto.associazione_domanda_metodo = domandaId != null ? 'manuale' : null;
        renderImmagini();
      });
      label.appendChild(select);

      const remove = document.createElement('button');
      remove.type = 'button'; remove.textContent = 'Rimuovi';
      remove.setAttribute('aria-label', `Rimuovi immagine ${indice + 1}`);
      remove.onclick = () => { if (!importazioneInCorso) { immagini.splice(indice, 1); renderImmagini(); } };
      card.append(img, caption, label, remove);
      container.appendChild(card);
    });
  }

  function aggiornaStatoBottoneConferma() {
    const checkbox = document.getElementById('import-conferma-rilevamento');
    const rilevamentoOk = anteprimaImportazionePendente.rilevamentoAutomatico || Boolean(checkbox && checkbox.checked);
    btnConferma.disabled = !rilevamentoOk;
  }

  function render() {
    if (!anteprimaImportazionePendente) {
      router.navigate('new-inspection');
      return;
    }
    renderRilevamento();
    renderRiepilogo();
    renderAvvisoConversione();
    renderRighe();
    renderImmagini();
    aggiornaStatoBottoneConferma();
  }

  /** Rilegge dal DOM lo stato corrente di una riga (dopo un edit dell'utente) e lo scrive nella riga corrispondente. Una correzione manuale della domanda associata NON è mai automaticamente "sicura": resta sempre da verificare, anche se l'utente l'ha appena scelta lui stesso. */
  function sincronizzaRigaDaDom(cardEl) {
    const indice = Number(cardEl.dataset.indice);
    const riga = anteprimaImportazionePendente.righe.find((r) => r.indice === indice);
    if (!riga) {
      return;
    }
    const selectDomanda = cardEl.querySelector('.import-riga-domanda');
    const selectRisposta = cardEl.querySelector('.import-riga-risposta');
    const textareaNota = cardEl.querySelector('.import-riga-nota');

    const nuovoDomandaId = selectDomanda.value ? Number(selectDomanda.value) : null;
    if (nuovoDomandaId !== riga.domanda_id) {
      importMatching.cambiaDomandaRiga(riga, nuovoDomandaId, anteprimaImportazionePendente.immagini);
      riga.metodo = nuovoDomandaId != null ? 'manuale' : null;
      riga.confidenza = nuovoDomandaId != null ? 1 : null;
      riga.automatico = false;
      riga.avviso = null;
    }
    riga.risposta = selectRisposta.value || null;
    riga.note = textareaNota.value.trim() || null;
  }

  function onCambioRiga(event) {
    const cardEl = event.target.closest('.import-riga');
    if (!cardEl) {
      return;
    }
    sincronizzaRigaDaDom(cardEl);
    if (event.target.classList.contains('import-riga-domanda')) {
      const riga = anteprimaImportazionePendente.righe.find(r => r.indice === Number(cardEl.dataset.indice));
      importMatching.cambiaDomandaRiga(riga, riga.domanda_id, anteprimaImportazionePendente.immagini);
    }
    importMatching.applicaVincoloUnoAUno(anteprimaImportazionePendente.righe);
    anteprimaImportazionePendente.riepilogo = importMatching.calcolaRiepilogo(anteprimaImportazionePendente.righe);
    renderRiepilogo();
    renderRighe();
    renderImmagini();
  }

  /** Aggiornamento silenzioso mentre si digita in una nota, senza rifare il rendering (perderebbe il focus a ogni tasto): il ricalcolo completo avviene comunque al 'change' (blur) gestito da onCambioRiga. */
  function onInputNota(event) {
    if (!event.target.classList.contains('import-riga-nota')) {
      return;
    }
    const cardEl = event.target.closest('.import-riga');
    if (cardEl) {
      sincronizzaRigaDaDom(cardEl);
    }
  }

  async function onClickConferma() {
    const stato = anteprimaImportazionePendente;
    if (!stato || importazioneInCorso) {
      return;
    }
    if (stato.riepilogo.conflitti > 0 || stato.riepilogo.daVerificare > 0 || stato.riepilogo.nonRiconosciute > 0) {
      const proseguire = confirm(
        `Ci sono ancora ${stato.riepilogo.conflitti} conflitti, ${stato.riepilogo.daVerificare} righe da verificare e ` +
        `${stato.riepilogo.nonRiconosciute} non riconosciute/escluse. Le righe non associate a nessuna domanda non verranno importate. Procedere comunque?`
      );
      if (!proseguire) {
        return;
      }
    }

    if (stato.righe.some(r => r.domanda_id != null && !importMatching.rigaImportabile(r))) {
      alert('DA VERIFICARE: scegli esplicitamente la domanda corretta per ogni riga incerta, oppure escludila. Stato, nota e foto rimangono insieme.');
      return;
    }
    const domande = importMatching.appiattisciDomande(stato.checklist);
    const risposte = stato.righe
      .filter((r) => r.domanda_id != null && importMatching.rigaImportabile(r) && (r.risposta || r.note))
      .map((r) => {
        const voce = domande.find((d) => String(d.domanda.id) === String(r.domanda_id));
        return {
          domanda_id: r.domanda_id,
          sezione: voce ? voce.sezione : null,
          risposta: r.risposta || null,
          note: r.note || null,
          foto: []
        };
      });

    const testoOriginaleBottone = btnConferma.textContent;
    importazioneInCorso = true;
    btnConferma.disabled = true;
    btnConferma.textContent = 'Creazione sopralluogo…';
    let sopralluogo;
    let salvato = false;
    try {
      sopralluogo = await db.creaSopralluogo(stato.bozzaAnagrafica);
      // Le immagini importate usano ESATTAMENTE lo stesso modello delle foto normali: quando
      // l'anteprima le collega a una domanda, l'id foto viene inserito in risposta.foto e il
      // record foto porta domanda_id. Solo quelle non collegate restano in "Altri aspetti".
      const rispostaPerDomanda = new Map(risposte.map((risposta) => [Number(risposta.domanda_id), risposta]));
      const fotoAltriAspetti = [];
      const didascalieAltriAspetti = {};
      const caricamentiFotoImportate = [];
      for (const foto of stato.immagini || []) {
        const domandaId = foto.domanda_id_collegata != null ? Number(foto.domanda_id_collegata) : null;
        const voceDomanda = domandaId != null ? domande.find((voce) => Number(voce.domanda.id) === domandaId) : null;
        const domandaFoto = voceDomanda ? domandaId : null;
        const id = await db.salvaFoto({ sopralluogo_id: sopralluogo.id, domanda_id: domandaFoto, blob: foto.blob });
        // Una foto importata deve comportarsi esattamente come una foto scattata dall'app:
        // oltre al salvataggio IndexedDB locale, avvia subito l'upload Supabase. In questo modo
        // il riferimento foto_url viene sincronizzato via Firestore e la stessa foto è visibile
        // anche aprendo il sopralluogo da un altro dispositivo (telefono/tablet/PC).
        caricamentiFotoImportate.push(
          fotoSync.caricaFoto({ fotoId: id, sopralluogo_id: sopralluogo.id, domanda_id: domandaFoto, blob: foto.blob })
        );
        if (voceDomanda) {
          let risposta = rispostaPerDomanda.get(domandaId);
          if (!risposta) {
            risposta = { domanda_id: domandaId, sezione: voceDomanda.sezione, risposta: null, note: null, foto: [] };
            risposte.push(risposta);
            rispostaPerDomanda.set(domandaId, risposta);
          }
          risposta.foto = [...(risposta.foto || []), id];
        } else {
          fotoAltriAspetti.push(id);
          if (foto.didascalia) didascalieAltriAspetti[id] = foto.didascalia;
        }
      }
      if (fotoAltriAspetti.length) {
        const allegati = { altri_aspetti_foto: fotoAltriAspetti, altri_aspetti_foto_didascalie: didascalieAltriAspetti };
        await db.aggiornaSopralluogo(sopralluogo.id, allegati);
        Object.assign(sopralluogo, allegati);
      }
      sopralluogo = await db.impostaRisposte(sopralluogo.id, risposte);
      if (caricamentiFotoImportate.length) {
        btnConferma.textContent = 'Sincronizzazione foto…';
        // caricaFoto intercetta già gli errori di rete: attendiamo qui gli upload avviati per
        // dare al cross-device la massima affidabilità senza rendere fallita l'importazione se
        // il dispositivo è offline. Eventuali upload falliti saranno ritentati da fotoSync.init().
        await Promise.all(caricamentiFotoImportate);
      }
      salvato = true;
      sopralluogoImportatoDaPdf = sopralluogo.id;

      anteprimaImportazionePendente = null;
      checklistEngine.avvia(stato.checklist, sopralluogo);
      router.navigate('compilazione');
      compilazioneScreen.renderDomandaCorrente();
    } catch (errore) {
      if (sopralluogo && !salvato) {
        try { await db.eliminaSopralluogo(sopralluogo.id); }
        catch (pulizia) { console.error('Pulizia importazione incompleta:', pulizia); }
      }
      alert(`Importazione non completata: ${errore.message}`);
    } finally {
      importazioneInCorso = false;
      btnConferma.disabled = false;
      btnConferma.textContent = testoOriginaleBottone;
    }
  }

  function onClickAnnulla() {
    if (importazioneInCorso) return;
    anteprimaImportazionePendente = null;
    router.navigate('new-inspection');
  }

  function init() {
    elRighe.addEventListener('click', event => {
      if (!event.target.closest('.import-riga-conferma')) return;
      const card = event.target.closest('.import-riga');
      const select = card.querySelector('.import-riga-domanda');
      onCambioRiga({ target: select });
    });
    elRighe.addEventListener('change', onCambioRiga);
    elRighe.addEventListener('input', onInputNota);
    btnConferma.addEventListener('click', onClickConferma);
    btnAnnullaHeader.addEventListener('click', onClickAnnulla);
    btnAnnullaFooter.addEventListener('click', onClickAnnulla);
    router.onEnter('import-preview', render);
  }

  return { init };
})();

/**
 * Icone/testo dell'indicatore di upload su Supabase per singola foto (vedi js/foto-sync.js):
 * condiviso fra compilazioneScreen e altriAspettiScreen, entrambi con foto proprie.
 */
const ETICHETTE_STATO_UPLOAD = {
  'in-corso': { simbolo: '↻', testo: 'Sincronizzazione…', titolo: 'Caricamento foto sul cloud in corso' },
  completato: { simbolo: '✓', testo: 'Sincronizzata', titolo: 'Foto disponibile anche sugli altri dispositivi' },
  fallito: { simbolo: '⚠', testo: 'Da sincronizzare', titolo: 'Caricamento non riuscito: verrà ritentato automaticamente' },
  locale: { simbolo: '●', testo: 'Da sincronizzare', titolo: 'Foto salvata sul dispositivo e in attesa del cloud' }
};

/**
 * Piccolo indicatore (spinner/segno di spunta) dello stato di caricamento su Supabase di una
 * foto: vuoto per foto non toccate in questa sessione (già sincronizzate in una sessione
 * precedente, o sopralluogo riaperto), così da non dover interrogare la rete solo per disegnare
 * l'interfaccia. Condiviso fra compilazioneScreen e altriAspettiScreen.
 */
function statoUploadFoto(fotoId, sopralluogo) {
  const statoSessione = fotoSync.statoDi(fotoId);
  if (statoSessione) return statoSessione;
  const remoto = sopralluogo && sopralluogo.foto_url && sopralluogo.foto_url[fotoId];
  return remoto && remoto.path ? 'completato' : 'locale';
}

function creaIndicatoreUpload(fotoId, sopralluogo) {
  const span = document.createElement('span');
  const stato = statoUploadFoto(fotoId, sopralluogo);
  const config = ETICHETTE_STATO_UPLOAD[stato] || ETICHETTE_STATO_UPLOAD.locale;
  span.className = `foto-stato-upload is-${stato}`;
  span.title = config.titolo;
  span.setAttribute('aria-label', config.titolo);
  span.innerHTML = `<span class="foto-stato-simbolo" aria-hidden="true">${config.simbolo}</span><span class="foto-stato-testo">${config.testo}</span>`;
  return span;
}

function apriAnteprimaFoto(src) {
  if (!src) return;
  let dialog = document.getElementById('dialog-anteprima-foto');
  if (!dialog) {
    dialog = document.createElement('dialog');
    dialog.id = 'dialog-anteprima-foto';
    dialog.className = 'foto-lightbox';
    dialog.innerHTML = '<div class="foto-lightbox-toolbar"><strong>Anteprima foto</strong><button type="button" aria-label="Chiudi anteprima foto">Chiudi</button></div><div class="foto-lightbox-body"><img alt="Foto allegata ingrandita"></div>';
    document.body.appendChild(dialog);
    dialog.querySelector('button').addEventListener('click', () => dialog.close());
    dialog.addEventListener('click', (event) => {
      if (event.target === dialog) dialog.close();
    });
  }
  dialog.querySelector('img').src = src;
  if (typeof dialog.showModal === 'function') dialog.showModal();
  else window.open(src, '_blank', 'noopener');
}

/**
 * Crea una miniatura vera della foto, indipendentemente dal dispositivo che l'ha scattata.
 * fotoSync.risolviFoto prova prima IndexedDB e, se la foto non esiste sul dispositivo corrente,
 * la scarica dal bucket Supabase usando foto_url sincronizzato con il sopralluogo. È quindi un
 * comportamento comune a TUTTE le checklist, non dipende dal cliente/checklist_id.
 */
function aggiungiMiniaturaFoto(contenitore, fotoId, sopralluogo) {
  const slot = document.createElement('div');
  slot.className = 'foto-miniatura-slot';
  slot.dataset.fotoId = String(fotoId);
  const caricamento = document.createElement('span');
  caricamento.className = 'foto-miniatura-messaggio';
  caricamento.textContent = 'Caricamento foto…';
  slot.appendChild(caricamento);
  contenitore.appendChild(slot);

  Promise.resolve().then(async () => {
    const record = await fotoSync.risolviFoto(fotoId, sopralluogo);
    // Nel frattempo l'utente può aver cambiato domanda e il vecchio nodo può essere stato
    // rimosso: non disegniamo una foto nel riquadro sbagliato.
    if (!slot.isConnected || slot.dataset.fotoId !== String(fotoId)) return;

    slot.innerHTML = '';
    if (!record || !record.blob) {
      const nonDisponibile = document.createElement('span');
      nonDisponibile.className = 'foto-miniatura-messaggio is-warning';
      nonDisponibile.textContent = navigator.onLine
        ? 'Foto non ancora sincronizzata su questo dispositivo'
        : 'Foto disponibile quando torni online';
      slot.appendChild(nonDisponibile);
      return;
    }

    const img = document.createElement('img');
    img.className = 'foto-miniatura';
    img.alt = 'Anteprima foto allegata';
    img.tabIndex = 0;
    img.setAttribute('role', 'button');
    img.title = 'Apri foto';
    img.addEventListener('click', () => apriAnteprimaFoto(img.src));
    img.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        apriAnteprimaFoto(img.src);
      }
    });
    slot.appendChild(img);

    // FileReader è supportato anche dai browser mobili più vecchi; createObjectURL resta un
    // fallback. Evitiamo di assumere che una API browser esista, come già fatto per i PDF.
    if (typeof FileReader === 'function') {
      const reader = new FileReader();
      reader.onload = () => {
        if (slot.isConnected && reader.result) img.src = reader.result;
      };
      reader.onerror = () => {
        slot.innerHTML = '<span class="foto-miniatura-messaggio is-warning">Impossibile mostrare l\'anteprima</span>';
      };
      reader.readAsDataURL(record.blob);
      return;
    }

    if (typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function') {
      const url = URL.createObjectURL(record.blob);
      img.onload = () => {
        if (typeof URL.revokeObjectURL === 'function') URL.revokeObjectURL(url);
      };
      img.onerror = () => {
        if (typeof URL.revokeObjectURL === 'function') URL.revokeObjectURL(url);
      };
      img.src = url;
      return;
    }

    slot.innerHTML = '<span class="foto-miniatura-messaggio is-warning">Anteprima non supportata su questo dispositivo</span>';
  }).catch((errore) => {
    console.warn('Impossibile mostrare anteprima foto', fotoId, errore);
    if (slot.isConnected) {
      slot.innerHTML = '<span class="foto-miniatura-messaggio is-warning">Foto non disponibile</span>';
    }
  });
}

/**
 * Schermata di Compilazione: una domanda alla volta, con opzioni C/PC/NC/NA, note, sotto-form
 * Non Conformità e navigazione avanti/indietro (PROJECT.md §7.3, §7.4).
 */
const compilazioneScreen = (() => {
  const screen = document.getElementById('screen-compilazione');
  const tabsGruppiEl = document.getElementById('macro-gruppi-tabs');
  const tabGruppo1 = document.getElementById('tab-gruppo-1');
  const tabGruppo2 = document.getElementById('tab-gruppo-2');
  const progressBar = document.getElementById('question-navigator');
  const progressFill = document.getElementById('progress-fill');
  const progressLabel = document.getElementById('progress-label');
  const progressMarkers = document.getElementById('progress-markers');
  const progressThumb = document.getElementById('progress-thumb');
  const sezioneEl = document.getElementById('compilazione-sezione');
  const domandaEl = document.getElementById('compilazione-domanda');
  const opzioniRispostaContainer = document.getElementById('risposte-opzioni');
  const opzioniRisposta = Array.from(document.querySelectorAll('input[name="risposta"]'));
  const contenitoreRD = document.getElementById('raccolta-dati-controllo');
  const btnNote = document.getElementById('btn-note');
  const btnFoto = document.getElementById('btn-foto');
  const notaEditor = document.getElementById('nota-editor');
  const notaTesto = document.getElementById('nota-testo');
  const fotoLista = document.getElementById('foto-domanda-lista');
  const erroreValidazione = document.getElementById('errore-validazione');
  const btnIndietro = document.getElementById('btn-indietro');
  const btnAvanti = document.getElementById('btn-avanti');
  const btnModificaAnagrafica = document.getElementById('btn-modifica-anagrafica-compilazione');
  const bannerImport = document.getElementById('compilazione-banner-import');
  const ricercaInput = document.getElementById('compilazione-ricerca-input');
  const ricercaRisultati = document.getElementById('compilazione-ricerca-risultati');

  let fotoDomandaCorrente = [];
  let ultimoSalvataggio = Promise.resolve(true);
  let salvataggiPendenti = 0;
  let gestoBarra = null;
  let navigazioneInCorso = false;
  let sopralluogoRicercaId = null;

  /** Etichette visive delle risposte: un solo punto per cambiarle in futuro senza toccare il resto. */
  const ETICHETTE_RISPOSTA = { C: 'C', PC: 'PC', NC: 'NC', NA: 'N.P.' };

  function applicaEtichetteRisposta() {
    opzioniRisposta.forEach((input) => {
      const etichetta = input.nextElementSibling;
      if (etichetta) {
        etichetta.textContent = ETICHETTE_RISPOSTA[input.value] || input.value;
      }
    });
  }

  function isStileRaccoltaDati() {
    const checklist = checklistEngine.getChecklist();
    return Boolean(checklist && checklist.stile === 'raccolta-dati');
  }

  function aggiornaContatoreFoto() {
    btnFoto.textContent = fotoDomandaCorrente.length ? `📷 Foto (${fotoDomandaCorrente.length})` : '📷 Foto';
    fotoLista.hidden = fotoDomandaCorrente.length === 0;
    fotoLista.innerHTML = '';
    fotoDomandaCorrente.forEach((fotoId, indice) => {
      const voce = document.createElement('div');
      voce.className = 'foto-gestione-voce foto-gestione-voce-con-miniatura';
      voce.dataset.fotoId = fotoId;
      const comandi = document.createElement('div');
      comandi.className = 'foto-gestione-voce-intestazione';
      const testo = document.createElement('span');
      testo.textContent = `Foto ${indice + 1}`;
      comandi.appendChild(testo);
      comandi.appendChild(creaIndicatoreUpload(fotoId, checklistEngine.sopralluogoCorrente()));
      [['↑', -1], ['↓', 1]].forEach(([etichetta, spostamento]) => {
        const bottone = document.createElement('button');
        bottone.type = 'button';
        bottone.textContent = etichetta;
        bottone.disabled = indice + spostamento < 0 || indice + spostamento >= fotoDomandaCorrente.length;
        bottone.addEventListener('click', async () => {
          const nuovaPosizione = indice + spostamento;
          [fotoDomandaCorrente[indice], fotoDomandaCorrente[nuovaPosizione]] = [fotoDomandaCorrente[nuovaPosizione], fotoDomandaCorrente[indice]];
          aggiornaContatoreFoto();
          const corrente = checklistEngine.domandaCorrente();
          await salvaRispostaCorrente(corrente.risposta ? corrente.risposta.risposta : null);
        });
        comandi.appendChild(bottone);
      });
      const elimina = document.createElement('button');
      elimina.type = 'button';
      elimina.textContent = 'Elimina';
      elimina.addEventListener('click', async () => {
        fotoDomandaCorrente = fotoDomandaCorrente.filter((id) => id !== fotoId);
        aggiornaContatoreFoto();
        const corrente = checklistEngine.domandaCorrente();
        await salvaRispostaCorrente(corrente.risposta ? corrente.risposta.risposta : null);
        const fotoEliminata = await db.eliminaFoto(fotoId);
        fotoSync.eliminaFotoRemota(fotoEliminata);
      });
      comandi.appendChild(elimina);
      voce.appendChild(comandi);
      aggiungiMiniaturaFoto(voce, fotoId, checklistEngine.sopralluogoCorrente());
      fotoLista.appendChild(voce);
    });
  }

  function mostraErrore(messaggio) {
    erroreValidazione.textContent = messaggio;
    erroreValidazione.hidden = false;
  }

  function nascondiErrore() {
    erroreValidazione.hidden = true;
  }

  function resetControlli() {
    opzioniRisposta.forEach((input) => { input.checked = false; });
    contenitoreRD.innerHTML = '';
    notaEditor.hidden = true;
    notaTesto.value = '';
    fotoDomandaCorrente = [];
    aggiornaContatoreFoto();
    nascondiErrore();
  }

  async function salvaRispostaCorrente(valore) {
    const domanda = checklistEngine.domandaCorrente();
    const sopralluogoId = checklistEngine.sopralluogoCorrente().id;
    const dati = { valore, note: notaTesto.value.trim() || null, foto: [...fotoDomandaCorrente] };
    salvataggiPendenti += 1;
    ultimoSalvataggio = ultimoSalvataggio.then(async () => {
      try {
        await db.salvaRisposta(sopralluogoId, {
          domanda_id: domanda.domanda.id, sezione: domanda.sezione,
          risposta: dati.valore, note: dati.note, foto: dati.foto
        });
        if (checklistEngine.sopralluogoCorrente()?.id === sopralluogoId) {
          await checklistEngine.ricaricaSopralluogoCorrente();
        }
        const corrente = checklistEngine.domandaCorrente();
        if (corrente) renderIndicatori(corrente.totale, corrente.indice);
        nascondiErrore();
        return true;
      } catch (errore) {
        mostraErrore(errore.message);
        return false;
      } finally {
        salvataggiPendenti -= 1;
      }
    });
    return ultimoSalvataggio;
  }

  /** Salva anche l'ultimo valore ancora a fuoco prima di qualsiasi cambio domanda. */
  async function salvaPrimaDiNavigare() {
    const elementoAttivo = document.activeElement;
    if (elementoAttivo && screen.contains(elementoAttivo) && elementoAttivo !== progressBar) {
      elementoAttivo.blur();
    }
    await ultimoSalvataggio;

    if (!isStileRaccoltaDati()) {
      const corrente = checklistEngine.domandaCorrente();
      const selezionata = opzioniRisposta.find((input) => input.checked);
      const valore = selezionata ? selezionata.value : (corrente.risposta ? corrente.risposta.risposta : null);
      const haDati = valore !== null || notaTesto.value.trim() || fotoDomandaCorrente.length;
      if (haDati && !await salvaRispostaCorrente(valore)) return false;
    }
    return ultimoSalvataggio;
  }

  function percentualeIndice(indice, totale) {
    return totale <= 1 ? 0 : (indice / (totale - 1)) * 100;
  }

  function aggiornaAnteprimaBarra(indice, totale) {
    progressFill.style.width = `${((indice + 1) / totale) * 100}%`;
    progressThumb.style.left = `${percentualeIndice(indice, totale)}%`;
    progressLabel.textContent = `Domanda ${indice + 1} / ${totale}`;
  }

  function ripristinaBarraCorrente() {
    const corrente = checklistEngine.domandaCorrente();
    if (!corrente) return;
    progressFill.style.width = `${((corrente.indice + 1) / corrente.totale) * 100}%`;
    progressThumb.style.left = `${percentualeIndice(corrente.indice, corrente.totale)}%`;
    progressLabel.textContent = `Domanda ${corrente.indice + 1} di ${corrente.totale}`;
  }

  /**
   * Indice (0-based, sull'elenco piatto di domande) in cui inizia il secondo macro-gruppo
   * ("Ambienti di lavoro"), riusando lo stesso punto di divisione delle sezioni già calcolato
   * per i banner colorati del PDF (js/pdf.js, calcolaPuntoDivisioneGruppi) così i due non
   * possono mai andare fuori sincrono. Ritorna null se le tab non hanno senso per questa
   * checklist (meno di 2 sezioni, o lo split produce un gruppo vuoto).
   */
  function calcolaConfineGruppi() {
    const checklist = checklistEngine.getChecklist();
    // Le schede dei due macro-gruppi riguardano i report audit (vedi pdf.calcolaPuntoDivisioneGruppi):
    // le checklist "raccolta-dati" (DVR) non le usano.
    if (!checklist || checklist.stile === 'raccolta-dati' || !Array.isArray(checklist.sezioni) || checklist.sezioni.length < 2) {
      return null;
    }
    const puntoDivisione = pdf.calcolaPuntoDivisioneGruppi(checklist);
    const contaDomande = (sezioni) => {
      let totale = 0;
      (sezioni || []).forEach((sezione) => { totale += (sezione.domande || []).length; });
      return totale;
    };
    const indiceInizioGruppo2 = contaDomande(checklist.sezioni.slice(0, puntoDivisione));
    const totaleDomande = contaDomande(checklist.sezioni);
    if (indiceInizioGruppo2 <= 0 || indiceInizioGruppo2 >= totaleDomande) {
      return null;
    }
    return indiceInizioGruppo2;
  }

  /** Mostra/nasconde le tab dei macro-gruppi ed evidenzia quella corrispondente alla domanda corrente. */
  function aggiornaTabGruppi(indiceCorrente) {
    const confine = calcolaConfineGruppi();
    tabsGruppiEl.hidden = confine === null;
    if (confine === null) {
      return;
    }
    const gruppoAttivo = indiceCorrente < confine ? 0 : 1;
    tabGruppo1.classList.toggle('is-attivo', gruppoAttivo === 0);
    tabGruppo2.classList.toggle('is-attivo', gruppoAttivo === 1);
  }

  function renderIndicatori(totale, indiceCorrente) {
    // Qualsiasi risposta effettivamente valorizzata (C / PC / NC / NA oppure i valori delle
    // checklist raccolta-dati) rende il pallino BIANCO. Normalizziamo gli id a stringa perché
    // importazioni/record legacy possono avere domanda_id "12" mentre la checklist usa 12:
    // sono la stessa domanda e non deve restare rossa.
    const compilate = new Set(risposteComeArray(checklistEngine.sopralluogoCorrente().risposte)
      .filter((risposta) => checklistEngine.rispostaCompilata(risposta))
      .map((risposta) => String(risposta.domanda_id)));
    const checklist = checklistEngine.getChecklist();
    const ids = [];
    (checklist.sezioni || []).forEach((sezione) => {
      (sezione.domande || []).forEach((domanda) => ids.push(domanda.id));
    });
    progressMarkers.innerHTML = '';
    ids.forEach((id, indice) => {
      const compilata = compilate.has(String(id));
      const marker = document.createElement('span');
      marker.className = `progress-marker${compilata ? ' is-completed' : ' is-incomplete'}${indice === indiceCorrente ? ' is-current' : ''}`;
      marker.dataset.stato = compilata ? 'completa' : 'da-completare';
      progressMarkers.appendChild(marker);
    });
    // Le risposte storiche a domande rimosse restano salvate, ma non fanno parte del progresso attuale.
    progressBar.title = `${ids.filter((id) => compilate.has(String(id))).length} domande compilate su ${totale}`;
  }

  // --- Rendering dinamico dei controlli per checklist "stile": "raccolta-dati" ---

  function creaOpzioneVerticale(inputEl, testoEtichetta) {
    const label = document.createElement('label');
    label.className = 'opzione-verticale';
    label.appendChild(inputEl);
    label.appendChild(document.createTextNode(` ${testoEtichetta}`));
    return label;
  }

  function renderTesto(valoreEsistente) {
    const label = document.createElement('label');
    label.className = 'campo-form';
    label.textContent = 'Risposta';
    const textarea = document.createElement('textarea');
    textarea.value = typeof valoreEsistente === 'string' ? valoreEsistente : '';
    textarea.addEventListener('input', () => salvaRispostaCorrente(textarea.value.trim()));
    textarea.addEventListener('change', () => salvaRispostaCorrente(textarea.value.trim()));
    label.appendChild(textarea);
    contenitoreRD.appendChild(label);
  }

  function renderNumero(valoreEsistente) {
    const label = document.createElement('label');
    label.className = 'campo-form';
    label.textContent = 'Risposta';
    const input = document.createElement('input');
    input.type = 'number';
    input.inputMode = 'numeric';
    input.value = valoreEsistente != null ? valoreEsistente : '';
    input.addEventListener('input', () => salvaRispostaCorrente(input.value));
    input.addEventListener('change', () => salvaRispostaCorrente(input.value));
    label.appendChild(input);
    contenitoreRD.appendChild(label);
  }

  function renderSiNo(valoreEsistente) {
    const div = document.createElement('div');
    div.className = 'opzioni-verticali';
    ['Sì', 'No'].forEach((opzione) => {
      const input = document.createElement('input');
      input.type = 'radio';
      input.name = 'rd-si-no';
      input.value = opzione;
      input.checked = valoreEsistente === opzione;
      input.addEventListener('change', () => salvaRispostaCorrente(opzione));
      div.appendChild(creaOpzioneVerticale(input, opzione));
    });
    contenitoreRD.appendChild(div);
  }

  function renderSceltaSingola(domanda, valoreEsistente) {
    const div = document.createElement('div');
    div.className = 'opzioni-verticali';
    (domanda.opzioni || []).forEach((opzione) => {
      const input = document.createElement('input');
      input.type = 'radio';
      input.name = 'rd-scelta-singola';
      input.value = opzione.label;
      input.checked = valoreEsistente === opzione.label;
      input.addEventListener('change', () => salvaRispostaCorrente(opzione.label));
      div.appendChild(creaOpzioneVerticale(input, opzione.label));
    });
    contenitoreRD.appendChild(div);
  }

  function renderCheckboxMulti(domanda, valoreEsistente) {
    const selezioniEsistenti = Array.isArray(valoreEsistente) ? valoreEsistente : [];
    const div = document.createElement('div');
    div.className = 'opzioni-verticali';

    const stato = new Map();
    (domanda.opzioni || []).forEach((opzione) => {
      const esistente = selezioniEsistenti.find((s) => s.label === opzione.label);
      stato.set(opzione.label, {
        checked: Boolean(esistente),
        sottoCampoValore: esistente ? esistente.sottoCampoValore || '' : ''
      });
    });

    function emettiValore() {
      const risultato = [];
      stato.forEach((info, label) => {
        if (!info.checked) {
          return;
        }
        const voce = { label };
        if (info.sottoCampoValore) {
          voce.sottoCampoValore = info.sottoCampoValore;
        }
        risultato.push(voce);
      });
      salvaRispostaCorrente(risultato);
    }

    (domanda.opzioni || []).forEach((opzione) => {
      const wrapper = document.createElement('div');
      wrapper.className = 'checkbox-multi-voce';

      const checkbox = document.createElement('input');
      checkbox.type = 'checkbox';
      checkbox.checked = stato.get(opzione.label).checked;

      const label = document.createElement('label');
      label.className = 'opzione-checkbox';
      label.appendChild(checkbox);
      label.appendChild(document.createTextNode(` ${opzione.label}`));
      wrapper.appendChild(label);

      let inputSottoCampo = null;
      if (opzione.sotto_campo) {
        if (opzione.sotto_campo_tipo === 'testo-lungo') {
          // Descrizioni (es. "cosa hai visto" nelle checklist DVR): textarea di 3 righe.
          inputSottoCampo = document.createElement('textarea');
          inputSottoCampo.rows = 3;
        } else {
          inputSottoCampo = document.createElement('input');
          inputSottoCampo.type = opzione.sotto_campo_tipo === 'numero' ? 'number' : 'text';
        }
        inputSottoCampo.placeholder = opzione.sotto_campo_label || 'Dettaglio';
        inputSottoCampo.className = 'input-sotto-campo';
        inputSottoCampo.value = stato.get(opzione.label).sottoCampoValore;
        inputSottoCampo.hidden = !stato.get(opzione.label).checked;
        inputSottoCampo.addEventListener('input', () => {
          stato.get(opzione.label).sottoCampoValore = inputSottoCampo.value.trim();
          emettiValore();
        });
        wrapper.appendChild(inputSottoCampo);
      }

      checkbox.addEventListener('change', () => {
        stato.get(opzione.label).checked = checkbox.checked;
        if (inputSottoCampo) {
          inputSottoCampo.hidden = !checkbox.checked;
        }
        emettiValore();
      });

      div.appendChild(wrapper);
    });

    contenitoreRD.appendChild(div);
  }

  function renderGruppoTesto(domanda, valoreEsistente) {
    const valori = valoreEsistente && typeof valoreEsistente === 'object' && !Array.isArray(valoreEsistente)
      ? valoreEsistente
      : {};
    const stato = {};
    (domanda.campi || []).forEach((campo) => { stato[campo.label] = valori[campo.label] || ''; });

    function emettiValore() {
      salvaRispostaCorrente({ ...stato });
    }

    (domanda.campi || []).forEach((campo) => {
      const label = document.createElement('label');
      label.className = 'campo-form';
      label.textContent = campo.label;
      // Campi descrittivi ("multiriga": true nelle checklist DVR): textarea al posto dell'input.
      const input = document.createElement(campo.multiriga ? 'textarea' : 'input');
      if (campo.multiriga) {
        input.rows = 3;
      } else {
        input.type = 'text';
      }
      input.value = stato[campo.label];
      input.addEventListener('input', () => {
        stato[campo.label] = input.value.trim();
        emettiValore();
      });
      label.appendChild(input);
      contenitoreRD.appendChild(label);
    });
  }

  /** Renderizza il controllo giusto in base al tipo della domanda corrente (checklist "raccolta-dati"). */
  function renderControlloRaccoltaDati(domanda, risposta) {
    const valoreEsistente = risposta ? risposta.risposta : undefined;

    switch (domanda.tipo) {
      case 'testo':
        renderTesto(valoreEsistente);
        break;
      case 'numero':
        renderNumero(valoreEsistente);
        break;
      case 'si-no':
        renderSiNo(valoreEsistente);
        break;
      case 'scelta-singola':
        renderSceltaSingola(domanda, valoreEsistente);
        break;
      case 'checkbox-multi':
        renderCheckboxMulti(domanda, valoreEsistente);
        break;
      case 'gruppo-testo':
        renderGruppoTesto(domanda, valoreEsistente);
        break;
      default: {
        const avviso = document.createElement('p');
        avviso.className = 'placeholder-text';
        avviso.textContent = `Tipo domanda non supportato: ${domanda.tipo}`;
        contenitoreRD.appendChild(avviso);
      }
    }
  }

  function chiudiRicercaDomande({ azzera = false } = {}) {
    if (azzera) ricercaInput.value = '';
    ricercaRisultati.hidden = true;
    ricercaRisultati.replaceChildren();
    ricercaInput.setAttribute('aria-expanded', 'false');
  }

  async function apriRisultatoRicerca(indice) {
    const corrente = checklistEngine.domandaCorrente();
    if (!corrente) return;
    if (indice !== corrente.indice) {
      await vaiAllaDomanda(indice);
    }
    chiudiRicercaDomande({ azzera: true });
    const attuale = checklistEngine.domandaCorrente();
    if (attuale) {
      domandaEl.setAttribute('tabindex', '-1');
      domandaEl.focus({ preventScroll: true });
      domandaEl.scrollIntoView({ block: 'center', behavior: 'smooth' });
    }
  }

  function renderRicercaDomande() {
    const query = ricercaInput.value.trim();
    ricercaRisultati.replaceChildren();

    if (!query) {
      chiudiRicercaDomande();
      return;
    }

    const risultati = checklistEngine.cercaDomande(query, 10);
    ricercaRisultati.hidden = false;
    ricercaInput.setAttribute('aria-expanded', 'true');

    if (!risultati.length) {
      const vuoto = document.createElement('p');
      vuoto.className = 'compilazione-ricerca-vuoto';
      vuoto.textContent = 'Nessuna domanda trovata.';
      ricercaRisultati.appendChild(vuoto);
      return;
    }

    risultati.forEach((risultato) => {
      const bottone = document.createElement('button');
      bottone.type = 'button';
      bottone.className = 'compilazione-ricerca-risultato';
      bottone.setAttribute('role', 'option');
      bottone.dataset.indice = String(risultato.indice);

      const meta = document.createElement('span');
      meta.className = 'compilazione-ricerca-risultato-meta';
      meta.textContent = `Domanda ${risultato.numero} · ${risultato.sezione}`;

      const testo = document.createElement('strong');
      testo.textContent = testoDomandaSenzaCodice(risultato.testo);

      bottone.appendChild(meta);
      bottone.appendChild(testo);
      bottone.addEventListener('click', () => apriRisultatoRicerca(risultato.indice));
      ricercaRisultati.appendChild(bottone);
    });
  }

  function onKeyDownRicerca(evento) {
    if (evento.key === 'Escape') {
      chiudiRicercaDomande({ azzera: true });
      return;
    }
    if (evento.key === 'Enter') {
      const primo = ricercaRisultati.querySelector('.compilazione-ricerca-risultato');
      if (primo) {
        evento.preventDefault();
        apriRisultatoRicerca(Number(primo.dataset.indice));
      }
      return;
    }
    if (evento.key === 'ArrowDown') {
      const primo = ricercaRisultati.querySelector('.compilazione-ricerca-risultato');
      if (primo) {
        evento.preventDefault();
        primo.focus();
      }
    }
  }

  /** Ridisegna la schermata in base alla domanda corrente del motore checklist. */
  function renderDomandaCorrente() {
    const corrente = checklistEngine.domandaCorrente();
    if (!corrente) {
      return;
    }

    const sopralluogoId = checklistEngine.sopralluogoCorrente()?.id || null;
    if (sopralluogoRicercaId !== sopralluogoId) {
      sopralluogoRicercaId = sopralluogoId;
      chiudiRicercaDomande({ azzera: true });
    }

    resetControlli();

    const { sezione, domanda, indice, totale, risposta } = corrente;

    bannerImport.hidden = checklistEngine.sopralluogoCorrente().id !== sopralluogoImportatoDaPdf;

    progressFill.style.width = `${((indice + 1) / totale) * 100}%`;
    progressThumb.style.left = `${percentualeIndice(indice, totale)}%`;
    progressLabel.textContent = `Domanda ${indice + 1} di ${totale}`;
    progressBar.setAttribute('aria-valuemax', String(totale));
    progressBar.setAttribute('aria-valuenow', String(indice + 1));
    progressBar.setAttribute('aria-valuetext', `Domanda ${indice + 1} di ${totale}`);
    renderIndicatori(totale, indice);
    aggiornaTabGruppi(indice);
    sezioneEl.textContent = sezione;
    domandaEl.textContent = isStileRaccoltaDati() ? testoDomandaSenzaCodice(domanda.testo) : domanda.testo;

    btnNote.hidden = !domanda.note;
    btnFoto.hidden = !domanda.foto;

    const isUltima = indice === totale - 1;
    btnAvanti.textContent = isUltima ? 'Fine' : 'Avanti →';
    btnIndietro.disabled = indice === 0;

    const raccoltaDati = isStileRaccoltaDati();
    opzioniRispostaContainer.hidden = raccoltaDati;
    contenitoreRD.hidden = !raccoltaDati;

    if (raccoltaDati) {
      renderControlloRaccoltaDati(domanda, risposta);
    } else if (risposta) {
      const radio = opzioniRisposta.find((input) => input.value === risposta.risposta);
      if (radio) {
        radio.checked = true;
      }
    }

    if (risposta) {
      if (risposta.note) {
        notaTesto.value = risposta.note;
        notaEditor.hidden = false;
      }
      fotoDomandaCorrente = risposta.foto || [];
      aggiornaContatoreFoto();
    }
    renderVersioniPrecedenti(risposta);
  }

  function renderVersioniPrecedenti(risposta) {
    document.getElementById('risposta-versioni-precedenti')?.remove();
    const versioni = risposta?.versioni_precedenti || [];
    if (!versioni.length) return;
    const elenco = document.createElement('details');
    elenco.id = 'risposta-versioni-precedenti';
    const titolo = document.createElement('summary');
    titolo.textContent = `Versioni precedenti dalla sincronizzazione (${versioni.length})`;
    elenco.appendChild(titolo);
    versioni.forEach(versione => {
      const voce = document.createElement('div');
      const testo = document.createElement('p');
      testo.textContent = `${versione.aggiornato_il || ''} · ${typeof versione.risposta === 'object' ? JSON.stringify(versione.risposta) : versione.risposta || 'Senza risposta'} · ${versione.note || 'Nessuna nota'} · ${(versione.foto || []).length} foto`;
      voce.appendChild(testo);
      const ripristina = document.createElement('button');
      ripristina.type = 'button'; ripristina.className = 'btn-secondario';
      ripristina.textContent = 'Ripristina questa versione';
      ripristina.addEventListener('click', async () => {
        const destinazione = checklistEngine.domandaCorrente();
        const sopralluogoId = checklistEngine.sopralluogoCorrente().id;
        if (!await salvaPrimaDiNavigare()) return;
        const corrente = checklistEngine.domandaCorrente();
        if (corrente.domanda.id !== destinazione.domanda.id || checklistEngine.sopralluogoCorrente().id !== sopralluogoId) return;
        await db.salvaRisposta(sopralluogoId, {
          ...versione, domanda_id: corrente.domanda.id,
          versioni_precedenti: [...versioni.filter(v => v !== versione), {
            domanda_id: corrente.domanda.id, sezione: corrente.sezione,
            risposta: corrente.risposta?.risposta ?? null, note: corrente.risposta?.note ?? null,
            foto: corrente.risposta?.foto || [], aggiornato_il: corrente.risposta?.aggiornato_il || null
          }]
        });
        await checklistEngine.ricaricaSopralluogoCorrente(); renderDomandaCorrente();
      });
      voce.appendChild(ripristina); elenco.appendChild(voce);
    });
    notaEditor.parentElement.appendChild(elenco);
  }

  async function onCambioRisposta(event) {
    await salvaRispostaCorrente(event.target.value);
  }

  function onToggleNote() {
    notaEditor.hidden = !notaEditor.hidden;
    if (!notaEditor.hidden) {
      notaTesto.focus();
    }
  }

  /**
   * Foto collegata alla domanda corrente. Per checklist "raccolta-dati" (risposte facoltative)
   * si può allegare una foto anche senza aver ancora inserito un valore; per le altre serve
   * prima selezionare una risposta (§7.3), uguale per C/PC/NC/N.P.
   */
  async function onFoto() {
    const corrente = checklistEngine.domandaCorrente();
    const raccoltaDati = isStileRaccoltaDati();

    if (!corrente.risposta && !raccoltaDati) {
      mostraErrore('Seleziona una risposta prima di aggiungere una foto.');
      return;
    }
    btnFoto.disabled = true;
    btnFoto.textContent = '📷 Elaborazione…';
    try {
      const sopralluogoId = checklistEngine.sopralluogoCorrente().id;
      const fotoId = await camera.scattaFoto({ sopralluogo_id: sopralluogoId, domanda_id: corrente.domanda.id });
      if (!fotoId) return;
      if (checklistEngine.sopralluogoCorrente()?.id === sopralluogoId &&
          String(checklistEngine.domandaCorrente()?.domanda.id) === String(corrente.domanda.id)) {
        fotoDomandaCorrente = [...new Set([...fotoDomandaCorrente, fotoId])];
      }
      // Upload may finish after navigation. Attach to the original owner, using
      // its latest saved answer/note. Share the autosave queue so a slow note
      // captured before the photo cannot subsequently remove its association.
      salvataggiPendenti += 1;
      const salvataggioFoto = ultimoSalvataggio.then(async () => {
        try {
          const record = await db.leggiSopralluogo(sopralluogoId);
          const precedente = record?.risposte.find(r => String(r.domanda_id) === String(corrente.domanda.id));
          await db.salvaRisposta(sopralluogoId, {
            domanda_id: corrente.domanda.id, sezione: corrente.sezione,
            risposta: precedente?.risposta ?? corrente.risposta?.risposta ?? null,
            note: precedente?.note ?? null,
            foto: [...new Set([...(precedente?.foto || []), fotoId])]
          });
        } finally {
          salvataggiPendenti -= 1;
        }
      });
      ultimoSalvataggio = salvataggioFoto.then(() => true, () => false);
      await salvataggioFoto;
      if (checklistEngine.sopralluogoCorrente()?.id === sopralluogoId) {
        await checklistEngine.ricaricaSopralluogoCorrente();
        if (String(checklistEngine.domandaCorrente()?.domanda.id) === String(corrente.domanda.id)) {
          fotoDomandaCorrente = checklistEngine.domandaCorrente().risposta.foto || [];
          aggiornaContatoreFoto();
        }
      }
    } catch (errore) {
      mostraErrore(errore.message);
    } finally {
      btnFoto.disabled = false;
      aggiornaContatoreFoto();
    }
  }

  async function onNotaModificata() {
    const corrente = checklistEngine.domandaCorrente();
    if (corrente) {
      const selezionata = opzioniRisposta.find(input => input.checked);
      const valoreCorrente = !isStileRaccoltaDati() && selezionata
        ? selezionata.value : (isStileRaccoltaDati() ? valoreRaccoltaDatiCorrente(corrente.domanda) : (corrente.risposta ? corrente.risposta.risposta : null));
      await salvaRispostaCorrente(valoreCorrente);
    }
  }

  function valoreRaccoltaDatiCorrente(domanda) {
    if (domanda.tipo === 'testo') return contenitoreRD.querySelector('textarea').value.trim();
    if (domanda.tipo === 'numero') return contenitoreRD.querySelector('input').value;
    if (domanda.tipo === 'si-no' || domanda.tipo === 'scelta-singola') return contenitoreRD.querySelector('input:checked')?.value ?? null;
    if (domanda.tipo === 'gruppo-testo') {
      const controlli = contenitoreRD.querySelectorAll('input, textarea');
      return Object.fromEntries(domanda.campi.map((campo, i) => [campo.label, controlli[i].value.trim()]));
    }
    if (domanda.tipo === 'checkbox-multi') {
      return Array.from(contenitoreRD.querySelectorAll('.checkbox-multi-voce')).reduce((selezioni, wrapper, i) => {
        if (!wrapper.querySelector('input[type="checkbox"]').checked) return selezioni;
        const sottoCampoValore = wrapper.querySelector('.input-sotto-campo')?.value.trim();
        selezioni.push({ label: domanda.opzioni[i].label, ...(sottoCampoValore ? { sottoCampoValore } : {}) });
        return selezioni;
      }, []);
    }
    return null;
  }


  /**
   * Guardia di rientranza condivisa con vaiAllaDomanda: senza, un doppio tap/click rapido su
   * "Avanti"/"Indietro" avvia una SECONDA chiamata mentre la prima è ancora in attesa del
   * salvataggio asincrono (salvaPrimaDiNavigare). checklistEngine.avanti()/indietro() leggono
   * l'indice corrente del motore SOLO al termine dell'attesa: se entrambe le chiamate erano
   * partite con lo stesso indice "di partenza", la seconda avanza/retrocede ANCORA una volta
   * rispetto al punto in cui la prima è già arrivata, saltando una domanda senza mai mostrarla
   * (bug riprodotto concretamente con un test dedicato sul motore checklist.js). Chi digita una
   * nota subito dopo, pensando di essere sulla domanda saltata, la scrive in realtà su quella
   * successiva.
   */
  async function onIndietro() {
    if (navigazioneInCorso) return;
    navigazioneInCorso = true;
    try {
      if (await salvaPrimaDiNavigare() && checklistEngine.indietro()) {
        renderDomandaCorrente();
      }
    } finally {
      navigazioneInCorso = false;
    }
  }

  /** Rispondere è facoltativo: si può avanzare (e terminare) anche senza aver risposto alla domanda corrente. */
  async function onAvanti() {
    if (navigazioneInCorso) return;
    navigazioneInCorso = true;
    try {
      const corrente = checklistEngine.domandaCorrente();
      const isUltima = corrente.indice === corrente.totale - 1;

      if (!await salvaPrimaDiNavigare()) return;

      if (isUltima) {
        // Raccolta dati DVR: nessuna schermata "Altri aspetti", si passa al riepilogo.
        if (checklistIsDvr(checklistEngine.sopralluogoCorrente()?.checklist_id)) {
          router.navigate('riepilogo');
          riepilogoScreen.render();
          return;
        }
        router.navigate('altri-aspetti');
        altriAspettiScreen.prepara();
        return;
      }

      checklistEngine.avanti();
      renderDomandaCorrente();
    } finally {
      navigazioneInCorso = false;
    }
  }

  function indiceDaEvento(evento) {
    const rect = progressBar.getBoundingClientRect();
    const totale = checklistEngine.domandaCorrente().totale;
    return questionNavigator.indiceDaPosizione(evento.clientX, rect.left, rect.width, totale);
  }

  async function vaiAllaDomanda(indice) {
    const corrente = checklistEngine.domandaCorrente();
    if (navigazioneInCorso || !corrente || indice === corrente.indice) {
      ripristinaBarraCorrente();
      return;
    }
    navigazioneInCorso = true;
    progressBar.setAttribute('aria-busy', 'true');
    try {
      if (await salvaPrimaDiNavigare() && checklistEngine.vaiA(indice)) renderDomandaCorrente();
      else ripristinaBarraCorrente();
    } finally {
      navigazioneInCorso = false;
      progressBar.removeAttribute('aria-busy');
    }
  }

  function terminaGestoBarra(evento, conferma) {
    if (!gestoBarra || evento.pointerId !== gestoBarra.pointerId) return;
    const gesto = gestoBarra;
    gestoBarra = null;
    progressBar.classList.remove('is-dragging');
    if (progressBar.hasPointerCapture(evento.pointerId)) progressBar.releasePointerCapture(evento.pointerId);
    if (conferma && !gesto.annullato) vaiAllaDomanda(gesto.indice);
    else ripristinaBarraCorrente();
  }

  function onPointerDownBarra(evento) {
    if (navigazioneInCorso || evento.button > 0) return;
    const corrente = checklistEngine.domandaCorrente();
    if (!corrente) return;
    gestoBarra = {
      pointerId: evento.pointerId,
      xIniziale: evento.clientX,
      yIniziale: evento.clientY,
      indice: indiceDaEvento(evento),
      annullato: false
    };
    progressBar.setPointerCapture(evento.pointerId);
    progressBar.classList.add('is-dragging');
    aggiornaAnteprimaBarra(gestoBarra.indice, corrente.totale);
  }

  function onPointerMoveBarra(evento) {
    if (!gestoBarra || evento.pointerId !== gestoBarra.pointerId) return;
    const tipo = questionNavigator.classificaMovimento(
      evento.clientX - gestoBarra.xIniziale,
      evento.clientY - gestoBarra.yIniziale
    );
    if (tipo === 'verticale') {
      gestoBarra.annullato = true;
      return;
    }
    if (gestoBarra.annullato) return;
    if (tipo === 'orizzontale') evento.preventDefault();
    gestoBarra.indice = indiceDaEvento(evento);
    aggiornaAnteprimaBarra(gestoBarra.indice, checklistEngine.domandaCorrente().totale);
  }

  function onKeyDownBarra(evento) {
    const corrente = checklistEngine.domandaCorrente();
    if (!corrente) return;
    let destinazione = corrente.indice;
    if (evento.key === 'ArrowLeft') destinazione -= 1;
    else if (evento.key === 'ArrowRight') destinazione += 1;
    else if (evento.key === 'Home') destinazione = 0;
    else if (evento.key === 'End') destinazione = corrente.totale - 1;
    else return;
    evento.preventDefault();
    vaiAllaDomanda(Math.max(0, Math.min(corrente.totale - 1, destinazione)));
  }

  function onModificaAnagrafica() {
    anagraficaDialog.apri(checklistEngine.sopralluogoCorrente().id);
  }

  /**
   * Se un altro dispositivo aggiorna delle risposte via sync mentre siamo già in Compilazione,
   * rinfresca solo i pallini/contatore di completamento (js/sync.js li unisce già a livello di
   * singola domanda, mai perdendo risposte): non tocca i controlli della domanda a schermo, per
   * non rischiare di cancellare un campo che l'utente sta scrivendo in quel momento.
   */
  async function alRicevimentoDatiSync() {
    if (screen.hidden || salvataggiPendenti > 0 || navigazioneInCorso) {
      return;
    }
    await checklistEngine.ricaricaSopralluogoCorrente();
    if (salvataggiPendenti > 0 || navigazioneInCorso) return;
    const corrente = checklistEngine.domandaCorrente();
    if (corrente) {
      renderIndicatori(corrente.totale, corrente.indice);
      if (!screen.contains(document.activeElement) || !document.activeElement.matches('input, textarea, select')) {
        renderDomandaCorrente();
      }
      // Le foto possono essere arrivate da un altro dispositivo insieme a foto_url: aggiorniamo
      // solo l'elenco foto della domanda corrente, senza toccare radio/note eventualmente in
      // modifica. Vale per tutte le checklist perché passa dal motore comune.
      fotoDomandaCorrente = corrente.risposta ? (corrente.risposta.foto || []) : [];
      aggiornaContatoreFoto();
    }
  }

  function init() {
    applicaEtichetteRisposta();
    opzioniRisposta.forEach((input) => input.addEventListener('change', onCambioRisposta));
    btnNote.addEventListener('click', onToggleNote);
    btnFoto.addEventListener('click', onFoto);
    // Ridisegna l'indicatore di upload quando lo stato di una foto della domanda corrente
    // cambia in background (es. upload che si completa dopo il rendering iniziale).
    fotoSync.onCambioStato((fotoId) => {
      if (fotoDomandaCorrente.includes(fotoId)) {
        aggiornaContatoreFoto();
      }
    });
    notaTesto.addEventListener('change', onNotaModificata);
    notaTesto.addEventListener('input', onNotaModificata);
    btnIndietro.addEventListener('click', onIndietro);
    btnAvanti.addEventListener('click', onAvanti);
    btnModificaAnagrafica.addEventListener('click', onModificaAnagrafica);
    ricercaInput.addEventListener('input', renderRicercaDomande);
    ricercaInput.addEventListener('keydown', onKeyDownRicerca);
    ricercaRisultati.addEventListener('keydown', (evento) => {
      if (evento.key === 'Escape') {
        chiudiRicercaDomande({ azzera: true });
        ricercaInput.focus();
      }
    });
    tabGruppo1.addEventListener('click', () => vaiAllaDomanda(0));
    tabGruppo2.addEventListener('click', () => {
      const confine = calcolaConfineGruppi();
      if (confine !== null) vaiAllaDomanda(confine);
    });
    progressBar.addEventListener('pointerdown', onPointerDownBarra);
    progressBar.addEventListener('pointermove', onPointerMoveBarra);
    progressBar.addEventListener('pointerup', (evento) => terminaGestoBarra(evento, true));
    progressBar.addEventListener('pointercancel', (evento) => terminaGestoBarra(evento, false));
    progressBar.addEventListener('keydown', onKeyDownBarra);
    sync.onDatiAggiornati(alRicevimentoDatiSync);
  }

  return { init, renderDomandaCorrente, attendiSalvataggi: () => ultimoSalvataggio };
})();

/**
 * Schermata "Altri aspetti da evidenziare": una nota libera opzionale, raggiunta dopo l'ultima
 * domanda della checklist e prima del Riepilogo, salvata nel sopralluogo.
 */
const altriAspettiScreen = (() => {
  const textarea = document.getElementById('altri-aspetti-testo');
  const btnAvanti = document.getElementById('btn-altri-aspetti-avanti');
  const btnFoto = document.getElementById('btn-altri-aspetti-foto');
  const fotoLista = document.getElementById('altri-aspetti-foto-lista');
  const erroreEl = document.getElementById('altri-aspetti-errore');

  // Foto collegate a questo campo speciale (non a una domanda): sopralluogo.altri_aspetti_foto,
  // stesso meccanismo di camera.js/db.salvaFoto già usato per le domande, con domanda_id null.
  let fotoAltriAspetti = [];
  // Didascalia personalizzata per foto (fotoId -> testo, facoltativa): sopralluogo.altri_aspetti_foto_didascalie,
  // usata da pdf.js al posto della didascalia generica "Foto N — Altri aspetti da evidenziare"
  // quando l'utente ne ha scritta una. Solo per queste foto: quelle delle domande della checklist
  // restano con la didascalia automatica standard.
  let didascalieAltriAspetti = {};

  function mostraErrore(messaggio) {
    erroreEl.textContent = messaggio;
    erroreEl.hidden = false;
  }

  /** Sostituisce sul posto solo il badge di stato upload di una foto, senza ridisegnare l'elenco:
   *  una foto ancora in fase di digitazione della didascalia perderebbe altrimenti il testo non
   *  ancora salvato se un'altra foto della lista cambia stato in background nel frattempo. */
  function aggiornaBadgeUpload(fotoId) {
    const voce = fotoLista.querySelector(`[data-foto-id="${fotoId}"]`);
    if (!voce) return;
    const vecchioBadge = voce.querySelector('.foto-stato-upload');
    if (vecchioBadge) vecchioBadge.replaceWith(creaIndicatoreUpload(fotoId, checklistEngine.sopralluogoCorrente()));
  }

  /**
   * Un riquadro per foto, subito visibile dopo lo scatto (nessun menu da aprire): numero foto +
   * stato upload + pulsante Elimina in testata, e sotto un campo di testo libero per la
   * didascalia personalizzata (autosalvataggio al blur, come le Note di Compilazione).
   */
  function creaVoceFoto(fotoId, indice) {
    const voce = document.createElement('div');
    voce.className = 'foto-gestione-voce foto-gestione-voce-con-didascalia';
    voce.dataset.fotoId = fotoId;

    const intestazione = document.createElement('div');
    intestazione.className = 'foto-gestione-voce-intestazione';
    const testo = document.createElement('span');
    testo.textContent = `Foto ${indice + 1}`;
    intestazione.appendChild(testo);
    intestazione.appendChild(creaIndicatoreUpload(fotoId, checklistEngine.sopralluogoCorrente()));

    const elimina = document.createElement('button');
    elimina.type = 'button';
    elimina.textContent = 'Elimina';
    elimina.addEventListener('click', async () => {
      const sopralluogo = checklistEngine.sopralluogoCorrente();
      fotoAltriAspetti = fotoAltriAspetti.filter((id) => id !== fotoId);
      delete didascalieAltriAspetti[fotoId];
      aggiornaContatoreFoto();
      await db.aggiornaSopralluogo(sopralluogo.id, {
        altri_aspetti_foto: fotoAltriAspetti,
        altri_aspetti_foto_didascalie: didascalieAltriAspetti
      });
      const fotoEliminata = await db.eliminaFoto(fotoId);
      fotoSync.eliminaFotoRemota(fotoEliminata);
    });
    intestazione.appendChild(elimina);
    voce.appendChild(intestazione);
    aggiungiMiniaturaFoto(voce, fotoId, checklistEngine.sopralluogoCorrente());

    const didascaliaInput = document.createElement('input');
    didascaliaInput.type = 'text';
    didascaliaInput.className = 'foto-didascalia-input';
    didascaliaInput.placeholder = 'Descrizione foto (facoltativo)';
    didascaliaInput.value = didascalieAltriAspetti[fotoId] || '';
    didascaliaInput.addEventListener('change', async () => {
      const sopralluogo = checklistEngine.sopralluogoCorrente();
      const valore = didascaliaInput.value.trim();
      if (valore) {
        didascalieAltriAspetti[fotoId] = valore;
      } else {
        delete didascalieAltriAspetti[fotoId];
      }
      await db.aggiornaSopralluogo(sopralluogo.id, { altri_aspetti_foto_didascalie: didascalieAltriAspetti });
    });
    voce.appendChild(didascaliaInput);

    return voce;
  }

  function aggiornaContatoreFoto() {
    btnFoto.textContent = fotoAltriAspetti.length ? `📷 Foto (${fotoAltriAspetti.length})` : '📷 Foto';
    fotoLista.hidden = fotoAltriAspetti.length === 0;
    fotoLista.innerHTML = '';
    fotoAltriAspetti.forEach((fotoId, indice) => fotoLista.appendChild(creaVoceFoto(fotoId, indice)));
  }

  /** Precompila il campo con quanto eventualmente già salvato (riapertura di un sopralluogo). */
  function prepara() {
    const sopralluogo = checklistEngine.sopralluogoCorrente();
    textarea.value = sopralluogo.altri_aspetti || '';
    fotoAltriAspetti = sopralluogo.altri_aspetti_foto || [];
    didascalieAltriAspetti = { ...(sopralluogo.altri_aspetti_foto_didascalie || {}) };
    erroreEl.hidden = true;
    aggiornaContatoreFoto();
  }

  async function onFoto() {
    btnFoto.disabled = true;
    btnFoto.textContent = '📷 Elaborazione…';
    try {
      const sopralluogo = checklistEngine.sopralluogoCorrente();
      const fotoId = await camera.scattaFoto({ sopralluogo_id: sopralluogo.id, domanda_id: null });
      if (!fotoId) return;
      fotoAltriAspetti = [...fotoAltriAspetti, fotoId];
      aggiornaContatoreFoto();
      await db.aggiornaSopralluogo(sopralluogo.id, { altri_aspetti_foto: fotoAltriAspetti });
    } catch (errore) {
      mostraErrore(errore.message);
    } finally {
      btnFoto.disabled = false;
      aggiornaContatoreFoto();
    }
  }

  async function onAvanti() {
    const sopralluogo = checklistEngine.sopralluogoCorrente();
    await db.aggiornaSopralluogo(sopralluogo.id, { altri_aspetti: textarea.value.trim() || null });
    router.navigate('riepilogo');
    riepilogoScreen.render();
  }

  function init() {
    textarea.addEventListener('change', async () => {
      const record = checklistEngine.sopralluogoCorrente();
      if (record) await db.aggiornaSopralluogo(record.id, { altri_aspetti: textarea.value.trim() || null });
    });
    sync.onDatiAggiornati(async () => {
      const schermata = document.querySelector('[data-screen="altri-aspetti"]');
      if (!schermata || schermata.hidden || schermata.contains(document.activeElement)) return;
      await checklistEngine.ricaricaSopralluogoCorrente();
      prepara();
    });
    btnAvanti.addEventListener('click', onAvanti);
    btnFoto.addEventListener('click', onFoto);
    fotoSync.onCambioStato((fotoId) => {
      if (fotoAltriAspetti.includes(fotoId)) {
        aggiornaBadgeUpload(fotoId);
      }
    });
  }

  return { init, prepara };
})();

/** true se una risposta di raccolta-dati è vuota (stringa vuota, array vuoto, gruppo con tutti i campi vuoti). */
function rispostaDvrVuota(valore) {
  if (valore === null || valore === undefined) return true;
  if (typeof valore === 'string') return valore.trim() === '';
  if (Array.isArray(valore)) return valore.length === 0;
  if (typeof valore === 'object') return Object.values(valore).every((v) => rispostaDvrVuota(v));
  return false;
}

/** Codice della domanda DVR ("A01", "E-42", "P-4.9.1"...): campo "codice" o prefisso del testo. */
function codiceDomandaDvr(domanda) {
  if (domanda && domanda.codice) return String(domanda.codice);
  const trovato = String((domanda && domanda.testo) || '').match(/^\[([^\]]+)\]/);
  return trovato ? trovato[1] : String(domanda && domanda.id);
}

/**
 * Stato di compilazione di una raccolta DVR: per sezione (risposte/totale) e domande principali
 * ancora vuote. Le schede ripetute "Mansione N" contano come una sola voce: basta che almeno una
 * sia compilata. Ogni domanda ha l'indice progressivo usato da checklistEngine.vaiA().
 */
function statoRaccoltaDvr(checklist, sopralluogo) {
  const risposte = risposteComeArray(sopralluogo && sopralluogo.risposte);
  const perId = new Map(risposte.map((r) => [String(r.domanda_id), r]));
  const sezioni = [];
  const mancanti = [];
  let indice = 0;
  let mansioniCompilate = 0;
  let primaMansione = null;
  (checklist.sezioni || []).forEach((sezione) => {
    let compilate = 0;
    (sezione.domande || []).forEach((domanda) => {
      const r = perId.get(String(domanda.id));
      const vuota = !r || rispostaDvrVuota(r.risposta);
      const codice = codiceDomandaDvr(domanda);
      if (!vuota) compilate += 1;
      if (/^M\d+$/.test(codice)) {
        if (!vuota) mansioniCompilate += 1;
        if (primaMansione === null) primaMansione = { indice, sezione: sezione.titolo, testo: 'Nessuna mansione compilata' };
      } else if (vuota && !/^(MM|CH)\d/.test(codice)) {
        mancanti.push({ indice, sezione: sezione.titolo, testo: testoDomandaSenzaCodice(domanda.testo) });
      }
      indice += 1;
    });
    sezioni.push({ titolo: sezione.titolo, compilate, totale: (sezione.domande || []).length });
  });
  if (primaMansione && mansioniCompilate === 0) mancanti.unshift(primaMansione);
  return { sezioni, mancanti };
}

/** Nome file sicuro per lo ZIP di esportazione DVR. */
function nomeFileDvr(sopralluogo) {
  const pulisci = (t) => String(t || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .replace(/[^A-Za-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 40);
  const parti = ['DVR_dati', pulisci(sopralluogo.punto_vendita) || 'cliente', (sopralluogo.data_sopralluogo || '').slice(0, 10)];
  return parti.filter(Boolean).join('_') + '.zip';
}

/**
 * "Esporta per DVR": un unico ZIP con risposte.json (dati per la redazione del DVR, una voce per
 * domanda con codice, risposta strutturata, note e nomi delle foto) e la cartella foto/ con le
 * immagini rinominate <codice>_<n>.<ext>. Le foto mancanti in locale vengono cercate anche su
 * Supabase (fotoSync.risolviFoto); quelle non recuperabili sono elencate in foto_mancanti.
 */
async function esportaRaccoltaDvr(sopralluogoId) {
  await preparaDatiPdfCrossDevice();
  const sopralluogo = await db.leggiSopralluogo(sopralluogoId);
  if (!sopralluogo) throw new Error('Raccolta dati non trovata.');
  const checklist = await checklistEngine.carica(sopralluogo.checklist_id, sopralluogo.checklist_version || null);
  const perId = new Map(risposteComeArray(sopralluogo.risposte).map((r) => [String(r.domanda_id), r]));
  const zip = new JSZip();
  const fotoMancanti = [];
  const risposte = [];

  for (const sezione of checklist.sezioni || []) {
    for (const domanda of sezione.domande || []) {
      const r = perId.get(String(domanda.id));
      const codice = codiceDomandaDvr(domanda);
      const nomiFoto = [];
      const fotoIds = (r && Array.isArray(r.foto)) ? r.foto : [];
      for (let i = 0; i < fotoIds.length; i += 1) {
        let record = null;
        try {
          record = (typeof fotoSync !== 'undefined' && fotoSync.risolviFoto)
            ? await fotoSync.risolviFoto(fotoIds[i], sopralluogo)
            : await db.leggiFoto(fotoIds[i]);
        } catch (errore) {
          console.warn('Esporta DVR: foto non recuperabile', fotoIds[i], errore);
        }
        if (!record || !record.blob) {
          fotoMancanti.push(`${codice} (${fotoIds[i]})`);
          continue;
        }
        const tipo = String(record.blob.type || '');
        const ext = tipo.includes('png') ? 'png' : tipo.includes('webp') ? 'webp' : 'jpg';
        const nome = `${codice.replace(/[^A-Za-z0-9.-]+/g, '_')}_${i + 1}.${ext}`;
        zip.file(`foto/${nome}`, record.blob);
        nomiFoto.push(nome);
      }
      risposte.push({
        domanda_id: domanda.id,
        codice,
        sezione: sezione.titolo,
        tipo: domanda.tipo,
        testo: testoDomandaSenzaCodice(domanda.testo),
        risposta: r ? (r.risposta ?? null) : null,
        note: (r && r.note) || '',
        foto: nomiFoto
      });
    }
  }

  const dati = {
    formato: 'safetychecklist-dvr/1',
    checklist_id: sopralluogo.checklist_id,
    checklist_version: sopralluogo.checklist_version || checklist.versione || null,
    modello_dvr: checklist.modello_dvr || null,
    categoria: 'dvr',
    cliente: sopralluogo.punto_vendita || '',
    sede: sopralluogo.indirizzo_punto_vendita || '',
    tecnico: [sopralluogo.tecnico, sopralluogo.tecnico_2].filter(Boolean).join(', '),
    data: sopralluogo.data_sopralluogo || '',
    esportato_il: new Date().toISOString(),
    foto_mancanti: fotoMancanti,
    risposte
  };
  zip.file('risposte.json', JSON.stringify(dati, null, 2));
  const blob = await zip.generateAsync({ type: 'blob' });
  await pdf.salvaOCondividi(blob, nomeFileDvr(sopralluogo));
  return { fotoMancanti: fotoMancanti.length };
}

/**
 * Schermata di Riepilogo (PROJECT.md §7.5): conteggi per stato ed elenco delle Non Conformità,
 * seguiti direttamente dalla generazione del PDF (nessuna firma nel flusso), salvataggio/
 * condivisione e passaggio del sopralluogo a "completato".
 */
const riepilogoScreen = (() => {
  const listaConteggi = document.getElementById('riepilogo-conteggi');
  const listaNC = document.getElementById('riepilogo-nc-lista');
  const ncContainer = document.getElementById('riepilogo-nc-container');
  const pdfEsito = document.getElementById('pdf-esito');
  const btnGeneraPdf = document.getElementById('btn-genera-pdf');
  const btnSalvaCondividi = document.getElementById('btn-salva-condividi');
  const btnModificaAnagrafica = document.getElementById('btn-modifica-anagrafica-riepilogo');
  const bannerAnagrafica = document.getElementById('riepilogo-banner-anagrafica');
  const erroreEl = document.getElementById('riepilogo-errore');
  const titoloRiepilogo = document.getElementById('titolo-riepilogo');
  const bloccoDvr = document.getElementById('riepilogo-dvr');
  const listaSezioniDvr = document.getElementById('riepilogo-dvr-sezioni');
  const listaMancantiDvr = document.getElementById('riepilogo-dvr-mancanti');
  const completoDvr = document.getElementById('riepilogo-dvr-completo');
  const btnEsportaDvr = document.getElementById('btn-esporta-dvr');

  const ETICHETTE = { C: '✔ Conformi', PC: '⚠ Parz. conformi', NC: '✘ Non conformi', NA: '– Non applicabili' };

  let pdfBlob = null;
  let pdfFilename = null;

  function mostraErrore(messaggio) {
    erroreEl.textContent = messaggio;
    erroreEl.hidden = false;
  }

  function nascondiErrore() {
    erroreEl.hidden = true;
  }

  /**
   * Mostra il banner "rigenera il PDF" se un PDF è già stato salvato per questo sopralluogo ma
   * i dati anagrafici sono stati modificati dopo, confrontando aggiornato_il del sopralluogo con
   * generato_il del PDF salvato — letti freschi dal DB (non dalla copia in memoria di
   * checklistEngine, che "Modifica dati sopralluogo" aggiorna solo su IndexedDB, non nella
   * cache del motore): corretto anche se la modifica arriva da un'altra sessione/dispositivo
   * via sync. Nessun PDF ancora generato = nulla da segnalare.
   */
  async function aggiornaBannerAnagrafica(sopralluogoId) {
    const [sopralluogo, pdfReport] = await Promise.all([
      db.leggiSopralluogo(sopralluogoId),
      db.leggiPdfReport(sopralluogoId)
    ]);
    const modificatoDopoGenerazione = Boolean(
      pdfReport && sopralluogo && sopralluogo.aggiornato_il > pdfReport.generato_il
    );
    bannerAnagrafica.hidden = !modificatoDopoGenerazione;
  }

  /** Riepilogo della raccolta dati DVR: compilazione per sezione e domande principali ancora vuote. */
  function renderDvr(checklist, sopralluogo) {
    const { sezioni, mancanti } = statoRaccoltaDvr(checklist, sopralluogo);
    listaSezioniDvr.innerHTML = '';
    sezioni.forEach(({ titolo, compilate, totale }) => {
      const el = document.createElement('li');
      const nome = document.createElement('span');
      nome.textContent = titolo;
      const valore = document.createElement('span');
      valore.textContent = `${compilate}/${totale}`;
      el.append(nome, valore);
      listaSezioniDvr.appendChild(el);
    });
    listaMancantiDvr.innerHTML = '';
    completoDvr.hidden = mancanti.length > 0;
    mancanti.forEach((voce) => {
      const el = document.createElement('li');
      const bottone = document.createElement('button');
      bottone.type = 'button';
      bottone.className = 'riepilogo-dvr-vai';
      const sez = document.createElement('small');
      sez.textContent = voce.sezione;
      const testo = document.createElement('span');
      testo.textContent = voce.testo;
      bottone.append(sez, testo);
      bottone.addEventListener('click', () => {
        if (checklistEngine.vaiA(voce.indice)) {
          router.navigate('compilazione');
          compilazioneScreen.renderDomandaCorrente();
        }
      });
      el.appendChild(bottone);
      listaMancantiDvr.appendChild(el);
    });
  }

  /** Ricalcola e mostra i conteggi e l'elenco NC del sopralluogo in compilazione. */
  function render() {
    const checklist = checklistEngine.getChecklist();
    const sopralluogo = checklistEngine.sopralluogoCorrente();
    const dvr = checklistIsDvr(sopralluogo && sopralluogo.checklist_id);
    titoloRiepilogo.textContent = dvr ? 'Riepilogo raccolta dati DVR' : 'Riepilogo sopralluogo';
    bloccoDvr.hidden = !dvr;
    btnEsportaDvr.hidden = !dvr;
    listaConteggi.hidden = dvr;
    if (dvr) {
      ncContainer.hidden = true;
      aggiornaBannerAnagrafica(sopralluogo.id);
      renderDvr(checklist, sopralluogo);
      pdfEsito.hidden = true;
      pdfBlob = null;
      btnGeneraPdf.disabled = false;
      btnGeneraPdf.textContent = 'Genera PDF';
      nascondiErrore();
      return;
    }
    const { totale, conteggi, nonRisposte, nonConformita } = checklistEngine.calcolaRiepilogo(checklist, sopralluogo);
    aggiornaBannerAnagrafica(sopralluogo.id);

    listaConteggi.innerHTML = '';
    const totaleEl = document.createElement('li');
    totaleEl.innerHTML = `<span>Totale domande</span><span>${totale}</span>`;
    listaConteggi.appendChild(totaleEl);

    Object.keys(ETICHETTE).forEach((chiave) => {
      const el = document.createElement('li');
      el.innerHTML = `<span>${ETICHETTE[chiave]}</span><span>${conteggi[chiave]}</span>`;
      listaConteggi.appendChild(el);
    });

    const nonRisposteEl = document.createElement('li');
    nonRisposteEl.innerHTML = `<span>Domande non risposte</span><span>${nonRisposte}</span>`;
    listaConteggi.appendChild(nonRisposteEl);

    listaNC.innerHTML = '';
    ncContainer.hidden = nonConformita.length === 0;
    nonConformita.forEach((nc) => {
      const el = document.createElement('li');
      const titolo = document.createElement('strong');
      titolo.textContent = nc.sezione;
      el.appendChild(titolo);
      el.appendChild(document.createTextNode(` — ${nc.testo}`));
      el.appendChild(document.createElement('br'));
      el.appendChild(document.createTextNode(nc.note || ''));
      listaNC.appendChild(el);
    });

    pdfEsito.hidden = true;
    pdfBlob = null;
    btnGeneraPdf.disabled = false;
    btnGeneraPdf.textContent = 'Genera PDF';
    nascondiErrore();
  }

  async function onGeneraPdf() {
    btnGeneraPdf.disabled = true;
    btnGeneraPdf.textContent = 'Generazione in corso…';
    nascondiErrore();

    try {
      const checklist = checklistEngine.getChecklist();
      const sopralluogoId = checklistEngine.sopralluogoCorrente().id;

      // Prima di chiudere/generare il report assicura, quando online, che le foto locali siano
      // caricate su Supabase e che i relativi riferimenti siano arrivati su Firestore. In questo
      // modo il PDF aperto successivamente da un telefono può ricostruire gli stessi allegati.
      await preparaDatiPdfCrossDevice();
      const recupero = await recuperaFotoConRetry(await db.leggiSopralluogo(sopralluogoId));
      const sopralluogo = recupero.sopralluogo;
      const fotoMancanti = recupero.mancanti;

      pdfBlob = await pdf.generaReport(checklist, sopralluogo);
      pdfFilename = pdf.nomeFile(sopralluogo);

      await db.aggiornaSopralluogo(sopralluogoId, {
        stato: 'completato',
        stato_chiusura: 'chiuso',
        chiuso_il: new Date().toISOString()
      });
      const sopralluogoAggiornato = await db.leggiSopralluogo(sopralluogoId);
      await db.salvaPdfReport({
        sopralluogo_id: sopralluogoId,
        blob: pdfBlob,
        filename: pdfFilename,
        firma_foto: firmaFotoSopralluogo(sopralluogoAggiornato || sopralluogo),
        foto_incomplete: fotoMancanti > 0,
        versione_layout: pdf.versioneLayout
      });

      pdfEsito.hidden = false;
      bannerAnagrafica.hidden = true;
      if (fotoMancanti > 0) mostraAvvisoNonBloccante(testoFotoInSincronizzazione('generato', fotoMancanti));
    } catch (errore) {
      mostraErrore(pdf.descriviErrore('generare', errore));
    } finally {
      btnGeneraPdf.disabled = false;
      btnGeneraPdf.textContent = 'Genera PDF';
    }
  }

  async function onSalvaCondividi() {
    if (!pdfBlob) {
      return;
    }
    try {
      await pdf.salvaOCondividi(pdfBlob, pdfFilename);
      nascondiErrore();
    } catch (errore) {
      if (errore.name !== 'AbortError') {
        mostraErrore(pdf.descriviErrore('salvare o condividere', errore));
      }
    }
  }

  function onModificaAnagrafica() {
    anagraficaDialog.apri(checklistEngine.sopralluogoCorrente().id, { onSalvato: render });
  }

  async function onEsportaDvr() {
    const testo = btnEsportaDvr.textContent;
    btnEsportaDvr.disabled = true;
    btnEsportaDvr.textContent = 'Preparazione…';
    nascondiErrore();
    try {
      const esito = await esportaRaccoltaDvr(checklistEngine.sopralluogoCorrente().id);
      if (esito.fotoMancanti > 0) {
        mostraAvvisoNonBloccante(`Esportazione completata: ${esito.fotoMancanti} foto non disponibili su questo dispositivo sono elencate in risposte.json.`);
      }
    } catch (errore) {
      if (errore.name !== 'AbortError') mostraErrore(`Impossibile esportare i dati: ${errore.message}`);
    } finally {
      btnEsportaDvr.disabled = false;
      btnEsportaDvr.textContent = testo;
    }
  }

  function init() {
    btnEsportaDvr.addEventListener('click', onEsportaDvr);
    btnGeneraPdf.addEventListener('click', onGeneraPdf);
    btnSalvaCondividi.addEventListener('click', onSalvaCondividi);
    btnModificaAnagrafica.addEventListener('click', onModificaAnagrafica);
  }

  return { init, render };
})();

/**
 * Schermata Storico: elenco sopralluoghi salvati, ordinati per data decrescente, con
 * possibilità di aprire o scaricare il report PDF (PROJECT.md §7.8). Usa il PDF già salvato al
 * completamento del sopralluogo quando c'è; altrimenti lo rigenera al volo dagli stessi dati
 * (stessa funzione pdf.generaReport usata a fine Compilazione) — serve sia per i sopralluoghi
 * completati prima dell'introduzione del salvataggio del PDF, sia per quelli sincronizzati da
 * un altro dispositivo (il PDF salvato, come le foto, non viaggia mai su Firestore: solo i dati
 * testuali). Le foto non disponibili in locale vengono semplicemente omesse dal PDF rigenerato
 * (vedi disegnaPaginaAllegati in pdf.js), con un avviso esplicito all'utente se ne manca almeno una.
 *
 * Filtro cliente/testo applicato in memoria sull'elenco già caricato (nessuna nuova query
 * IndexedDB per digitazione); selezione multipla con export ZIP.
 */
const storicoScreen = (() => {
  const lista = document.getElementById('storico-lista');
  const vuoto = document.getElementById('storico-vuoto');
  const nessunRisultato = document.getElementById('storico-nessun-risultato');
  const filtroClienteContainer = document.getElementById('storico-filtro-cliente');
  const filtroChecklistContainer = document.getElementById('storico-filtro-checklist');
  const filtroStatoChiusuraContainer = document.getElementById('storico-filtro-stato-chiusura');
  const filtroTecnicoContainer = document.getElementById('storico-filtro-tecnico');
  const inputDataDa = document.getElementById('storico-data-da');
  const inputDataA = document.getElementById('storico-data-a');
  const inputRicerca = document.getElementById('storico-ricerca');
  const filtroOrdinamento = document.getElementById('storico-ordinamento');
  const bottoneResetFiltri = document.getElementById('storico-reset-filtri');
  const risultatiContatore = document.getElementById('storico-risultati-contatore');
  const checkboxSelezionaTutti = document.getElementById('storico-seleziona-tutti');
  const bottoneScaricaSelezionati = document.getElementById('storico-scarica-selezionati');
  const bottoneVaiCestino = document.getElementById('storico-vai-cestino');
  const schedeCategoria = [document.getElementById('storico-tab-audit'), document.getElementById('storico-tab-dvr')];

  const DEBOUNCE_RICERCA_MS = 250;

  const VALORE_CLIENTE_ALTRO = '__altro__';

  let sopralluoghiCache = [];
  let categoriaAttiva = 'audit';
  let clienteAttivo = '';
  let checklistAttiva = '';
  let statoChiusuraAttivo = '';
  let tecnicoAttivo = '';
  let dataDaAttiva = '';
  let dataAAttiva = '';
  let ordinamentoAttivo = 'data-desc';
  let clientiConfigurati = [];
  let testoRicerca = '';
  let timerDebounce = null;
  let revisioneRender = 0;
  let caricamentoFiltri = null;
  const selezionati = new Set();

  function formattaData(iso) {
    return new Date(iso).toLocaleDateString('it-IT');
  }

  /**
   * Popola il filtro cliente con un'opzione per ciascun cliente in checklists/clients.json, tra
   * "Tutti" e "Altro" già presenti staticamente nell'HTML. Idempotente (rimuove prima le opzioni
   * inserite da una chiamata precedente): può essere richiamata a ogni ingresso nello Storico
   * senza duplicarle. `nomiClientiConfigurati` resta aggiornato per il match di "Altro".
   */
  async function popolaFiltroCliente() {
    let clienti = [];
    try {
      const risposta = await fetch('checklists/clients.json', { cache: 'no-store' });
      if (!risposta.ok) {
        throw new Error(`HTTP ${risposta.status}`);
      }
      clienti = (await risposta.json()).clienti || [];
    } catch (errore) {
      console.error('[app.js] Impossibile caricare checklists/clients.json per il filtro Storico:', errore);
    }
    clientiConfigurati = clienti;
    const selezionato = filtroClienteContainer.value;

    Array.from(filtroClienteContainer.options).forEach((opzione) => {
      if (opzione.value !== '' && opzione.value !== VALORE_CLIENTE_ALTRO) {
        opzione.remove();
      }
    });
    const opzioneAltro = filtroClienteContainer.querySelector(`option[value="${VALORE_CLIENTE_ALTRO}"]`);
    clienti.forEach(({ nome }) => {
      const opzione = document.createElement('option');
      opzione.value = nome;
      opzione.textContent = nome;
      filtroClienteContainer.insertBefore(opzione, opzioneAltro);
    });
    filtroClienteContainer.value = selezionato;
  }

  /**
   * Il cliente deriva dalla checklist usata dal sopralluogo (checklists/clients.json), non dal
   * testo libero "Punto vendita": una sede può chiamarsi "Rho", "Quinto Alpini", ecc. e restare
   * comunque correttamente filtrata come Interparking/Carrefour/Coin. Per i rarissimi record
   * legacy privi di checklist_id, storicoFiltri mantiene un fallback sul testo.
   */
  function corrispondeCliente(sopralluogo, filtro) {
    return storicoFiltri.corrispondeCliente(sopralluogo, filtro, clientiConfigurati);
  }

  async function popolaFiltroChecklist() {
    let checklists = [];
    try {
      const risposta = await fetch('checklists/index.json');
      if (!risposta.ok) throw new Error(`HTTP ${risposta.status}`);
      checklists = (await risposta.json()).checklists || [];
    } catch (errore) {
      console.error('[app.js] Impossibile caricare le checklist per il filtro Storico:', errore);
    }
    const selezionato = filtroChecklistContainer.value;
    filtroChecklistContainer.replaceChildren();
    const tutte = document.createElement('option');
    tutte.value = '';
    tutte.textContent = 'Tutte le checklist';
    filtroChecklistContainer.appendChild(tutte);
    checklists = checklists.filter((voce) => categoriaChecklist(voce) === categoriaAttiva);
    checklists.forEach(({ id, titolo }) => {
      const option = document.createElement('option');
      option.value = id;
      option.textContent = titolo || id;
      filtroChecklistContainer.appendChild(option);
    });
    filtroChecklistContainer.value = checklists.some((item) => item.id === selezionato) ? selezionato : '';
    checklistAttiva = filtroChecklistContainer.value;
  }

  function corrispondeChecklist(sopralluogo, checklistId) {
    return !checklistId || sopralluogo.checklist_id === checklistId;
  }

  function tecniciSopralluogo(sopralluogo) {
    return [sopralluogo.tecnico, sopralluogo.tecnico_2, sopralluogo.tecnico_3, sopralluogo.tecnico_4]
      .filter(Boolean)
      .map((nome) => String(nome).trim())
      .filter(Boolean);
  }

  function popolaFiltroTecnico() {
    const selezionato = filtroTecnicoContainer.value;
    const nomiTecnici = [];
    sopralluoghiCache.forEach((sopralluogo) => {
      tecniciSopralluogo(sopralluogo).forEach((nome) => nomiTecnici.push(nome));
    });
    const nomi = Array.from(new Set(nomiTecnici))
      .sort((a, b) => a.localeCompare(b, 'it', { sensitivity: 'base' }));
    filtroTecnicoContainer.replaceChildren();
    const tutti = document.createElement('option');
    tutti.value = '';
    tutti.textContent = 'Tutti i tecnici';
    filtroTecnicoContainer.appendChild(tutti);
    nomi.forEach((nome) => {
      const option = document.createElement('option');
      option.value = nome;
      option.textContent = nome;
      filtroTecnicoContainer.appendChild(option);
    });
    filtroTecnicoContainer.value = nomi.includes(selezionato) ? selezionato : '';
    tecnicoAttivo = filtroTecnicoContainer.value;
  }

  function corrispondeRicerca(sopralluogo, testo) {
    if (!testo) return true;
    const campi = [
      sopralluogo.punto_vendita,
      sopralluogo.indirizzo_punto_vendita,
      sopralluogo.responsabile_punto_vendita,
      sopralluogo.area_manager,
      ...tecniciSopralluogo(sopralluogo)
    ];
    return campi.some((valore) => String(valore || '').toLowerCase().includes(testo));
  }

  function corrispondeTecnico(sopralluogo, tecnico) {
    if (!tecnico) return true;
    return tecniciSopralluogo(sopralluogo)
      .some((nome) => nome.localeCompare(tecnico, 'it', { sensitivity: 'base' }) === 0);
  }

  function dataFiltroSopralluogo(sopralluogo) {
    const valore = sopralluogo.data_sopralluogo || sopralluogo.data;
    if (!valore) return '';
    const data = new Date(valore);
    if (Number.isNaN(data.getTime())) return '';
    const anno = data.getFullYear();
    const mese = String(data.getMonth() + 1).padStart(2, '0');
    const giorno = String(data.getDate()).padStart(2, '0');
    return `${anno}-${mese}-${giorno}`;
  }

  function corrispondeDate(sopralluogo) {
    const data = dataFiltroSopralluogo(sopralluogo);
    if (!data) return !dataDaAttiva && !dataAAttiva;
    if (dataDaAttiva && data < dataDaAttiva) return false;
    if (dataAAttiva && data > dataAAttiva) return false;
    return true;
  }

  /**
   * Filtro "Tutti"/"Da completare"/"Chiuse" sullo stato_chiusura (vedi isChiuso più sotto): si
   * applica a ogni sopralluogo indipendentemente dallo stato di compilazione (anche "in corso",
   * non solo "completato" — è un tracciamento manuale separato, vedi creaVoce).
   */
  function corrispondeStatoChiusura(sopralluogo, filtro) {
    if (!filtro) {
      return true;
    }
    return isChiuso(sopralluogo) === (filtro === 'chiuso');
  }

  function timestampOrdinamento(sopralluogo, preferisciAggiornamento = false) {
    const valore = preferisciAggiornamento
      ? (sopralluogo.aggiornato_il || sopralluogo.data_sopralluogo || sopralluogo.data)
      : (sopralluogo.data_sopralluogo || sopralluogo.data || sopralluogo.aggiornato_il);
    const data = valore ? new Date(valore) : null;
    return data && !Number.isNaN(data.getTime()) ? data.getTime() : 0;
  }

  function elencoFiltrato() {
    const filtrati = sopralluoghiCache.filter(
      (s) =>
        (checklistIsDvr(s.checklist_id) ? 'dvr' : 'audit') === categoriaAttiva &&
        (categoriaAttiva === 'dvr' || corrispondeCliente(s, clienteAttivo)) &&
        corrispondeChecklist(s, checklistAttiva) &&
        corrispondeStatoChiusura(s, statoChiusuraAttivo) &&
        corrispondeTecnico(s, tecnicoAttivo) &&
        corrispondeDate(s) &&
        corrispondeRicerca(s, testoRicerca)
    );
    return filtrati.sort((a, b) => {
      if (ordinamentoAttivo === 'data-asc') return timestampOrdinamento(a) - timestampOrdinamento(b);
      if (ordinamentoAttivo === 'aggiornato-desc') return timestampOrdinamento(b, true) - timestampOrdinamento(a, true);
      return timestampOrdinamento(b) - timestampOrdinamento(a);
    });
  }

  async function eseguiConBottone(bottone, azione) {
    const testoOriginale = bottone.textContent;
    bottone.disabled = true;
    try {
      await azione();
    } finally {
      bottone.disabled = false;
      bottone.textContent = testoOriginale;
    }
  }

  /**
   * Conta quante foto referenziate dalle risposte (o da "Altri aspetti") di un sopralluogo non
   * sono ottenibili né in locale né da Supabase Storage (vedi fotoSync.risolviFoto): con la
   * sincronizzazione delle foto, questo dovrebbe restare raro (solo foto mai caricate, es.
   * scattate offline e non ancora sincronizzate) invece che sistematico come prima.
   */
  function pdfSalvatoAncoraValido(salvato, sopralluogo) {
    if (!salvato || !salvato.blob || !sopralluogo) return false;
    if (salvato.versione_layout !== pdf.versioneLayout) return false;
    if (salvato.generato_il && sopralluogo.aggiornato_il && salvato.generato_il < sopralluogo.aggiornato_il) {
      return false;
    }
    const firmaAttuale = firmaFotoSopralluogo(sopralluogo);
    if (!firmaAttuale) return true;
    // I PDF salvati prima di questo fix non avevano firma_foto: se il sopralluogo contiene foto
    // li rigeneriamo una volta, evitando di riaprire sul telefono un PDF vecchio senza allegati.
    return salvato.firma_foto === firmaAttuale;
  }

  /**
   * Ritorna sempre un PDF coerente con i dati correnti. Un PDF locale già salvato viene riusato
   * solo se è ancora aggiornato e contiene esattamente lo stesso insieme di foto; altrimenti
   * viene rigenerato dopo aver sincronizzato dati/foto con il cloud. Questo vale per TUTTE le
   * checklist perché lavora sul modello comune sopralluogo.risposte/foto_url.
   */
  async function ottieniOGeneraPdf(sopralluogoId) {
    await preparaDatiPdfCrossDevice();

    let [salvato, sopralluogo] = await Promise.all([
      db.leggiPdfReport(sopralluogoId),
      db.leggiSopralluogo(sopralluogoId)
    ]);
    if (!sopralluogo) {
      throw new Error('Sopralluogo non trovato.');
    }

    if (!salvato?.foto_incomplete && pdfSalvatoAncoraValido(salvato, sopralluogo)) {
      return { blob: salvato.blob, filename: salvato.filename, rigenerato: false, fotoMancanti: 0 };
    }

    const [checklist, recupero] = await Promise.all([
      checklistEngine.carica(sopralluogo.checklist_id),
      recuperaFotoConRetry(sopralluogo)
    ]);
    // foto_url may have arrived during the retry: generate from the freshest local record.
    sopralluogo = recupero.sopralluogo;
    const fotoMancanti = recupero.mancanti;

    const blob = await pdf.generaReport(checklist, sopralluogo);
    const filename = pdf.nomeFile(sopralluogo);
    await db.salvaPdfReport({
      sopralluogo_id: sopralluogoId,
      blob,
      filename,
      firma_foto: firmaFotoSopralluogo(sopralluogo),
      foto_incomplete: fotoMancanti > 0,
      versione_layout: pdf.versioneLayout
    });

    return { blob, filename, rigenerato: true, fotoMancanti };
  }

  function avvisaSeFotoMancanti(rigenerato, fotoMancanti, azione = 'aperto') {
    if (rigenerato && fotoMancanti > 0) {
      mostraAvvisoNonBloccante(testoFotoInSincronizzazione(azione, fotoMancanti));
    }
  }

  /**
   * Apre in una nuova scheda il PDF (già salvato o rigenerato al volo). La scheda viene aperta in
   * modo sincrono, prima di qualsiasi `await`, per non perdere il gesto utente del click: su
   * mobile (Safari iOS, WebView Android, PWA installate) un window.open dopo operazioni
   * asincrone viene spesso bloccato silenziosamente come popup.
   */
  async function apriPdf(sopralluogoId, bottone) {
    const finestra = pdf.prenotaFinestra();
    await eseguiConBottone(bottone, async () => {
      bottone.textContent = 'Apertura…';
      try {
        const { blob, filename, rigenerato, fotoMancanti } = await ottieniOGeneraPdf(sopralluogoId);
        await pdf.apri(blob, filename, finestra);
        avvisaSeFotoMancanti(rigenerato, fotoMancanti);
      } catch (errore) {
        if (finestra && typeof finestra.close === 'function') {
          finestra.close();
        }
        alert(pdf.descriviErrore('aprire', errore));
      }
    });
  }

  async function scaricaPdf(sopralluogoId, bottone) {
    await eseguiConBottone(bottone, async () => {
      bottone.textContent = 'Download…';
      try {
        const { blob, filename, rigenerato, fotoMancanti } = await ottieniOGeneraPdf(sopralluogoId);
        await pdf.salvaOCondividi(blob, filename);
        avvisaSeFotoMancanti(rigenerato, fotoMancanti, 'scaricato');
      } catch (errore) {
        if (errore.name !== 'AbortError') {
          alert(pdf.descriviErrore('scaricare', errore));
        }
      }
    });
  }

  /**
   * Riapre in Compilazione lo STESSO sopralluogo (stesso id, nessuna copia): risposte/note/foto
   * già date arrivano precompilate (checklistEngine.avvia le legge da sopralluogo.risposte come
   * in qualsiasi altra compilazione) e restano modificabili con la stessa navigazione avanti/
   * indietro. Nessun dialogo di conferma (a differenza di Duplica: qui non c'è nulla da decidere
   * prima di entrare). Se il sopralluogo era "completato", arrivare di nuovo a Riepilogo →
   * Genera PDF lo sovrascrive (db.salvaPdfReport fa un put sullo stesso sopralluogo_id) e
   * aggiorna aggiornato_il (db.aggiornaSopralluogo/salvaRisposta), riflettendosi sulla sync;
   * se invece si torna alla Home senza generare un nuovo PDF, le risposte nel frattempo
   * modificate restano comunque salvate (autosalvataggio già esistente in salvaRisposta) e lo
   * stato resta quello precedente.
   */
  async function apriModifica(sopralluogo) {
    sync.sincronizzaCompleto?.();
    const checklist = await checklistEngine.carica(sopralluogo.checklist_id);
    checklistEngine.avvia(checklist, sopralluogo);

    router.navigate('compilazione');
    compilazioneScreen.renderDomandaCorrente();
  }

  /** Aggiorna il contatore sul pulsante "Cestino" nello Storico. */
  async function aggiornaContatoreCestino() {
    const cestino = await db.elencaCestino();
    bottoneVaiCestino.textContent = `🗑️ Cestino (${cestino.length})`;
  }

  /** Chiede conferma, poi sposta il sopralluogo nel cestino (soft-delete) e aggiorna subito l'elenco a schermo. */
  async function spostaNelCestino(sopralluogo, bottone) {
    if (!confirm('Spostare questo sopralluogo nel cestino? Potrai ripristinarlo entro 30 giorni, dal Cestino nello Storico.')) {
      return;
    }
    await eseguiConBottone(bottone, async () => {
      bottone.textContent = 'Spostamento…';
      try {
        await db.spostaNelCestino(sopralluogo.id);
        sopralluoghiCache = sopralluoghiCache.filter((s) => s.id !== sopralluogo.id);
        selezionati.delete(sopralluogo.id);
        applicaFiltri();
        await aggiornaContatoreCestino();
      } catch (errore) {
        alert(`Impossibile spostare il sopralluogo nel cestino: ${errore.message}`);
      }
    });
  }

  /**
   * Stato unico usato da Storico e Dashboard. I completati legacy senza stato_chiusura
   * sono considerati chiusi; "aperto" esplicito resta una vera riapertura.
   */
  function isChiuso(sopralluogo) {
    return sopralluogoChiuso(sopralluogo);
  }

  /** Sostituisce in cache il sopralluogo aggiornato (stessa identità di riferimento delle altre voci) e ridisegna subito la lista. */
  function aggiornaSopralluogoInCache(sopralluogoAggiornato) {
    const indice = sopralluoghiCache.findIndex((s) => s.id === sopralluogoAggiornato.id);
    if (indice >= 0) {
      sopralluoghiCache[indice] = sopralluogoAggiornato;
    }
    applicaFiltri();
  }

  /** Chiede conferma, poi marca il sopralluogo come "Chiusa" (con data di chiusura) e aggiorna subito l'elenco a schermo. */
  async function chiudiChecklist(sopralluogo, bottone) {
    if (!confirm('Segnare questo sopralluogo come chiuso?')) {
      return;
    }
    await eseguiConBottone(bottone, async () => {
      bottone.textContent = 'Chiusura…';
      try {
        const aggiornato = await db.chiudiSopralluogo(sopralluogo.id);
        aggiornaSopralluogoInCache(aggiornato);
      } catch (errore) {
        alert(`Impossibile chiudere il sopralluogo: ${errore.message}`);
      }
    });
  }

  /** Chiede conferma, poi riporta il sopralluogo a "Da completare" e aggiorna subito l'elenco a schermo. */
  async function riapriChecklist(sopralluogo, bottone) {
    if (!confirm('Riaprire questo sopralluogo?')) {
      return;
    }
    await eseguiConBottone(bottone, async () => {
      bottone.textContent = 'Riapertura…';
      try {
        const aggiornato = await db.riapriSopralluogo(sopralluogo.id);
        aggiornaSopralluogoInCache(aggiornato);
      } catch (errore) {
        alert(`Impossibile riaprire il sopralluogo: ${errore.message}`);
      }
    });
  }

  function aggiornaBottoneScaricaSelezionati() {
    bottoneScaricaSelezionati.hidden = selezionati.size === 0;
    bottoneScaricaSelezionati.textContent = `Scarica selezionati (${selezionati.size})`;
  }

  function aggiornaCheckboxSelezionaTutti() {
    const visibili = elencoFiltrato();
    checkboxSelezionaTutti.checked =
      visibili.length > 0 && visibili.every((s) => selezionati.has(s.id));
  }

  function creaVoce(sopralluogo) {
    const li = document.createElement('li');
    li.className = 'storico-voce';

    const selezione = document.createElement('div');
    selezione.className = 'storico-voce-selezione';
    const checkboxSelezione = document.createElement('input');
    checkboxSelezione.type = 'checkbox';
    checkboxSelezione.checked = selezionati.has(sopralluogo.id);
    checkboxSelezione.setAttribute('aria-label', `Seleziona ${sopralluogo.punto_vendita}`);
    checkboxSelezione.addEventListener('change', () => {
      if (checkboxSelezione.checked) {
        selezionati.add(sopralluogo.id);
      } else {
        selezionati.delete(sopralluogo.id);
      }
      aggiornaBottoneScaricaSelezionati();
      aggiornaCheckboxSelezionaTutti();
    });
    selezione.appendChild(checkboxSelezione);

    const info = document.createElement('div');
    info.className = 'storico-info';

    const titolo = document.createElement('strong');
    titolo.textContent = sopralluogo.punto_vendita;

    const chiuso = isChiuso(sopralluogo);
    const statoChiusura = document.createElement('span');
    statoChiusura.className = `storico-stato${chiuso ? ' is-chiuso' : ''}`;
    const pallinoStato = document.createElement('span');
    pallinoStato.className = 'storico-stato-pallino';
    statoChiusura.appendChild(pallinoStato);
    statoChiusura.appendChild(document.createTextNode(chiuso ? 'Chiusa' : 'Da completare'));

    const dettaglio = document.createElement('span');
    dettaglio.textContent = `${sopralluogo.indirizzo_punto_vendita || ''} · ${formattaData(sopralluogo.data)} · ${sopralluogo.stato}`;

    const tecnico = document.createElement('span');
    tecnico.textContent = `Tecnico: ${[sopralluogo.tecnico, sopralluogo.tecnico_2].filter(Boolean).join(', ') || '—'}`;

    info.appendChild(titolo);
    info.appendChild(statoChiusura);
    info.appendChild(dettaglio);
    info.appendChild(tecnico);

    const azioni = document.createElement('div');
    azioni.className = 'storico-azioni';

    const bottoneApri = document.createElement('button');
    bottoneApri.type = 'button';
    bottoneApri.className = 'btn-secondario';
    bottoneApri.textContent = 'Apri';
    bottoneApri.addEventListener('click', () => apriPdf(sopralluogo.id, bottoneApri));

    const bottoneScarica = document.createElement('button');
    bottoneScarica.type = 'button';
    bottoneScarica.className = 'btn-secondario';
    bottoneScarica.textContent = 'Scarica';
    bottoneScarica.addEventListener('click', () => scaricaPdf(sopralluogo.id, bottoneScarica));

    const bottoneModifica = document.createElement('button');
    bottoneModifica.type = 'button';
    bottoneModifica.className = 'btn-secondario';
    bottoneModifica.textContent = '✏️ Modifica checklist';
    bottoneModifica.setAttribute('aria-label', `Modifica ${sopralluogo.punto_vendita}`);
    bottoneModifica.addEventListener('click', () => apriModifica(sopralluogo));

    const bottoneDuplica = document.createElement('button');
    bottoneDuplica.type = 'button';
    bottoneDuplica.className = 'btn-secondario';
    bottoneDuplica.textContent = '📋 Duplica';
    bottoneDuplica.setAttribute('aria-label', `Duplica ${sopralluogo.punto_vendita}`);
    bottoneDuplica.addEventListener('click', () => duplicaDialog.apri(sopralluogo));

    const bottoneChiusura = document.createElement('button');
    bottoneChiusura.type = 'button';
    bottoneChiusura.className = 'btn-secondario';
    if (chiuso) {
      bottoneChiusura.textContent = 'Riapri';
      bottoneChiusura.addEventListener('click', () => riapriChecklist(sopralluogo, bottoneChiusura));
    } else {
      bottoneChiusura.textContent = 'Segna come chiusa';
      bottoneChiusura.addEventListener('click', () => chiudiChecklist(sopralluogo, bottoneChiusura));
    }

    const bottoneElimina = document.createElement('button');
    bottoneElimina.type = 'button';
    bottoneElimina.className = 'btn-secondario btn-elimina';
    bottoneElimina.textContent = '🗑️';
    bottoneElimina.setAttribute('aria-label', `Sposta ${sopralluogo.punto_vendita} nel cestino`);
    bottoneElimina.title = 'Sposta nel cestino';
    bottoneElimina.addEventListener('click', () => spostaNelCestino(sopralluogo, bottoneElimina));

    // Su mobile la modifica della checklist deve essere l'azione più evidente: il PDF è un
    // report finale, mentre le correzioni si fanno sempre riaprendo il sopralluogo nell'app.
    azioni.appendChild(bottoneModifica);
    azioni.appendChild(bottoneApri);
    azioni.appendChild(bottoneScarica);
    if (checklistIsDvr(sopralluogo.checklist_id)) {
      const bottoneEsporta = document.createElement('button');
      bottoneEsporta.type = 'button';
      bottoneEsporta.className = 'btn-secondario';
      bottoneEsporta.textContent = '📦 Esporta per DVR';
      bottoneEsporta.setAttribute('aria-label', `Esporta per DVR ${sopralluogo.punto_vendita || ''}`);
      bottoneEsporta.addEventListener('click', () => eseguiConBottone(bottoneEsporta, async () => {
        try {
          const esito = await esportaRaccoltaDvr(sopralluogo.id);
          if (esito.fotoMancanti > 0) {
            mostraAvvisoNonBloccante(`Esportazione completata: ${esito.fotoMancanti} foto non disponibili su questo dispositivo sono elencate in risposte.json.`);
          }
        } catch (errore) {
          if (errore.name !== 'AbortError') alert(`Impossibile esportare i dati: ${errore.message}`);
        }
      }));
      azioni.appendChild(bottoneEsporta);
    }
    azioni.appendChild(bottoneDuplica);
    azioni.appendChild(bottoneChiusura);
    azioni.appendChild(bottoneElimina);

    li.appendChild(selezione);
    li.appendChild(info);
    li.appendChild(azioni);
    return li;
  }

  /** Ri-renderizza solo la lista in base ai filtri correnti, senza richiedere nulla a IndexedDB. */
  function applicaFiltri() {
    const filtrati = elencoFiltrato();
    lista.innerHTML = '';
    filtrati.forEach((sopralluogo) => lista.appendChild(creaVoce(sopralluogo)));

    vuoto.hidden = sopralluoghiCache.length > 0;
    nessunRisultato.hidden = sopralluoghiCache.length === 0 || filtrati.length > 0;
    risultatiContatore.textContent = filtrati.length === 1 ? '1 risultato' : `${filtrati.length} risultati`;

    aggiornaBottoneScaricaSelezionati();
    aggiornaCheckboxSelezionaTutti();
  }

  function onRicercaInput() {
    clearTimeout(timerDebounce);
    timerDebounce = setTimeout(() => {
      testoRicerca = inputRicerca.value.trim().toLowerCase();
      applicaFiltri();
    }, DEBOUNCE_RICERCA_MS);
  }

  function onFiltroClienteChange() {
    clienteAttivo = filtroClienteContainer.value;
    applicaFiltri();
  }

  function onFiltroChecklistChange() {
    checklistAttiva = filtroChecklistContainer.value;
    applicaFiltri();
  }

  function onFiltroStatoChiusuraChange() {
    statoChiusuraAttivo = filtroStatoChiusuraContainer.value;
    applicaFiltri();
  }

  function onFiltroTecnicoChange() {
    tecnicoAttivo = filtroTecnicoContainer.value;
    applicaFiltri();
  }

  function onOrdinamentoChange() {
    ordinamentoAttivo = filtroOrdinamento.value || 'data-desc';
    applicaFiltri();
  }

  function onFiltroDataChange() {
    dataDaAttiva = inputDataDa.value;
    dataAAttiva = inputDataA.value;
    if (dataDaAttiva && dataAAttiva && dataDaAttiva > dataAAttiva) {
      if (document.activeElement === inputDataDa) inputDataA.value = dataAAttiva = dataDaAttiva;
      else inputDataDa.value = dataDaAttiva = dataAAttiva;
    }
    applicaFiltri();
  }

  function resetFiltri() {
    clienteAttivo = '';
    checklistAttiva = '';
    statoChiusuraAttivo = '';
    tecnicoAttivo = '';
    dataDaAttiva = '';
    dataAAttiva = '';
    ordinamentoAttivo = 'data-desc';
    testoRicerca = '';
    filtroClienteContainer.value = '';
    filtroChecklistContainer.value = '';
    filtroStatoChiusuraContainer.value = '';
    filtroTecnicoContainer.value = '';
    inputDataDa.value = '';
    inputDataA.value = '';
    filtroOrdinamento.value = 'data-desc';
    inputRicerca.value = '';
    applicaFiltri();
  }

  /** "Seleziona tutti" agisce solo sui sopralluoghi attualmente visibili (che passano i filtri attivi). */
  function onSelezionaTuttiChange() {
    const visibili = elencoFiltrato();
    if (checkboxSelezionaTutti.checked) {
      visibili.forEach((s) => selezionati.add(s.id));
    } else {
      visibili.forEach((s) => selezionati.delete(s.id));
    }
    applicaFiltri();
  }

  /** Crea uno zip con i PDF già salvati (nessuna rigenerazione) dei sopralluoghi selezionati e lo scarica/condivide. */
  async function scaricaSelezionati() {
    const idSelezionati = Array.from(selezionati);
    if (!idSelezionati.length) {
      return;
    }

    const testoOriginale = bottoneScaricaSelezionati.textContent;
    bottoneScaricaSelezionati.disabled = true;
    bottoneScaricaSelezionati.textContent = 'Preparazione…';

    try {
      const zip = new JSZip();
      const nomiUsati = new Set();
      let trovati = 0;
      let rigenerati = 0;
      let conFotoMancanti = 0;

      for (const id of idSelezionati) {
        let esito;
        try {
          esito = await ottieniOGeneraPdf(id);
        } catch (errore) {
          console.error(`Impossibile ottenere il PDF del sopralluogo ${id}:`, errore);
          continue;
        }
        trovati += 1;
        if (esito.rigenerato) {
          rigenerati += 1;
          if (esito.fotoMancanti > 0) {
            conFotoMancanti += 1;
          }
        }

        let nomeFile = esito.filename;
        let contatore = 2;
        while (nomiUsati.has(nomeFile)) {
          nomeFile = esito.filename.replace(/\.pdf$/i, `_${contatore}.pdf`);
          contatore += 1;
        }
        nomiUsati.add(nomeFile);

        zip.file(nomeFile, esito.blob);
      }

      if (trovati === 0) {
        alert('Impossibile generare un PDF per i sopralluoghi selezionati.');
        return;
      }

      const blobZip = await zip.generateAsync({ type: 'blob' });
      const nomeZip = `Sopralluoghi_${new Date().toISOString().slice(0, 10)}.zip`;
      await pdf.salvaOCondividi(blobZip, nomeZip);

      const mancanti = idSelezionati.length - trovati;
      let messaggio = `Scaricati ${trovati} PDF su ${idSelezionati.length} selezionati.`;
      if (mancanti > 0) {
        messaggio += ` ${mancanti} non generabile${mancanti > 1 ? 'i' : ''}.`;
      }
      if (rigenerati > 0) {
        messaggio += ` ${rigenerati} rigenerato${rigenerati > 1 ? 'i' : ''} al volo (non salvato in precedenza)${conFotoMancanti > 0 ? `, ${conFotoMancanti} senza alcune foto non più disponibili in locale` : ''}.`;
      }
      alert(messaggio);
    } catch (errore) {
      if (errore.name !== 'AbortError') {
        alert(`Impossibile creare lo zip: ${errore.message}`);
      }
    } finally {
      bottoneScaricaSelezionati.disabled = false;
      bottoneScaricaSelezionati.textContent = testoOriginale;
      aggiornaBottoneScaricaSelezionati();
    }
  }

  async function render({ reset = true } = {}) {
    const revisione = ++revisioneRender;
    if (reset) resetFiltri();
    if (reset) caricamentoFiltri = Promise.all([popolaFiltroCliente(), popolaFiltroChecklist()]);
    const [sopralluoghi] = await Promise.all([
      db.elencaSopralluoghi(),
      caricamentoFiltri
    ]);
    if (revisione !== revisioneRender) return;
    // Capture the CURRENT filters after async reads. A realtime refresh must not
    // restore values captured before the operator changed a date/search/select.
    const filtriPrecedenti = {
      cliente: clienteAttivo,
      checklist: checklistAttiva,
      stato: statoChiusuraAttivo,
      tecnico: tecnicoAttivo,
      da: dataDaAttiva,
      a: dataAAttiva,
      ordinamento: ordinamentoAttivo,
      ricerca: inputRicerca.value.trim().toLowerCase()
    };
    sopralluoghiCache = sopralluoghi;
    selezionati.clear();
    popolaFiltroTecnico();

    {
      clienteAttivo = filtriPrecedenti.cliente;
      checklistAttiva = Array.from(filtroChecklistContainer.options).some((o) => o.value === filtriPrecedenti.checklist)
        ? filtriPrecedenti.checklist : '';
      statoChiusuraAttivo = filtriPrecedenti.stato;
      tecnicoAttivo = Array.from(filtroTecnicoContainer.options).some((o) => o.value === filtriPrecedenti.tecnico)
        ? filtriPrecedenti.tecnico : '';
      dataDaAttiva = filtriPrecedenti.da;
      dataAAttiva = filtriPrecedenti.a;
      ordinamentoAttivo = filtriPrecedenti.ordinamento || 'data-desc';
      testoRicerca = filtriPrecedenti.ricerca;
      filtroClienteContainer.value = clienteAttivo;
      filtroChecklistContainer.value = checklistAttiva;
      filtroStatoChiusuraContainer.value = statoChiusuraAttivo;
      filtroTecnicoContainer.value = tecnicoAttivo;
      inputDataDa.value = dataDaAttiva;
      inputDataA.value = dataAAttiva;
      filtroOrdinamento.value = ordinamentoAttivo;
      inputRicerca.value = testoRicerca;
      applicaFiltri();
    }
    await aggiornaContatoreCestino();
  }

  /** Schede "Sopralluoghi" / "Raccolte DVR": ognuna mostra solo la propria categoria. */
  function aggiornaSchedeCategoria() {
    schedeCategoria.forEach((scheda) => {
      if (!scheda) return;
      const attiva = scheda.dataset.categoria === categoriaAttiva;
      scheda.classList.toggle('is-active', attiva);
      scheda.setAttribute('aria-selected', attiva ? 'true' : 'false');
    });
    // Il filtro "Cliente" usa i clienti audit di clients.json: nelle raccolte DVR il cliente si
    // cerca con la ricerca testuale.
    const campoCliente = filtroClienteContainer.closest('label');
    if (campoCliente) campoCliente.hidden = categoriaAttiva === 'dvr';
  }

  async function onCambioCategoria(categoria) {
    if (categoria === categoriaAttiva) return;
    categoriaAttiva = categoria;
    aggiornaSchedeCategoria();
    await render();
  }

  /** Se un'altra scheda/dispositivo aggiorna dei dati via sync mentre siamo già nello Storico, aggiorna l'elenco a schermo. */
  function alRicevimentoDatiSync() {
    const schermata = document.getElementById('screen-history');
    if (schermata && !schermata.hidden) {
      render({ reset: false });
    }
  }

  function init() {
    inputRicerca.addEventListener('input', onRicercaInput);
    filtroClienteContainer.addEventListener('change', onFiltroClienteChange);
    filtroChecklistContainer.addEventListener('change', onFiltroChecklistChange);
    filtroStatoChiusuraContainer.addEventListener('change', onFiltroStatoChiusuraChange);
    filtroTecnicoContainer.addEventListener('change', onFiltroTecnicoChange);
    inputDataDa.addEventListener('change', onFiltroDataChange);
    inputDataA.addEventListener('change', onFiltroDataChange);
    filtroOrdinamento.addEventListener('change', onOrdinamentoChange);
    bottoneResetFiltri.addEventListener('click', resetFiltri);
    checkboxSelezionaTutti.addEventListener('change', onSelezionaTuttiChange);
    bottoneScaricaSelezionati.addEventListener('click', scaricaSelezionati);
    schedeCategoria.forEach((scheda) => {
      if (scheda) scheda.addEventListener('click', () => onCambioCategoria(scheda.dataset.categoria));
    });
    aggiornaSchedeCategoria();
    router.onEnter('history', () => { render(); sync.sincronizzaCompleto?.(); });
    sync.onDatiAggiornati(alRicevimentoDatiSync);
  }

  return { init };
})();

/**
 * Dialogo "Duplica sopralluogo" (dallo Storico): permette di aggiornare Cliente/Sede/Tecnico/
 * Data prima di creare il duplicato (checklist_id e risposte già date copiate, senza foto né
 * stato/firma: il nuovo sopralluogo parte "in corso"), poi apre subito la Compilazione con le
 * risposte già precompilate, navigabili con avanti/indietro come una compilazione normale.
 */
const duplicaDialog = (() => {
  const dialog = document.getElementById('dialog-duplica');
  const form = document.getElementById('form-duplica');
  const inputPuntoVendita = document.getElementById('duplica-punto-vendita');
  const inputIndirizzo = document.getElementById('duplica-indirizzo');
  const inputTecnico = document.getElementById('duplica-tecnico');
  const labelTecnicoAltro = document.getElementById('label-duplica-tecnico-altro');
  const inputTecnicoAltro = document.getElementById('duplica-tecnico-altro');
  const inputTecnico2 = document.getElementById('duplica-tecnico-2');
  const labelTecnico2Altro = document.getElementById('label-duplica-tecnico-2-altro');
  const inputTecnico2Altro = document.getElementById('duplica-tecnico-2-altro');
  const inputData = document.getElementById('duplica-data');
  const bottoneAnnulla = document.getElementById('btn-duplica-annulla');
  const labelPuntoVenditaTesto = document.getElementById('label-duplica-punto-vendita-testo');
  const labelIndirizzoTesto = document.getElementById('label-duplica-indirizzo-testo');

  let sopralluogoOriginale = null;

  function oggiISO() {
    const oggi = new Date();
    const mese = String(oggi.getMonth() + 1).padStart(2, '0');
    const giorno = String(oggi.getDate()).padStart(2, '0');
    return `${oggi.getFullYear()}-${mese}-${giorno}`;
  }

  /** Apre il dialogo precompilato con i dati del sopralluogo da duplicare (data proposta: oggi). */
  async function apri(sopralluogo) {
    sopralluogoOriginale = sopralluogo;
    inputPuntoVendita.value = sopralluogo.punto_vendita || '';
    inputIndirizzo.value = sopralluogo.indirizzo_punto_vendita || '';
    inputData.value = oggiISO();
    applicaEtichettePersonalizzate(sopralluogo.checklist_id, { puntoVendita: labelPuntoVenditaTesto, indirizzo: labelIndirizzoTesto });
    await popolaSelectTecnico(inputTecnico);
    await popolaSelectTecnico(inputTecnico2);
    precompilaTecnico(inputTecnico, labelTecnicoAltro, inputTecnicoAltro, sopralluogo.tecnico);
    precompilaTecnico(inputTecnico2, labelTecnico2Altro, inputTecnico2Altro, sopralluogo.tecnico_2);
    dialog.showModal();
  }

  async function onSubmit(event) {
    event.preventDefault();
    if (!sopralluogoOriginale) {
      return;
    }

    const nuovo = await db.duplicaSopralluogo(sopralluogoOriginale.id, {
      punto_vendita: inputPuntoVendita.value.trim(),
      indirizzo_punto_vendita: inputIndirizzo.value.trim(),
      tecnico: leggiValoreTecnico(inputTecnico, inputTecnicoAltro),
      tecnico_2: leggiValoreTecnico(inputTecnico2, inputTecnico2Altro) || null,
      data_sopralluogo: inputData.value
    });
    sopralluogoOriginale = null;
    dialog.close();

    const checklist = await checklistEngine.carica(nuovo.checklist_id);
    checklistEngine.avvia(checklist, nuovo);

    router.navigate('compilazione');
    compilazioneScreen.renderDomandaCorrente();
  }

  function init() {
    form.addEventListener('submit', onSubmit);
    inputTecnico.addEventListener('change', () => aggiornaVisibilitaTecnicoAltro(inputTecnico, labelTecnicoAltro, inputTecnicoAltro));
    inputTecnico2.addEventListener('change', () => aggiornaVisibilitaTecnicoAltro(inputTecnico2, labelTecnico2Altro, inputTecnico2Altro));
    bottoneAnnulla.addEventListener('click', () => dialog.close());
  }

  return { init, apri };
})();

/**
 * Dialogo "Modifica dati sopralluogo": stessi campi anagrafici del form "Nuovo sopralluogo"
 * (nessuna Checklist: cambiarla a metà compilazione invaliderebbe le risposte già date), tutti
 * facoltativi, riusabile da Compilazione e da Riepilogo per un sopralluogo già iniziato o già
 * completato. Salva con lo stesso db.aggiornaSopralluogo già usato da "Altri aspetti" (bump di
 * aggiornato_il, propagato alla sincronizzazione) — non passa da checklistEngine, quindi non
 * rigenera né tocca in alcun modo risposte/PDF già generati: chi apre il dialogo riceve il
 * sopralluogo aggiornato in un callback opzionale, per reagire (es. il banner "rigenera il PDF"
 * di Riepilogo).
 */
const anagraficaDialog = (() => {
  const dialog = document.getElementById('dialog-anagrafica');
  const form = document.getElementById('form-anagrafica');
  const inputPuntoVendita = document.getElementById('anagrafica-punto-vendita');
  const inputIndirizzo = document.getElementById('anagrafica-indirizzo');
  const inputNumeroDipendenti = document.getElementById('anagrafica-numero-dipendenti');
  const inputTecnico = document.getElementById('anagrafica-tecnico');
  const labelTecnicoAltro = document.getElementById('label-anagrafica-tecnico-altro');
  const inputTecnicoAltro = document.getElementById('anagrafica-tecnico-altro');
  const inputTecnico2 = document.getElementById('anagrafica-tecnico-2');
  const labelTecnico2Altro = document.getElementById('label-anagrafica-tecnico-2-altro');
  const inputTecnico2Altro = document.getElementById('anagrafica-tecnico-2-altro');
  const labelTecnico3 = document.getElementById('label-anagrafica-tecnico-3');
  const inputTecnico3 = document.getElementById('anagrafica-tecnico-3');
  const labelTecnico3Altro = document.getElementById('label-anagrafica-tecnico-3-altro');
  const inputTecnico3Altro = document.getElementById('anagrafica-tecnico-3-altro');
  const labelTecnico4 = document.getElementById('label-anagrafica-tecnico-4');
  const inputTecnico4 = document.getElementById('anagrafica-tecnico-4');
  const labelTecnico4Altro = document.getElementById('label-anagrafica-tecnico-4-altro');
  const inputTecnico4Altro = document.getElementById('anagrafica-tecnico-4-altro');
  const inputData = document.getElementById('anagrafica-data');
  const inputResponsabile = document.getElementById('anagrafica-responsabile');
  const inputAreaManager = document.getElementById('anagrafica-area-manager');
  const selectPresenzaResponsabile = document.getElementById('anagrafica-presenza-responsabile');
  const selectPresenzaRls = document.getElementById('anagrafica-presenza-rls');
  const labelNomeRls = document.getElementById('label-anagrafica-nome-rls');
  const inputNomeRls = document.getElementById('anagrafica-nome-rls');
  const bottoneAnnulla = document.getElementById('btn-anagrafica-annulla');

  const labelPuntoVenditaTesto = document.getElementById('label-anagrafica-punto-vendita-testo');
  const labelIndirizzoTesto = document.getElementById('label-anagrafica-indirizzo-testo');
  const labelResponsabileTesto = document.getElementById('label-anagrafica-responsabile-testo');
  const labelPresenzaResponsabileTesto = document.getElementById('label-anagrafica-presenza-responsabile-testo');

  const listaPuntiVendita = document.getElementById('anagrafica-lista-punti-vendita');
  const listaIndirizzi = document.getElementById('anagrafica-lista-indirizzi');
  const listaResponsabili = document.getElementById('anagrafica-lista-responsabili');
  const listaAreaManager = document.getElementById('anagrafica-lista-area-manager');

  let sopralluogoId = null;
  let alSalvataggio = null;
  // Checklist del sopralluogo aperto: qui non è modificabile (nessun <select> checklist in questo
  // dialogo), ma serve a rivalutare la visibilità di "Nome RLS" quando l'utente cambia la
  // presenza RLS mentre il dialogo è aperto (vedi aggiornaVisibilitaNomeRls).
  let checklistIdCorrente = null;

  /** Mostra "Nome RLS" solo per Interparking e solo quando la presenza RLS è "Sì". */
  function aggiornaVisibilitaNomeRls() {
    labelNomeRls.hidden = !(checklistAmmetteNomeRls(checklistIdCorrente) && selectPresenzaRls.value === 'Sì');
  }

  /**
   * Apre il dialogo precompilato con i dati anagrafici correnti. `onSalvato(sopralluogoAggiornato)`
   * è opzionale. Riceve solo l'id e rilegge il sopralluogo fresco da IndexedDB (mai da
   * checklistEngine.sopralluogoCorrente(), che resta quella del momento di avvia() e non viene
   * aggiornata dai salvataggi diretti di questo stesso dialogo): un secondo giro di apertura
   * dopo una prima modifica altrimenti precompilerebbe con dati vecchi, e risalvare
   * sovrascriverebbe silenziosamente i campi nel frattempo cambiati con quei valori stantii.
   */
  async function apri(sopralluogoIdDaAprire, { onSalvato } = {}) {
    sopralluogoId = sopralluogoIdDaAprire;
    alSalvataggio = onSalvato || null;
    const sopralluogo = await db.leggiSopralluogo(sopralluogoId);
    checklistIdCorrente = sopralluogo.checklist_id;

    inputPuntoVendita.value = sopralluogo.punto_vendita || '';
    inputIndirizzo.value = sopralluogo.indirizzo_punto_vendita || '';
    inputNumeroDipendenti.value = sopralluogo.numero_dipendenti || '';
    inputNumeroDipendenti.disabled = checklistNascondeNumeroDipendenti(sopralluogo.checklist_id);
    inputNumeroDipendenti.closest('label').hidden = inputNumeroDipendenti.disabled;
    inputData.value = sopralluogo.data_sopralluogo || '';
    inputResponsabile.value = sopralluogo.responsabile_punto_vendita || '';
    inputAreaManager.value = sopralluogo.area_manager || '';
    inputAreaManager.disabled = checklistNascondeAreaManager(sopralluogo.checklist_id);
    inputAreaManager.closest('label').hidden = inputAreaManager.disabled;
    // Raccolta dati DVR: responsabile e presenze responsabile/RLS non si usano (vedi nuovoSopralluogoScreen).
    const dvr = checklistIsDvr(checklistIdCorrente);
    inputResponsabile.closest('label').hidden = dvr;
    selectPresenzaResponsabile.closest('label').hidden = dvr;
    selectPresenzaRls.closest('label').hidden = dvr;
    selectPresenzaResponsabile.value = sopralluogo.presenza_responsabile || '';
    selectPresenzaRls.value = sopralluogo.presenza_rls || '';
    inputNomeRls.value = sopralluogo.nome_rls || '';
    aggiornaVisibilitaNomeRls();

    const mostraQuattroTecnici = checklistAmmetteQuattroTecnici(sopralluogo.checklist_id);
    labelTecnico3.hidden = !mostraQuattroTecnici;
    labelTecnico4.hidden = !mostraQuattroTecnici;

    applicaEtichettePersonalizzate(sopralluogo.checklist_id, {
      puntoVendita: labelPuntoVenditaTesto,
      indirizzo: labelIndirizzoTesto,
      responsabile: labelResponsabileTesto,
      presenzaResponsabile: labelPresenzaResponsabileTesto
    });

    await popolaSelectTecnico(inputTecnico);
    await popolaSelectTecnico(inputTecnico2);
    await popolaSelectTecnico(inputTecnico3);
    await popolaSelectTecnico(inputTecnico4);
    precompilaTecnico(inputTecnico, labelTecnicoAltro, inputTecnicoAltro, sopralluogo.tecnico);
    precompilaTecnico(inputTecnico2, labelTecnico2Altro, inputTecnico2Altro, sopralluogo.tecnico_2);
    precompilaTecnico(inputTecnico3, labelTecnico3Altro, inputTecnico3Altro, mostraQuattroTecnici ? sopralluogo.tecnico_3 : '');
    precompilaTecnico(inputTecnico4, labelTecnico4Altro, inputTecnico4Altro, mostraQuattroTecnici ? sopralluogo.tecnico_4 : '');

    popolaSuggerimentiAnagrafica({ listaPuntiVendita, listaIndirizzi, listaResponsabili, listaAreaManager });
    dialog.showModal();
  }

  async function onSubmit(event) {
    event.preventDefault();

    const permetteQuattroTecnici = !labelTecnico3.hidden;

    const aggiornato = await db.aggiornaSopralluogo(sopralluogoId, {
      punto_vendita: inputPuntoVendita.value.trim(),
      indirizzo_punto_vendita: inputIndirizzo.value.trim(),
      ...(inputNumeroDipendenti.disabled ? {} : { numero_dipendenti: inputNumeroDipendenti.value }),
      tecnico: leggiValoreTecnico(inputTecnico, inputTecnicoAltro),
      tecnico_2: leggiValoreTecnico(inputTecnico2, inputTecnico2Altro) || null,
      ...(permetteQuattroTecnici ? {
        tecnico_3: leggiValoreTecnico(inputTecnico3, inputTecnico3Altro) || null,
        tecnico_4: leggiValoreTecnico(inputTecnico4, inputTecnico4Altro) || null
      } : {}),
      data_sopralluogo: inputData.value,
      responsabile_punto_vendita: inputResponsabile.value.trim(),
      ...(inputAreaManager.disabled ? {} : { area_manager: inputAreaManager.value.trim() || null }),
      presenza_responsabile: selectPresenzaResponsabile.value,
      presenza_rls: selectPresenzaRls.value,
      ...(!labelNomeRls.hidden ? { nome_rls: inputNomeRls.value.trim() || null } : {})
    });

    dialog.close();
    if (alSalvataggio) {
      alSalvataggio(aggiornato);
    }
  }

  function init() {
    form.addEventListener('submit', onSubmit);
    inputTecnico.addEventListener('change', () => aggiornaVisibilitaTecnicoAltro(inputTecnico, labelTecnicoAltro, inputTecnicoAltro));
    inputTecnico2.addEventListener('change', () => aggiornaVisibilitaTecnicoAltro(inputTecnico2, labelTecnico2Altro, inputTecnico2Altro));
    inputTecnico3.addEventListener('change', () => aggiornaVisibilitaTecnicoAltro(inputTecnico3, labelTecnico3Altro, inputTecnico3Altro));
    inputTecnico4.addEventListener('change', () => aggiornaVisibilitaTecnicoAltro(inputTecnico4, labelTecnico4Altro, inputTecnico4Altro));
    selectPresenzaRls.addEventListener('change', aggiornaVisibilitaNomeRls);
    bottoneAnnulla.addEventListener('click', () => dialog.close());
  }

  return { init, apri };
})();

/**
 * Schermata Cestino: sopralluoghi spostati nel cestino dallo Storico (soft-delete via
 * "eliminato_il"), con possibilità di ripristinarli o eliminarli definitivamente. Pulizia
 * automatica dei sopralluoghi più vecchi di 30 giorni gestita da db.pulisciCestino(),
 * chiamata silenziosamente all'avvio dell'app.
 */
const cestinoScreen = (() => {
  const lista = document.getElementById('cestino-lista');
  const vuoto = document.getElementById('cestino-vuoto');

  let cestinoCache = [];

  function formattaData(iso) {
    return new Date(iso).toLocaleString('it-IT');
  }

  async function eseguiConBottone(bottone, azione) {
    bottone.disabled = true;
    try {
      await azione();
    } finally {
      bottone.disabled = false;
    }
  }

  function render() {
    lista.innerHTML = '';
    cestinoCache.forEach((sopralluogo) => lista.appendChild(creaVoce(sopralluogo)));
    vuoto.hidden = cestinoCache.length > 0;
  }

  async function ricarica() {
    cestinoCache = await db.elencaCestino();
    render();
  }

  async function ripristina(sopralluogo, bottone) {
    await eseguiConBottone(bottone, async () => {
      bottone.textContent = 'Ripristino…';
      try {
        await db.ripristinaSopralluogo(sopralluogo.id);
        cestinoCache = cestinoCache.filter((s) => s.id !== sopralluogo.id);
        render();
      } catch (errore) {
        alert(`Impossibile ripristinare il sopralluogo: ${errore.message}`);
      }
    });
  }

  async function eliminaDefinitivamente(sopralluogo, bottone) {
    if (!confirm('Eliminare definitivamente questo sopralluogo? L\'operazione non è reversibile.')) {
      return;
    }
    await eseguiConBottone(bottone, async () => {
      bottone.textContent = 'Eliminazione…';
      try {
        await db.eliminaSopralluogo(sopralluogo.id);
        // Best-effort, non attesa: la cancellazione locale (irreversibile per l'utente) non deve
        // dipendere dalla rete o da Supabase, che al più lascerà qualche file orfano nel bucket.
        fotoSync.eliminaFotoDiSopralluoghi([sopralluogo]);
        cestinoCache = cestinoCache.filter((s) => s.id !== sopralluogo.id);
        render();
      } catch (errore) {
        alert(`Impossibile eliminare il sopralluogo: ${errore.message}`);
      }
    });
  }

  function creaVoce(sopralluogo) {
    const li = document.createElement('li');
    li.className = 'storico-voce';

    const info = document.createElement('div');
    info.className = 'storico-info';

    const titolo = document.createElement('strong');
    titolo.textContent = sopralluogo.punto_vendita;

    const dettaglio = document.createElement('span');
    dettaglio.textContent = `${sopralluogo.indirizzo_punto_vendita || ''} · eliminato il ${formattaData(sopralluogo.eliminato_il)}`;

    info.appendChild(titolo);
    info.appendChild(dettaglio);

    const azioni = document.createElement('div');
    azioni.className = 'storico-azioni';

    const bottoneRipristina = document.createElement('button');
    bottoneRipristina.type = 'button';
    bottoneRipristina.className = 'btn-secondario';
    bottoneRipristina.textContent = 'Ripristina';
    bottoneRipristina.addEventListener('click', () => ripristina(sopralluogo, bottoneRipristina));

    const bottoneEliminaDefinitivo = document.createElement('button');
    bottoneEliminaDefinitivo.type = 'button';
    bottoneEliminaDefinitivo.className = 'btn-secondario btn-elimina';
    bottoneEliminaDefinitivo.textContent = 'Elimina definitivamente';
    bottoneEliminaDefinitivo.addEventListener('click', () => eliminaDefinitivamente(sopralluogo, bottoneEliminaDefinitivo));

    azioni.appendChild(bottoneRipristina);
    azioni.appendChild(bottoneEliminaDefinitivo);

    li.appendChild(info);
    li.appendChild(azioni);
    return li;
  }

  function init() {
    router.onEnter('trash', ricarica);
  }

  return { init };
})();

/**
 * Installazione PWA: mostra l'azione solo quando il browser la supporta.
 * Su iPhone/iPad, dove non esiste beforeinstallprompt, mostra l'istruzione nativa "Condividi → Home".
 */
const installazioneApp = (() => {
  const card = document.getElementById('dashboard-install-card');
  const title = document.getElementById('dashboard-install-title');
  const copy = document.getElementById('dashboard-install-copy');
  let richiestaInstallazione = null;
  let inizializzato = false;

  function standalone() {
    return window.matchMedia?.('(display-mode: standalone)').matches || window.navigator.standalone === true;
  }

  function dispositivoIOS() {
    return /iPad|iPhone|iPod/.test(navigator.userAgent) ||
      (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  }

  function aggiornaVisibilita() {
    if (!card) return;
    if (standalone()) {
      card.hidden = true;
      return;
    }
    if (richiestaInstallazione) {
      title.textContent = 'Installa l\'app';
      copy.textContent = 'Aggiungila al dispositivo per aprirla come un’app.';
      card.hidden = false;
      return;
    }
    if (dispositivoIOS()) {
      title.textContent = 'Aggiungi alla Home';
      copy.textContent = 'Aprila dalla schermata Home come una normale app.';
      card.hidden = false;
      return;
    }
    card.hidden = true;
  }

  async function installa() {
    if (standalone()) {
      card.hidden = true;
      return;
    }
    if (richiestaInstallazione) {
      const richiesta = richiestaInstallazione;
      richiestaInstallazione = null;
      try {
        await richiesta.prompt();
        await richiesta.userChoice;
      } catch (errore) {
        console.warn('Installazione PWA non completata:', errore);
      }
      aggiornaVisibilita();
      return;
    }
    if (dispositivoIOS()) {
      mostraAvvisoNonBloccante('Su iPhone/iPad: premi Condividi e poi “Aggiungi alla schermata Home”.');
    }
  }

  function init() {
    if (inizializzato || !card) return;
    inizializzato = true;
    window.addEventListener('beforeinstallprompt', (event) => {
      event.preventDefault();
      richiestaInstallazione = event;
      aggiornaVisibilita();
    });
    window.addEventListener('appinstalled', () => {
      richiestaInstallazione = null;
      card.hidden = true;
    });
    card.addEventListener('click', installa);
    aggiornaVisibilita();
  }

  return { init };
})();

/**
 * Dashboard operativa con statistiche reali lette da IndexedDB.
 * I dati restano local-first: dopo il sync vengono ridisegnati usando lo stesso archivio locale
 * che alimenta Storico, quindi funzionano anche offline.
 */
const dashboardScreen = (() => {
  const totale = document.getElementById('dashboard-kpi-totali');
  const aperti = document.getElementById('dashboard-kpi-aperti');
  const completati = document.getElementById('dashboard-kpi-completati');
  const mese = document.getElementById('dashboard-kpi-mese');
  const lista = document.getElementById('dashboard-recent-list');
  const vuoto = document.getElementById('dashboard-recent-empty');
  const resumePanel = document.getElementById('dashboard-resume-panel');
  const resumeTitle = document.getElementById('dashboard-resume-title');
  const resumeMeta = document.getElementById('dashboard-resume-meta');
  const resumeButton = document.getElementById('dashboard-resume-button');
  let sopralluogoDaRiprendere = null;
  let aggiornamentoInCorso = null;

  function homeVisibile() {
    const home = document.getElementById('screen-home');
    return !!home && !home.hidden && document.body.dataset.authenticated === 'true';
  }

  function dataRiferimento(sopralluogo) {
    const valore = sopralluogo.data_sopralluogo || sopralluogo.data || sopralluogo.aggiornato_il;
    const data = valore ? new Date(valore) : null;
    return data && !Number.isNaN(data.getTime()) ? data : null;
  }

  function formattaData(sopralluogo) {
    const data = dataRiferimento(sopralluogo);
    return data ? data.toLocaleDateString('it-IT', { day: '2-digit', month: 'short', year: 'numeric' }) : 'Data non indicata';
  }

  function eDelMeseCorrente(sopralluogo) {
    const data = dataRiferimento(sopralluogo);
    if (!data) return false;
    const oggi = new Date();
    return data.getFullYear() === oggi.getFullYear() && data.getMonth() === oggi.getMonth();
  }

  function creaRiga(sopralluogo) {
    const riga = document.createElement('article');
    riga.className = 'dashboard-recent-row';

    const chiuso = sopralluogoChiuso(sopralluogo);
    const stato = chiuso ? 'Chiusa' : 'Da completare';
    const statoClass = chiuso ? 'is-complete' : 'is-open';

    const icona = document.createElement('span');
    icona.className = 'dashboard-recent-icon';
    icona.textContent = chiuso ? '✓' : '•';

    const info = document.createElement('div');
    info.className = 'dashboard-recent-info';
    const titolo = document.createElement('strong');
    titolo.textContent = sopralluogo.punto_vendita || 'Sopralluogo senza sede';
    if (checklistIsDvr(sopralluogo.checklist_id)) {
      const etichettaDvr = document.createElement('span');
      etichettaDvr.className = 'etichetta-dvr';
      etichettaDvr.textContent = 'DVR';
      titolo.append(' ', etichettaDvr);
    }
    const dettaglio = document.createElement('span');
    const pezzi = [
      sopralluogo.indirizzo_punto_vendita,
      sopralluogo.tecnico,
      formattaData(sopralluogo)
    ].filter(Boolean);
    dettaglio.textContent = pezzi.join(' · ');
    info.append(titolo, dettaglio);

    const badge = document.createElement('span');
    badge.className = `dashboard-recent-status ${statoClass}`;
    badge.textContent = stato;

    riga.append(icona, info, badge);
    return riga;
  }

  function aggiornaRiprendi(sopralluoghi) {
    const utente = appIdentity.current();
    sopralluogoDaRiprendere = utente ? sopralluoghi.find((s) =>
      !sopralluogoChiuso(s) &&
      (s.creato_da_uid === utente.uid || s.ultimo_aggiornamento_da_uid === utente.uid)
    ) : null;

    resumePanel.hidden = !sopralluogoDaRiprendere;
    if (!sopralluogoDaRiprendere) return;
    resumeTitle.textContent = sopralluogoDaRiprendere.punto_vendita || 'Sopralluogo in corso';
    const dettagli = [
      sopralluogoDaRiprendere.indirizzo_punto_vendita,
      formattaData(sopralluogoDaRiprendere)
    ].filter(Boolean);
    resumeMeta.textContent = dettagli.join(' · ');
  }

  async function riprendiUltimo() {
    if (!sopralluogoDaRiprendere) return;
    resumeButton.disabled = true;
    const testo = resumeButton.textContent;
    resumeButton.textContent = 'Apertura…';
    try {
      const fresco = await db.leggiSopralluogo(sopralluogoDaRiprendere.id);
      if (!fresco || fresco.eliminato_il || fresco.eliminato_definitivamente) {
        await aggiorna();
        return;
      }
      const checklist = await checklistEngine.carica(fresco.checklist_id);
      checklistEngine.avvia(checklist, fresco);
      router.navigate('compilazione');
      compilazioneScreen.renderDomandaCorrente();
    } catch (errore) {
      console.error('Dashboard: impossibile riprendere il sopralluogo.', errore);
      mostraAvvisoNonBloccante('Impossibile aprire il sopralluogo. Riprova dallo Storico.');
    } finally {
      resumeButton.disabled = false;
      resumeButton.textContent = testo;
    }
  }

  async function aggiorna() {
    if (aggiornamentoInCorso) return aggiornamentoInCorso;
    aggiornamentoInCorso = (async () => {
      try {
        const sopralluoghi = await db.elencaSopralluoghi();
        const chiusi = sopralluoghi.filter(sopralluogoChiuso).length;
        aggiornaRiprendi(sopralluoghi);
        totale.textContent = String(sopralluoghi.length);
        completati.textContent = String(chiusi);
        aperti.textContent = String(sopralluoghi.length - chiusi);
        mese.textContent = String(sopralluoghi.filter(eDelMeseCorrente).length);

        lista.replaceChildren();
        const recenti = sopralluoghi.slice(0, 5);
        recenti.forEach((sopralluogo) => lista.appendChild(creaRiga(sopralluogo)));
        vuoto.hidden = recenti.length > 0;
        lista.hidden = recenti.length === 0;
      } catch (errore) {
        console.warn('Dashboard: impossibile aggiornare le statistiche.', errore);
      }
    })().finally(() => { aggiornamentoInCorso = null; });
    return aggiornamentoInCorso;
  }

  function aggiornaSeVisibile() {
    if (homeVisibile()) aggiorna();
  }

  function init() {
    resumeButton.addEventListener('click', riprendiUltimo);
    router.onEnter('home', aggiorna);
    sync.onDatiAggiornati(aggiornaSeVisibile);
    sync.onCambioStato((stato) => {
      if (stato === 'sincronizzato') aggiornaSeVisibile();
    });
    window.addEventListener('focus', aggiornaSeVisibile);
  }

  return { init, aggiorna };
})();

/**
 * Telemetria minima di utilizzo: registra accessi/heartbeat e stato sync sul backend interno.
 * Non invia password, token, risposte, note o foto.
 */
const telemetriaUso = (() => {
  let inizializzata = false;
  let accessoInviato = false;
  let timer = null;
  let ultimoInvio = 0;

  async function payload(evento) {
    const dettaglio = typeof sync.diagnosticaInAttesa === 'function'
      ? await sync.diagnosticaInAttesa()
      : { ...sync.dettaglioInAttesa(), diagnostica: [] };
    return {
      event: evento,
      syncState: sync.statoAttuale(),
      pendingData: dettaglio.dati || 0,
      pendingPhotos: dettaglio.foto || 0,
      pendingCloud: dettaglio.erroreCloud || 0,
      pendingErrors: dettaglio.erroriDati || 0,
      diagnostics: dettaglio.diagnostica || [],
      clientBuild: document.body.dataset.build || ''
    };
  }

  async function invia(evento = 'heartbeat') {
    if (!navigator.onLine || !appIdentity.current() || typeof appIdentity.trackUsage !== 'function') return;
    try {
      await appIdentity.trackUsage(await payload(evento));
      ultimoInvio = Date.now();
    } catch (error) {
      console.warn('Telemetria utilizzo non inviata; verrà ritentata.', error);
    }
  }

  function programma() {
    clearTimeout(timer);
    timer = setTimeout(() => {
      if (Date.now() - ultimoInvio > 15000) invia('heartbeat');
    }, 1800);
  }

  function init() {
    if (inizializzata) return;
    inizializzata = true;
    if (!accessoInviato) { accessoInviato = true; invia('access'); }
    sync.onCambioStato(programma);
    window.addEventListener('online', programma);
    window.addEventListener('focus', programma);
    setInterval(() => invia('heartbeat'), 5 * 60 * 1000);
  }

  return { init, invia };
})();

/**
 * Indicatore di connessione + sincronizzazione fisso nell'header, visibile in ogni schermata
 * (l'header non fa parte di #screens e non viene mai nascosto dal router). Riflette sia lo
 * stato online/offline del browser sia lo stato della sincronizzazione con Firestore (sync.js).
 */
const connessioneIndicatore = (() => {
  const contenitore = document.getElementById('stato-connessione');
  const testo = document.getElementById('stato-connessione-testo');

  const ETICHETTE = {
    offline: 'Offline - modifiche salvate sul dispositivo',
    sincronizzando: 'Sincronizzazione in corso…',
    sincronizzato: 'Sincronizzato'
  };

  function aggiorna() {
    const stato = navigator.onLine ? sync.statoAttuale() : 'offline';
    contenitore.classList.toggle('is-clickable', stato === 'parziale' && navigator.onLine);
    contenitore.title = stato === 'parziale' && navigator.onLine ? 'Clicca per riprovare la sincronizzazione' : '';
    contenitore.classList.toggle('is-offline', stato === 'offline');
    contenitore.classList.toggle('is-sincronizzando', stato === 'sincronizzando');
    if (stato === 'parziale') {
      const dettaglio = typeof sync.dettaglioInAttesa === 'function'
        ? sync.dettaglioInAttesa()
        : { dati: sync.elementiInAttesa(), foto: 0, erroreCloud: 0 };
      const parti = [];
      if (dettaglio.dati) parti.push(`${dettaglio.dati} sopralluoghi`);
      if (dettaglio.foto) parti.push(`${dettaglio.foto} foto`);
      if (dettaglio.erroreCloud) parti.push('cloud da ritentare');
      testo.textContent = `Sincronizzazione parziale: ${parti.join(' · ') || 'verifica in corso'}`;
    } else {
      testo.textContent = ETICHETTE[stato] || ETICHETTE.offline;
    }
  }

  async function ritentaSincronizzazione() {
    if (!navigator.onLine) {
      aggiorna();
      return;
    }
    contenitore.classList.add('is-retrying');
    testo.textContent = 'Riprovo la sincronizzazione…';
    try {
      await sync.sincronizzaCompleto();
    } finally {
      contenitore.classList.remove('is-retrying');
      aggiorna();
    }
  }

  function init() {
    contenitore.setAttribute('role', 'button');
    contenitore.setAttribute('tabindex', '0');
    contenitore.title = 'Clicca per riprovare la sincronizzazione';
    contenitore.addEventListener('click', ritentaSincronizzazione);
    contenitore.addEventListener('keydown', (evento) => {
      if (evento.key === 'Enter' || evento.key === ' ') {
        evento.preventDefault();
        ritentaSincronizzazione();
      }
    });
    aggiorna();
    window.addEventListener('online', aggiorna);
    window.addEventListener('offline', aggiorna);
    sync.onCambioStato(aggiorna);
    contenitore.addEventListener('click', async () => {
      if (!navigator.onLine || sync.statoAttuale() !== 'parziale') return;
      testo.textContent = 'Riprovo la sincronizzazione…';
      await sync.sincronizzaCompleto();
      aggiorna();
      telemetriaUso.invia('heartbeat');
    });
  }

  return { init };
})();

/**
 * Schermata Impostazioni: elenco in sola lettura delle checklist disponibili (PROJECT.md §7.9).
 * I loghi (Colligo Ingegneria + un logo per cliente) sono fissi e bundled in assets/, non più
 * configurabili da qui: vedi pdf.js.
 */
const impostazioniScreen = (() => {
  const listaChecklist = document.getElementById('lista-checklist-disponibili');

  async function popolaChecklistDisponibili() {
    const response = await fetch('checklists/index.json');
    const { checklists } = await response.json();
    listaChecklist.innerHTML = '';
    checklists.forEach(({ titolo, id }) => {
      const li = document.createElement('li');
      li.textContent = `${titolo} (${id}.json)`;
      listaChecklist.appendChild(li);
    });
  }

  function init() {
    router.onEnter('settings', () => {
      if (!appIdentity.isAdmin()) { router.navigate('home'); return; }
      popolaChecklistDisponibili();
    });
  }

  return { init };
})();

let appAutenticataAvviata = false;
async function inizializzaAppAutenticata() {
  if (appAutenticataAvviata || !appIdentity.current()) return;
  appAutenticataAvviata = true;
  dashboardScreen.init();
  router.init();
  connessioneIndicatore.init();
  nuovoSopralluogoScreen.init();
  importPreviewScreen.init();
  compilazioneScreen.init();
  altriAspettiScreen.init();
  riepilogoScreen.init();
  storicoScreen.init();
  duplicaDialog.init();
  anagraficaDialog.init();
  cestinoScreen.init();
  impostazioniScreen.init();
  accountScreens.init();
  fotoSync.init();
  telemetriaUso.init();

  // Never purge legacy data during startup/recovery. Trash removal remains explicit.
  await sync.init();
  telemetriaUso.invia('heartbeat');
  await dashboardScreen.aggiorna();
}

window.addEventListener('account:authenticated', inizializzaAppAutenticata);
document.addEventListener('DOMContentLoaded', async () => {
  installazioneApp.init();
  if (await appIdentity.ready()) await inizializzaAppAutenticata();
});
