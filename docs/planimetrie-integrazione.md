# Planimetrie nel Generatore documenti

## Candidato
- Base GitHub main: 5649ff43339c5e41c71772ee715f21b7c895d737 (ROY Carrefour Daily/Express).
- Il Generatore documenti porta solo al modulo Planimetrie; vecchia UI DUVRI ritirata. Nessun dato storico, backend o sorgente DUVRI cancellato. I test unitari storici del markup DUVRI usano fixture congelate, non la schermata operativa.
- Editor Colligo originale adattato allo stile SafetyChecklist. Sigle originali preservate; nessun pittogramma CAD alternativo aggiunto.
- Salvataggio solo locale, nessuna sincronizzazione cloud e nessuna segregazione per account. Su dispositivi condivisi usare profili/browser dedicati ed esportare prima del cambio dispositivo.
- Una singola tavola PDF/immagine per sopralluogo. Il JSON conserva coordinate normalizzate, ritaglio CAD (quando presente), pianta e annotazioni; l'importazione crea una nuova copia. Il PDF è una bozza del rilievo (non una tavola conforme/validata).
- La restituzione tecnica definitiva in DXF/PDF resta nel flusso della skill Colligo con DWG/DXF e libreria segnali.dxf. Non pubblicare la libreria interna nel repository pubblico.
- PEM e DVR potranno essere aggiunti come moduli al catalogo documenti; non sono generatori attivi in questa versione.

## QA locale
- 729/729 test Node della suite principale (esclusa app ore-produttività indipendente). Tre wrapper storici Python ora accettano un interprete esplicito via COLLIGO_QA_PYTHON; non sono stati saltati.
- Browser (Chromium): navigazione, PDF sintetico calibrato, 2 presidi, freccia, punto di affissione, persistenza, JSON/PDF, importazione copia e viewport 390px.
- Offline Chromium: cache shell PWA, apertura editor, caricamento PDF, annotazione e reload senza rete.
- DVR: 7 modelli, generazione PDF multipagina e ZIP; UI e layout 1440/1024/820/768/390px.
- Nessun traffico di produzione durante i test del modulo. Non collaudato su iPad reale, nessun rilascio o merge autorizzato.

## Prossimo gate
Verificare su iPad reale e dispositivo condiviso, completare regressione audit/storico e gate Storage, quindi PR verificata verso main secondo AGENTS.md. I preesistenti smoke browser DUVRI della schermata operativa sono storici e non sono criteri di accettazione per il nuovo catalogo.

## Correzione RC2
Il gate cross-browser RC1 aveva 906/910 esiti positivi; tutte le 4 anomalie erano Firefox, la prima nella riapertura dello storico e le altre tre a cascata, poiché la compilazione non era stata inizializzata. Riprodotto deterministicamente un conflitto: il completamento tardivo di una transazione senza modifiche operative poteva sostituire una nuova revisione locale con il precedente snapshot cloud. La correzione verifica l'identità della revisione dentro il merge atomico; una revisione più recente resta in coda e viene unita al remoto. Test aggiunto: fallisce prima della correzione, passa dopo. 46 verifiche mirate e 730/730 test della suite principale superati in locale. Conferma cross-browser ancora affidata al gate GitHub.

## RC3 - Editor rapido per il sopralluogo
- Caricamento PDF/immagine direttamente dalla schermata iniziale, senza scheda dati obbligatoria. Un nuovo PDF apre un nuovo rilievo senza cancellare quello precedente; un file non valido non sostituisce la pianta.
- Palette laterale (tablet/desktop), inferiore (smartphone), rapidi, categorie, ricerca, conteggio per tipo, annulla, sposta e modifica. Sigle e formato JSON originali invariati; i dati si completano quando necessario, anche dalla finestra di esportazione.
- 730/730 test principali locali, smoke Chromium con caricamento diretto, ricerca, categorie, conteggio, annulla, export, reimportazione, rifiuto PDF invalido, nuova pianta e storico. Smoke offline Chromium positivo. La verifica su iPad reale resta da fare; il PDF esportato resta una bozza.
- Il workflow isolated QA include ora gli smoke del modulo in Chromium, Firefox e WebKit oltre alla suite esistente. Rilascio subordinato a tutti i gate GitHub.
- Compatibilità WebKit: le nuove immagini vengono salvate in IndexedDB come buffer binario con MIME, mentre i vecchi Blob restano leggibili. Verificata la regressione su un rilievo salvato col formato precedente. Smoke Firefox e WebKit locali positivi; prova su iPad reale ancora necessaria.
