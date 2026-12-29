import { initializeApp } from "https://www.gstatic.com/firebasejs/10.8.1/firebase-app.js";
import { getFirestore, collection, doc, onSnapshot, query, orderBy, runTransaction, writeBatch, getDocs, Timestamp, enableIndexedDbPersistence } from "https://www.gstatic.com/firebasejs/10.8.1/firebase-firestore.js";

const firebaseConfig = { apiKey: "AIzaSyBv0C_tgvchxbG6xrvtj9ypeN_ARmvIhdA", authDomain: "pingpongrankingqt.firebaseapp.com", projectId: "pingpongrankingqt" };
const app = initializeApp(firebaseConfig);
const db = getFirestore(app);
enableIndexedDbPersistence(db).catch(() => {});
const playersRef = collection(db, "players");
const matchesRef = collection(db, "matches");
const toursRef = collection(db, "tournaments");
const oracleRef = collection(db, "oracle");

const $ = id => document.getElementById(id);
const esc = s => String(s ?? "").replace(/[&<>"']/g, c => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
const reducedMotion = () => window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
const buzz = ms => {
  if (reducedMotion()) return;
  try { if (navigator.vibrate && navigator.vibrate(ms)) return; } catch(e) {}
  // iOS Safari non espone navigator.vibrate: fallback visivo leggero, nessun suono invasivo.
  document.body.classList.add("tap-pulse");
  clearTimeout(document.body._tapPulse);
  document.body._tapPulse = setTimeout(() => document.body.classList.remove("tap-pulse"), 180);
};
let players = [], matches = [], tours = [], oracleAnalyses = [];
let activeTour = null, currentBracketMatch = null, chart = null;
let busy = false, lastPair = null;
const QUEUE_KEY = "ppqt-offline-queue-v1";
const CACHE_KEY = "ppqt-cache-v1";

function toast(msg, ms = 3200) {
  const t = $("toast"); t.textContent = msg; t.classList.add("show");
  clearTimeout(t._h); t._h = setTimeout(() => t.classList.remove("show"), ms);
}
function banner(msg) {
  const b = $("sync-banner");
  if (msg) { b.textContent = msg; b.classList.add("show"); } else b.classList.remove("show");
}
function nameOf(id) { return players.find(p => p.id === id)?.name || "Ignoto"; }
function playerOf(id) { return players.find(p => p.id === id); }
function tsDate(m) { return m?.timestamp?.toDate ? m.timestamp.toDate() : (m?.timestamp ? new Date(m.timestamp) : null); }
function fmtDate(d) { return d ? d.toLocaleDateString("it-IT", {day:"numeric", month:"short", year:"2-digit"}) + " · " + d.toLocaleTimeString("it-IT", {hour:"2-digit", minute:"2-digit"}) : ""; }
function setNow() {
  const now = new Date(); now.setMinutes(now.getMinutes() - now.getTimezoneOffset());
  $("match-date").value = now.toISOString().slice(0,16);
  $("tour-date").value = now.toISOString().slice(0,16);
}
function rankedPlayers() {
  const played = players.filter(p => (p.wins||0) + (p.losses||0) > 0).sort((a,b) => b.rating - a.rating);
  const unplayed = players.filter(p => (p.wins||0) + (p.losses||0) === 0).sort((a,b) => a.name.localeCompare(b.name));
  return [...played, ...unplayed];
}

/* ---------- Elo: stessa formula storica, non cambiare ---------- */
function formatParams(format) {
  if (format === "21") return { mult: 1.2, target: 21, setsToWin: 1 };
  if (format === "bo3_11") return { mult: 1.5, target: 11, setsToWin: 2 };
  if (format === "custom") {
    const sets = Math.max(1, parseInt($("custom-sets").value || 1));
    const pts = Math.max(2, parseInt($("custom-points").value || 11));
    return { mult: 1.0 + (sets > 1 ? (sets-1)*0.25 : 0) + (pts > 11 ? (pts-11)*0.02 : 0), target: pts, setsToWin: sets };
  }
  return { mult: 1.0, target: 11, setsToWin: 1 };
}
function eloPoints(w, l, wScore, lScore, format, dateObj, allMatches) {
  const { mult, target } = formatParams(format);
  const diff = wScore - lScore;
  let margin = 1.0;
  if (diff <= 2 && wScore > target) margin = 0.85;
  else if (diff <= 3) margin = 0.95;
  else if (diff >= 7 && diff <= 8) margin = 1.10;
  else if (diff >= 9) margin = 1.15;
  const day = dateObj.toDateString();
  let sameDay = 0;
  (allMatches || matches).forEach(m => {
    const d = tsDate(m);
    if (d && d.toDateString() === day && ((m.winner === w.id && m.loser === l.id) || (m.winner === l.id && m.loser === w.id))) sameDay++;
  });
  const n = sameDay + 1;
  let spam = 1.0;
  if (n >= 6 && n <= 10) spam = 0.75; else if (n >= 11 && n <= 14) spam = 0.45; else if (n >= 15) spam = 0.25;
  const expW = 1 / (1 + Math.pow(10, (l.rating - w.rating) / 400));
  return Math.max(1, Math.round(32 * (1 - expW) * mult * margin * spam));
}
function validateScore(s1, s2, format) {
  if (!Number.isInteger(s1) || !Number.isInteger(s2) || s1 < 0 || s2 < 0) return "Punteggi non validi.";
  if (s1 === s2) return "Serve un vincitore: i punteggi sono pari.";
  const { target, setsToWin } = formatParams(format);
  const w = Math.max(s1, s2), l = Math.min(s1, s2);
  if (setsToWin > 1) {
    if (w !== setsToWin) return `Formato a set: chi vince deve arrivare a ${setsToWin} set.`;
    if (l >= setsToWin) return "Set dello sconfitto impossibili per questo formato.";
    return null;
  }
  if (w < target) return `La partita è a ${target}: il vincitore deve arrivare almeno a ${target}.`;
  if (w === target && l > target - 2) return `A ${target}-${l} non è finita: servono 2 punti di scarto.`;
  if (w > target && w - l !== 2) return "Ai vantaggi si chiude con esattamente 2 punti di scarto.";
  return null;
}

/* ---------- Modal generico (niente finestre di sistema) ---------- */
let modalResolve = null;
function openModal(title, bodyHtml, saveLabel = "Salva") {
  $("modal-title").textContent = title;
  $("modal-body").innerHTML = bodyHtml;
  $("modal-save").textContent = saveLabel;
  $("modal").hidden = false;
  return new Promise(res => modalResolve = res);
}
function closeModal(val) { $("modal").hidden = true; if (modalResolve) { modalResolve(val); modalResolve = null; } }
$("modal-close").addEventListener("click", () => closeModal(null));
$("modal-save").addEventListener("click", () => closeModal(true));
async function confirmBox(title, text, saveLabel = "Conferma") {
  const r = await openModal(title, `<p class="hint" style="font-size:1rem;color:var(--text)">${esc(text)}</p>`, saveLabel);
  return r === true;
}

/* ---------- Navigazione ---------- */
function switchTab(tab) {
  document.querySelectorAll(".view").forEach(v => v.classList.remove("active"));
  document.querySelectorAll("nav button").forEach(b => b.classList.toggle("active", b.dataset.view === tab));
  $("view-" + tab).classList.add("active");
  window.scrollTo({top: 0, behavior: "smooth"});
  buzz(8);
}
document.querySelectorAll("nav button").forEach(b => b.addEventListener("click", () => switchTab(b.dataset.view)));
$("fab").addEventListener("click", () => { switchTab("arena"); setTimeout(() => $("match-card").scrollIntoView({behavior:"smooth"}), 80); });
let lastScroll = 0;
window.addEventListener("scroll", () => {
  const y = window.scrollY;
  $("fab").classList.toggle("hidden", y > lastScroll && y > 240);
  lastScroll = y;
}, {passive: true});

/* ---------- Rendering ---------- */
function avatarHtml(p, cls = "avatar") {
  if (p.photo) return `<img class="${cls}" src="${esc(p.photo)}" alt="">`;
  const initial = (p.name || "?").replace(/[^\p{L}\p{N}]/gu, "").charAt(0).toUpperCase() || "?";
  return `<span class="${cls} avatar-fallback">${esc(initial)}</span>`;
}
function renderRanking() {
  const box = $("ranking");
  if (!players.length) { box.innerHTML = `<p class="hint">Nessun giocatore ancora. Aggiungine uno da Gestione Sistema.</p>`; return; }
  const champId = tours.filter(t => t.status === "finished").sort((a,b) => tsDate(b) - tsDate(a))[0]?.podium1;
  const list = rankedPlayers();
  const playedCount = list.filter(p => (p.wins||0)+(p.losses||0) > 0).length;
  box.innerHTML = list.map((p, i) => {
    const played = (p.wins||0)+(p.losses||0) > 0;
    const pos = played ? i + 1 : null;
    let cls = "rank-row";
    if (!played) cls += " unranked";
    else if (pos === 1) cls += " r1"; else if (pos === 2) cls += " r2"; else if (pos === 3) cls += " r3";
    else if (pos === playedCount && playedCount >= 4) cls += " rlast";
    const medal = pos && pos <= 3 ? `<span class="medal medal-${pos}" aria-label="${pos}° posto"><span>${pos}°</span></span>` : (pos ? pos + "°" : "—");
    return `<div class="${cls}" data-player="${esc(p.id)}" role="button" tabindex="0" aria-label="Scheda di ${esc(p.name)}">
      <span class="pos">${medal}</span>${avatarHtml(p)}
      <span class="rank-main"><span class="rank-name">${esc(p.name)}${p.id === champId ? " 👑" : ""}</span>
      <span class="rank-meta">${played ? `<strong>${p.wins}V</strong> · <strong>${p.losses}S</strong><span class="rank-record-label"> vittorie–sconfitte</span>` : "Non ha ancora giocato"}</span></span>
      <span class="rank-pts">${Math.round(p.rating)}<small>punti Elo</small></span></div>`;
  }).join("");
  box.querySelectorAll("[data-player]").forEach(el => {
    el.addEventListener("click", () => openPlayerSheet(el.dataset.player));
    el.addEventListener("keydown", e => { if (e.key === "Enter") openPlayerSheet(el.dataset.player); });
  });
}
function fillSelect(sel, placeholder, keepValue = true) {
  const cur = keepValue ? sel.value : "";
  sel.innerHTML = (placeholder !== null ? `<option value="">${esc(placeholder)}</option>` : "") +
    rankedPlayers().map(p => `<option value="${esc(p.id)}">${esc(p.name)} (${Math.round(p.rating)})</option>`).join("");
  if (cur && players.some(p => p.id === cur)) sel.value = cur;
}
function renderSelects() {
  ["p1","p2","edit-player","delete-player","h2h1","h2h2"].forEach(id => fillSelect($(id), "Seleziona…"));
  fillSelect($("chart-player"), null);
  const sp = $("stats-player"); const cur = sp.value;
  sp.innerHTML = `<option value="general">Statistiche generali del gruppo</option>` +
    rankedPlayers().map(p => `<option value="${esc(p.id)}">${esc(p.name)}</option>`).join("");
  if (cur) sp.value = cur;
  renderTourCheckboxes();
  updatePreview(); updateH2H(); renderStats(); renderChart();
}
function renderTourCheckboxes() {
  const checked = new Set([...document.querySelectorAll(".tour-cb:checked")].map(c => c.value));
  $("tour-players").innerHTML = rankedPlayers().map(p =>
    `<label><input type="checkbox" class="tour-cb" value="${esc(p.id)}" ${checked.has(p.id) ? "checked" : ""}><span>${esc(p.name)} (${Math.round(p.rating)} pt)</span></label>`).join("");
}
function renderHistory() {
  const q = ($("history-search").value || "").toLowerCase().trim();
  const events = [
    ...matches.filter(m => !m.tournamentId).map(m => ({...m, type: "match"})),
    ...tours.filter(t => t.status === "finished").map(t => ({...t, type: "tour"}))
  ].filter(e => tsDate(e)).sort((a,b) => tsDate(b) - tsDate(a));
  const filtered = events.filter(ev => {
    if (!q) return true;
    const hay = ev.type === "match"
      ? `${nameOf(ev.winner)} ${nameOf(ev.loser)} ${ev.note || ""}`
      : `torneo ${nameOf(ev.podium1)} ${nameOf(ev.podium2)} ${nameOf(ev.podium3)}`;
    return hay.toLowerCase().includes(q);
  });
  const box = $("history");
  if (!filtered.length) { box.innerHTML = `<p class="hint">${q ? "Nessun risultato per questa ricerca." : "Nessun evento registrato."}</p>`; return; }
  box.innerHTML = filtered.map(ev => {
    const d = fmtDate(tsDate(ev));
    if (ev.type === "match") {
      return `<div class="history-item"><div class="history-main">
        <div class="history-title">${esc(nameOf(ev.winner))} ${ev.winnerScore}–${ev.loserScore} ${esc(nameOf(ev.loser))}</div>
        <div class="history-meta">${esc(d)} · ±${ev.pointsExchanged} punti Elo${ev.format ? " · formato " + esc(ev.format) : ""}${ev.note ? `<br>“${esc(ev.note)}”` : ""}</div></div>
        <button class="danger btn-small" data-del-match="${esc(ev.id)}" type="button">Annulla</button></div>`;
    }
    return `<div class="history-item tour"><div class="history-main">
      <div class="history-title">Torneo del ${esc(d)}</div>
      <div class="history-meta">🥇 ${esc(nameOf(ev.podium1))} (+${ev.prizes?.p1 ?? "?"} pt)<br>🥈 ${esc(nameOf(ev.podium2))} (+${ev.prizes?.p2 ?? "?"} pt)<br>🥉 ${esc(nameOf(ev.podium3))} (+${ev.prizes?.p3 ?? "?"} pt)<br>Montepremi totale: ${ev.pot} pt</div></div>
      <button class="danger btn-small" data-del-tour="${esc(ev.id)}" type="button">Annulla torneo</button></div>`;
  }).join("");
  box.querySelectorAll("[data-del-match]").forEach(b => b.addEventListener("click", () => deleteMatch(b.dataset.delMatch)));
  box.querySelectorAll("[data-del-tour]").forEach(b => b.addEventListener("click", () => deleteTournament(b.dataset.delTour)));
}
$("history-search").addEventListener("input", renderHistory);

/* ---------- Scheda giocatore + foto ---------- */
function playerStats(p) {
  const pm = matches.filter(m => m.winner === p.id || m.loser === p.id).sort((a,b) => tsDate(a) - tsDate(b));
  let streak = 0, maxStreak = 0, cur = 0;
  pm.forEach(m => { if (m.winner === p.id) { cur++; maxStreak = Math.max(maxStreak, cur); } else cur = 0; });
  streak = cur;
  const ops = {};
  pm.forEach(m => {
    const opp = m.winner === p.id ? m.loser : m.loser === p.id ? m.winner : null;
    if (!opp) return;
    ops[opp] = ops[opp] || {w:0,l:0};
    if (m.winner === p.id) ops[opp].w++; else ops[opp].l++;
  });
  let victim = null, nemesis = null;
  Object.entries(ops).forEach(([id,s]) => {
    if (!victim || s.w > victim.s.w) victim = {id,s};
    if (!nemesis || s.l > nemesis.s.l) nemesis = {id,s};
  });
  const tot = (p.wins||0)+(p.losses||0);
  return { pm, streak, maxStreak, victim, nemesis, tot, wr: tot ? Math.round(p.wins/tot*100) : 0,
           toursWon: tours.filter(t => t.status === "finished" && t.podium1 === p.id).length };
}
function epicTitle(p) {
  const s = playerStats(p);
  const isFirst = rankedPlayers()[0]?.id === p.id && s.tot > 0;
  if (s.tot < 5) return ["L'Incognita", "linear-gradient(45deg,#a8a8a8,#696969)"];
  if (s.wr < 20) return ["Il Sacco da Boxe", "linear-gradient(45deg,#2b2b2b,#000)"];
  if (s.wr <= 30) return ["L'Incudine", "linear-gradient(45deg,#708090,#2f4f4f)"];
  if (isFirst && s.wr > 65) return ["Il Tiranno", "linear-gradient(45deg,#ffd700,#ff8c00)"];
  if (isFirst) return ["Il Re Astuto", "linear-gradient(45deg,#d4af37,#b8860b)"];
  if (s.wr >= 70) return ["Il Predatore Occulto", "linear-gradient(45deg,#8b0000,#4a0000)"];
  if (s.streak >= 5) return ["L'Inarrestabile", "linear-gradient(45deg,#ff4500,#dc143c)"];
  if (s.streak === 0 && s.pm.length >= 5 && s.pm.slice(-5).every(m => m.loser === p.id)) return ["L'Anima Tormentata", "linear-gradient(45deg,#483d8b,#191970)"];
  if (s.wr > 40 && s.wr < 60 && s.tot > 20) return ["La Mina Vagante", "linear-gradient(45deg,#8a2be2,#4b0082)"];
  if (s.tot > 40 && s.wr >= 50) return ["Il Veterano", "linear-gradient(45deg,#008080,#006400)"];
  return ["La Promessa", "linear-gradient(45deg,#4682b4,#00008b)"];
}
function openPlayerSheet(id) {
  const p = playerOf(id); if (!p) return;
  const s = playerStats(p);
  const [title, bg] = epicTitle(p);
  const pos = rankedPlayers().findIndex(x => x.id === id) + 1;
  const oracleLine = latestOracle()?.players?.find(x => x.name && p.name.toLowerCase().includes(String(x.name).toLowerCase().replace(/[^\p{L}]/gu,"")))?.comment;
  const playedCount = rankedPlayers().filter(x => (x.wins||0)+(x.losses||0) > 0).length;
  const auraClass = !s.tot ? "" : pos === 1 ? "gold" : pos === 2 ? "silver" : pos === 3 ? "bronze" : (pos === playedCount && playedCount >= 4 ? "last" : "");
  $("sheet-body").innerHTML = `
    <div class="sheet-hero">
      ${p.photoCutout ? `<div class="cutout-wrap ${auraClass}"><img class="cutout-photo" src="${esc(p.photoCutout)}" alt="Figura scontornata di ${esc(p.name)}"></div>` : p.photo ? `<img class="sheet-photo" src="${esc(p.photo)}" alt="">` : `<span class="sheet-photo fallback">${esc((p.name||"?").replace(/[^\p{L}\p{N}]/gu,"").charAt(0).toUpperCase() || "?")}</span>`}
      <h3 id="sheet-name">${esc(p.name)}</h3>
      <span class="badge" style="background:${bg}">${esc(title)}</span>
      <p class="hint">${s.tot ? pos + "° in classifica" : "Non ha ancora giocato"} · ${Math.round(p.rating)} punti Elo</p>
    </div>
    <div class="stat-grid">
      <div class="stat-box"><span>Vittorie–Sconfitte</span><strong>${p.wins}–${p.losses}</strong></div>
      <div class="stat-box"><span>Win rate</span><strong>${s.tot ? s.wr + "%" : "—"}</strong></div>
      <div class="stat-box"><span>Striscia attuale</span><strong>${s.streak > 0 ? "🔥 " + s.streak : "0"}</strong></div>
      <div class="stat-box"><span>Tornei vinti</span><strong>${s.toursWon}</strong></div>
      <div class="stat-box"><span>Vittima preferita</span><strong>${s.victim && s.victim.s.w ? esc(nameOf(s.victim.id)) : "—"}</strong></div>
      <div class="stat-box"><span>Bestia nera</span><strong>${s.nemesis && s.nemesis.s.l ? esc(nameOf(s.nemesis.id)) : "—"}</strong></div>
    </div>
    ${oracleLine ? `<div class="oracle-card"><span class="appellativo">L'Oracolo dice</span><br>${esc(oracleLine)}</div>` : ""}
    <label for="sheet-photo-input">Foto giocatore (galleria o fotocamera)</label>
    <input id="sheet-photo-input" type="file" accept="image/*">
    <div class="row">
      ${p.photo || p.photoCutout ? `<button class="danger" id="sheet-photo-remove" type="button">Rimuovi foto</button>` : ""}
      <button class="secondary" id="sheet-stats" type="button" style="flex:1">Vedi statistiche</button>
    </div>
    <p class="hint">La foto viene ridotta, compressa e scontornata sul telefono prima del salvataggio; se lo scontorno non riesce resta la foto circolare. Chiunque abbia il link può cambiare o rimuovere le foto dei giocatori.</p>`;
  $("player-sheet").hidden = false;
  $("sheet-stats").addEventListener("click", () => {
    $("player-sheet").hidden = true;
    $("stats-player").value = id; $("chart-player").value = id;
    renderStats(); renderChart(); switchTab("stats");
  });
  const input = $("sheet-photo-input");
  input.addEventListener("change", async () => {
    const file = input.files?.[0]; if (!file) return;
    try {
      toast("Preparo e scontorno la foto…");
      const img = await loadPhotoImage(file);
      const dataUrl = compressPhotoImage(img);
      const cutout = await makeCutout(img);
      await runTransaction(db, async tx => {
        const ref = doc(db, "players", id);
        const snap = await tx.get(ref);
        if (!snap.exists()) throw new Error("Giocatore non trovato");
        tx.update(ref, { photo: dataUrl, photoCutout: cutout || null });
      });
      toast(cutout ? "Foto scontornata salvata." : "Foto salvata, scontorno non riuscito: resta il cerchio."); buzz(20);
      setTimeout(() => openPlayerSheet(id), 350);
    } catch(e) { toast("Foto non salvata: " + e.message); }
  });
  $("sheet-photo-remove")?.addEventListener("click", async () => {
    if (!await confirmBox("Rimuovere la foto?", "La foto di " + p.name + " verrà tolta dalla scheda e dalla classifica.", "Rimuovi")) return;
    await runTransaction(db, async tx => tx.update(doc(db, "players", id), { photo: null, photoCutout: null }));
    toast("Foto rimossa."); setTimeout(() => openPlayerSheet(id), 350);
  });
}
$("sheet-close").addEventListener("click", () => $("player-sheet").hidden = true);
$("player-sheet").addEventListener("click", e => { if (e.target.id === "player-sheet") $("player-sheet").hidden = true; });
function loadPhotoImage(file) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = reject;
    img.src = URL.createObjectURL(file);
  });
}
function compressPhotoImage(img) {
  const side = Math.min(img.width, img.height);
  const c = document.createElement("canvas"); c.width = c.height = 256;
  c.getContext("2d").drawImage(img, (img.width-side)/2, (img.height-side)/2, side, side, 0, 0, 256, 256);
  return c.toDataURL("image/jpeg", 0.82);
}
/* Scontorno persona sul telefono come Spikeball: MediaPipe, ripiego BodyPix, poi foto circolare.
   Gira solo quando l'utente carica una foto nuova: nessun dato esistente viene alterato. */
const scriptCache = {}; let bodyPixNet = null, segmentQueue = Promise.resolve();
function loadScript(src) {
  if (!scriptCache[src]) scriptCache[src] = new Promise((res, rej) => {
    const sc = document.createElement("script"); sc.src = src; sc.crossOrigin = "anonymous";
    sc.onload = res; sc.onerror = () => rej(new Error("script")); document.head.appendChild(sc);
  });
  return scriptCache[src];
}
function withTimeout(promise, ms) { return Promise.race([promise, new Promise((_, rej) => setTimeout(() => rej(new Error("timeout")), ms))]); }
function sourceCanvas(img, max = 640) {
  const scale = Math.min(1, max / Math.max(img.width, img.height));
  const cv = document.createElement("canvas");
  cv.width = Math.max(1, Math.round(img.width * scale)); cv.height = Math.max(1, Math.round(img.height * scale));
  cv.getContext("2d").drawImage(img, 0, 0, cv.width, cv.height); return cv;
}
function maskToCutout(source, mask) {
  const w = source.width, h = source.height, mc = document.createElement("canvas"); mc.width = w; mc.height = h;
  const mctx = mc.getContext("2d");
  if (mask && mask.data && mask.width) {
    const t = document.createElement("canvas"); t.width = mask.width; t.height = mask.height;
    const imgData = new ImageData(mask.width, mask.height);
    for (let i = 0; i < mask.data.length; i++) { const v = mask.data[i] ? 255 : 0; imgData.data[i*4] = v; imgData.data[i*4+1] = v; imgData.data[i*4+2] = v; imgData.data[i*4+3] = 255; }
    t.getContext("2d").putImageData(imgData, 0, 0); mctx.drawImage(t, 0, 0, w, h);
  } else mctx.drawImage(mask, 0, 0, w, h);
  const md = mctx.getImageData(0, 0, w, h), alpha = new ImageData(w, h); let transparent = 0;
  for (let i = 0; i < md.data.length; i += 4) if (md.data[i+3] < 200) transparent++;
  const useAlpha = transparent > w * h * .03; let covered = 0, minX = w, minY = h, maxX = 0, maxY = 0;
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const i = (y * w + x) * 4; const v = useAlpha ? md.data[i+3] : md.data[i];
    alpha.data[i] = 255; alpha.data[i+1] = 255; alpha.data[i+2] = 255; alpha.data[i+3] = v;
    if (v > 40) { covered++; if (x < minX) minX = x; if (y < minY) minY = y; if (x > maxX) maxX = x; if (y > maxY) maxY = y; }
  }
  const coverage = covered / (w * h);
  if (coverage < .025 || coverage > .94 || maxX <= minX || maxY <= minY) return "";
  const ac = document.createElement("canvas"); ac.width = w; ac.height = h; ac.getContext("2d").putImageData(alpha, 0, 0);
  const out = document.createElement("canvas"); out.width = w; out.height = h; const octx = out.getContext("2d");
  octx.drawImage(source, 0, 0); octx.globalCompositeOperation = "destination-in";
  try { octx.filter = "blur(1.6px)"; } catch(e) {}
  octx.drawImage(ac, 0, 0); octx.filter = "none";
  const pad = Math.round(Math.max(w, h) * .035);
  minX = Math.max(0, minX - pad); minY = Math.max(0, minY - pad); maxX = Math.min(w - 1, maxX + pad); maxY = Math.min(h - 1, maxY + pad);
  const cw = maxX - minX + 1, ch = maxY - minY + 1;
  for (const maxSide of [420, 340, 280]) {
    const scale = Math.min(1, maxSide / Math.max(cw, ch));
    const cv = document.createElement("canvas");
    cv.width = Math.max(1, Math.round(cw * scale)); cv.height = Math.max(1, Math.round(ch * scale));
    cv.getContext("2d").drawImage(out, minX, minY, cw, ch, 0, 0, cv.width, cv.height);
    for (const [type, q] of [["image/webp", .86], ["image/webp", .76], ["image/png", undefined]]) {
      const data = cv.toDataURL(type, q);
      if (data.startsWith("data:" + type) && data.length < 300000) return data;
    }
  }
  return "";
}
async function cutoutMediaPipe(source) {
  await loadScript("https://cdn.jsdelivr.net/npm/@mediapipe/selfie_segmentation/selfie_segmentation.js");
  if (typeof SelfieSegmentation === "undefined") throw new Error("mediapipe");
  const seg = new SelfieSegmentation({ locateFile: f => "https://cdn.jsdelivr.net/npm/@mediapipe/selfie_segmentation/" + f });
  seg.setOptions({ modelSelection: 0 });
  try {
    const mask = await withTimeout(new Promise(async (res, rej) => {
      seg.onResults(r => r && r.segmentationMask ? res(r.segmentationMask) : rej(new Error("mask")));
      try { await seg.send({ image: source }); } catch(e) { rej(e); }
    }), 16000);
    return maskToCutout(source, mask);
  } finally { try { seg.close && seg.close(); } catch(e) {} }
}
async function cutoutBodyPix(source) {
  await loadScript("https://cdn.jsdelivr.net/npm/@tensorflow/tfjs@1.2");
  await loadScript("https://cdn.jsdelivr.net/npm/@tensorflow-models/body-pix@2.0");
  if (typeof bodyPix === "undefined") throw new Error("bodypix");
  if (!bodyPixNet) bodyPixNet = await withTimeout(bodyPix.load({ architecture: "MobileNetV1", outputStride: 16, multiplier: .75, quantBytes: 2 }), 20000);
  const seg = await withTimeout(bodyPixNet.segmentPerson(source, { internalResolution: "medium", segmentationThreshold: .55, scoreThreshold: .2, maxDetections: 1 }), 20000);
  return maskToCutout(source, seg);
}
function makeCutout(img) {
  const run = async () => {
    const source = sourceCanvas(img);
    try { const d = await cutoutMediaPipe(source); if (d) return d; } catch(e) {}
    try { return await cutoutBodyPix(source); } catch(e) { return ""; }
  };
  const result = segmentQueue.then(run, run); segmentQueue = result.catch(() => {}); return result;
}

/* ---------- Partita singola ---------- */
function currentMatchInput() {
  return {
    p1: $("p1").value, p2: $("p2").value,
    s1: parseInt($("score1").value), s2: parseInt($("score2").value),
    format: $("format").value,
    date: new Date($("match-date").value),
    note: $("match-note").value.trim()
  };
}
function updatePreview() {
  const el = $("match-preview");
  const { p1, p2, s1, s2, format, date } = currentMatchInput();
  $("custom-format").hidden = format !== "custom";
  if (!p1 || !p2) { el.textContent = "Scegli i due sfidanti."; return; }
  if (p1 === p2) { el.textContent = "Servono due giocatori diversi."; return; }
  const err = validateScore(s1, s2, format);
  if (err) { el.textContent = err; return; }
  const wId = s1 > s2 ? p1 : p2, lId = s1 > s2 ? p2 : p1;
  const pts = eloPoints(playerOf(wId), playerOf(lId), Math.max(s1,s2), Math.min(s1,s2), format, isNaN(date) ? new Date() : date);
  el.textContent = `${nameOf(wId)} vince e guadagna ${pts} punti Elo da ${nameOf(lId)}.`;
}
["p1","p2","score1","score2","format","custom-sets","custom-points","match-date"].forEach(id =>
  $(id).addEventListener("input", updatePreview));
document.querySelectorAll("[data-step]").forEach(b => b.addEventListener("click", () => {
  const [id, d] = b.dataset.step.split(",");
  const input = $(id);
  input.value = Math.max(0, (parseInt(input.value) || 0) + parseInt(d));
  buzz(6); updatePreview();
}));
$("btn-now").addEventListener("click", () => { setNow(); updatePreview(); });
$("btn-tour-now").addEventListener("click", setNow);
$("btn-rematch").addEventListener("click", () => {
  if (!lastPair) { toast("Nessuna partita precedente in questa sessione."); return; }
  $("p1").value = lastPair[0]; $("p2").value = lastPair[1]; updatePreview();
});
function loadQueue() { try { return JSON.parse(localStorage.getItem(QUEUE_KEY) || "[]"); } catch(e) { return []; } }
function saveQueue(q) { localStorage.setItem(QUEUE_KEY, JSON.stringify(q)); updateSyncBanner(); }
function updateSyncBanner() {
  const q = loadQueue();
  if (!navigator.onLine) banner(q.length ? `Offline · ${q.length} modifiche salvate sul telefono, si sincronizzano da sole.` : "Offline · i dati mostrati sono gli ultimi conosciuti.");
  else if (q.length) banner(`Sincronizzazione in corso · ${q.length} modifiche in coda…`);
  else banner(null);
}
window.addEventListener("online", () => { updateSyncBanner(); flushQueue(); });
window.addEventListener("offline", updateSyncBanner);

async function saveMatchAtomic(payload) {
  // payload: {clientId, p1,p2,s1,s2,format,dateISO,note,tournamentId?,tourRound?}
  const matchRef = doc(db, "matches", payload.clientId);
  await runTransaction(db, async tx => {
    const existing = await tx.get(matchRef);
    if (existing.exists()) return; // già salvata: niente doppioni
    const wId = payload.s1 > payload.s2 ? payload.p1 : payload.p2;
    const lId = payload.s1 > payload.s2 ? payload.p2 : payload.p1;
    const wRef = doc(db, "players", wId), lRef = doc(db, "players", lId);
    const [wSnap, lSnap] = await Promise.all([tx.get(wRef), tx.get(lRef)]);
    if (!wSnap.exists() || !lSnap.exists()) throw new Error("Giocatore non trovato");
    const w = { id: wId, ...wSnap.data() }, l = { id: lId, ...lSnap.data() };
    const dateObj = new Date(payload.dateISO);
    const pts = eloPoints(w, l, Math.max(payload.s1,payload.s2), Math.min(payload.s1,payload.s2), payload.format, dateObj);
    tx.update(wRef, { rating: w.rating + pts, wins: (w.wins||0) + 1 });
    tx.update(lRef, { rating: l.rating - pts, losses: (l.losses||0) + 1 });
    const data = {
      winner: wId, loser: lId,
      winnerScore: Math.max(payload.s1,payload.s2), loserScore: Math.min(payload.s1,payload.s2),
      pointsExchanged: pts, winnerNewRating: w.rating + pts, loserNewRating: l.rating - pts,
      format: payload.format, note: payload.note || "",
      timestamp: Timestamp.fromDate(dateObj), clientId: payload.clientId
    };
    if (payload.tournamentId) { data.tournamentId = payload.tournamentId; data.tourRound = payload.tourRound || ""; }
    tx.set(matchRef, data);
    if (payload.bracketUpdate) {
      tx.update(doc(db, "tournaments", payload.tournamentId), { bracket: payload.bracketUpdate });
    }
  });
}
async function flushQueue() {
  if (!navigator.onLine) return;
  let q = loadQueue().sort((a,b) => new Date(a.dateISO) - new Date(b.dateISO));
  while (q.length) {
    try { await saveMatchAtomic(q[0]); q.shift(); saveQueue(q); }
    catch(e) { break; }
  }
  updateSyncBanner();
}
$("btn-save-match").addEventListener("click", async () => {
  if (busy) return;
  const inp = currentMatchInput();
  if (!inp.p1 || !inp.p2 || inp.p1 === inp.p2) { toast("Scegli due giocatori diversi."); return; }
  const err = validateScore(inp.s1, inp.s2, inp.format);
  if (err) { toast(err); return; }
  if (isNaN(inp.date)) { toast("Data non valida."); return; }
  const payload = {
    clientId: "m-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2,9),
    p1: inp.p1, p2: inp.p2, s1: inp.s1, s2: inp.s2,
    format: inp.format, dateISO: inp.date.toISOString(), note: inp.note
  };
  busy = true; $("btn-save-match").disabled = true;
  try {
    if (!navigator.onLine) throw new Error("offline");
    await saveMatchAtomic(payload);
    toast("Partita salvata."); buzz(25);
  } catch(e) {
    const q = loadQueue(); q.push(payload); saveQueue(q);
    toast("Salvata sul telefono: si sincronizza appena torna la rete."); buzz(15);
  } finally {
    lastPair = [inp.p1, inp.p2];
    busy = false; $("btn-save-match").disabled = false;
    $("match-note").value = ""; setNow(); updatePreview();
  }
});

/* ---------- Gestione giocatori ---------- */
$("btn-add-player").addEventListener("click", async () => {
  const name = $("new-player").value.trim();
  if (!name) return;
  const id = name.toLowerCase().replace(/\s+/g, "_");
  if (players.some(p => p.id === id || p.name.toLowerCase() === name.toLowerCase())) {
    toast("Esiste già un giocatore con questo nome: non tocco i suoi punti."); return;
  }
  try {
    await runTransaction(db, async tx => {
      const ref = doc(db, "players", id);
      const snap = await tx.get(ref);
      if (snap.exists()) throw new Error("Nome già esistente");
      tx.set(ref, { name, rating: 1000, wins: 0, losses: 0 });
    });
    $("new-player").value = ""; toast("Giocatore aggiunto."); buzz(20);
  } catch(e) { toast(e.message); }
});
$("btn-rename").addEventListener("click", async () => {
  const id = $("edit-player").value, name = $("edit-name").value.trim();
  if (!id || !name) { toast("Scegli giocatore e nuovo nome."); return; }
  await runTransaction(db, async tx => tx.update(doc(db, "players", id), { name }));
  $("edit-name").value = ""; toast("Nome aggiornato, statistiche intatte.");
});
$("btn-delete-player").addEventListener("click", async () => {
  const id = $("delete-player").value;
  if (!id) return;
  if (!await confirmBox("Eliminare " + nameOf(id) + "?", "Il giocatore sparisce dalla classifica. Lo storico delle sue partite resta, ma senza nome. Azione irreversibile.", "Elimina")) return;
  if (!await confirmBox("Ultima conferma", "Davvero eliminare " + nameOf(id) + "?", "Sì, elimina")) return;
  await runTransaction(db, async tx => tx.delete(doc(db, "players", id)));
  toast("Giocatore eliminato.");
});
async function deleteMatch(matchId) {
  const m = matches.find(x => x.id === matchId); if (!m) return;
  if (!await confirmBox("Annullare la partita?", `${nameOf(m.winner)} ${m.winnerScore}–${m.loserScore} ${nameOf(m.loser)}: i punti Elo tornano come prima.`, "Annulla partita")) return;
  await runTransaction(db, async tx => {
    const mRef = doc(db, "matches", matchId);
    const mSnap = await tx.get(mRef);
    if (!mSnap.exists()) return;
    const data = mSnap.data();
    const wRef = doc(db, "players", data.winner), lRef = doc(db, "players", data.loser);
    const [wSnap, lSnap] = await Promise.all([tx.get(wRef), tx.get(lRef)]);
    if (wSnap.exists()) tx.update(wRef, { rating: wSnap.data().rating - data.pointsExchanged, wins: Math.max(0, (wSnap.data().wins||0) - 1) });
    if (lSnap.exists()) tx.update(lRef, { rating: lSnap.data().rating + data.pointsExchanged, losses: Math.max(0, (lSnap.data().losses||0) - 1) });
    tx.delete(mRef);
  });
  toast("Partita annullata, punti ripristinati."); buzz(20);
}
$("btn-export").addEventListener("click", () => {
  const data = { exportedAt: new Date().toISOString(), players, matches: matches.map(m => ({...m, timestamp: tsDate(m)?.toISOString()})), tournaments: tours.map(t => ({...t, timestamp: tsDate(t)?.toISOString()})) };
  const blob = new Blob([JSON.stringify(data, null, 1)], {type: "application/json"});
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob); a.download = "ping-pong-qt-backup.json"; a.click();
  URL.revokeObjectURL(a.href);
  toast("Backup esportato.");
});
$("btn-recalculate").addEventListener("click", async () => {
  // Anteprima sicura: simula la catena Elo cronologica includendo tornei
  // (quote e premi) e confronta col reale. Non scrive nulla senza conferma.
  const sim = {};
  players.forEach(p => sim[p.id] = { rating: 1000, wins: 0, losses: 0 });
  const events = [
    ...tours.map(t => ({ kind: "tour-start", date: tsDate(t), t })),
    ...matches.map(m => ({ kind: "match", date: tsDate(m), m })),
    ...tours.filter(t => t.status === "finished").map(t => ({ kind: "tour-prizes", date: new Date(tsDate(t).getTime() + 1000), t }))
  ].filter(e => e.date).sort((a,b) => a.date - b.date);
  const simulatedMatches = [];
  events.forEach(ev => {
    if (ev.kind === "tour-start") {
      Object.entries(ev.t.entryFeeMap || {}).forEach(([pid, fee]) => { if (sim[pid]) sim[pid].rating -= fee; });
    } else if (ev.kind === "tour-prizes") {
      if (sim[ev.t.podium1]) sim[ev.t.podium1].rating += ev.t.prizes?.p1 || 0;
      if (sim[ev.t.podium2]) sim[ev.t.podium2].rating += ev.t.prizes?.p2 || 0;
      if (sim[ev.t.podium3]) sim[ev.t.podium3].rating += ev.t.prizes?.p3 || 0;
    } else {
      const m = ev.m, w = sim[m.winner], l = sim[m.loser];
      if (!w || !l) return;
      const pts = eloPoints({id:m.winner, rating:w.rating}, {id:m.loser, rating:l.rating},
        m.winnerScore, m.loserScore, m.format || "11", ev.date, simulatedMatches);
      w.rating += pts; w.wins++; l.rating -= pts; l.losses++;
      simulatedMatches.push({...m, timestamp: ev.date});
    }
  });
  const rows = players.map(p => {
    const s = sim[p.id];
    const diff = Math.round(s.rating) - Math.round(p.rating);
    return `<div class="history-item"><div class="history-main"><div class="history-title">${esc(p.name)}</div>
      <div class="history-meta">Ora ${Math.round(p.rating)} pt (${p.wins}–${p.losses}) → ricalcolato ${Math.round(s.rating)} pt (${s.wins}–${s.losses})</div></div>
      <strong style="color:${diff === 0 ? "var(--teal)" : "var(--gold2)"}">${diff > 0 ? "+" : ""}${diff}</strong></div>`;
  }).join("");
  const anyDiff = players.some(p => Math.round(sim[p.id].rating) !== Math.round(p.rating) || sim[p.id].wins !== p.wins || sim[p.id].losses !== p.losses);
  const ok = await openModal("Anteprima ricalcolo Elo",
    `<p class="hint">Simulazione cronologica completa, tornei inclusi. ${anyDiff ? "Ci sono differenze: applicando, classifica e punti delle partite vengono riscritti secondo la catena." : "Nessuna differenza: la catena è già coerente."}</p>${rows}`,
    anyDiff ? "Applica ricalcolo" : "Chiudi");
  if (!ok || !anyDiff) return;
  if (!await confirmBox("Applicare davvero?", "Classifica Elo e punti scambiati nelle partite verranno riscritti. Lo storico resta, cambiano i numeri.", "Applica")) return;
  // Riscrive in batch: giocatori + punti partite (ricalcolati in ordine)
  const sim2 = {}; players.forEach(p => sim2[p.id] = { rating: 1000, wins: 0, losses: 0 });
  const batch = writeBatch(db);
  const done = [];
  events.forEach(ev => {
    if (ev.kind === "tour-start") Object.entries(ev.t.entryFeeMap || {}).forEach(([pid, fee]) => { if (sim2[pid]) sim2[pid].rating -= fee; });
    else if (ev.kind === "tour-prizes") {
      if (sim2[ev.t.podium1]) sim2[ev.t.podium1].rating += ev.t.prizes?.p1 || 0;
      if (sim2[ev.t.podium2]) sim2[ev.t.podium2].rating += ev.t.prizes?.p2 || 0;
      if (sim2[ev.t.podium3]) sim2[ev.t.podium3].rating += ev.t.prizes?.p3 || 0;
    } else {
      const m = ev.m, w = sim2[m.winner], l = sim2[m.loser];
      if (!w || !l) return;
      const pts = eloPoints({id:m.winner, rating:w.rating}, {id:m.loser, rating:l.rating}, m.winnerScore, m.loserScore, m.format || "11", ev.date, done);
      w.rating += pts; w.wins++; l.rating -= pts; l.losses++;
      batch.update(doc(db, "matches", m.id), { pointsExchanged: pts, winnerNewRating: w.rating, loserNewRating: l.rating });
      done.push({...m, timestamp: ev.date});
    }
  });
  players.forEach(p => batch.update(doc(db, "players", p.id), { rating: sim2[p.id].rating, wins: sim2[p.id].wins, losses: sim2[p.id].losses }));
  await batch.commit();
  toast("Catena Elo ricalcolata."); buzz(30);
});

/* ---------- Tornei ---------- */
function generateBracket(p) {
  const s = [...p].sort(() => Math.random() - 0.5);
  const M = (id, round, p1, p2, nextW, nextL) => ({id, round, p1: p1 || null, p2: p2 || null, w: null, l: null, s1: null, s2: null, nextW: nextW || null, nextL: nextL || null});
  if (s.length === 4) return [M("S1","Semi",s[0],s[1],"F1.p1","F3.p1"), M("S2","Semi",s[2],s[3],"F1.p2","F3.p2"), M("F3","Fin3/4"), M("F1","Finale")];
  if (s.length === 5) return [M("P1","Prelim",s[0],s[1],"S1.p1"), M("S1","Semi",null,s[2],"F1.p1","F3.p1"), M("S2","Semi",s[3],s[4],"F1.p2","F3.p2"), M("F3","Fin3/4"), M("F1","Finale")];
  if (s.length === 6) return [M("Q1","Quarti",s[0],s[1],"S1.p1"), M("Q2","Quarti",s[2],s[3],"S1.p2"), M("Q3","Quarti",s[4],s[5],"S2.p1"), M("S1","Semi",null,null,"F1.p1","F3.p1"), M("S2","Semi",null,null,"F1.p2","F3.p2"), M("F3","Fin3/4"), M("F1","Finale")];
  if (s.length === 7) return [M("Q1","Quarti",s[0],s[1],"S1.p1"), M("Q2","Quarti",s[2],s[3],"S1.p2"), M("Q3","Quarti",s[4],s[5],"S2.p1"), M("PI","Spareggio",s[6],null,"S2.p2"), M("S1","Semi",null,null,"F1.p1","F3.p1"), M("S2","Semi",null,null,"F1.p2","F3.p2"), M("F3","Fin3/4"), M("F1","Finale")];
  return [M("Q1","Quarti",s[0],s[1],"S1.p1"), M("Q2","Quarti",s[2],s[3],"S1.p2"), M("Q3","Quarti",s[4],s[5],"S2.p1"), M("Q4","Quarti",s[6],s[7],"S2.p2"), M("S1","Semi",null,null,"F1.p1","F3.p1"), M("S2","Semi",null,null,"F1.p2","F3.p2"), M("F3","Fin3/4"), M("F1","Finale")];
}
$("btn-create-tour").addEventListener("click", async () => {
  if (busy) return;
  const checked = [...document.querySelectorAll(".tour-cb:checked")].map(c => c.value);
  if (checked.length < 4 || checked.length > 8) { toast("Servono da 4 a 8 giocatori."); return; }
  const date = new Date($("tour-date").value);
  if (isNaN(date)) { toast("Data torneo non valida."); return; }
  if (!await confirmBox("Creare il torneo?", `Prelevo lo 0,5% dei punti a ciascuno dei ${checked.length} partecipanti per il montepremi.`, "Crea torneo")) return;
  busy = true; $("btn-create-tour").disabled = true;
  try {
    const tourId = "t-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2,9);
    await runTransaction(db, async tx => {
      const refs = checked.map(id => doc(db, "players", id));
      const snaps = await Promise.all(refs.map(r => tx.get(r)));
      let pot = 0; const feeMap = {};
      snaps.forEach((snap, i) => {
        if (!snap.exists()) throw new Error("Giocatore non trovato");
        const fee = Math.max(1, Math.round(snap.data().rating * 0.005));
        feeMap[checked[i]] = fee; pot += fee;
        tx.update(refs[i], { rating: snap.data().rating - fee });
      });
      const mode = $("tour-mode").value;
      tx.set(doc(db, "tournaments", tourId), {
        status: "active", mode, players: checked, pot, entryFeeMap: feeMap,
        bracket: mode === "auto" ? generateBracket(checked) : [],
        timestamp: Timestamp.fromDate(date)
      });
    });
    toast("Torneo creato, quote prelevate."); buzz(30);
  } catch(e) { toast("Torneo non creato: " + e.message); }
  finally { busy = false; $("btn-create-tour").disabled = false; }
});
function renderActiveTour() {
  activeTour = tours.find(t => t.status === "active") || null;
  $("tour-setup").style.display = activeTour ? "none" : "block";
  const box = $("active-tour");
  if (!activeTour) { box.innerHTML = ""; return; }
  const t = activeTour;
  let inner = `<div class="card"><h3><span class="ic ic-trophy" aria-hidden="true"></span>Torneo in Corso</h3>
    <div class="pot"><span class="hint">MONTEPREMI IN PALIO</span><br><strong>${t.pot}</strong> pt</div>`;
  if (t.mode === "auto") {
    const cols = ["Prelim","Quarti","Spareggio","Semi","Fin3/4","Finale"];
    inner += `<p class="hint" style="text-align:center">Tocca i match col bordo rosso per giocarli.</p><div class="bracket">` +
      cols.filter(c => (t.bracket||[]).some(m => m.round === c)).map(c =>
        `<div class="b-col"><h4>${c.toUpperCase()}</h4>` +
        t.bracket.filter(m => m.round === c).map(m => {
          const ready = m.p1 && m.p2 && !m.w;
          return `<div class="b-match ${m.w ? "done" : ready ? "ready" : ""} ${m.round.includes("Final") || m.round === "Fin3/4" ? "final" : ""}" ${ready ? `data-bracket="${m.id}" role="button" tabindex="0"` : ""}>
            <div class="b-player ${m.w === m.p1 ? "winner" : m.l === m.p1 ? "loser" : ""}"><span>${esc(m.p1 ? nameOf(m.p1) : "Da definire")}</span><span class="b-score">${m.s1 ?? "-"}</span></div>
            <div class="b-player ${m.w === m.p2 ? "winner" : m.l === m.p2 ? "loser" : ""}"><span>${esc(m.p2 ? nameOf(m.p2) : "Da definire")}</span><span class="b-score">${m.s2 ?? "-"}</span></div></div>`;
        }).join("") + `</div>`).join("") + `</div>`;
    const f1 = t.bracket?.find(m => m.id === "F1"), f3 = t.bracket?.find(m => m.id === "F3");
    if (f1?.w && f3?.w) {
      inner += `<div class="pot"><strong style="font-size:1.3rem">Podio</strong><br>🥇 ${esc(nameOf(f1.w))}<br>🥈 ${esc(nameOf(f1.l))}<br>🥉 ${esc(nameOf(f3.w))}</div>
        <button class="primary" id="btn-finish-tour" type="button">Distribuisci Montepremi e Concludi</button>`;
    }
  } else {
    const tMatches = matches.filter(m => m.tournamentId === t.id).sort((a,b) => tsDate(a) - tsDate(b));
    inner += `<h3>Aggiungi match libero</h3>
      <div class="grid2"><div><label>Sfidante 1</label><select id="tm-p1"></select></div>
      <div><label>Sfidante 2</label><select id="tm-p2"></select></div></div>
      <div class="grid2 scores">
        <div><label>Punti 1</label><div class="stepper"><button type="button" data-step="tm-s1,-1">−</button><input id="tm-s1" type="number" inputmode="numeric" value="11" min="0"><button type="button" data-step="tm-s1,1">+</button></div></div>
        <div><label>Punti 2</label><div class="stepper"><button type="button" data-step="tm-s2,-1">−</button><input id="tm-s2" type="number" inputmode="numeric" value="7" min="0"><button type="button" data-step="tm-s2,1">+</button></div></div>
      </div>
      <label>Nota facoltativa</label><input id="tm-note" maxlength="240" placeholder="Es. semifinale tiratissima…">
      <button class="primary" id="btn-tour-match" type="button">Registra Partita Torneo</button>
      <div style="margin-top:16px">${tMatches.length ? tMatches.map(m =>
        `<div class="history-item"><div class="history-main"><div class="history-title">${esc(nameOf(m.winner))} ${m.winnerScore}–${m.loserScore} ${esc(nameOf(m.loser))}</div>
        <div class="history-meta">±${m.pointsExchanged} punti Elo${m.note ? `<br>“${esc(m.note)}”` : ""}</div></div></div>`).join("")
        : `<p class="hint">Nessuna partita registrata.</p>`}</div>
      <h3 style="margin-top:20px">Premiazione finale</h3>
      <label>🥇 1° classificato (60%)</label><select id="podium1"></select>
      <label>🥈 2° classificato (30%)</label><select id="podium2"></select>
      <label>🥉 3° classificato (10%)</label><select id="podium3"></select>
      <button class="primary" id="btn-finish-tour" type="button">Distribuisci Montepremi e Concludi</button>`;
  }
  inner += `<button class="danger wide" id="btn-cancel-tour" type="button" style="width:100%;margin-top:14px">Annulla Torneo e Rimborsa Quote</button></div>`;
  box.innerHTML = inner;
  box.querySelectorAll("[data-bracket]").forEach(el => el.addEventListener("click", () => openBracketMatch(el.dataset.bracket)));
  box.querySelectorAll("[data-step]").forEach(b => b.addEventListener("click", () => {
    const [id, d] = b.dataset.step.split(",");
    const input = $(id);
    input.value = Math.max(0, (parseInt(input.value) || 0) + parseInt(d)); buzz(6);
  }));
  if (t.mode === "manual") {
    ["tm-p1","tm-p2","podium1","podium2","podium3"].forEach(id => {
      const sel = $(id);
      sel.innerHTML = `<option value="">Seleziona…</option>` + t.players.map(pid =>
        `<option value="${esc(pid)}">${esc(nameOf(pid))}</option>`).join("");
    });
    $("btn-tour-match").addEventListener("click", saveManualTourMatch);
  }
  $("btn-finish-tour")?.addEventListener("click", finishTournament);
  $("btn-cancel-tour").addEventListener("click", () => deleteTournament(t.id));
}
async function openBracketMatch(matchId) {
  const m = activeTour.bracket.find(x => x.id === matchId);
  if (!m) return;
  currentBracketMatch = m;
  const body = `<div class="grid2">
      <div><label>${esc(nameOf(m.p1))}</label><input id="bm-s1" type="number" inputmode="numeric" min="0" value="11"></div>
      <div><label>${esc(nameOf(m.p2))}</label><input id="bm-s2" type="number" inputmode="numeric" min="0" value="7"></div></div>
    <label>Nota facoltativa</label><input id="bm-note" maxlength="240" placeholder="Es. rimonta da 5-10…">
    <p class="hint">Partita a 11, vantaggi inclusi. Il vincitore lo deduce il punteggio.</p>`;
  const ok = await openModal(m.round, body, "Salva e Avanza");
  if (!ok) return;
  const s1 = parseInt($("bm-s1").value), s2 = parseInt($("bm-s2").value);
  const note = $("bm-note")?.value.trim() || "";
  const err = validateScore(s1, s2, "11");
  if (err) { toast(err); return; }
  if (busy) return;
  busy = true;
  try {
    const bracket = JSON.parse(JSON.stringify(activeTour.bracket));
    const cm = bracket.find(x => x.id === matchId);
    cm.s1 = s1; cm.s2 = s2;
    cm.w = s1 > s2 ? cm.p1 : cm.p2; cm.l = s1 > s2 ? cm.p2 : cm.p1;
    if (cm.nextW) { const [nid, slot] = cm.nextW.split("."); bracket.find(x => x.id === nid)[slot] = cm.w; }
    if (cm.nextL) { const [nid, slot] = cm.nextL.split("."); bracket.find(x => x.id === nid)[slot] = cm.l; }
    let ripescato = null;
    if (activeTour.players.length === 6 || activeTour.players.length === 7) {
      const qs = bracket.filter(x => x.id.startsWith("Q"));
      if (qs.every(x => x.w)) {
        let bestDiff = -999, bestL = null;
        qs.forEach(q => { const diff = q.l === q.p1 ? q.s1 - q.s2 : q.s2 - q.s1; if (diff > bestDiff) { bestDiff = diff; bestL = q.l; } });
        if (activeTour.players.length === 6) {
          const s2m = bracket.find(x => x.id === "S2");
          if (!s2m.p2) { s2m.p2 = bestL; ripescato = bestL; }
        } else {
          const pi = bracket.find(x => x.id === "PI");
          if (!pi.p2) { pi.p2 = bestL; ripescato = bestL; }
        }
      }
    }
    await saveMatchAtomic({
      clientId: "m-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2,9),
      p1: m.p1, p2: m.p2, s1, s2, format: "11",
      dateISO: new Date().toISOString(), note,
      tournamentId: activeTour.id, tourRound: cm.round, bracketUpdate: bracket
    });
    toast(ripescato ? `Miglior perdente ripescato: ${nameOf(ripescato)}!` : "Match salvato, tabellone aggiornato.");
    buzz(25);
  } catch(e) { toast("Match non salvato: " + e.message); }
  finally { busy = false; }
}
async function saveManualTourMatch() {
  if (busy) return;
  const p1 = $("tm-p1").value, p2 = $("tm-p2").value;
  const s1 = parseInt($("tm-s1").value), s2 = parseInt($("tm-s2").value);
  if (!p1 || !p2 || p1 === p2) { toast("Scegli due giocatori diversi."); return; }
  const err = validateScore(s1, s2, "11");
  if (err) { toast(err); return; }
  busy = true; $("btn-tour-match").disabled = true;
  try {
    await saveMatchAtomic({
      clientId: "m-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2,9),
      p1, p2, s1, s2, format: "11", dateISO: new Date().toISOString(),
      note: $("tm-note").value.trim(), tournamentId: activeTour.id, tourRound: "Manuale"
    });
    toast("Partita torneo salvata."); buzz(25);
  } catch(e) { toast("Non salvata: " + e.message); }
  finally { busy = false; const b = $("btn-tour-match"); if (b) b.disabled = false; }
}
async function finishTournament() {
  if (busy || !activeTour) return;
  let p1, p2, p3;
  if (activeTour.mode === "auto") {
    const f1 = activeTour.bracket.find(m => m.id === "F1"), f3 = activeTour.bracket.find(m => m.id === "F3");
    p1 = f1.w; p2 = f1.l; p3 = f3.w;
  } else {
    p1 = $("podium1").value; p2 = $("podium2").value; p3 = $("podium3").value;
    if (!p1 || !p2 || !p3 || p1 === p2 || p1 === p3 || p2 === p3) { toast("Podio non valido."); return; }
  }
  if (!await confirmBox("Concludere il torneo?", `Montepremi ${activeTour.pot} pt: ${nameOf(p1)} 60%, ${nameOf(p2)} 30%, ${nameOf(p3)} 10%.`, "Distribuisci e concludi")) return;
  busy = true;
  const btn = $("btn-finish-tour"); if (btn) btn.disabled = true;
  try {
    const tourId = activeTour.id;
    await runTransaction(db, async tx => {
      const tRef = doc(db, "tournaments", tourId);
      const tSnap = await tx.get(tRef);
      if (!tSnap.exists() || tSnap.data().status !== "active") throw new Error("Torneo già concluso");
      const pot = tSnap.data().pot;
      const prizes = { p1: Math.round(pot * 0.60), p2: Math.round(pot * 0.30), p3: Math.round(pot * 0.10) };
      const refs = [p1,p2,p3].map(id => doc(db, "players", id));
      const snaps = await Promise.all(refs.map(r => tx.get(r)));
      snaps.forEach((snap, i) => {
        if (snap.exists()) tx.update(refs[i], { rating: snap.data().rating + [prizes.p1, prizes.p2, prizes.p3][i] });
      });
      tx.update(tRef, { status: "finished", podium1: p1, podium2: p2, podium3: p3, prizes });
    });
    toast("Montepremi distribuito. Gloria al campione!"); buzz([40,60,40]);
    if (window.confetti) confetti({ particleCount: 170, spread: 75, origin: { y: 0.6 } });
  } catch(e) { toast(e.message); }
  finally { busy = false; }
}
async function deleteTournament(tourId) {
  const t = tours.find(x => x.id === tourId); if (!t) return;
  const finished = t.status === "finished";
  if (!await confirmBox(finished ? "Annullare il torneo?" : "Annullare il torneo in corso?",
    "Rimborso le quote, tolgo i premi dal podio e inverto l'Elo di tutte le partite del torneo. Azione irreversibile.", "Annulla torneo")) return;
  if (!await confirmBox("Ultima conferma", "Davvero annullare questo torneo e ripristinare i punti?", "Sì, annulla")) return;
  const tMatches = matches.filter(m => m.tournamentId === tourId);
  await runTransaction(db, async tx => {
    const tRef = doc(db, "tournaments", tourId);
    const tSnap = await tx.get(tRef);
    if (!tSnap.exists()) return;
    const data = tSnap.data();
    const ids = [...new Set([...(data.players || []), ...tMatches.flatMap(m => [m.winner, m.loser])])];
    const refs = ids.map(id => doc(db, "players", id));
    const snaps = await Promise.all(refs.map(r => tx.get(r)));
    const local = {};
    snaps.forEach((snap, i) => { if (snap.exists()) local[ids[i]] = { ...snap.data() }; });
    if (data.podium1 && local[data.podium1]) local[data.podium1].rating -= data.prizes?.p1 || 0;
    if (data.podium2 && local[data.podium2]) local[data.podium2].rating -= data.prizes?.p2 || 0;
    if (data.podium3 && local[data.podium3]) local[data.podium3].rating -= data.prizes?.p3 || 0;
    Object.entries(data.entryFeeMap || {}).forEach(([pid, fee]) => { if (local[pid]) local[pid].rating += fee; });
    tMatches.forEach(m => {
      if (local[m.winner]) { local[m.winner].rating -= m.pointsExchanged; local[m.winner].wins = Math.max(0, (local[m.winner].wins||0) - 1); }
      if (local[m.loser]) { local[m.loser].rating += m.pointsExchanged; local[m.loser].losses = Math.max(0, (local[m.loser].losses||0) - 1); }
      tx.delete(doc(db, "matches", m.id));
    });
    Object.entries(local).forEach(([id, p]) => tx.update(doc(db, "players", id), { rating: p.rating, wins: p.wins, losses: p.losses }));
    tx.delete(tRef);
  });
  toast("Torneo annullato, punti ripristinati."); buzz(20);
}

/* ---------- Statistiche ---------- */
function populateMonths() {
  const sel = $("month-select");
  const cur = sel.value;
  const months = [...new Set(matches.map(m => { const d = tsDate(m); return d ? `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,"0")}` : null; }).filter(Boolean))].sort().reverse();
  sel.innerHTML = `<option value="">Seleziona mese…</option>` + months.map(v => {
    const [y, mo] = v.split("-");
    const label = new Date(y, mo-1, 1).toLocaleString("it-IT", {month:"long", year:"numeric"});
    return `<option value="${v}">${label.charAt(0).toUpperCase() + label.slice(1)}</option>`;
  }).join("");
  if (cur) sel.value = cur;
  renderMonthly();
}
function renderMonthly() {
  const v = $("month-select").value, box = $("monthly");
  if (!v) { box.innerHTML = `<p class="hint">Scegli un mese per vedere chi ha guadagnato più punti.</p>`; return; }
  const [year, month] = v.split("-").map(Number);
  const gained = {};
  matches.forEach(m => {
    const d = tsDate(m);
    if (d && d.getFullYear() === year && d.getMonth() + 1 === month) {
      gained[m.winner] = (gained[m.winner] || 0) + m.pointsExchanged;
      gained[m.loser] = (gained[m.loser] || 0) - m.pointsExchanged;
    }
  });
  const sorted = Object.entries(gained).sort((a,b) => b[1] - a[1]);
  if (!sorted.length) { box.innerHTML = `<p class="hint">Nessun movimento in questo mese.</p>`; return; }
  box.innerHTML = sorted.map(([id, pts], i) =>
    `<div class="history-item"><div class="history-main"><div class="history-title">${i === 0 ? "👑 " : ""}${esc(nameOf(id))}</div></div>
     <strong style="color:${pts > 0 ? "var(--teal)" : "#ff8f99"}">${pts > 0 ? "+" : ""}${pts} pt</strong></div>`).join("");
}
$("month-select").addEventListener("change", renderMonthly);
function updateH2H() {
  const p1 = $("h2h1").value, p2 = $("h2h2").value, box = $("h2h");
  if (!p1 || !p2 || p1 === p2) { box.innerHTML = `<p class="hint">Seleziona due giocatori diversi.</p>`; return; }
  const hm = matches.filter(m => (m.winner === p1 && m.loser === p2) || (m.winner === p2 && m.loser === p1))
    .sort((a,b) => tsDate(b) - tsDate(a));
  if (!hm.length) { box.innerHTML = `<p class="hint">Nessuna sfida registrata tra ${esc(nameOf(p1))} e ${esc(nameOf(p2))}.</p>`; return; }
  const w1 = hm.filter(m => m.winner === p1).length, w2 = hm.length - w1;
  let streak = 0; const streakId = hm[0].winner;
  for (const m of hm) { if (m.winner === streakId) streak++; else break; }
  const oracleH2h = latestOracle()?.h2h;
  box.innerHTML = `
    <p style="text-align:center;font-weight:800">Scontri diretti: ${hm.length}</p>
    <div style="display:flex;justify-content:space-between;font-weight:800"><span style="color:var(--teal)">${esc(nameOf(p1))} (${w1})</span><span style="color:#ff8f99">${esc(nameOf(p2))} (${w2})</span></div>
    <div style="display:flex;height:12px;border-radius:6px;overflow:hidden;margin-top:8px;background:rgba(230,57,70,.7)">
      <div style="width:${w1/hm.length*100}%;background:var(--teal)"></div></div>
    <p class="hint" style="text-align:center;margin-top:12px">${w1 === w2 ? "Equilibrio perfetto, rivalità sul filo del rasoio." : Math.abs(w1-w2) === 1 ? "Testa a testa apertissimo." : (w1 === 0 || w2 === 0) ? "Dominio assoluto finora." : "I numeri parlano chiaro, ma la rivincita è sempre possibile."}
    ${streak >= 3 ? ` Striscia aperta di ${streak} vittorie per ${esc(nameOf(streakId))}.` : ""}</p>
    ${oracleH2h ? `<div class="oracle-card"><span class="appellativo">L'Oracolo sulle rivalità</span><br>${esc(oracleH2h)}</div>` : ""}`;
}
$("h2h1").addEventListener("change", updateH2H);
$("h2h2").addEventListener("change", updateH2H);
function renderStats() {
  const box = $("extra-stats");
  const id = $("stats-player").value || "general";
  if (!players.length) { box.innerHTML = `<p class="hint">Attendo giocatori…</p>`; return; }
  if (id === "general") {
    let maxStreak = 0, owner = "";
    players.forEach(pl => { const s = playerStats(pl); if (s.maxStreak > maxStreak) { maxStreak = s.maxStreak; owner = pl.name; } });
    const leader = rankedPlayers()[0];
    box.innerHTML = `<div class="stat-grid">
      <div class="stat-box"><span>Leader</span><strong>${esc(leader?.name || "—")} (${Math.round(leader?.rating || 0)})</strong></div>
      <div class="stat-box"><span>Partite registrate</span><strong>${matches.length}</strong></div>
      <div class="stat-box"><span>Record striscia</span><strong>${maxStreak} vittorie (${esc(owner)})</strong></div>
      <div class="stat-box"><span>Tornei conclusi</span><strong>${tours.filter(t => t.status === "finished").length}</strong></div></div>`;
    return;
  }
  const p = playerOf(id); if (!p) return;
  const s = playerStats(p);
  const [title, bg] = epicTitle(p);
  let bestWin = null, worstLoss = null;
  s.pm.forEach(m => {
    const diff = Math.abs(m.winnerScore - m.loserScore);
    if (m.winner === p.id && (!bestWin || diff > Math.abs(bestWin.winnerScore - bestWin.loserScore))) bestWin = m;
    if (m.loser === p.id && (!worstLoss || diff > Math.abs(worstLoss.winnerScore - worstLoss.loserScore))) worstLoss = m;
  });
  const oracleP = latestOracle()?.players?.find(x => x.name && p.name.toLowerCase().includes(String(x.name).toLowerCase().replace(/[^\p{L}]/gu,"")));
  box.innerHTML = `
    <p style="text-align:center"><span class="badge" style="background:${bg}">${esc(title)}</span></p>
    <div class="stat-grid">
      <div class="stat-box"><span>Punti Elo</span><strong>${Math.round(p.rating)}</strong></div>
      <div class="stat-box"><span>Win rate</span><strong>${s.tot ? s.wr + "%" : "—"} (${p.wins}–${p.losses})</strong></div>
      <div class="stat-box"><span>Striscia attuale</span><strong>${s.streak > 0 ? "🔥 " + s.streak : "0"}</strong></div>
      <div class="stat-box"><span>Tornei vinti</span><strong>${s.toursWon}</strong></div>
      <div class="stat-box"><span>Vittima preferita</span><strong>${s.victim && s.victim.s.w ? esc(nameOf(s.victim.id)) : "—"}</strong></div>
      <div class="stat-box"><span>Bestia nera</span><strong>${s.nemesis && s.nemesis.s.l ? esc(nameOf(s.nemesis.id)) : "—"}</strong></div>
    </div>
    ${bestWin ? `<div class="oracle-card"><span class="appellativo">Vittoria migliore</span><br>Vinto ${bestWin.winnerScore}–${bestWin.loserScore} contro ${esc(nameOf(bestWin.loser))} (${esc(fmtDate(tsDate(bestWin)))}${bestWin.tournamentId ? ", in torneo" : ""})</div>` : ""}
    ${worstLoss ? `<div class="oracle-card"><span class="appellativo">Sconfitta peggiore</span><br>Perso ${worstLoss.loserScore}–${worstLoss.winnerScore} contro ${esc(nameOf(worstLoss.winner))} (${esc(fmtDate(tsDate(worstLoss)))}${worstLoss.tournamentId ? ", in torneo" : ""})</div>` : ""}
    ${oracleP ? `<div class="oracle-card"><span class="appellativo">${esc(oracleP.title || "L'Oracolo")}</span><br>${esc(oracleP.comment || "")}</div>` : ""}`;
}
$("stats-player").addEventListener("change", renderStats);
function renderChart() {
  const canvas = $("chart");
  if (!window.Chart || !players.length) return;
  const id = $("chart-player").value || rankedPlayers()[0]?.id;
  const p = playerOf(id); if (!p) return;
  // Andamento ricostruito cronologicamente: partite (tornei inclusi) + quote/premi torneo
  const events = [
    ...tours.map(t => ({ date: tsDate(t), delta: -(t.entryFeeMap?.[id] || 0), label: "Quota torneo" })),
    ...matches.filter(m => m.winner === id || m.loser === id).map(m => ({
      date: tsDate(m),
      delta: m.winner === id ? m.pointsExchanged : -m.pointsExchanged,
      label: (m.winner === id ? "V " : "S ") + m.winnerScore + "–" + m.loserScore
    })),
    ...tours.filter(t => t.status === "finished").map(t => ({
      date: tsDate(t) ? new Date(tsDate(t).getTime() + 1000) : null,
      delta: t.podium1 === id ? (t.prizes?.p1 || 0) : t.podium2 === id ? (t.prizes?.p2 || 0) : t.podium3 === id ? (t.prizes?.p3 || 0) : 0,
      label: "Premio torneo"
    }))
  ].filter(e => e.date && e.delta !== 0).sort((a,b) => a.date - b.date);
  let rating = 1000;
  const labels = ["Inizio"], data = [1000];
  events.forEach((e, i) => { rating += e.delta; labels.push(e.label || ("M" + (i+1))); data.push(rating); });
  $("legend").textContent = `${p.name}: da 1000 a ${Math.round(p.rating)} punti in ${events.length} movimenti (partite, quote e premi torneo inclusi).`;
  if (chart) chart.destroy();
  Chart.defaults.color = "#b9cdd4"; Chart.defaults.font.family = "Inter, sans-serif";
  chart = new Chart(canvas.getContext("2d"), {
    type: "line",
    data: { labels, datasets: [{ label: p.name, data, borderColor: "#e8b64c", backgroundColor: "rgba(232,182,76,.16)", fill: true, tension: .25, pointRadius: 2.5, pointBackgroundColor: "#f6d488" }] },
    options: { responsive: true, maintainAspectRatio: false, resizeDelay: 120, animation: false, plugins: { legend: { display: false } },
      scales: { x: { ticks: { maxTicksLimit: 6 } }, y: { grid: { color: "rgba(255,255,255,.08)" } } } }
  });
}
$("chart-player").addEventListener("change", renderChart);

