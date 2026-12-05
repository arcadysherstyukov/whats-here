import Anthropic from './vendor/anthropic.mjs';
import { renderMap, fitMap } from './map.js?v=4';
import { loadSyncCfg, saveSyncCfg, syncConfigured, syncNow, addTombstone } from './sync.js?v=4';

// ---------- settings ----------
const SETTINGS_KEY = 'wh.settings';
const DEFAULTS = { apiKey: '', model: 'claude-opus-5-5', radius: 300, autoSpeak: false };
function loadSettings() {
  try { return { ...DEFAULTS, ...JSON.parse(localStorage.getItem(SETTINGS_KEY) || '{}') }; }
  catch { return { ...DEFAULTS }; }
}
function saveSettings(s) { try { localStorage.setItem(SETTINGS_KEY, JSON.stringify(s)); } catch {} }
let settings = loadSettings();

// ---------- tiny helpers ----------
const $ = (s) => document.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const safeUrl = (u) => (/^https:\/\//.test(u || '') ? u : '#');

function show(view) {
  document.querySelectorAll('.view').forEach((v) => v.classList.toggle('active', v.id === `view-${view}`));
  $('#nav-home').hidden = view === 'home';
  window.scrollTo(0, 0);
}

async function fetchJSON(url, opts = {}, ms = 9000) {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), ms);
  try {
    const r = await fetch(url, { ...opts, signal: ctl.signal });
    if (!r.ok) throw new Error(`${r.status} from ${new URL(url).host}`);
    return await r.json();
  } finally { clearTimeout(t); }
}

// ---------- geometry ----------
const rad = (d) => (d * Math.PI) / 180;
function distM(a, b) {
  const R = 6371000, dLat = rad(b.lat - a.lat), dLon = rad(b.lon - a.lon);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}
