/**
 * Local-first synchronization: IndexedDB commits before any cloud request. Firestore is
 * the live transport, Supabase stores photo blobs. Missing remote documents are uploaded,
 * never interpreted as a deletion. Transactions merge individual questions, photo IDs and
 * timestamped metadata; snapshot application does not emit local mutation notifications.
 */
const sync = (() => {
  const COLLECTION = 'sopralluoghi';

  let firestoreDb = null;
  let statoAttuale = 'offline';
  const listenerStato = [];
  const listenerDatiAggiornati = [];

  function online() {
    return navigator.onLine;
  }

  /** Riusa l'unica istanza Firestore preparata da firebase-config.js prima di Auth. */
  function inizializzaFirebase() {
    if (firestoreDb) return firestoreDb;
    if (typeof firebase === 'undefined' || typeof firebaseConfig === 'undefined') {
      console.warn('Sync: SDK Firebase o firebase-config.js non caricati, sincronizzazione disabilitata.');
      return null;
    }
    if (typeof firebaseClient !== 'undefined' && firebaseClient?.firestore) {
      firestoreDb = firebaseClient.firestore();
      return firestoreDb;
    }
    // Fallback solo per harness/test isolati che caricano sync.js senza firebase-config.js.
    if (!firebase.apps.length) firebase.initializeApp(firebaseConfig);
    firestoreDb = firebase.firestore();
    return firestoreDb;
  }

  function impostaStato(nuovo) {
    statoAttuale = nuovo;
    listenerStato.forEach((callback) => callback(statoAttuale));
  }

  function onCambioStato(callback) {
    listenerStato.push(callback);
  }

  function onDatiAggiornati(callback) {
    listenerDatiAggiornati.push(callback);
  }

  function notificaDatiAggiornati() {
    listenerDatiAggiornati.forEach((callback) => callback());
  }

  function timestampDi(sopralluogo) {
    return new Date(sopralluogo.aggiornato_il || sopralluogo.data || 0).getTime() || 0;
  }

  // --- Funzioni pure di conversione/merge (nessuna chiamata a IndexedDB/Firestore: testabili in isolamento) ---

  /**
   * Converte "risposte" nel formato mappa domanda_id -> risposta usato per il confronto/merge.
   * Il formato locale atteso è un Array (IndexedDB, vedi db.js), ma alcuni sopralluoghi scaricati
   * da Firestore per la prima volta (db.applicaSopralluogoRemoto, che salva il record così com'è)
   * finiscono con "risposte" già in formato mappa: qui si accetta anche quel caso, riusando le
   * chiavi (domanda_id) così come sono invece di ricostruirle con Object.values, per non perdere
   * l'associazione domanda_id se una risposta ne fosse priva. null/undefined diventano mappa
   * vuota; un tipo realmente inatteso viene segnalato (console.warn) e trattato come vuoto, senza
   * interrompere la sincronizzazione.
   */
  function arrayRisposteInMappa(risposte) {
    if (risposte == null) {
      return {};
    }
    if (Array.isArray(risposte)) {
      const mappa = {};
      risposte.forEach((risposta) => {
        mappa[risposta.domanda_id] = risposta;
      });
      return mappa;
    }
    if (typeof risposte === 'object') {
      return { ...risposte };
    }
    console.warn('Sync: formato "risposte" inatteso, ignorato:', typeof risposte, risposte);
    return {};
  }

  function mappaRisposteInArray(risposteMappa) {
    // Nei record legacy domanda_id può esistere solo nella chiave della mappa Firestore.
    // La reinseriamo nell'oggetto così la risposta resta associata alla domanda anche in locale.
    return Object.entries(risposteMappa || {}).map(([chiave, risposta]) => {
      if (!risposta || typeof risposta !== 'object') return risposta;
      if (risposta.domanda_id !== null && risposta.domanda_id !== undefined) return risposta;
      const numero = Number(chiave);
      return { ...risposta, domanda_id: Number.isNaN(numero) ? chiave : numero };
    });
  }

  function timestampRisposta(risposta, fallback) {
    if (!risposta) {
      return -Infinity;
    }
    const t = risposta.aggiornato_il ? Date.parse(risposta.aggiornato_il) : NaN;
    return Number.isNaN(t) ? fallback : t;
  }

  function snapshotRisposta(risposta) {
    const { versioni_precedenti, ...snapshot } = risposta;
    return snapshot;
  }

  function contenutoRisposta(risposta) {
    const { aggiornato_il, _base_aggiornato_il, ...contenuto } = snapshotRisposta(risposta);
    return stabile(contenuto);
  }

  /** Keep overwritten values recoverable; repeated snapshots do not grow the history. */
  function conservaVersioni(vincente, altra) {
    const versioni = [...(vincente.versioni_precedenti || []), ...(altra.versioni_precedenti || [])];
    const sequenziale = vincente._base_aggiornato_il && vincente._base_aggiornato_il === altra.aggiornato_il;
    if (!sequenziale && contenutoRisposta(vincente) !== contenutoRisposta(altra)) versioni.push(snapshotRisposta(altra));
    const corrente = contenutoRisposta(vincente);
    const perContenuto = new Map();
    for (const versione of versioni) {
      const snapshot = snapshotRisposta(versione), chiave = contenutoRisposta(snapshot);
      if (chiave === corrente) continue;
      const precedente = perContenuto.get(chiave);
      if (!precedente || stabile(snapshot) > stabile(precedente)) perContenuto.set(chiave, snapshot);
    }
    const storia = [...perContenuto.values()].sort((a, b) => stabile(a).localeCompare(stabile(b)));
    return storia.length ? { ...vincente, versioni_precedenti: storia } : vincente;
  }

  /**
   * Unisce le risposte locali (array, formato IndexedDB) con quelle remote (mappa domanda_id ->
   * risposta, formato Firestore) domanda per domanda: le domande presenti da un solo lato si
   * tengono comunque, quelle presenti da entrambi i lati sono decise dal "aggiornato_il" più
   * recente della singola risposta ("fallbackLocale"/"fallbackRemoto" coprono le risposte
   * pre-esistenti a questa modifica, senza ancora un aggiornato_il proprio: trattate come vecchie
   * quanto il documento — locale o remoto — che le conteneva).
   *
   * Ritorna { array, daScrivereRemoto, cambiatoLocale }: "array" è l'elenco unito nel formato
   * locale; "daScrivereRemoto" è la (sola) mappa delle voci dove ha vinto il lato locale con un
   * valore diverso da quello remoto attuale (da scrivere su Firestore); "cambiatoLocale" indica
   * se il locale ha bisogno di essere aggiornato con "array".
   */
  function unisciRisposte(risposteLocaliArray, risposteRemoteMappa, fallbackLocale, fallbackRemoto) {
    const localiMappa = arrayRisposteInMappa(risposteLocaliArray);
    const remoteMappa = arrayRisposteInMappa(risposteRemoteMappa);
    const tuttiId = new Set([...Object.keys(localiMappa), ...Object.keys(remoteMappa)]);

    const mappaUnita = {};
    const daScrivereRemoto = {};
    let cambiatoLocale = false;

    tuttiId.forEach((id) => {
      const loc = localiMappa[id];
      const rem = remoteMappa[id];

      if (loc && !rem) {
        mappaUnita[id] = loc;
        daScrivereRemoto[id] = loc;
        return;
      }
      if (!loc && rem) {
        mappaUnita[id] = rem;
        cambiatoLocale = true;
        return;
      }

      const tsLoc = timestampRisposta(loc, fallbackLocale);
      const tsRem = timestampRisposta(rem, fallbackRemoto);
      const localeVince = tsLoc > tsRem || (tsLoc === tsRem && stabile(snapshotRisposta(loc)) >= stabile(snapshotRisposta(rem)));
      const unita = conservaVersioni(localeVince ? loc : rem, localeVince ? rem : loc);
      mappaUnita[id] = unita;
      if (stabile(unita) !== stabile(rem)) daScrivereRemoto[id] = unita;
      if (stabile(unita) !== stabile(loc)) cambiatoLocale = true;
    });

    return { array: mappaRisposteInArray(mappaUnita), daScrivereRemoto, cambiatoLocale };
  }

  /**
   * Unisce foto_url locale e remoto (mappa fotoId -> {url, path}) per semplice unione delle
   * chiavi: a differenza delle risposte, non serve un confronto per timestamp perché ogni fotoId
   * è generato localmente (crypto.randomUUID, vedi db.salvaFoto) e non può mai collidere fra due
   * dispositivi diversi.
   */
  function unisciFotoUrl(fotoUrlLocale, fotoUrlRemoto) {
    const locale = fotoUrlLocale || {};
    const remoto = fotoUrlRemoto || {};
    const mappa = { ...remoto, ...locale };

    const daScrivereRemoto = {};
    Object.keys(locale).forEach((id) => {
      if (!(id in remoto)) {
        daScrivereRemoto[id] = locale[id];
      }
    });

    let cambiatoLocale = false;
    Object.keys(remoto).forEach((id) => {
      if (!(id in locale)) {
        cambiatoLocale = true;
      }
    });

    return { mappa, daScrivereRemoto, cambiatoLocale };
  }

  /** Campi "whole-value" di un sopralluogo (tutto tranne risposte/foto_url, gestiti a parte con un merge per chiave, e foto, mai presente su Firestore). */
  function estraiMetadati(sopralluogo) {
    const { foto, risposte, foto_url, ...resto } = sopralluogo;
    return resto;
  }

  // Stable comparison also makes equal-timestamp conflicts converge on every device.
  function stabile(value) {
    if (Array.isArray(value)) return '[' + value.map(stabile).join(',') + ']';
    if (value && typeof value === 'object') return '{' + Object.keys(value).sort().map(k => JSON.stringify(k) + ':' + stabile(value[k])).join(',') + '}';
    return JSON.stringify(value);
  }

  function unisciDocumenti(locale, remoto) {
    if (!locale) return { ...remoto, risposte: mappaRisposteInArray(arrayRisposteInMappa(remoto.risposte)) };
    if (!remoto) return { ...locale };
    const risultato = { ...locale };
    const tempi = { ...(locale.campi_aggiornati || {}) };
    const esclusi = new Set(['foto', 'risposte', 'foto_url', 'campi_aggiornati', '_sync_rev']);
    for (const k of new Set([...Object.keys(locale), ...Object.keys(remoto)])) {
      if (esclusi.has(k)) continue;
      const tl = Date.parse(locale.campi_aggiornati?.[k] || locale.aggiornato_il || locale.data) || 0;
      const tr = Date.parse(remoto.campi_aggiornati?.[k] || remoto.aggiornato_il || remoto.data) || 0;
      if (k in remoto && (!(k in locale) || tr > tl || (tr === tl && stabile(remoto[k]) > stabile(locale[k])))) {
        risultato[k] = remoto[k];
        tempi[k] = remoto.campi_aggiornati?.[k] || remoto.aggiornato_il || remoto.data || new Date(0).toISOString();
      } else if (k in locale) {
        tempi[k] = locale.campi_aggiornati?.[k] || locale.aggiornato_il || locale.data || new Date(0).toISOString();
      }
    }
    risultato.campi_aggiornati = tempi;
    const risposteConTempi = s => Object.fromEntries(Object.entries(arrayRisposteInMappa(s.risposte)).map(([id, r]) => [id, {
      ...r, domanda_id: r.domanda_id ?? (Number.isNaN(Number(id)) ? id : Number(id)),
      aggiornato_il: r.aggiornato_il || s.aggiornato_il || s.data || new Date(0).toISOString()
    }]));
    risultato.risposte = unisciRisposte(risposteConTempi(locale), risposteConTempi(remoto), 0, 0).array;
    risultato.foto_url = unisciFotoUrl(locale.foto_url, remoto.foto_url).mappa;
    return risultato;
  }

  function datiCloud(s) {
    const { foto, _sync_rev, ...record } = s;
    return JSON.parse(JSON.stringify({ ...record, risposte: arrayRisposteInMappa(s.risposte) }));
  }

  // Exact per-question fields: never replace the complete answers/photos map.
  function differenze(unito, remoto) {
    const patch = {}, campi = [];
    for (const [k, v] of Object.entries(datiCloud(unito))) {
      if (['risposte', 'foto_url', 'campi_aggiornati'].includes(k)) {
        for (const [id, valore] of Object.entries(v || {})) {
          if (stabile(valore) === stabile(remoto?.[k]?.[id])) continue;
          (patch[k] ||= {})[id] = valore;
          campi.push(new firebase.firestore.FieldPath(k, id));
        }
      } else if (stabile(v) !== stabile(remoto?.[k])) {
        patch[k] = v;
        campi.push(new firebase.firestore.FieldPath(k));
      }
    }
    return { patch, campi };
  }

  let sincronizzazioneInCorso = null;
  let completoInCorso = null;
  let unsubscribe = null;
  let inizializzato = false;
  let datiVerificati = false;
  let attesaFoto = 0;
  let erroreDati = false;
  let retry = null;
  const pendenti = new Map();
  const erroriPendenti = new Map();
  const invii = new Map();
  let codaSnapshot = Promise.resolve();

  function dettaglioInAttesa() {
    return { dati: pendenti.size, foto: attesaFoto, erroreCloud: erroreDati ? 1 : 0, erroriDati: erroriPendenti.size };
  }

  async function diagnosticaInAttesa() {
    const dettaglio = dettaglioInAttesa();
    const diagnostica = [];
    for (const id of Array.from(pendenti.keys()).slice(0, 8)) {
      let record = null;
      try { record = await db.leggiSopralluogo(id); } catch (_) {}
      diagnostica.push({ id, stato: record?.stato || '', errore: erroriPendenti.get(id) || '' });
    }
    return { ...dettaglio, diagnostica };
  }

  function elementiInAttesa() {
    const dettaglio = dettaglioInAttesa();
    return dettaglio.dati + dettaglio.foto + dettaglio.erroreCloud;
  }

  function riconciliaPendentiLocali(locali) {
    const perId = new Map((locali || []).map((record) => [record.id, record]));
    for (const id of Array.from(pendenti.keys())) {
      const record = perId.get(id);
      if (!record || !record._sync_rev) {
        pendenti.delete(id);
        erroriPendenti.delete(id);
      }
    }
    (locali || []).filter((record) => record._sync_rev).forEach((record) => pendenti.set(record.id, true));
  }

  async function contaFotoPendentiReali() {
    if (typeof fotoSync !== 'undefined' && typeof fotoSync.contaFotoInSospeso === 'function') {
      return fotoSync.contaFotoInSospeso();
    }
    return (await db.elencaFotoSenzaUrl()).length;
  }

  async function riconciliaAtteseFinali() {
    // Riconta sempre dal dato persistito reale. In questo modo un vecchio elemento rimasto
    // soltanto nella mappa in memoria non può lasciare il badge "in attesa" per tutta la sessione.
    const locali = await db.elencaTuttiSopralluoghi();
    riconciliaPendentiLocali(locali);
    attesaFoto = await contaFotoPendentiReali();
    return dettaglioInAttesa();
  }

  function aggiornaStato() {
    impostaStato(!online() ? 'offline' : completoInCorso || sincronizzazioneInCorso || invii.size ? 'sincronizzando'
      : elementiInAttesa() || !datiVerificati ? 'parziale' : 'sincronizzato');
  }
  function riprovaDopo() {
    if (retry || !online()) return;
    retry = setTimeout(() => { retry = null; sincronizzaCompleto(); }, 10000);
  }
  function conScadenza(promise, ms = 30000) {
    let timer;
    return Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('Timeout sincronizzazione')), ms); })]).finally(() => clearTimeout(timer));
  }

  function remotoNormalizzato(remoto) {
    return { ...remoto, risposte: mappaRisposteInArray(arrayRisposteInMappa(remoto.risposte)) };
  }

  function preparaCreazioneCloud(record) {
    const identita = typeof appIdentity !== 'undefined' ? appIdentity.current() : null;
    if (!identita) return record;
    const adesso = new Date().toISOString();
    const risultato = { ...record, campi_aggiornati: { ...(record.campi_aggiornati || {}) } };

    // Se un record locale sopravvive ma il documento cloud manca, deve poter essere recuperato
    // anche se era stato creato prima dell'introduzione degli account o da un altro dispositivo.
    // Conserviamo l'attribuzione precedente come origine e attribuiamo la "ricreazione cloud"
    // all'utente autenticato che la sta eseguendo, così le Rules non bloccano il recupero.
    if (risultato.creato_da_uid && risultato.creato_da_uid !== identita.uid) {
      risultato.origine_creato_da_uid ||= risultato.creato_da_uid;
      risultato.origine_creato_da_username ||= risultato.creato_da_username || '';
      risultato.origine_creato_da_nome ||= risultato.creato_da_nome || '';
    }
    risultato.creato_da_uid = identita.uid;
    risultato.creato_da_username = identita.username;
    risultato.creato_da_nome = `${identita.nome} ${identita.cognome}`;
    risultato.creato_il ||= risultato.data || risultato.aggiornato_il || adesso;
    risultato.ultimo_aggiornamento_da_uid = identita.uid;
    risultato.ultimo_aggiornamento_da_username = identita.username;
    risultato.ultimo_aggiornamento_da_nome = `${identita.nome} ${identita.cognome}`;
    ['creato_da_uid','creato_da_username','creato_da_nome','creato_il',
     'ultimo_aggiornamento_da_uid','ultimo_aggiornamento_da_username','ultimo_aggiornamento_da_nome']
      .forEach((campo) => { risultato.campi_aggiornati[campo] = adesso; });
    risultato.aggiornato_il ||= adesso;
    risultato.campi_aggiornati.aggiornato_il ||= risultato.aggiornato_il;
    return risultato;
  }


  const CAMPI_ATTORE = [
    'ultimo_aggiornamento_da_uid',
    'ultimo_aggiornamento_da_username',
    'ultimo_aggiornamento_da_nome'
  ];
  const CAMPI_CREAZIONE = [
    'creato_da_uid', 'creato_da_username', 'creato_da_nome', 'creato_il',
    'origine_creato_da_uid', 'origine_creato_da_username', 'origine_creato_da_nome'
  ];

  const CAMPI_SOLO_TRACCIAMENTO = new Set([
    'aggiornato_il', 'campi_aggiornati', ...CAMPI_ATTORE, ...CAMPI_CREAZIONE
  ]);

  function pulisciContenutoOperativo(value) {
    if (value == null || value === '') return undefined;
    if (Array.isArray(value)) {
      const array = value.map(pulisciContenutoOperativo).filter((item) => item !== undefined);
      return array.length ? array : undefined;
    }
    if (typeof value === 'object') {
      const oggetto = {};
      Object.entries(value).forEach(([chiave, contenuto]) => {
        if (CAMPI_SOLO_TRACCIAMENTO.has(chiave)) return;
        const pulito = pulisciContenutoOperativo(contenuto);
        if (pulito !== undefined) oggetto[chiave] = pulito;
      });
      return Object.keys(oggetto).length ? oggetto : undefined;
    }
    return value;
  }

  function contenutoOperativo(sopralluogo) {
    return pulisciContenutoOperativo(datiCloud(sopralluogo || {})) || {};
  }

  function haDifferenzeOperative(unito, remoto) {
    return stabile(contenutoOperativo(unito)) !== stabile(contenutoOperativo(remoto || {}));
  }

  function preparaAggiornamentoCloud(record, remoto) {
    const identita = typeof appIdentity !== 'undefined' ? appIdentity.current() : null;
    if (!identita) return record;
    const adesso = new Date().toISOString();
    const risultato = { ...record, campi_aggiornati: { ...(record.campi_aggiornati || {}) } };

    CAMPI_CREAZIONE.forEach((campo) => {
      if (remoto && Object.prototype.hasOwnProperty.call(remoto, campo)) risultato[campo] = remoto[campo];
    });

    risultato.ultimo_aggiornamento_da_uid = identita.uid;
    risultato.ultimo_aggiornamento_da_username = identita.username;
    risultato.ultimo_aggiornamento_da_nome = `${identita.nome} ${identita.cognome}`;
    risultato.aggiornato_il = adesso;
    [...CAMPI_ATTORE, 'aggiornato_il'].forEach((campo) => {
      risultato.campi_aggiornati[campo] = adesso;
    });
    return risultato;
  }

  /**
   * Via di autoriparazione per vecchie revisioni locali che non passano più come patch
   * incrementale: rilegge il server, unisce per domanda/foto e scrive con merge:true.
   * Non cancella mai il dato locale e non perde modifiche più recenti di altri tecnici.
   */
  async function inviaRiparazioneCompleta(ref, locale) {
    return conScadenza(firestoreDb.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      const remoto = snap.exists ? { ...snap.data(), id: locale.id } : null;
      let record;
      let soloPulizia = false;
      if (!remoto) {
        record = preparaCreazioneCloud(unisciDocumenti(locale, null));
      } else {
        const unito = unisciDocumenti(locale, remoto);
        if (haDifferenzeOperative(unito, remoto)) record = preparaAggiornamentoCloud(unito, remoto);
        else { record = remotoNormalizzato(remoto); soloPulizia = true; }
      }
      if (!soloPulizia) tx.set(ref, datiCloud(record), { merge: true });
      return { record, soloPulizia };
    }));
  }

  async function applicaRemoto(remoto) {
    // Se non esiste una revisione locale esplicitamente pendente, il server è autorevole.
    // Questo evita che differenze di normalizzazione/cache di un dispositivo passivo vengano
    // rispedite al cloud come false modifiche (e poi rifiutate dalle Rules multiutente).
    const esito = await db.unisciSopralluogoRemoto(remoto, (locale, server) =>
      locale?._sync_rev ? unisciDocumenti(locale, server) : remotoNormalizzato(server)
    );
    if (esito.cambiato) notificaDatiAggiornati();
    return esito.record;
  }

  function invia(id) {
    if (invii.has(id)) return invii.get(id);
    if (!online() || !inizializzaFirebase()) { aggiornaStato(); return Promise.resolve(false); }
    const lavoro = (async () => {
      try {
        let ancora;
        do {
          const locale = await db.leggiSopralluogo(id);
          if (!locale) {
            pendenti.delete(id);
            return true;
          }
          const rev = locale._sync_rev;
          const ref = firestoreDb.collection(COLLECTION).doc(id);
          let esitoTx;
          let tentativoAuth = 0;
          while (true) {
            try {
              esitoTx = await conScadenza(firestoreDb.runTransaction(async tx => {
            const snap = await tx.get(ref);
            const remoto = snap.exists ? { ...snap.data(), id } : null;
            const haRevisioneLocale = !!locale._sync_rev;
            let record;
            let soloPulizia = false;

            if (!remoto) {
              record = preparaCreazioneCloud(unisciDocumenti(locale, null));
            } else if (haRevisioneLocale) {
              const unito = unisciDocumenti(locale, remoto);
              if (haDifferenzeOperative(unito, remoto)) {
                record = preparaAggiornamentoCloud(unito, remoto);
              } else {
                record = remotoNormalizzato(remoto);
                soloPulizia = true;
              }
            } else {
              record = remotoNormalizzato(remoto);
            }

            const { patch, campi } = (!remoto || (haRevisioneLocale && !soloPulizia))
              ? differenze(record, remoto)
              : { patch: {}, campi: [] };
            if (campi.length) tx.set(ref, patch, { mergeFields: campi });
            return { record, soloPulizia };
              }));
              break;
            } catch (erroreTx) {
              const codiceTx = String(erroreTx && (erroreTx.code || erroreTx.message) || '');
              if (tentativoAuth === 0 && /permission-denied|unauthenticated/i.test(codiceTx)) {
                tentativoAuth += 1;
                const utente = typeof firebase !== 'undefined' && firebase.auth ? firebase.auth().currentUser : null;
                if (utente) {
                  await utente.getIdToken(true);
                  continue;
                }
              }
              // Il refresh token non ha risolto: prova una sola scrittura autoriparante
              // completa. Su errori di rete/timeout lasciamo invece lavorare il retry normale.
              if (!/timeout|unavailable|network|offline|deadline-exceeded/i.test(codiceTx)) {
                try {
                  esitoTx = await inviaRiparazioneCompleta(ref, locale);
                  break;
                } catch (erroreRiparazione) {
                  erroriPendenti.set(id, String(erroreRiparazione && (erroreRiparazione.code || erroreRiparazione.message) || codiceTx || 'errore sincronizzazione'));
                  throw erroreRiparazione;
                }
              }
              throw erroreTx;
            }
          }

          if (esitoTx.soloPulizia) {
            const esito = await db.unisciSopralluogoRemoto(
              esitoTx.record,
              (corrente, server) => {
                // A no-op cleanup only acknowledges the revision actually read by the
                // transaction. Preserve and merge any newer local edit made while it ran.
                return corrente?._sync_rev && corrente._sync_rev !== rev
                  ? unisciDocumenti(corrente, server)
                  : remotoNormalizzato(server);
              }
            );
            if (esito.cambiato) notificaDatiAggiornati();
          } else {
            await applicaRemoto(esitoTx.record);
          }
          await db.confermaSincronizzato(id, rev);
          const attuale = await db.leggiSopralluogo(id);
          ancora = !!attuale?._sync_rev;
          if (!ancora) {
            pendenti.delete(id);
            erroriPendenti.delete(id);
          }
        } while (ancora && online());
        return !ancora;
      } catch (errore) {
        pendenti.set(id, true);
        const codice = String(errore && (errore.code || errore.message) || '');
        erroriPendenti.set(id, codice || 'errore sincronizzazione');
        if (/permission-denied|unauthenticated/i.test(codice)) {
          try {
            const utente = typeof firebase !== 'undefined' && firebase.auth ? firebase.auth().currentUser : null;
            if (utente) await utente.getIdToken(true);
          } catch (erroreToken) {
            console.warn('Sync: refresh sessione non riuscito, ritento automaticamente', erroreToken);
          }
        }
        console.warn('Sync: dati conservati sul dispositivo, invio da ritentare', id, errore);
        riprovaDopo();
        return false;
      }
    })();
    invii.set(id, lavoro);
    aggiornaStato();
    lavoro.then(async (ok) => {
      invii.delete(id);
      if (ok && pendenti.has(id)) {
        try {
          const corrente = await db.leggiSopralluogo(id);
          if (corrente?._sync_rev) invia(id);
          else {
            pendenti.delete(id);
            erroriPendenti.delete(id);
          }
        } catch (_) {
          riprovaDopo();
        }
      }
      aggiornaStato();
    });
    return lavoro;
  }

  function alCambiamentoLocale(evento) {
    const id = evento.sopralluogoId || evento.sopralluogo?.id;
    if (!id) return;
    pendenti.set(id, true);
    invia(id);
  }

  // Server documents as last delivered by the live listener. While it is aligned, a full sync
  // reuses it instead of re-reading the whole collection on every focus/visibility change.
  const remotiRealtime = new Map();
  let realtimeAllineato = false;

  function fermaRealtime() {
    if (unsubscribe) unsubscribe();
    unsubscribe = null;
    realtimeAllineato = false;
    remotiRealtime.clear();
  }

  function avviaRealtime() {
    if (unsubscribe || !online()) return;
    const fdb = inizializzaFirebase();
    if (!fdb) return;
    unsubscribe = fdb.collection(COLLECTION).onSnapshot({ includeMetadataChanges: true }, snapshot => {
      // docChanges() is relative to the previous snapshot: skipping a whole snapshot would lose
      // its remote changes. Every change is applied (the merge is idempotent); only the
      // "aligned with the server" flag waits for a snapshot that is not served from cache.
      const cambi = snapshot.docChanges();
      const daServer = !snapshot.metadata.fromCache;
      codaSnapshot = codaSnapshot.then(async () => {
        for (const change of cambi) {
          const id = change.doc.id;
          // Absence/removal on the server NEVER deletes a local inspection: it is re-uploaded.
          if (change.type === 'removed') {
            remotiRealtime.delete(id);
            const locale = await db.leggiSopralluogo(id);
            if (locale) { pendenti.set(locale.id, true); invia(locale.id); }
            continue;
          }
          const remoto = { ...change.doc.data(), id };
          remotiRealtime.set(id, remoto);
          await applicaRemoto(remoto);
        }
        if (daServer && !realtimeAllineato) {
          realtimeAllineato = true;
          // First aligned snapshot: upload anything local the server does not have yet.
          const locali = await db.elencaTuttiSopralluoghi();
          for (const locale of locali) {
            if (locale._sync_rev || !remotiRealtime.has(locale.id)) { pendenti.set(locale.id, true); invia(locale.id); }
          }
        }
        aggiornaStato();
      }).catch(errore => { erroreDati = true; aggiornaStato(); riprovaDopo(); console.warn('Sync snapshot', errore); });
    }, errore => {
      fermaRealtime();
      erroreDati = true;
      aggiornaStato();
      riprovaDopo();
      console.warn('Sync realtime da riconnettere', errore);
    });
  }

  /**
   * verificaServer=false only for the second pass inside sincronizzaCompleto: every explicit
   * trigger re-reads the server, so a silently stalled listener can never hide a document
   * that disappeared from Firestore (it is re-uploaded).
   */
  function sincronizzaTutto({ verificaServer = true } = {}) {
    if (sincronizzazioneInCorso) return sincronizzazioneInCorso;
    sincronizzazioneInCorso = (async () => {
      if (!online() || !inizializzaFirebase()) { datiVerificati = false; return false; }
      try {
        // ALL local records first, including legacy entries and the trash.
        const locali = await db.elencaTuttiSopralluoghi();
        riconciliaPendentiLocali(locali);
        let remoti, nonApplicati = 0, erroriLocali = 0;
        if (!verificaServer && realtimeAllineato && unsubscribe) {
          // The listener already applied every server document it delivered.
          await codaSnapshot;
          remoti = new Map(remotiRealtime);
        } else {
          const snapshot = await conScadenza(firestoreDb.collection(COLLECTION).get({ source: 'server' }));
          remoti = new Map();
          snapshot.forEach(doc => remoti.set(doc.id, { ...doc.data(), id: doc.id }));
          // One malformed remote document must never prevent local records from uploading.
          for (const remoto of remoti.values()) {
            try { await applicaRemoto(remoto); } catch (errore) { nonApplicati++; console.warn('Sync: documento remoto non applicato', remoto.id, errore); }
          }
        }
        const esiti = [];
        for (const locale of locali) {
          try {
            const corrente = await db.leggiSopralluogo(locale.id);
            if (corrente && (!remoti.has(locale.id) || corrente._sync_rev)) {
              pendenti.set(locale.id, true);
              esiti.push(invia(locale.id));
              if (esiti.length % 8 === 0) await Promise.all(esiti);
            } else if (corrente && remoti.has(locale.id)) {
              // Pulisce eventuali "pendenti" rimasti in memoria da un tentativo precedente:
              // senza _sync_rev non c'è nulla da inviare da questo dispositivo.
              pendenti.delete(locale.id);
            }
          } catch (errore) {
            // Never skip the remaining records. Un record illeggibile resta locale e mantiene
            // lo stato parziale tramite erroreCloud, senza trasformarsi in un "pending fantasma".
            erroriLocali += 1;
            pendenti.set(locale.id, true);
            esiti.push(Promise.resolve(false));
            console.warn('Sync: confronto locale/cloud non riuscito, record conservato', locale.id, errore);
          }
        }
        datiVerificati = true;
        erroreDati = nonApplicati > 0 || erroriLocali > 0;
        avviaRealtime();
        return (await Promise.all(esiti)).every(Boolean) && !nonApplicati && !erroriLocali;
      } catch (errore) {
        erroreDati = true;
        console.warn('Sync: cloud non disponibile, dati locali conservati', errore);
        riprovaDopo();
        return false;
      }
    })().finally(() => { sincronizzazioneInCorso = null; aggiornaStato(); });
    aggiornaStato();
    return sincronizzazioneInCorso;
  }

  function sincronizzaCompleto() {
    if (completoInCorso) return completoInCorso;
    completoInCorso = (async () => {
      const primo = await sincronizzaTutto();

      // Su rete mobile più foto possono richiedere più di 12 secondi: ogni richiesta Supabase
      // ha già il proprio timeout, quindi non troncare l'intero ciclo di sincronizzazione.
      if (typeof fotoSync !== 'undefined') {
        try {
          await fotoSync.riprovaInSospeso();
        } catch (erroreFoto) {
          console.warn('Sync foto: upload da ritentare automaticamente', erroreFoto);
        }
      }

      // L'upload foto aggiorna foto_url e crea una revisione locale: questo secondo passaggio
      // porta i riferimenti appena creati su Firestore.
      const secondo = await sincronizzaTutto({ verificaServer: false });

      // Riconta sempre dal dato persistito reale, anche se un altro documento remoto ha dato
      // errore: una singola anomalia cloud non deve impedire l'autoriparazione locale.
      await riconciliaAtteseFinali();

      if (pendenti.size && online()) {
        try {
          const utente = typeof firebase !== 'undefined' && firebase.auth ? firebase.auth().currentUser : null;
          if (utente) await utente.getIdToken(true);
        } catch (_) {}
        const daRitentare = Array.from(pendenti.keys());
        for (const id of daRitentare) {
          if (!invii.has(id)) await invia(id);
        }
        await riconciliaAtteseFinali();

        if (pendenti.size && online()) {
          await sincronizzaTutto({ verificaServer: true });
          await riconciliaAtteseFinali();
        }
      }

      // Scaricare foto già presenti sul cloud serve solo a scaldare la cache locale e non deve
      // lasciare la sincronizzazione bloccata/parziale.
      if (typeof fotoSync !== 'undefined' && online()) {
        fotoSync.recuperaFotoMancanti().catch((erroreFoto) => {
          console.warn('Sync foto: cache remota non ancora completa', erroreFoto);
        });
      }

      return primo && secondo && !elementiInAttesa();
    })().catch(errore => {
      erroreDati = true;
      console.warn('Sync parziale, dati locali conservati', errore);
      return false;
    }).finally(() => {
      completoInCorso = null;
      aggiornaStato();
      if (elementiInAttesa()) riprovaDopo();
      else if (retry) { clearTimeout(retry); retry = null; }
    });
    aggiornaStato();
    return completoInCorso;
  }

  function init() {
    if (inizializzato) return sincronizzaCompleto();
    inizializzato = true;
    db.onCambiamento(alCambiamentoLocale);
    const riprendi = () => { avviaRealtime(); sincronizzaCompleto(); };
    window.addEventListener('online', riprendi);
    window.addEventListener('offline', () => {
      fermaRealtime();
      aggiornaStato();
    });
    window.addEventListener('focus', riprendi);
    window.addEventListener('pagehide', () => {
      fermaRealtime();
      // Close the streaming channel before iOS/WebKit suspends or replaces the document.
      if (firestoreDb) firestoreDb.disableNetwork().catch(() => {});
    });
    window.addEventListener('pageshow', event => {
      if (event.persisted && firestoreDb) firestoreDb.enableNetwork().then(riprendi).catch(() => riprovaDopo());
    });
    document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') riprendi(); });
    if (typeof setInterval === 'function') {
      setInterval(() => {
        if (online() && (statoAttuale === 'parziale' || elementiInAttesa() > 0)) sincronizzaCompleto();
      }, 30000);
    }
    if (typeof fotoSync !== 'undefined') fotoSync.onCambioStato(async () => {
      attesaFoto = await contaFotoPendentiReali();
      aggiornaStato();
      if (attesaFoto) riprovaDopo();
    });
    return sincronizzaCompleto();
  }

  return {
    init, sincronizzaTutto, sincronizzaCompleto, onCambioStato, onDatiAggiornati,
    elementiInAttesa, dettaglioInAttesa, diagnosticaInAttesa, statoAttuale: () => statoAttuale,
    _test: { arrayRisposteInMappa, mappaRisposteInArray, unisciRisposte, unisciFotoUrl, estraiMetadati, timestampDi, unisciDocumenti, stabile, contenutoOperativo, haDifferenzeOperative, preparaAggiornamentoCloud, inviaRiparazioneCompleta, riconciliaPendentiLocali, riconciliaAtteseFinali }
  };
})();