/* ---------- Condivisione classifica (mai link/URL nell'immagine) ---------- */
async function rankingImageBlob() {
  const list = rankedPlayers();
  const W = 900, rowH = 92, H = 300 + list.length * rowH + 90;
  const c = document.createElement("canvas"); c.width = W; c.height = H;
  const x = c.getContext("2d");
  const grad = x.createLinearGradient(0, 0, 0, H);
  grad.addColorStop(0, "#0d4a63"); grad.addColorStop(1, "#06222e");
  x.fillStyle = grad; x.fillRect(0, 0, W, H);
  x.textAlign = "center";
  x.fillStyle = "#f4f1e6"; x.font = "64px Righteous, sans-serif";
  x.fillText("Ping Pong QT", W/2, 105);
  x.fillStyle = "#e8b64c"; x.font = "700 30px Inter, sans-serif";
  x.fillText("IL CAPANNONE · CLASSIFICA", W/2, 155);
  x.fillStyle = "#b9cdd4"; x.font = "26px Inter, sans-serif";
  x.fillText(new Date().toLocaleDateString("it-IT", {day:"numeric", month:"long", year:"numeric"}), W/2, 200);
  const medals = ["🥇","🥈","🥉"];
  const playedCount = list.filter(p => (p.wins||0)+(p.losses||0) > 0).length;
  let pos = 0;
  list.forEach((p, i) => {
    const y = 250 + i * rowH;
    const played = (p.wins||0)+(p.losses||0) > 0;
    if (played) pos++;
    x.fillStyle = pos === 1 && played ? "rgba(232,182,76,.4)" : pos === 2 && played ? "rgba(200,212,220,.28)" :
      pos === 3 && played ? "rgba(205,127,50,.32)" : pos === playedCount && played && playedCount >= 4 ? "rgba(230,57,70,.3)" : "rgba(255,255,255,.07)";
    x.beginPath(); x.roundRect(50, y, W - 100, rowH - 14, 22); x.fill();
    x.textAlign = "left"; x.fillStyle = "#f4f1e6"; x.font = "700 36px Inter, sans-serif";
    x.fillText((played ? (medals[pos-1] || pos + "°") : "—") + "  " + p.name, 85, y + 52);
    x.textAlign = "right"; x.fillStyle = "#f6d488"; x.font = "44px Righteous, sans-serif";
    x.fillText(String(Math.round(p.rating)), W - 170, y + 54);
    x.fillStyle = "#b9cdd4"; x.font = "26px Inter, sans-serif";
    x.fillText(p.wins + "–" + p.losses, W - 85, y + 52);
  });
  x.textAlign = "center"; x.fillStyle = "#b9cdd4"; x.font = "24px Inter, sans-serif";
  x.fillText("Il Capannone", W/2, H - 38);
  return new Promise(res => c.toBlob(res, "image/png"));
}
$("btn-share-ranking").addEventListener("click", async () => {
  try {
    const blob = await rankingImageBlob();
    const file = new File([blob], "classifica-ping-pong-qt.png", {type: "image/png"});
    if (navigator.canShare && navigator.canShare({files: [file]})) {
      await navigator.share({ files: [file], title: "Classifica Ping Pong QT" });
    } else {
      const a = document.createElement("a");
      a.href = URL.createObjectURL(blob); a.download = "classifica-ping-pong-qt.png"; a.click();
      URL.revokeObjectURL(a.href);
    }
    buzz(20);
  } catch(e) { if (e.name !== "AbortError") toast("Condivisione non riuscita."); }
});
$("btn-save-ranking").addEventListener("click", async () => {
  const blob = await rankingImageBlob();
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob); a.download = "classifica-ping-pong-qt.png"; a.click();
  URL.revokeObjectURL(a.href); toast("Foto classifica salvata."); buzz(20);
});