function bearing(a, b) {
  const y = Math.sin(rad(b.lon - a.lon)) * Math.cos(rad(b.lat));
  const x = Math.cos(rad(a.lat)) * Math.sin(rad(b.lat)) - Math.sin(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.cos(rad(b.lon - a.lon));
  return ((Math.atan2(y, x) * 180) / Math.PI + 360) % 360;
}
const compass8 = (d) => ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'][Math.round(d / 45) % 8];
function relDir(b, heading) {
  if (heading == null) return null;
  const d = ((b - heading + 540) % 360) - 180, a = Math.abs(d);
  if (a <= 30) return 'ahead';
  if (a <= 70) return d > 0 ? 'ahead-right' : 'ahead-left';
  if (a <= 110) return d > 0 ? 'right' : 'left';
  if (a < 150) return d > 0 ? 'behind-right' : 'behind-left';
  return 'behind';
}

// ---------- location + compass ----------
function getPosition() {
  return new Promise((resolve, reject) => {
    if (!navigator.geolocation) return reject(new Error('This browser has no GPS access.'));
    navigator.geolocation.getCurrentPosition(
      (p) => resolve({ lat: p.coords.latitude, lon: p.coords.longitude, acc: Math.round(p.coords.accuracy) }),
      (e) => reject(new Error(e.code === 1
        ? 'Location permission denied. Allow it in iPhone Settings → Privacy → Location Services → Safari Websites.'
        : 'Could not get a GPS fix. Try again in the open, away from tall buildings.')),
      { enableHighAccuracy: true, timeout: 20000, maximumAge: 5000 });
  });
}

let compassState = localStorage.getItem('wh.compass') || 'unknown'; // unknown | granted | denied
async function requestCompass() {
  // Must run inside a tap handler (iOS requirement).
  try {
    if (typeof DeviceOrientationEvent !== 'undefined' && typeof DeviceOrientationEvent.requestPermission === 'function') {
      compassState = (await DeviceOrientationEvent.requestPermission()) === 'granted' ? 'granted' : 'denied';
    } else {
      compassState = 'ondeviceorientation' in window ? 'granted' : 'denied';
    }
  } catch { compassState = 'denied'; }
  try { localStorage.setItem('wh.compass', compassState); } catch {}
  return compassState;
}
function getHeading(ms = 1500) {
  return new Promise((resolve) => {
    if (compassState !== 'granted') return resolve(null);
    let done = false;
    const finish = (v) => {
      if (done) return; done = true;
      removeEventListener('deviceorientation', h); removeEventListener('deviceorientationabsolute', h);
      resolve(v);
    };
    const h = (e) => {
      const v = e.webkitCompassHeading ?? (e.absolute && e.alpha != null ? (360 - e.alpha) % 360 : null);
      if (v != null) finish(Math.round(v));
    };
    addEventListener('deviceorientation', h); addEventListener('deviceorientationabsolute', h);
    setTimeout(() => finish(null), ms);
  });
}

// ---------- grounding sources ----------
async function reverseGeocode(lat, lon) {
  const u = `https://nominatim.openstreetmap.org/reverse?${new URLSearchParams({ lat, lon, format: 'jsonv2', zoom: '18', addressdetails: '1', 'accept-language': 'en' })}`;
  const j = await fetchJSON(u);
  const a = j.address || {};
  return {
    name: j.name || '',
    street: [a.road || a.pedestrian || a.footway || a.square, a.house_number].filter(Boolean).join(' '),
    area: a.neighbourhood || a.quarter || a.suburb || '',
    city: a.city || a.town || a.village || a.municipality || '',
    province: a.state || '',
    display: j.display_name || '',
  };
}

async function wikipediaNearby(lang, lat, lon, radius) {
  const u = `https://${lang}.wikipedia.org/w/api.php?${new URLSearchParams({
    action: 'query', generator: 'geosearch', ggscoord: `${lat}|${lon}`, ggsradius: String(Math.min(10000, radius * 1.5)), ggslimit: '12',
    prop: 'extracts|coordinates|info|pageimages', piprop: 'thumbnail|name', pithumbsize: '960', exintro: '1', explaintext: '1', exchars: '900', exlimit: 'max', inprop: 'url', colimit: 'max',
    format: 'json', origin: '*',
  })}`;
  const j = await fetchJSON(u);
  return Object.values(j.query?.pages || {}).map((p) => ({
    lang, title: p.title, url: p.fullurl, text: p.extract || '',
    lat: p.coordinates?.[0]?.lat, lon: p.coordinates?.[0]?.lon,
    image: p.thumbnail?.source ? { src: p.thumbnail.source, page: `https://${lang}.wikipedia.org/wiki/File:${encodeURIComponent(p.pageimage || '')}` } : null,
  }));
}

// Rijksmonumenten (Dutch national heritage register) via Wikidata, property P359.
async function monumentsNearby(lat, lon, radius) {
  const q = `SELECT ?item ?itemLabel ?itemDescription ?rm ?loc ?inception ?typeLabel ?enwiki ?nlwiki ?image WHERE {
  SERVICE wikibase:around { ?item wdt:P625 ?loc . bd:serviceParam wikibase:center "Point(${lon} ${lat})"^^geo:wktLiteral .
    bd:serviceParam wikibase:radius "${radius / 1000}" . bd:serviceParam wikibase:distance ?dist . }
  ?item wdt:P359 ?rm .
  OPTIONAL { ?item wdt:P571 ?inception }
  OPTIONAL { ?item wdt:P18 ?image }
  OPTIONAL { ?item wdt:P31 ?type }
  OPTIONAL { ?enwiki schema:about ?item ; schema:isPartOf <https://en.wikipedia.org/> }
  OPTIONAL { ?nlwiki schema:about ?item ; schema:isPartOf <https://nl.wikipedia.org/> }
  SERVICE wikibase:label { bd:serviceParam wikibase:language "en,nl". }
} ORDER BY ?dist LIMIT 200`;
  const j = await fetchJSON(`https://query.wikidata.org/sparql?${new URLSearchParams({ query: q, format: 'json' })}`,
    { headers: { Accept: 'application/sparql-results+json' } }, 12000);
  const byItem = new Map();
  for (const r of j.results?.bindings || []) {
    const id = r.item.value;
    const m = /Point\(([-\d.]+) ([-\d.]+)\)/.exec(r.loc?.value || '');
    if (!m) continue;
    const e = byItem.get(id) || {
      wikidata: id, name: r.itemLabel?.value, description: r.itemDescription?.value || '', rmId: r.rm.value,
      lon: +m[1], lat: +m[2], inception: r.inception?.value?.slice(0, 4) || '', types: new Set(),
      enwiki: r.enwiki?.value, nlwiki: r.nlwiki?.value, image: commonsImage(r.image?.value),
    };
    if (r.typeLabel?.value && !/^Q\d+$/.test(r.typeLabel.value)) e.types.add(r.typeLabel.value);
    byItem.set(id, e);
  }
  return [...byItem.values()].map((e) => ({ ...e, types: [...e.types].slice(0, 3) }));
}

// Wikidata gives http://commons.wikimedia.org/wiki/Special:FilePath/<file>; ask for a 960px rendition.
function commonsImage(v) {
  if (!v) return null;
  const file = decodeURIComponent(v.split('/').pop());
  return { src: `https://commons.wikimedia.org/wiki/Special:FilePath/${encodeURIComponent(file)}?width=960`,
    page: `https://commons.wikimedia.org/wiki/File:${encodeURIComponent(file.replace(/ /g, '_'))}` };
}

const normUrl = (u) => { try { return decodeURIComponent(u).replace(/^http:/, 'https:').replace(/ /g, '_'); } catch { return u; } };

async function gatherSources(pos, heading) {
  const r = settings.radius;
  const [geo, mons, en, nl] = await Promise.allSettled([
    reverseGeocode(pos.lat, pos.lon), monumentsNearby(pos.lat, pos.lon, r),
    wikipediaNearby('en', pos.lat, pos.lon, r), wikipediaNearby('nl', pos.lat, pos.lon, r),
  ]);
  const wiki = [...(en.value || []), ...(nl.value || [])];
  const wikiByUrl = new Map(wiki.map((w) => [normUrl(w.url), w]));
  const used = new Set();
  const items = [];

  for (const m of mons.value || []) {
    const links = [];
    const texts = [];
    let image = m.image;
    for (const [lang, u] of [['en', m.enwiki], ['nl', m.nlwiki]]) {
      if (!u) continue;
      const w = wikiByUrl.get(normUrl(u));
      if (w) { used.add(normUrl(u)); if (w.text) texts.push(`Wikipedia (${lang}): ${w.text}`); image ||= w.image; }
      links.push({ label: `Wikipedia (${lang}): ${m.name}`, url: u });
    }
    links.push({ label: `Rijksmonument ${m.rmId} — official register`, url: `https://monumentenregister.cultureelerfgoed.nl/monumenten/${encodeURIComponent(m.rmId)}` });
    items.push({ kind: 'monument', name: m.name, lat: m.lat, lon: m.lon, rmId: m.rmId, inception: m.inception,
      types: m.types, description: m.description, text: texts.join('\n'), links, image });
  }
  for (const w of wiki) {
    if (used.has(normUrl(w.url)) || w.lat == null) continue;
    items.push({ kind: 'wikipedia', name: w.title, lat: w.lat, lon: w.lon, text: `Wikipedia (${w.lang}): ${w.text}`, image: w.image,
      links: [{ label: `Wikipedia (${w.lang}): ${w.title}`, url: w.url }] });
  }
  for (const it of items) {
    it.dist = Math.round(distM(pos, it));
    it.bearing = Math.round(bearing(pos, it));
    it.rel = relDir(it.bearing, heading);
  }
  // Old centres have hundreds of monuments (mostly houses) within a few hundred metres.
  // Keep the 8 nearest regardless, then up to 10 more that have a Wikipedia article.
  items.sort((a, b) => a.dist - b.dist);
  const nearest = items.slice(0, 8);
  const notable = items.slice(8).filter((it) => it.text).slice(0, 10);
  const sources = [...nearest, ...notable].sort((a, b) => a.dist - b.dist).map((it, i) => ({ ...it, id: `S${i + 1}` }));

  const failed = [['address lookup', geo], ['monument register', mons], ['English Wikipedia', en], ['Dutch Wikipedia', nl]]
    .filter(([, p]) => p.status === 'rejected').map(([n]) => n);
  return { address: geo.value || null, sources, failed };
}

function sourcesToPrompt(ctx) {
  const { pos, heading, address, sources } = ctx;
  const lines = [];
  lines.push(`USER POSITION: ${pos.lat.toFixed(5)}, ${pos.lon.toFixed(5)} (GPS accuracy ±${pos.acc} m)`);
  lines.push(heading != null ? `FACING: ${heading}° (${compass8(heading)})` : 'FACING: unknown (no compass reading)');
  if (address) lines.push(`ADDRESS (OpenStreetMap): ${[address.name, address.street, address.area, address.city, address.province].filter(Boolean).join(', ')}`);
  lines.push('', 'SOURCES (nearest first):');
  if (!sources.length) lines.push('(none found within the search radius)');
  for (const s of sources) {
    const where = `${s.dist} m ${compass8(s.bearing)}${s.rel ? `, ${s.rel}` : ''}`;
    const bits = [`[${s.id}] ${s.name} — ${where}`];
    if (s.kind === 'monument') {
      bits.push(`  Rijksmonument no. ${s.rmId}${s.types?.length ? `; type: ${s.types.join(', ')}` : ''}${s.inception ? `; built/started: ${s.inception}` : ''}`);
      if (s.description) bits.push(`  Wikidata: ${s.description}`);
    }
    if (s.text) bits.push(`  ${s.text.replace(/\s+/g, ' ').trim()}`);
    lines.push(bits.join('\n'));
  }
  return lines.join('\n');
}

// ---------- Claude ----------
const SYSTEM = `You are an accurate, engaging local guide for someone walking around the Netherlands. You write short English pieces about the place they are standing at or photographing.

Rules:
- Base specific claims (dates, names, numbers, events) only on the SOURCES given, or on well-established general history of the town or region. Never invent anecdotes, dates or people. If the sources are thin, write less rather than pad.
- Choose the most likely subject: the nearest notable place, preferring one in the direction the user is facing when a heading is given. GPS in old centres is often off by 10-30 m.
- If the subject is uncertain, give one short sentence in uncertainty_note and set confidence to medium or low. Otherwise uncertainty_note is an empty string.
- article: 90-110 words, a 30-second read. Plain prose, no markdown, no headings, no lists. Open with what the user is looking at, then the most interesting history.
- facts: 2 or 3 short, surprising facts, one sentence each, drawn from the sources.
- source_ids: ids of the sources you actually relied on, most important first.
- Sources in Dutch: translate the content; keep Dutch proper names.`;

const CAMERA_RULES = `A photo the user just took is attached. Work out what it shows by matching it against the SOURCES, using distance and direction. Famous landmarks may be recognised from the image itself. If it is an ordinary building you cannot match with confidence, do not guess a name: describe what is visible (architectural style, likely period, gable type, materials) and name the nearest plausible candidates, with confidence low.`;

const SCHEMA = {
  type: 'object', additionalProperties: false,
  required: ['place', 'headline', 'article', 'facts', 'confidence', 'uncertainty_note', 'source_ids'],
  properties: {
    place: { type: 'string', description: 'Short name of the subject, e.g. "Westerkerk, Amsterdam"' },
    headline: { type: 'string', description: 'Engaging headline, max 10 words' },
    article: { type: 'string' },
    facts: { type: 'array', items: { type: 'string' } },
    confidence: { type: 'string', enum: ['high', 'medium', 'low'] },
    uncertainty_note: { type: 'string' },
    source_ids: { type: 'array', items: { type: 'string' } },
  },
};

async function writeArticle(ctx, { image, focusId } = {}) {
  const client = new Anthropic({ apiKey: settings.apiKey, dangerouslyAllowBrowser: true, maxRetries: 1, timeout: 120000 });
  let task = image ? CAMERA_RULES : 'Write about what is here.';
  if (focusId) task = `The user tapped [${focusId}] in the nearby list: write about that place specifically.`;
  const content = [];
  if (image) content.push({ type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: image } });
  content.push({ type: 'text', text: `${sourcesToPrompt(ctx)}\n\nTASK: ${task}` });

  const params = {
    model: settings.model,
    max_tokens: 8000,
    system: SYSTEM,
    output_config: { effort: 'low', format: { type: 'json_schema', schema: SCHEMA } },
    messages: [{ role: 'user', content }],
  };
  // Server-side refusal fallback (not available for Haiku).
  if (settings.model !== 'claude-haiku-5-5') { params.betas = ['server-side-fallback-2026-07-01']; params.fallbacks = 'default'; }

  const res = await client.beta.messages.create(params);
  if (res.stop_reason === 'refusal') throw new Error('Claude declined to write about this request.');
  if (res.stop_reason === 'max_tokens') throw new Error('The response was cut off. Please try again.');
  const text = res.content.filter((b) => b.type === 'text').map((b) => b.text).join('');
  const out = JSON.parse(text);
  // Links come only from real sources, never from the model.
  const byId = new Map(ctx.sources.map((s) => [s.id, s]));
  const seen = new Set();
  out.links = (out.source_ids || []).flatMap((id) => byId.get(id)?.links || [])
    .filter((l) => (seen.has(l.url) ? false : seen.add(l.url)));
  // Photos of the places the article is about, from Wikimedia Commons / Wikipedia (never generated).
  const seenImg = new Set();
  out.images = (out.source_ids || []).map((id) => byId.get(id)).filter((s) => s?.image)
    .filter((s) => (seenImg.has(s.image.src) ? false : seenImg.add(s.image.src)))
    .slice(0, 3).map((s) => ({ src: s.image.src, page: s.image.page, caption: s.name }));
  out.model = res.model;
  return out;
}

