import { decode } from './codec.js';
import { createMap } from './map.js';

const GPS_PAGE = 'https://arcadysherstyukov.github.io/whats-here/';
const $ = (s) => document.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const safeUrl = (u) => (/^https:\/\//.test(u || '') ? u : '#');
const ls = {
  get(k, d) { try { const v = localStorage.getItem(k); return v == null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch {} },
};
let prefs = { autoSpeak: false, search: true, ...ls.get('wh.prefs', {}) };

// ---------- Claude capabilities (all optional: the page must render without them) ----------
let sample = null, db = null, assets = null, tts = null, uid = null, limits = null, ready = false;
const entries = new Map();
let loaded = false;

function show(view) {
  document.querySelectorAll('.view').forEach((v) => v.classList.toggle('active', v.id === `view-${view}`));
  $('#nav-home').hidden = view === 'home';
  window.scrollTo(0, 0);
}
function banner(msg) { const b = $('#banner'); b.textContent = msg || ''; b.hidden = !msg; }

async function init() {
  const C = window.claude;
  if (!C?.use) { banner('Open this page inside Claude to use it.'); return; }
  $('#home-hint').textContent = 'Connecting to Claude…';
  const use = (n) => C.use(n).catch(() => null);
  const user = await use('user');
  [sample, db, assets, tts] = await Promise.all([use('sample'), use('db'), use('assets'), use('tts')]);
  uid = user ? await user.id().catch(() => null) : null;
  limits = sample ? await sample.limits().catch(() => null) : null;
  ready = true;
  $('#home-hint').textContent = sample ? '' : 'Claude is not available in this view, so new articles can’t be written here.';
  if (db && uid) subscribe(); else { loaded = true; banner('Saving needs you signed in to Claude. Articles will not be kept.'); }
  drawCaps();
  await handleHash();
}

function subscribe() {
  const timer = setTimeout(() => { if (!loaded) $('#history-msg').textContent = 'Your saved articles can’t be reached yet.'; }, 10000);
  db.collection(`data/users/${uid}`).orderBy('ts', 'desc').limit(1000).onSnapshot((snap) => {
    entries.clear();
    for (const d of snap.docs) entries.set(d.id, { ...d.data(), id: d.id });
    if (!snap.metadata.fromCache) { const first = !loaded; loaded = true; clearTimeout(timer); $('#history-msg').textContent = ''; if (first) setTimeout(sweepPending, 1500); }
    if ($('#view-history').classList.contains('active')) drawHistory();
    if ($('#view-map').classList.contains('active')) map?.update(withPos());
  }, (e) => { clearTimeout(timer); loaded = true; $('#history-msg').textContent = `Saved articles unavailable (${e.code}).`; });
}

const writes = new Map(); // one write at a time per document
function saveEntry(e) {
  entries.set(e.id, e);
  if (!db || !uid) return Promise.resolve();
  const doc = JSON.parse(JSON.stringify(e));
  delete doc.id;
  const p = (writes.get(e.id) || Promise.resolve()).catch(() => {}).then(() => db.doc(`data/users/${uid}/${e.id}`).set(doc));
  writes.set(e.id, p);
  return p.catch((err) => {
    $('#home-hint').textContent = err.code === 'quota_exceeded' ? 'Storage is full: delete some saved articles.' : 'Could not save this article.';
  });
}
async function deleteEntry(e) {
  entries.delete(e.id);
  if (db && uid) await db.doc(`data/users/${uid}/${e.id}`).delete().catch(() => {});
  if (e.photo && assets) await assets.delete(e.photo).catch(() => {});
}

// ---------- geometry ----------
const compass8 = (d) => ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'][Math.round(d / 45) % 8];

// ---------- context from the GPS page ----------
let lastCtx = ls.get('wh.lastctx', null); // { t, pos, heading, address, sources, failed, mode }
const ctxFresh = (ms = 15 * 60000) => lastCtx && Date.now() - lastCtx.t < ms;

const wikiUrl = (lang, title) => `https://${lang}.wikipedia.org/wiki/${encodeURIComponent(title.replace(/ /g, '_'))}`;
function ctxFromPayload(p) {
  const sources = (p.s || []).map((s, i) => {
    const links = [];
    if (s.we) links.push({ label: `Wikipedia (en): ${s.we}`, url: wikiUrl('en', s.we) });
    if (s.wn) links.push({ label: `Wikipedia (nl): ${s.wn}`, url: wikiUrl('nl', s.wn) });
    if (s.rm) links.push({ label: `Rijksmonument ${s.rm} — official register`, url: `https://monumentenregister.cultureelerfgoed.nl/monumenten/${encodeURIComponent(s.rm)}` });
    return { id: `S${i + 1}`, name: s.n, dist: s.d, bearing: s.b, rel: s.r || null, kind: s.k === 'm' ? 'monument' : 'wikipedia',
      rmId: s.rm, inception: s.y, types: s.ty, description: s.ds, text: s.x, links };
  });
  return { t: p.t, mode: p.m === 'c' ? 'camera' : 'here', pos: { lat: p.la, lon: p.lo, acc: p.ac }, heading: p.hd ?? null,
    address: p.ad ? { name: p.ad.n, street: p.ad.s, area: p.ad.a, city: p.ad.c, province: p.ad.p } : null, sources, failed: p.f || [] };
}

function sourcesToPrompt(ctx) {
  const { pos, heading, address, sources } = ctx;
  const lines = [`USER POSITION: ${pos.lat.toFixed(5)}, ${pos.lon.toFixed(5)} (GPS accuracy ±${pos.acc} m)`,
    heading != null ? `FACING: ${heading}° (${compass8(heading)})` : 'FACING: unknown (no compass reading)'];
  if (address) lines.push(`ADDRESS (OpenStreetMap): ${[address.name, address.street, address.area, address.city, address.province].filter(Boolean).join(', ')}`);
  lines.push('', 'SOURCES (nearest first; from Wikipedia and the Dutch national monument register):');
  if (!sources.length) lines.push('(none found nearby)');
  for (const s of sources) {
    const bits = [`[${s.id}] ${s.name} — ${s.dist} m ${compass8(s.bearing)}${s.rel ? `, ${s.rel}` : ''}`];
    if (s.kind === 'monument') bits.push(`  Rijksmonument no. ${s.rmId}${s.types ? `; type: ${s.types}` : ''}${s.inception ? `; built/started: ${s.inception}` : ''}`);
    if (s.description) bits.push(`  Wikidata: ${s.description}`);
    if (s.text) bits.push(`  Wikipedia: ${s.text}`);
    lines.push(bits.join('\n'));
  }
  return lines.join('\n');
}

async function handleHash() {
  const code = location.hash.slice(1);
  if (!/^w[01][a-z2-7]+$/.test(code)) return;
  try { history.replaceState(null, '', location.pathname + location.search); } catch {}
  let p;
  try { p = await decode(code); } catch { p = null; }
  if (!p || typeof p.la !== 'number') { $('#home-hint').textContent = 'That location link could not be read. Try What’s here again.'; return; }
  const done = ls.get('wh.done', []);
  const id = `g${p.t}`;
  if (done.includes(p.t)) { // a reload of the same link
    await waitLoaded();
    if (entries.has(id)) renderArticle(entries.get(id));
    return;
  }
  ls.set('wh.done', [...done.slice(-30), p.t]);
  lastCtx = ctxFromPayload(p);
  ls.set('wh.lastctx', lastCtx);
  if (lastCtx.mode === 'camera') { renderCameraPrompt(); return; }
  runHere(lastCtx, { id });
}
const waitLoaded = () => new Promise((r) => { const t0 = Date.now(); const i = setInterval(() => { if (loaded || Date.now() - t0 > 8000) { clearInterval(i); r(); } }, 200); });

// ---------- writing articles ----------
const RULES = `You are an accurate, engaging local guide for someone walking around the Netherlands. You write short English pieces about the place they are standing at or photographing.

Rules:
- Base specific claims (dates, names, numbers, events) on the SOURCES given, on what you find with web search, or on well-established general history of the town or region. Never invent anecdotes, dates or people. If you know little, write less rather than pad.
- Choose the most likely subject: the nearest notable place, preferring one in the direction the user is facing when a heading is given. GPS in old centres is often off by 10-30 m.
- If web search is available, use it to check and enrich facts about the chosen subject. Search by place names and addresses, never by coordinates.
- Sources in Dutch: translate the content; keep Dutch proper names.
- Write nothing before the first line of the format and nothing after the last.

Reply in exactly this format:
PLACE: <short name of the subject, e.g. Westerkerk, Amsterdam>
HEADLINE: <engaging headline, max 10 words>
CONFIDENCE: <high, medium or low>
NOTE: <one short sentence if the subject is uncertain, otherwise leave empty>
ARTICLE:
<90-110 words, a 30-second read. Plain prose, no markdown. Open with what the user is looking at, then the most interesting history.>
FACTS:
- <2 or 3 short, surprising facts, one sentence each>
USED: <ids of the SOURCES you relied on, most important first, e.g. S2, S1; or none>
LATLON: <only when there is no USER POSITION: approximate latitude, longitude of the subject if you are confident, else empty>`;

const CAMERA_RULES = `A photo the user just took is attached. Work out what it shows, using the SOURCES with their distance and direction when they are given. Famous landmarks may be recognised from the image itself. If it is an ordinary building you cannot identify with confidence, do not guess a name: describe what is visible (architectural style, likely period, gable type, materials) and name the most plausible candidates, with confidence low.`;

function parseArticle(raw) {
  const i = raw.lastIndexOf('PLACE:');
  const t = i >= 0 ? raw.slice(i) : raw;
  const field = (k) => (new RegExp(`^${k}:[ \\t]*(.*)$`, 'mi').exec(t)?.[1] || '').trim();
  const between = (a, b) => { const m = new RegExp(`^${a}:[ \\t]*\\n?([\\s\\S]*?)(?=^${b}:|$(?![\\s\\S]))`, 'm').exec(t); return m ? m[1].trim() : ''; };
  const facts = between('FACTS', 'USED').split('\n').map((l) => l.replace(/^\s*[-•*]\s*/, '').trim()).filter(Boolean).slice(0, 4);
  const ll = /(-?\d{1,2}\.\d+)\s*,\s*(-?\d{1,3}\.\d+)/.exec(field('LATLON'));
  return {
    place: field('PLACE'), headline: field('HEADLINE'),
    confidence: (/high|medium|low/i.exec(field('CONFIDENCE'))?.[0] || 'medium').toLowerCase(),
    uncertainty_note: field('NOTE').replace(/^(none|n\/a|-|empty)\.?$/i, ''),
    article: between('ARTICLE', 'FACTS').replace(/\n{3,}/g, '\n\n'), facts,
    source_ids: field('USED').split(/[\s,;]+/).filter((x) => /^S\d+$/.test(x)),
    approx: ll ? { lat: +ll[1], lon: +ll[2] } : null,
  };
}

function friendly(e) {
  switch (e?.code) {
    case 'not_granted': return 'Claude access for this page was declined. Allow it from this page’s permissions menu, then try again.';
    case 'rate_limited': return e.reason === 'usage_limit' ? 'You’ve reached your Claude usage limit for now. Try again later.' : 'Claude is busy. Wait a moment, then try again.';
    case 'session_expired': return 'Your Claude session expired. Sign in again.';
    case 'sampling_disabled': return 'Claude isn’t available for this account here.';
    case 'images_unavailable': return 'Photos can’t be sent to Claude in this view.';
    case 'image_rejected': return 'Claude couldn’t read that photo. Try another one.';
    case 'refused': return 'Claude declined to write about this. Try a different place or photo.';
    case 'empty_completion': return 'Claude returned nothing. Try again.';
    default: return 'Something went wrong while writing the article. Try again.';
  }
}

let busy = false;
const canSearch = () => prefs.search && !!limits?.webSearch;

function renderStatus(msg, photoUrl) {
  $('#view-result').innerHTML = `<div class="card">${photoUrl ? `<img class="photo" src="${esc(photoUrl)}" alt="Your photo">` : ''}
    <div class="status"><div class="spinner"></div><span id="status-text">${esc(msg)}</span></div>
    <p class="place" id="live-place" style="margin-top:12px"></p><h2 id="live-head"></h2><p class="article" id="live-text"></p></div>`;
  show('result');
}
function renderError(msg, retry) {
  $('#view-result').innerHTML = `<div class="card"><p class="error">${esc(msg)}</p><div class="row">
    ${retry ? '<button class="btn primary" id="btn-retry" type="button">Try again</button>' : ''}<button class="btn" id="btn-back" type="button">Back</button></div></div>`;
  $('#btn-back').onclick = () => show('home');
  if (retry) $('#btn-retry').onclick = retry;
  show('result');
}

async function write({ prompt, images, onStage, live = true }) {
  if (!sample) throw { code: ready ? 'sampling_disabled' : 'not_ready' };
  const t0 = Date.now();
  const tick = setInterval(() => onStage?.(`${canSearch() ? 'Researching and writing' : 'Writing'}… ${Math.round((Date.now() - t0) / 1000)} s`), 1000);
  try {
    const res = await sample(prompt, {
      ...(images ? { images } : {}), ...(canSearch() ? { webSearch: true } : {}), cache: false,
      onText: ({ text }) => {
        if (!live) return;
        const a = parseArticle(text);
        if (a.place) $('#live-place') && ($('#live-place').textContent = a.place);
        if (a.headline) $('#live-head') && ($('#live-head').textContent = a.headline);
        const sofar = /ARTICLE:/.test(text) ? (text.split(/^ARTICLE:[ \t]*$/m)[1] || '').split(/^FACTS:/m)[0].trim() : '';
        if (sofar && $('#live-text')) $('#live-text').textContent = sofar;
      },
    });
    const a = parseArticle(res.text);
    if (!a.article) throw { code: 'empty_completion' };
    a.web = (res.sources || []).filter((s) => /^https:\/\//.test(s.url)).slice(0, 5).map((s) => ({ label: s.title || new URL(s.url).hostname, url: s.url }));
    return a;
  } finally { clearInterval(tick); }
}

function buildLinks(a, ctx) {
  const byId = new Map((ctx?.sources || []).map((s) => [s.id, s]));
  const seen = new Set();
  return [...a.source_ids.flatMap((id) => byId.get(id)?.links || []), ...(a.web || [])]
    .filter((l) => (seen.has(l.url) ? false : seen.add(l.url))).slice(0, 8);
}

async function finish(entry, ctx) {
  entry.article.links = buildLinks(entry.article, ctx);
  delete entry.article.web;
  await saveEntry(entry);
  renderArticle(entry, { live: true });
  if (prefs.autoSpeak) speak(articleSpeech(entry.article));
}

async function runHere(ctx, { id, focusId } = {}) {
  if (busy) return;
  busy = true;
  renderStatus(`Found ${ctx.sources.length} nearby sources. Asking Claude…`);
  const task = focusId ? `The user tapped [${focusId}] in the nearby list: write about that place specifically.` : 'Write about what is here.';
  try {
    const a = await write({ prompt: `${RULES}\n\n${sourcesToPrompt(ctx)}\n\nTASK: ${task}`, onStage: (m) => $('#status-text') && ($('#status-text').textContent = m) });
    const entry = { id: id && !entries.has(id) ? id : `e${Date.now()}`, ts: Date.now(), mode: 'here', pos: ctx.pos, heading: ctx.heading,
      address: ctx.address, article: a, context: sourcesToPrompt(ctx), chat: [], nearby: ctx.sources.map(({ id, name, dist, bearing, rel }) => ({ id, name, dist, bearing, rel })) };
    delete a.approx;
    busy = false;
    await finish(entry, ctx);
  } catch (e) { busy = false; renderError(friendly(e), () => runHere(ctx, { id, focusId })); }
}

async function runTyped(text) {
  if (busy || !text.trim()) return;
  busy = true;
  renderStatus('Asking Claude…');
  const prompt = `${RULES}\n\nThe user typed where they are (there is no GPS position): "${text.trim().slice(0, 300)}". Assume they are in the Netherlands unless they say otherwise.\n\nTASK: Write about this place.`;
  try {
    const a = await write({ prompt, onStage: (m) => $('#status-text') && ($('#status-text').textContent = m) });
    const entry = { id: `e${Date.now()}`, ts: Date.now(), mode: 'typed', typed: text.trim(), pos: a.approx ? { ...a.approx, acc: null, approx: true } : null,
      article: a, context: `PLACE THE USER TYPED: ${text.trim()}`, chat: [] };
    delete a.approx;
    busy = false;
    $('#where-input').value = '';
    await finish(entry, null);
  } catch (e) { busy = false; renderError(friendly(e), () => runTyped(text)); }
}

function renderCameraPrompt() {
  $('#view-result').innerHTML = `<div class="card"><p class="place">Location ready</p><h2>Now take the photo</h2>
    <p class="meta">${esc([lastCtx.address?.street, lastCtx.address?.city].filter(Boolean).join(', '))} · ±${esc(lastCtx.pos.acc)} m</p>
    <button class="big cam" id="btn-cam2" type="button">📷 Take photo</button></div>`;
  $('#btn-cam2').onclick = () => $('#cam-input').click();
  show('result');
}

async function toJpeg(file, maxSide, q) {
  const bmp = await createImageBitmap(file);
  const s = Math.min(1, maxSide / Math.max(bmp.width, bmp.height));
  const c = document.createElement('canvas');
  c.width = Math.round(bmp.width * s); c.height = Math.round(bmp.height * s);
  c.getContext('2d').drawImage(bmp, 0, 0, c.width, c.height);
  return new Promise((r) => c.toBlob(r, 'image/jpeg', q));
}

// Camera: save the photo first, then let Claude write in the background.
// The phone can go back in the pocket; whatever isn't finished there is written
// the next time the page is open anywhere (for example on the computer at home).
const TAB = `t${Date.now()}${Math.random().toString(36).slice(2, 8)}`;
const inFlight = new Set();

async function runCamera(file) {
  if (!file) return;
  if (!limits?.images) { renderError(friendly({ code: 'images_unavailable' })); return; }
  const ctx = ctxFresh(10 * 60000) ? lastCtx : null;
  let photoBlob;
  try { photoBlob = await toJpeg(file, 1400, 0.8); } catch { photoBlob = file; }
  $('#cam-input').value = '';
  const typed = $('#where-input').value.trim();
  const where = ctx ? sourcesToPrompt(ctx) : typed ? `There is no GPS position. The user says they are at: "${typed.slice(0, 300)}".` : 'There is no GPS position. Assume the Netherlands.';
  const entry = { id: `e${Date.now()}`, ts: Date.now(), mode: 'camera', status: 'pending', pos: ctx?.pos || null, heading: ctx?.heading ?? null,
    address: ctx?.address || null, photo: null, context: where, chat: [], sourcesJson: ctx ? JSON.stringify(ctx.sources) : '',
    nearby: ctx ? ctx.sources.map(({ id, name, dist, bearing, rel }) => ({ id, name, dist, bearing, rel })) : [],
    article: { place: ctx?.address?.street || typed || 'Photo', headline: 'Waiting for Claude to write this', article: '', facts: [], confidence: 'medium', uncertainty_note: '', source_ids: [], links: [] } };
  const localUrl = URL.createObjectURL(photoBlob);
  renderQueued(entry, localUrl);
  if (assets) {
    try { entry.photo = (await assets.upload(photoBlob, { type: 'image/jpeg' })).id; } catch {}
  }
  if (entry.photo) await saveEntry(entry); // safe in Claude before any writing starts
  else entries.set(entry.id, entry);
  processEntry(entry, photoBlob).then(() => {
    const el = $('#queued-' + entry.id);
    if (el) el.innerHTML = entries.get(entry.id)?.status === 'done'
      ? `Written ✓ <button class="btn" type="button" id="open-${entry.id}">Read now</button>`
      : 'Not written yet. It will be finished next time this page is open.';
    $('#open-' + entry.id)?.addEventListener('click', () => renderArticle(entries.get(entry.id)));
  });
}

function renderQueued(entry, url) {
  $('#view-result').innerHTML = `<div class="card"><img class="photo" src="${esc(url)}" alt="Your photo">
    <p class="place">Saved ✓</p><h2>Claude is writing about this photo</h2>
    <p class="meta">You don’t need to wait. Read it on your computer under Saved, or here when it’s ready.</p>
    <div class="status" id="queued-${esc(entry.id)}"><div class="spinner"></div><span>Writing…</span></div>
    <div class="row"><button class="btn primary" type="button" id="btn-another">📷 Take another</button><button class="btn" type="button" id="btn-home2">Home</button></div></div>`;
  $('#btn-another').onclick = () => $('#cam-input').click();
  $('#btn-home2').onclick = () => show('home');
  show('result');
}

async function processEntry(entry, blob) {
  if (inFlight.has(entry.id) || !sample) return;
  inFlight.add(entry.id);
  try {
    if (db && uid && entry.photo) { // only one device writes a given photo
      const lease = await db.doc(`data/users/${uid}/${entry.id}`).acquire({ holder: TAB, ttlMs: 240000 }).catch(() => ({ acquired: true }));
      if (!lease.acquired) return;
    }
    if (!blob && entry.photo) blob = await (await fetch(`/_blob/${entry.photo}`)).blob();
    if (!blob) return;
    const a = await write({ prompt: `${RULES}\n\n${entry.context}\n\nTASK: ${CAMERA_RULES}`, images: [blob], live: false });
    const cur = { ...(entries.get(entry.id) || entry) };
    if (!cur.pos && a.approx) cur.pos = { ...a.approx, acc: null, approx: true };
    delete a.approx;
    let srcs = []; try { srcs = cur.sourcesJson ? JSON.parse(cur.sourcesJson) : []; } catch {}
    a.links = buildLinks(a, { sources: srcs });
    delete a.web;
    cur.article = a; cur.status = 'done'; delete cur.error;
    await saveEntry(cur);
  } catch (e) {
    const cur = entries.get(entry.id);
    if (cur && e?.code !== 'rate_limited') { cur.error = friendly(e); if (cur.photo) saveEntry(cur); }
  } finally { inFlight.delete(entry.id); }
}

// Finish photos that were saved but not written (phone locked, no signal, closed Claude).
let sweeping = false;
async function sweepPending() {
  if (sweeping || !sample || !limits?.images) return;
  sweeping = true;
  try {
    const pending = [...entries.values()].filter((e) => e.status === 'pending' && e.photo && !e.error && !inFlight.has(e.id) && Date.now() - e.ts > 60000)
      .sort((a, b) => a.ts - b.ts);
    if ($('#view-history').classList.contains('active')) drawHistory();
    for (const e of pending.slice(0, 10)) await processEntry(e);
  } finally { sweeping = false; if ($('#view-history').classList.contains('active')) drawHistory(); }
}

// ---------- read aloud ----------
const articleSpeech = (a) => `${a.headline}. ${a.article} ${(a.facts || []).join(' ')}`;
let speaking = false;
async function speak(text) {
  if (tts) {
    try { speaking = true; await tts.speak(text.slice(0, 2000), { language: 'en' }); } catch {} finally { speaking = false; }
    return;
  }
  try { // the Claude iPhone app has no Claude voice: fall back to the device voice
    speechSynthesis.cancel();
    const u = new SpeechSynthesisUtterance(text);
    u.lang = 'en-GB';
    speechSynthesis.speak(u);
  } catch {}
}
function stopSpeaking() { try { tts?.stop(); } catch {} try { speechSynthesis.cancel(); } catch {} speaking = false; }
const isSpeaking = () => speaking || (typeof speechSynthesis !== 'undefined' && speechSynthesis.speaking);

// ---------- article view ----------
function md(t) {
  return esc(t).trim().split(/\n{2,}/).map((b) => {
    const lines = b.split('\n');
    if (lines.every((l) => /^\s*[-•*] /.test(l))) return `<ul>${lines.map((l) => `<li>${l.replace(/^\s*[-•*] /, '')}</li>`).join('')}</ul>`;
    return `<p>${lines.join('<br>')}</p>`;
  }).join('').replace(/\*\*(.+?)\*\*/g, '<b>$1</b>');
}

function renderArticle(entry, { live } = {}) {
  const a = entry.article;
  const when = new Date(entry.ts).toLocaleString('en-GB', { dateStyle: 'medium', timeStyle: 'short' });
  const meta = [when, entry.pos?.acc ? `±${entry.pos.acc} m` : entry.mode === 'typed' ? 'typed place' : null,
    entry.heading != null ? `facing ${compass8(entry.heading)}` : null,
    `<span class="conf-${esc(a.confidence)}">${esc(a.confidence)} confidence</span>`].filter(Boolean).join(' · ');
  const top = (a.source_ids || [])[0];
  const nearby = (entry.nearby || []).filter((n) => n.id !== top);
  const photosUrl = `https://commons.wikimedia.org/w/index.php?search=${encodeURIComponent(a.place || '')}&title=Special:MediaSearch&type=image`;
  const p = entry.pos;
  const canFocus = nearby.length && lastCtx && entry.context === sourcesToPrompt(lastCtx);
  $('#view-result').innerHTML = `<article class="card">
    ${entry.photo ? `<img class="photo" src="/_blob/${esc(entry.photo)}" alt="Your photo" onerror="this.remove()">` : ''}
    <p class="place">${esc(a.place)}</p>
    <h2>${esc(a.headline)}</h2>
    <div class="meta">${meta}</div>
    ${a.uncertainty_note ? `<p class="note">${esc(a.uncertainty_note)}</p>` : ''}
    ${entry.status === 'pending' ? `<p class="note">${esc(entry.error || 'Claude hasn’t written this yet. It is finished automatically while this page is open.')}</p>
      <button class="btn primary" id="btn-write" type="button">Write it now</button>` : ''}
    <p class="article">${esc(a.article)}</p>
    ${a.facts?.length ? `<ul class="facts">${a.facts.map((f) => `<li>${esc(f)}</li>`).join('')}</ul>` : ''}
    <div class="row">
      <button class="btn" id="btn-listen" type="button">🔊 Listen</button>
      <a class="btn" href="${esc(photosUrl)}" target="_blank" rel="noopener">Photos ↗</a>
      ${p ? `<a class="btn" href="https://www.openstreetmap.org/?mlat=${+p.lat}&mlon=${+p.lon}#map=18/${+p.lat}/${+p.lon}" target="_blank" rel="noopener">Map ↗</a>` : ''}
      <button class="btn" id="btn-delete" type="button">Delete</button>
    </div>
    <section class="chat">
      <h3>Ask about this place</h3>
      <div id="chat-log"></div>
      <div class="chips" id="chat-chips">${['Tell me more', 'Who lived or worked here?', 'What should I look out for?'].map((q) => `<button type="button">${esc(q)}</button>`).join('')}</div>
      <form id="chat-form" class="chat-form">
        <textarea id="chat-input" rows="1" placeholder="Ask a question…" enterkeyhint="send" aria-label="Your question"></textarea>
        <button class="btn primary" type="submit" id="chat-send" aria-label="Send">↑</button>
      </form>
    </section>
    ${a.links?.length ? `<h3>Read more</h3><div class="links">${a.links.map((l) => `<a href="${esc(safeUrl(l.url))}" target="_blank" rel="noopener">${esc(l.label)} ↗</a>`).join('')}</div>` : ''}
    ${canFocus ? `<h3>Not it? Nearby</h3><div class="nearby">${nearby.slice(0, 8).map((n) =>
      `<button type="button" data-id="${esc(n.id)}">${esc(n.name)} <span>· ${esc(n.dist)} m ${compass8(n.bearing)}${n.rel ? ` (${esc(n.rel)})` : ''}</span></button>`).join('')}</div>` : ''}
    <p class="small">${live ? 'Saved ✓ · ' : ''}Written by Claude${entry.mode === 'here' || entry.context?.startsWith('USER POSITION') ? ' from Wikipedia, Wikidata and the Dutch monument register' : ''}. Check the links for details.</p>
  </article>`;
  $('#btn-write')?.addEventListener('click', async (ev) => {
    ev.target.disabled = true; ev.target.textContent = 'Writing…';
    const cur = entries.get(entry.id) || entry; delete cur.error;
    await processEntry(cur);
    renderArticle(entries.get(entry.id) || cur);
  });
  $('#btn-listen').onclick = () => (isSpeaking() ? stopSpeaking() : speak(articleSpeech(a)));
  const del = $('#btn-delete');
  del.onclick = async () => {
    if (del.dataset.armed !== '1') { del.dataset.armed = '1'; del.textContent = 'Tap again to delete'; del.classList.add('primary'); return; }
    await deleteEntry(entry); openHistory();
  };
  document.querySelectorAll('.nearby button').forEach((b) => (b.onclick = () => runHere(lastCtx, { focusId: b.dataset.id })));
  setupChat(entry);
  show('result');
}

// ---------- follow-up chat ----------
const CHAT_RULES = `You are the same local guide, now answering the walker's follow-up questions about the place in the article below. They are there right now, reading on their phone.
- Answer in English and keep it short: usually under 150 words, unless they ask for more detail.
- Use the SOURCES and the article first, plus well-established general knowledge. If web search is available, use it for anything current (opening hours, tickets, events, food nearby) or for details the sources lack. Search by place names, never by coordinates.
- Never invent facts, dates, names or quotes. If you can't find something, say so plainly.
- Don't narrate your searching. Plain text: short paragraphs, "- " bullets and **bold** sparingly; no headings or tables.`;

function chatPreamble(entry) {
  const a = entry.article;
  const when = new Date().toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });
  return `${CHAT_RULES}\n\nToday is ${when}.\n\n${entry.context || `PLACE: ${a.place}`}\n\nARTICLE YOU WROTE EARLIER:\n${a.headline}\n${a.article}\nFacts: ${(a.facts || []).join(' ')}`;
}

function bubble(m) {
  if (m.role === 'user') return `<div class="msg user">${esc(m.text)}</div>`;
  return `<div class="msg bot">${md(m.text)}${m.links?.length ? `<div class="msg-links">${m.links.map((l) =>
    `<a href="${esc(safeUrl(l.url))}" target="_blank" rel="noopener">${esc(l.title)} ↗</a>`).join('')}</div>` : ''}
    ${m.text ? '<button type="button" class="msg-listen">🔊 Listen</button>' : ''}</div>`;
}

function setupChat(entry) {
  entry.chat ||= [];
  const log = $('#chat-log'), form = $('#chat-form'), input = $('#chat-input'), send = $('#chat-send'), chips = $('#chat-chips');
  let asking = false;
  const draw = () => {
    log.innerHTML = entry.chat.map(bubble).join('');
    const bots = entry.chat.filter((m) => m.role === 'assistant');
    log.querySelectorAll('.msg.bot .msg-listen').forEach((b, i) => (b.onclick = () => (isSpeaking() ? stopSpeaking() : speak(bots[i].text.replace(/\*\*/g, '')))));
    chips.hidden = entry.chat.length > 0;
  };
  const grow = () => { input.style.height = 'auto'; input.style.height = `${Math.min(140, input.scrollHeight)}px`; };
  input.oninput = grow;
  input.onkeydown = (e) => { if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && matchMedia('(pointer: fine)').matches) { e.preventDefault(); form.requestSubmit(); } };
  chips.querySelectorAll('button').forEach((b) => (b.onclick = () => { input.value = b.textContent; form.requestSubmit(); }));
  form.onsubmit = async (ev) => {
    ev.preventDefault();
    const q = input.value.trim();
    if (!q || asking) return;
    if (!sample) { log.insertAdjacentHTML('beforeend', `<p class="error">${esc(friendly({ code: 'sampling_disabled' }))}</p>`); return; }
    asking = true; send.disabled = true;
    input.value = ''; grow();
    entry.chat.push({ role: 'user', text: q });
    draw();
    log.insertAdjacentHTML('beforeend', '<div class="msg bot" id="pending"><div class="status"><div class="spinner"></div><span>Thinking…</span></div></div>');
    const turns = [{ role: 'user', content: chatPreamble(entry) },
      ...entry.chat.slice(-20).map((m) => ({ role: m.role, content: m.text }))];
    try {
      const res = await sample(turns, { cache: false, ...(canSearch() ? { webSearch: true } : {}),
        onText: ({ text }) => { const el = $('#pending'); if (el) el.innerHTML = md(text); } });
      const links = (res.sources || []).filter((s) => /^https:\/\//.test(s.url)).slice(0, 5).map((s) => ({ url: s.url, title: s.title || new URL(s.url).hostname }));
      entry.chat.push({ role: 'assistant', text: res.text.trim(), links });
      if (entry.chat.length > 60) entry.chat = entry.chat.slice(-60);
      saveEntry(entry);
    } catch (e) {
      entry.chat.pop();
      input.value = q;
      log.insertAdjacentHTML('beforeend', `<p class="error">${esc(e?.code === 'cancelled' ? 'Stopped.' : friendly(e))}</p>`);
    } finally {
      $('#pending')?.remove();
      draw();
      asking = false; send.disabled = false;
    }
  };
  draw();
}

// ---------- saved list ----------
let histMode = ls.get('wh.histmode', matchMedia('(min-width: 900px)').matches ? 'read' : 'list');
const dayKey = (ts) => new Date(ts).toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });
function feedCard(e) {
  const a = e.article || {};
  const pending = e.status === 'pending';
  return `<article class="card feed">
    ${e.photo ? `<img class="photo" src="/_blob/${esc(e.photo)}" alt="Your photo" loading="lazy" onerror="this.remove()">` : ''}
    <p class="place">${esc(a.place)} · ${new Date(e.ts).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })}</p>
    <h2>${esc(a.headline)}</h2>
    ${pending ? `<p class="note">${esc(e.error || 'Waiting for Claude. It is written automatically while this page is open.')}</p>` : ''}
    ${a.uncertainty_note ? `<p class="note">${esc(a.uncertainty_note)}</p>` : ''}
    <p class="article">${esc(a.article)}</p>
    ${a.facts?.length ? `<ul class="facts">${a.facts.map((f) => `<li>${esc(f)}</li>`).join('')}</ul>` : ''}
    ${a.links?.length ? `<div class="links">${a.links.slice(0, 4).map((l) => `<a href="${esc(safeUrl(l.url))}" target="_blank" rel="noopener">${esc(l.label)} ↗</a>`).join('')}</div>` : ''}
    <div class="row"><button class="btn" type="button" data-open="${esc(e.id)}">${pending ? 'Open' : e.chat?.length ? `Questions (${e.chat.filter((m) => m.role === 'user').length})` : 'Ask a question'}</button></div>
  </article>`;
}
function drawHistory() {
  const list = [...entries.values()].sort((a, b) => b.ts - a.ts);
  document.querySelectorAll('[data-hist]').forEach((b) => b.classList.toggle('on', b.dataset.hist === histMode));
  const waiting = list.filter((e) => e.status === 'pending').length;
  $('#history-msg').textContent = waiting ? `${waiting} photo${waiting === 1 ? '' : 's'} waiting for Claude${sweeping ? ' · writing now…' : ''}.` : '';
  if (!list.length) { $('#history-list').innerHTML = `<p class="hint">${loaded ? 'Nothing saved yet. Every article is saved here automatically.' : 'Loading…'}</p>`; return; }
  if (histMode === 'read') {
    let html = '', day = '';
    for (const e of list) {
      const d = dayKey(e.ts);
      if (d !== day) { day = d; const towns = [...new Set(list.filter((x) => dayKey(x.ts) === d).map((x) => x.address?.city).filter(Boolean))];
        html += `<h3 class="day">${esc(d)}${towns.length ? ` · ${esc(towns.join(', '))}` : ''}</h3>`; }
      html += feedCard(e);
    }
    $('#history-list').innerHTML = html;
    document.querySelectorAll('[data-open]').forEach((b) => (b.onclick = () => { const e = entries.get(b.dataset.open); if (e) renderArticle(e); }));
    return;
  }
  $('#history-list').innerHTML = list.map((e) => `<button class="hist" type="button" data-id="${esc(e.id)}">
      ${e.photo ? `<img src="/_blob/${esc(e.photo)}" alt="" loading="lazy">` : `<div class="ph">${e.mode === 'camera' ? '📷' : e.mode === 'typed' ? '✎' : '📍'}</div>`}
      <div><b>${esc(e.article?.headline)}</b><span>${e.status === 'pending' ? 'Waiting for Claude · ' : ''}${esc(e.article?.place)} · ${new Date(e.ts).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' })}</span></div>
    </button>`).join('');
  document.querySelectorAll('.hist').forEach((b) => (b.onclick = () => { const e = entries.get(b.dataset.id); if (e) renderArticle(e); }));
}
function openHistory() { drawHistory(); show('history'); }