/* ---------- Oracolo AI ---------- */
function latestOracle() {
  return oracleAnalyses.slice().sort((a,b) => tsDate(b) - tsDate(a))[0] || null;
}
function oracleSummary() {
  const list = rankedPlayers();
  const lines = [];
  lines.push("Classifica individuale (posizione, nome, punti Elo, vittorie-sconfitte):");
  list.forEach((p, i) => lines.push(`${i+1}. ${p.name} — ${Math.round(p.rating)} pt, ${p.wins}V-${p.losses}S`));
  lines.push("", "Ultime partite (dalla più recente):");
  matches.slice().sort((a,b) => tsDate(b) - tsDate(a)).slice(0, 14).forEach(m => {
    lines.push(`${fmtDate(tsDate(m))}: ${nameOf(m.winner)} batte ${nameOf(m.loser)} ${m.winnerScore}-${m.loserScore} (±${m.pointsExchanged} pt${m.tournamentId ? ", torneo" : ""})${m.note ? ` — nota: "${m.note}"` : ""}`);
  });
  const finished = tours.filter(t => t.status === "finished").sort((a,b) => tsDate(b) - tsDate(a));
  if (finished.length) {
    lines.push("", "Tornei conclusi:");
    finished.slice(0, 4).forEach(t => lines.push(`${fmtDate(tsDate(t))}: 1° ${nameOf(t.podium1)}, 2° ${nameOf(t.podium2)}, 3° ${nameOf(t.podium3)} (montepremi ${t.pot} pt)`));
  }
  const pairs = {};
  matches.forEach(m => {
    const key = [m.winner, m.loser].sort().join("|");
    pairs[key] = pairs[key] || { a: m.winner, b: m.loser, wa: 0, wb: 0 };
    if (m.winner === pairs[key].a) pairs[key].wa++; else pairs[key].wb++;
  });
  lines.push("", "Testa a testa principali:");
  Object.values(pairs).sort((x,y) => (y.wa+y.wb) - (x.wa+x.wb)).slice(0, 6).forEach(p =>
    lines.push(`${nameOf(p.a)} vs ${nameOf(p.b)}: ${p.wa}-${p.wb}`));
  return lines.join("\n");
}
function renderOracle() {
  const o = latestOracle();
  const box = $("oracle-text"), dateBox = $("oracle-date"), playersBox = $("oracle-players");
  if (!o) {
    box.textContent = "Nessuna analisi ancora. Chiedi una nuova analisi quando vuoi il responso.";
    dateBox.textContent = ""; playersBox.innerHTML = ""; return;
  }
  box.innerHTML = (o.title ? `<h4>${esc(o.title)}</h4>` : "") + `<p>${esc(o.general || o.text || "")}</p>` +
    (o.h2h ? `<div class="oracle-card"><span class="appellativo">Rivalità</span><br>${esc(o.h2h)}</div>` : "");
  dateBox.textContent = o.timestamp ? "Analisi del " + fmtDate(tsDate(o)) : "";
  playersBox.innerHTML = (o.players || []).map(pl =>
    `<div class="oracle-card"><span class="appellativo">${esc(pl.name || "")}${pl.title ? " · " + esc(pl.title) : ""}</span><br>${esc(pl.comment || "")}</div>`).join("");
}
let oracleCooldownUntil = 0;
$("btn-oracle").addEventListener("click", async () => {
  const btn = $("btn-oracle");
  if (Date.now() < oracleCooldownUntil) { toast("L'Oracolo sta riprendendo fiato, riprova tra poco."); return; }
  btn.disabled = true; btn.textContent = "L'Oracolo sta leggendo le stelle…";
  try {
    const r = await fetch("/api/oracle", {
      method: "POST", headers: {"Content-Type": "application/json"},
      body: JSON.stringify({ summary: oracleSummary() })
    });
    const data = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(data.message || "Oracolo non raggiungibile");
    const analysis = { ...data.analysis, timestamp: Timestamp.now() };
    await runTransaction(db, async tx => {
      tx.set(doc(db, "oracle", "a-" + Date.now().toString(36)), analysis);
    });
    oracleCooldownUntil = Date.now() + 20000;
    toast("Nuova analisi dell'Oracolo pronta."); buzz([30,50,30]);
  } catch(e) {
    toast(e.message, 5200);
  } finally {
    btn.disabled = false; btn.textContent = "Chiedi una nuova analisi";
  }
});