function friendlyError(e) {
  if (e instanceof Anthropic.AuthenticationError) return 'Your API key was rejected. Check it in Settings.';
  if (e instanceof Anthropic.PermissionDeniedError) return 'This API key is not allowed to use that model.';
  if (e instanceof Anthropic.RateLimitError) return 'Rate limit or spend limit reached. Wait a minute or check your Anthropic Console.';
  if (e instanceof Anthropic.APIConnectionError) return 'No connection to Claude. Check your mobile data.';
  if (e instanceof Anthropic.APIError) return `Claude API error (${e.status ?? '?'}): ${e.message}`;
  return e?.message || String(e);
}

// ---------- storage (IndexedDB) ----------
function openDB() {
  return new Promise((res, rej) => {
    const r = indexedDB.open('whats-here', 1);
    r.onupgradeneeded = () => r.result.createObjectStore('history', { keyPath: 'id' });
    r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error);
  });
}
async function store(mode, fn) {
  const db = await openDB();
  return new Promise((res, rej) => {
    const t = db.transaction('history', mode); const req = fn(t.objectStore('history'));
    t.oncomplete = () => res(req?.result); t.onerror = () => rej(t.error);
  });
}
const putRaw = (e) => store('readwrite', (s) => s.put(e));
const removeRaw = (id) => store('readwrite', (s) => s.delete(id));
const allEntries = async () => ((await store('readonly', (s) => s.getAll())) || []).sort((a, b) => b.ts - a.ts);
// Local edits are marked dirty so the next sync uploads them.
const saveEntry = async (e) => { e._dirty = true; await putRaw(e); scheduleSync(); };
const deleteEntry = async (id) => { await removeRaw(id); addTombstone(id); scheduleSync(); };
const syncDb = { getAll: allEntries, putSynced: (e) => putRaw({ ...e, _dirty: false }), removeLocal: removeRaw };