// Import the JSON exported by the old (API key) app.
async function importFile(f) {
  const msg = $('#history-msg');
  if (!db || !uid) { msg.textContent = 'Saving isn’t available here, so nothing can be imported.'; return; }
  let list;
  try { list = JSON.parse(await f.text()); } catch { msg.textContent = 'That file is not a What’s Here export.'; return; }
  if (!Array.isArray(list)) { msg.textContent = 'That file is not a What’s Here export.'; return; }
  let n = 0;
  for (const old of list) {
    if (!old?.id || !old.article || entries.has(`i${old.id}`)) continue;
    msg.textContent = `Importing ${n + 1} of ${list.length}…`;
    let photo = null;
    if (assets && /^data:image\/jpeg;base64,/.test(old.thumb || '')) {
      try {
        const bin = atob(old.thumb.split(',')[1]);
        const bytes = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
        photo = (await assets.upload(new Blob([bytes], { type: 'image/jpeg' }), { type: 'image/jpeg' })).id;
      } catch {}
    }
    const a = old.article;
    const links = [...(a.links || []), ...(a.images || []).slice(0, 1).map((im) => ({ label: `Photo: ${im.caption}`, url: im.page }))]
      .filter((l) => /^https:\/\//.test(l.url || ''));
    await saveEntry({ id: `i${old.id}`, ts: old.ts || Date.now(), mode: old.mode === 'camera' ? 'camera' : 'here', pos: old.pos || null, heading: old.heading ?? null,
      address: old.address || null, photo, context: old.context || '', nearby: old.nearby || [],
      chat: (old.chat || []).map((m) => ({ role: m.role, text: m.text || '', links: m.links || [] })),
      article: { place: a.place || '', headline: a.headline || '', article: a.article || '', facts: a.facts || [], confidence: a.confidence || 'medium',
        uncertainty_note: a.uncertainty_note || '', source_ids: a.source_ids || [], links } });
    n++;
  }
  msg.textContent = `Imported ${n} article${n === 1 ? '' : 's'}.`;
  drawHistory();
}

// ---------- map ----------
let map = null;
const withPos = () => [...entries.values()].filter((e) => e.pos && typeof e.pos.lat === 'number');
function openMap(which) {
  show('map');
  if (!map) map = createMap($('#map'), (id) => {
    const e = entries.get(id);
    $('#map-pop').innerHTML = e ? `<div class="card"><p class="place">${esc(e.article.place)}</p><b>${esc(e.article.headline)}</b>
      <div class="meta">${new Date(e.ts).toLocaleDateString('en-GB', { dateStyle: 'medium' })}</div><button class="btn primary" id="pop-open" type="button">Open article</button></div>` : '';
    $('#pop-open')?.addEventListener('click', () => renderArticle(e));
  });
  const pts = withPos();
  map.update(pts);
  map.fit(which || 'all');
  const towns = new Set(pts.map((e) => e.address?.city).filter(Boolean));
  const days = new Set(pts.map((e) => new Date(e.ts).toDateString()));
  $('#map-stats').textContent = pts.length
    ? `${pts.length} place${pts.length === 1 ? '' : 's'} · ${towns.size} town${towns.size === 1 ? '' : 's'} · ${days.size} day${days.size === 1 ? '' : 's'}`
    : 'No places yet. They appear here after you use What’s here or Camera.';
}

// ---------- settings ----------
function drawCaps() {
  $('#set-speak').checked = prefs.autoSpeak;
  $('#set-search').checked = prefs.search;
  const bits = [sample ? 'Claude: connected' : 'Claude: not available here',
    limits?.webSearch ? 'web search: available' : 'web search: not available',
    limits?.images ? 'photos: available' : 'photos: not available',
    db && uid ? 'saving: on' : 'saving: off', tts ? 'voice: Claude' : 'voice: device'];
  $('#settings-caps').textContent = bits.join(' · ');
}

// ---------- wiring ----------
$('#btn-cam').onclick = () => $('#cam-input').click();
$('#cam-input').onchange = (e) => runCamera(e.target.files?.[0]);
$('#where-form').onsubmit = (e) => { e.preventDefault(); runTyped($('#where-input').value); };
$('#nav-home').onclick = () => show('home');
$('#nav-history').onclick = openHistory;
$('#nav-map').onclick = () => openMap();
$('#nav-settings').onclick = () => { drawCaps(); show('settings'); };
document.querySelectorAll('[data-fit]').forEach((b) => (b.onclick = () => map?.fit(b.dataset.fit)));
$('#zoom-in').onclick = () => map?.zoom(0.5);
$('#zoom-out').onclick = () => map?.zoom(2);
document.querySelectorAll('[data-hist]').forEach((b) => (b.onclick = () => { histMode = b.dataset.hist; ls.set('wh.histmode', histMode); drawHistory(); }));
addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible' && loaded) sweepPending(); });
$('#btn-import').onclick = () => $('#import-input').click();
$('#import-input').onchange = async (e) => { const f = e.target.files?.[0]; if (f) await importFile(f); e.target.value = ''; };
$('#btn-copy').onclick = async () => {
  const data = JSON.stringify([...entries.values()].sort((a, b) => b.ts - a.ts), null, 1);
  try { await navigator.clipboard.writeText(data); $('#history-msg').textContent = `Copied ${entries.size} articles.`; }
  catch { $('#history-msg').textContent = 'Copying is blocked here.'; }
};
$('#set-speak').onchange = (e) => { prefs.autoSpeak = e.target.checked; ls.set('wh.prefs', prefs); };
$('#set-search').onchange = (e) => { prefs.search = e.target.checked; ls.set('wh.prefs', prefs); };
addEventListener('hashchange', () => { if (ready) handleHash(); });
$('#btn-here').href = GPS_PAGE;
if (typeof speechSynthesis !== 'undefined') try { speechSynthesis.getVoices(); } catch {}

init();
