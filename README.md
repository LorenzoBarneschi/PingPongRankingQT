# Ping Pong Ranking QT

PWA di classifica Elo ping-pong del Capannone: Arena, Tornei, Storico cercabile, Statistiche con L'Oracolo AI.

- Dati condivisi su Firestore (collezioni `players`, `matches`, `tournaments`, `oracle`).
- Salvataggi atomici con transazioni; coda offline sul telefono con sincronizzazione automatica in ordine cronologico e senza doppioni.
- L'Oracolo chiama Gemini dal server (`api/oracle.js`): serve la variabile segreta `GEMINI_API_KEY` nelle impostazioni Vercel (Production). La chiave non va mai nel codice.
- Chiunque abbia il link può registrare partite e modificare dati/foto: condividere il link solo nel gruppo. La protezione vera richiede regole Firestore con accessi: da valutare con calma, senza rompere l'uso attuale.