// ---------- sync ----------
let syncTimer = null;
let syncState = { status: 'idle', msg: '' };
function scheduleSync(delay = 1500) {
  if (!syncConfigured()) return;
  clearTimeout(syncTimer);
  syncTimer = setTimeout(runSync, delay);
}
async function runSync() {
  if (!syncConfigured() || !navigator.onLine) return;
  syncState = { status: 'busy', msg: 'Syncing…' }; drawSyncStatus();
  try {
    const n = await syncNow(syncDb);
    syncState = { status: 'ok', msg: '' };
    if ((n.down || n.deleted) && $('#view-history').classList.contains('active')) openHistory();
    if ((n.down || n.deleted) && $('#view-map').classList.contains('active')) openMap();
  } catch (e) {
    syncState = { status: 'error', msg: e.message || String(e) };
  }
  drawSyncStatus();
}
function drawSyncStatus() {
  const el = $('#sync-status');
  if (!el) return;
  if (!syncConfigured()) { el.textContent = 'Sync is off. Set it up in Settings to see your places on a computer.'; return; }
  const last = loadSyncCfg().last;
  el.textContent = syncState.status === 'busy' ? 'Syncing…'
    : syncState.status === 'error' ? `Sync failed: ${syncState.msg}`
    : last ? `Synced ${new Date(last).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })}` : 'Not synced yet.';
  el.classList.toggle('error', syncState.status === 'error');
}
navigator.storage?.persist?.().catch(() => {});