/* ---------- Dati live + cache offline ---------- */
function cacheData() {
  try {
    localStorage.setItem(CACHE_KEY, JSON.stringify({
      players, matches: matches.map(m => ({...m, timestamp: tsDate(m)?.toISOString()})),
      tours: tours.map(t => ({...t, timestamp: tsDate(t)?.toISOString()}))
    }));
  } catch(e) {}
}
function loadCache() {
  try {
    const c = JSON.parse(localStorage.getItem(CACHE_KEY) || "null");
    if (!c) return;
    players = c.players || [];
    matches = (c.matches || []).map(m => ({...m, timestamp: m.timestamp ? { toDate: () => new Date(m.timestamp) } : null}));
    tours = (c.tours || []).map(t => ({...t, timestamp: t.timestamp ? { toDate: () => new Date(t.timestamp) } : null}));
    renderAll();
  } catch(e) {}
}
function renderAll() {
  renderRanking(); renderSelects(); renderHistory(); renderActiveTour(); populateMonths(); renderOracle();
}
onSnapshot(query(playersRef, orderBy("rating", "desc")), snap => {
  players = snap.docs.map(d => ({ id: d.id, ...d.data() }));
  renderAll(); cacheData();
}, () => { loadCache(); updateSyncBanner(); });
onSnapshot(query(matchesRef, orderBy("timestamp", "desc")), snap => {
  matches = snap.docs.map(d => ({ id: d.id, ...d.data() }));
  renderAll(); cacheData();
}, () => {});
onSnapshot(query(toursRef, orderBy("timestamp", "desc")), snap => {
  tours = snap.docs.map(d => ({ id: d.id, ...d.data() }));
  renderAll(); cacheData();
}, () => {});
onSnapshot(oracleRef, snap => {
  oracleAnalyses = snap.docs.map(d => ({ id: d.id, ...d.data() }));
  renderOracle(); renderStats(); updateH2H();
}, () => {});

setNow();
loadCache();
updateSyncBanner();
flushQueue();
setInterval(flushQueue, 20000);
if ("serviceWorker" in navigator) {
  navigator.serviceWorker.register("sw.js?v=6").catch(() => {});
}