// ---------- speech ----------
function unlockSpeech() { try { speechSynthesis.speak(new SpeechSynthesisUtterance('')); } catch {} }
function speak(text) {
  try {
    speechSynthesis.cancel();
    const u = new SpeechSynthesisUtterance(text);
    const voices = speechSynthesis.getVoices();
    u.voice = voices.find((v) => v.lang === 'en-GB') || voices.find((v) => v.lang.startsWith('en')) || null;
    u.lang = u.voice?.lang || 'en-GB';
    speechSynthesis.speak(u);
  } catch {}
}

// ---------- image ----------
async function loadImage(file) {
  const url = URL.createObjectURL(file);
  try {
    const img = new Image(); img.src = url; await img.decode(); return img;
  } finally { setTimeout(() => URL.revokeObjectURL(url), 1000); }
}
function resize(img, maxSide, quality) {
  const k = Math.min(1, maxSide / Math.max(img.naturalWidth, img.naturalHeight));
  const c = document.createElement('canvas');
  c.width = Math.round(img.naturalWidth * k); c.height = Math.round(img.naturalHeight * k);
  c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
  return c.toDataURL('image/jpeg', quality);
}

// ---------- rendering ----------
function renderStatus(msg, photo) {
  $('#view-result').innerHTML = `<div class="card">${photo ? `<img class="photo" src="${photo}" alt="">` : ''}
    <div class="status"><div class="spinner"></div><div id="status-text">${esc(msg)}</div></div></div>`;
  show('result');
}
const setStatus = (msg) => { const el = $('#status-text'); if (el) el.textContent = msg; };

function renderError(msg) {
  $('#view-result').innerHTML = `<div class="card"><p class="error">${esc(msg)}</p>
    <div class="row"><button class="btn" id="err-home">Back</button>
    ${/Settings/.test(msg) ? '<button class="btn primary" id="err-settings">Open Settings</button>' : ''}</div></div>`;
  $('#err-home').onclick = () => show('home');
  $('#err-settings')?.addEventListener('click', () => openSettings());
  show('result');
}

function renderArticle(entry, { live } = {}) {
  const a = entry.article;
  const when = new Date(entry.ts).toLocaleString('en-GB', { dateStyle: 'medium', timeStyle: 'short' });
  const meta = [when, `±${entry.pos.acc} m`, entry.heading != null ? `facing ${compass8(entry.heading)}` : null,
    `<span class="conf-${esc(a.confidence)}">${esc(a.confidence)} confidence</span>`].filter(Boolean).join(' · ');
  const nearby = (entry.nearby || []).filter((n) => !(a.source_ids || []).slice(0, 1).includes(n.id));
  $('#view-result').innerHTML = `<article class="card">
    ${entry.thumb ? `<img class="photo" src="${entry.thumb}" alt="Your photo">` : ''}
    ${a.images?.length ? `<figure class="ref"><img src="${esc(safeUrl(a.images[0].src))}" alt="${esc(a.images[0].caption)}" onerror="this.parentElement.remove()">
      <figcaption>${entry.thumb ? 'Reference photo: ' : ''}${esc(a.images[0].caption)} · <a href="${esc(safeUrl(a.images[0].page))}" target="_blank" rel="noopener">Wikimedia</a></figcaption></figure>` : ''}
    <p class="place">${esc(a.place)}</p>
    <h2>${esc(a.headline)}</h2>
    <div class="meta">${meta}</div>
    ${a.uncertainty_note ? `<p class="note">${esc(a.uncertainty_note)}</p>` : ''}
    <p class="article">${esc(a.article)}</p>
    ${a.facts?.length ? `<ul class="facts">${a.facts.map((f) => `<li>${esc(f)}</li>`).join('')}</ul>` : ''}
    ${a.images?.length > 1 ? `<div class="strip">${a.images.slice(1).map((im) => `<figure><a href="${esc(safeUrl(im.page))}" target="_blank" rel="noopener"><img src="${esc(safeUrl(im.src))}" alt="${esc(im.caption)}" loading="lazy" onerror="this.closest('figure').remove()"></a><figcaption>${esc(im.caption)}</figcaption></figure>`).join('')}</div>` : ''}
    <div class="row"><button class="btn" id="btn-listen">🔊 Listen</button>
      <a class="btn" href="https://www.openstreetmap.org/?mlat=${entry.pos.lat}&mlon=${entry.pos.lon}#map=18/${entry.pos.lat}/${entry.pos.lon}" target="_blank" rel="noopener">Map</a>
      ${live ? '' : '<button class="btn" id="btn-delete">Delete</button>'}</div>
    <section class="chat">
      <h3>Ask about this place</h3>
      <div id="chat-log"></div>
      <div class="chips" id="chat-chips">${['Tell me more', 'Who lived or worked here?', 'What should I look out for?']
        .map((q) => `<button type="button">${esc(q)}</button>`).join('')}</div>
      <form id="chat-form" class="chat-form">
        <textarea id="chat-input" rows="1" placeholder="Ask a question…" enterkeyhint="send"></textarea>
        <button class="btn primary" type="submit" id="chat-send" aria-label="Send">↑</button>
      </form>
    </section>
    ${a.links?.length ? `<h3>Read more</h3><div class="links">${a.links.map((l) => `<a href="${esc(safeUrl(l.url))}" target="_blank" rel="noopener">${esc(l.label)} ↗</a>`).join('')}</div>` : ''}
    ${live && nearby.length ? `<h3>Not it? Nearby</h3><div class="nearby">${nearby.slice(0, 8).map((n) =>
      `<button data-id="${esc(n.id)}">${esc(n.name)} <span>· ${n.dist} m ${compass8(n.bearing)}${n.rel ? ` (${esc(n.rel)})` : ''}</span></button>`).join('')}</div>` : ''}
    <p class="small">Saved ✓ · written by ${esc(a.model || '')} from Wikipedia, Wikidata and the Dutch monument register. Check the links for details.</p>
  </article>`;
  $('#btn-listen').onclick = () => speak(`${a.headline}. ${a.article} ${(a.facts || []).join(' ')}`);
  $('#btn-delete')?.addEventListener('click', async () => { await deleteEntry(entry.id); openHistory(); });
  document.querySelectorAll('.nearby button').forEach((b) => (b.onclick = () => runFocus(b.dataset.id)));
  setupChat(entry);
  show('result');
}

// ---------- follow-up chat ----------
const CHAT_SYSTEM = `You are the same local guide, now answering the walker's follow-up questions about the place in the article below. They are standing there right now, reading on their phone.
- Answer in English and keep it short: usually under 150 words, unless they ask for more detail.
- Use the SOURCES and the article first, plus well-established general knowledge. Use web search for anything current (opening hours, tickets, events, food nearby) or for details the sources lack.
- Never invent facts, dates, names or quotes. If you can't find something, say so plainly.
- Don't narrate your searching. Plain text: short paragraphs, "- " bullets and **bold** sparingly; no headings or tables.`;

function chatSystem(entry) {
  const a = entry.article;
  const when = new Date().toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });
  return `${CHAT_SYSTEM}\n\nToday is ${when}.\n\n${entry.context || `PLACE: ${a.place}`}\n\nARTICLE YOU WROTE EARLIER:\n${a.headline}\n${a.article}\nFacts: ${(a.facts || []).join(' ')}`;
}

function md(t) {
  return esc(t).trim().split(/\n{2,}/).map((b) => {
    const lines = b.split('\n');
    if (lines.every((l) => /^\s*[-•*] /.test(l))) return `<ul>${lines.map((l) => `<li>${l.replace(/^\s*[-•*] /, '')}</li>`).join('')}</ul>`;
    return `<p>${lines.join('<br>')}</p>`;
  }).join('').replace(/\*\*(.+?)\*\*/g, '<b>$1</b>');
}

async function askFollowUp(entry, onText) {
  const client = new Anthropic({ apiKey: settings.apiKey, dangerouslyAllowBrowser: true, maxRetries: 1, timeout: 120000 });
  const messages = entry.chat.map((m) => ({ role: m.role, content: m.text }));
  const base = { model: settings.model, max_tokens: 16000, system: chatSystem(entry), output_config: { effort: 'low' } };
  if (settings.model !== 'claude-haiku-5-5') { base.betas = ['server-side-fallback-2026-07-01']; base.fallbacks = 'default'; }
  let tools = [{ type: 'web_search_20260209', name: 'web_search', max_uses: 3,
    user_location: { type: 'approximate', country: 'NL', timezone: 'Europe/Amsterdam', ...(entry.address?.city ? { city: entry.address.city } : {}) } }];
  let text = '';
  const links = new Map();
  for (let i = 0; i < 4; i++) {
    const stream = client.beta.messages.stream({ ...base, messages, ...(tools ? { tools } : {}) });
    stream.on('text', (t) => { text += t; onText(text); });
    let msg;
    try { msg = await stream.finalMessage(); }
    catch (e) {
      // If web search isn't enabled for this API key, answer without it.
      if (tools && !text && e instanceof Anthropic.BadRequestError && /web_search|tool/i.test(e.message)) { tools = null; continue; }
      throw e;
    }
    for (const b of msg.content) if (b.type === 'text') for (const c of b.citations || []) if (c.url) links.set(c.url, c.title || c.url);
    if (msg.stop_reason === 'pause_turn') { messages.push({ role: 'assistant', content: msg.content }); continue; }
    if (msg.stop_reason === 'refusal' && !text) throw new Error('Claude declined to answer that question.');
    break;
  }
  return { text: text.trim(), links: [...links].slice(0, 5).map(([url, title]) => ({ url, title })) };
}

function bubble(m) {
  if (m.role === 'user') return `<div class="msg user">${esc(m.text)}</div>`;
  return `<div class="msg bot">${md(m.text)}${m.links?.length ? `<div class="msg-links">${m.links.map((l) =>
    `<a href="${esc(safeUrl(l.url))}" target="_blank" rel="noopener">${esc(l.title)} ↗</a>`).join('')}</div>` : ''}
    <button type="button" class="msg-listen">🔊 Listen</button></div>`;
}

function setupChat(entry) {
  entry.chat ||= [];
  const log = $('#chat-log'), form = $('#chat-form'), input = $('#chat-input'), send = $('#chat-send'), chips = $('#chat-chips');
  let asking = false;
  const draw = () => {
    log.innerHTML = entry.chat.map(bubble).join('');
    log.querySelectorAll('.msg.bot .msg-listen').forEach((b, i) => {
      const bots = entry.chat.filter((m) => m.role === 'assistant');
      b.onclick = () => speak(bots[i].text.replace(/\*\*/g, ''));
    });
    chips.hidden = entry.chat.length > 0;
  };
  const grow = () => { input.style.height = 'auto'; input.style.height = `${Math.min(input.scrollHeight, 140)}px`; };
  input.oninput = grow;
  const ask = async (q) => {
    q = q.trim();
    if (!q || asking) return;
    if (needKey()) return;
    if (settings.autoSpeak) unlockSpeech();
    asking = true; send.disabled = true; input.value = ''; grow(); input.blur();
    entry.chat.push({ role: 'user', text: q });
    draw();
    log.insertAdjacentHTML('beforeend', '<div class="msg bot pending"><div class="spinner"></div></div>');
    const pending = log.lastElementChild;
    pending.scrollIntoView({ behavior: 'smooth', block: 'center' });
    try {
      const ans = await askFollowUp(entry, (t) => { pending.innerHTML = md(t); });
      entry.chat.push({ role: 'assistant', text: ans.text || '(no answer)', links: ans.links });
      if (settings.autoSpeak) speak(ans.text.replace(/\*\*/g, ''));
    } catch (e) {
      entry.chat.pop(); // drop the unanswered question so the conversation stays valid
      input.value = q; grow();
      draw();
      log.insertAdjacentHTML('beforeend', `<p class="error">${esc(friendlyError(e))}</p>`);
      asking = false; send.disabled = false;
      return;
    }
    draw();
    log.lastElementChild?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    try { await saveEntry(entry); } catch (e) { console.warn('save failed', e); }
    asking = false; send.disabled = false;
  };
  form.onsubmit = (e) => { e.preventDefault(); ask(input.value); };
  chips.querySelectorAll('button').forEach((b) => (b.onclick = () => ask(b.textContent)));
  draw();
}

// ---------- flows ----------
let lastCtx = null; // reused when the user taps a nearby place
let busy = false;

function needKey() {
  if (settings.apiKey) return false;
  openSettings('Add your Anthropic API key first.');
  return true;
}

async function produce(ctx, opts, thumb) {
  setStatus(`Writing (${ctx.sources.length} sources found)…`);
  const article = await writeArticle(ctx, opts);
  const entry = {
    id: `${Date.now()}`, ts: Date.now(), mode: opts.image ? 'camera' : 'here', pos: ctx.pos, heading: ctx.heading,
    address: ctx.address, thumb: thumb || null, article, context: sourcesToPrompt(ctx), chat: [],
    nearby: ctx.sources.map(({ id, name, dist, bearing, rel }) => ({ id, name, dist, bearing, rel })),
  };
  try { await saveEntry(entry); } catch (e) { console.warn('save failed', e); }
  renderArticle(entry, { live: true });
  if (settings.autoSpeak) speak(`${article.headline}. ${article.article}`);
}

async function locate(statusPhoto) {
  renderStatus('Getting your location…', statusPhoto);
  const [pos, heading] = await Promise.all([getPosition(), getHeading()]);
  setStatus(`Looking up history near you (±${pos.acc} m)…`);
  const g = await gatherSources(pos, heading);
  if (g.failed.length === 4) throw new Error('Could not reach any data source. Check your mobile data.');
  return { pos, heading, ...g };
}

async function runHere() {
  if (busy || needKey()) return;
  busy = true;
  if (settings.autoSpeak) unlockSpeech();
  if (compassState === 'unknown') await requestCompass();
  try {
    const ctx = await locate();
    lastCtx = ctx;
    await produce(ctx, {});
  } catch (e) { renderError(friendlyError(e)); } finally { busy = false; }
}

async function runCamera(file) {
  if (busy || !file) return;
  busy = true;
  try {
    const img = await loadImage(file);
    const thumb = resize(img, 480, 0.7);
    const full = resize(img, 1280, 0.82).split(',')[1];
    const ctx = await locate(thumb);
    lastCtx = ctx;
    await produce(ctx, { image: full }, thumb);
  } catch (e) { renderError(friendlyError(e)); } finally { busy = false; $('#cam-input').value = ''; }
}

async function runFocus(id) {
  if (busy || !lastCtx) return;
  busy = true;
  if (settings.autoSpeak) unlockSpeech();
  try {
    renderStatus('Writing…');
    await produce(lastCtx, { focusId: id });
  } catch (e) { renderError(friendlyError(e)); } finally { busy = false; }
}

async function openHistory() {
  const list = await allEntries().catch(() => []);
  $('#history-list').innerHTML = list.length ? list.map((e) => `<button class="hist" data-id="${esc(e.id)}">
      ${e.thumb ? `<img src="${e.thumb}" alt="">` : e.article.images?.[0] ? `<img src="${esc(safeUrl(e.article.images[0].src))}" alt="" loading="lazy">` : '<div class="ph"></div>'}
      <div><b>${esc(e.article.headline)}</b><span>${esc(e.article.place)} · ${new Date(e.ts).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' })}</span></div>
    </button>`).join('') : '<p class="hint">Nothing saved yet. Every article you get is saved here automatically.</p>';
  document.querySelectorAll('.hist').forEach((b) => (b.onclick = () => renderArticle(list.find((e) => e.id === b.dataset.id))));
  drawSyncStatus();
  show('history');
}

let mapEntries = [];
async function openMap(which) {
  mapEntries = await allEntries().catch(() => []);
  show('map');
  const pts = renderMap($('#map'), mapEntries, async (id) => {
    const e = (await allEntries()).find((x) => x.id === id);
    if (e) renderArticle(e);
  }) || [];
  const cities = new Set(pts.map((e) => e.address?.city).filter(Boolean));
  const days = new Set(pts.map((e) => new Date(e.ts).toDateString()));
  $('#map-stats').textContent = pts.length
    ? `${pts.length} place${pts.length === 1 ? '' : 's'} · ${cities.size} town${cities.size === 1 ? '' : 's'} · ${days.size} day${days.size === 1 ? '' : 's'}`
    : 'No places yet. Places appear here after you use What\'s here or Camera.';
  requestAnimationFrame(() => fitMap(which || 'all', mapEntries));
}

function openSettings(msg = '') {
  const sc = loadSyncCfg();
  $('#set-gh-token').value = sc.token;
  $('#set-gh-repo').value = sc.repo;
  $('#set-key').value = settings.apiKey;
  $('#set-model').value = settings.model;
  $('#set-radius').value = String(settings.radius);
  $('#set-speak').checked = settings.autoSpeak;
  $('#settings-msg').textContent = msg;
  $('#btn-compass').textContent = compassState === 'granted' ? 'Compass enabled ✓' : 'Enable compass';
  show('settings');
}

// ---------- wiring ----------
$('#btn-here').onclick = runHere;
$('#btn-cam').onclick = () => { if (!busy && !needKey()) $('#cam-input').click(); };
$('#cam-input').onchange = (e) => runCamera(e.target.files?.[0]);
$('#nav-home').onclick = () => show('home');
$('#nav-history').onclick = openHistory;
$('#nav-settings').onclick = () => openSettings();
$('#nav-map').onclick = () => openMap();
document.querySelectorAll('[data-fit]').forEach((b) => (b.onclick = () => fitMap(b.dataset.fit, mapEntries)));
$('#btn-sync-now').onclick = () => runSync();
$('#btn-save-sync').onclick = async () => {
  saveSyncCfg({ ...loadSyncCfg(), token: $('#set-gh-token').value.trim(), repo: $('#set-gh-repo').value.trim().replace(/^https:\/\/github\.com\//, '').replace(/\.git$/, '') });
  $('#sync-msg').textContent = 'Syncing…';
  await runSync();
  $('#sync-msg').textContent = syncState.status === 'error' ? syncState.msg : syncConfigured() ? 'Sync works. ✓' : 'Sync turned off.';
};
$('#btn-import').onclick = () => $('#import-input').click();
$('#import-input').onchange = async (ev) => {
  const f = ev.target.files?.[0];
  if (!f) return;
  try {
    const list = JSON.parse(await f.text());
    const have = new Set((await allEntries()).map((e) => e.id));
    let n = 0;
    for (const e of Array.isArray(list) ? list : []) {
      if (!e?.id || !e.article || !e.pos || have.has(e.id)) continue;
      const { _sha, ...clean } = e;
      await putRaw({ ...clean, _dirty: true }); n++;
    }
    scheduleSync(200);
    alert(`Imported ${n} new article${n === 1 ? '' : 's'}.`);
    openHistory();
  } catch { alert('That file is not a What\'s Here export.'); }
  ev.target.value = '';
};
$('#btn-compass').onclick = async () => { await requestCompass(); openSettings(compassState === 'granted' ? 'Compass enabled.' : 'Compass not available or denied.'); };
$('#btn-save-settings').onclick = () => {
  settings = { ...settings, apiKey: $('#set-key').value.trim(), model: $('#set-model').value, radius: +$('#set-radius').value, autoSpeak: $('#set-speak').checked };
  saveSettings(settings);
  $('#settings-msg').textContent = 'Saved.';
  $('#home-hint').textContent = settings.apiKey ? '' : 'First time? Open Settings and paste your Anthropic API key.';
  setTimeout(() => show('home'), 400);
};
$('#btn-export').onclick = async () => {
  const data = JSON.stringify((await allEntries()).map(({ _sha, _dirty, ...e }) => e), null, 2);
  const file = new File([data], `whats-here-${new Date().toISOString().slice(0, 10)}.json`, { type: 'application/json' });
  if (navigator.canShare?.({ files: [file] })) { navigator.share({ files: [file] }).catch(() => {}); return; }
  const a = document.createElement('a'); a.href = URL.createObjectURL(file); a.download = file.name; a.click();
};
if (!settings.apiKey) $('#home-hint').textContent = 'First time? Open Settings and paste your Anthropic API key.';
if ('speechSynthesis' in window) speechSynthesis.getVoices();

// Sync on start and whenever the app comes back to the foreground.
scheduleSync(300);
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') scheduleSync(300); });
addEventListener('online', () => scheduleSync(300));
