// Map of saved places: a light, low-detail basemap with one dot per article and a dashed line per day's walk.
const NL = [[50.75, 3.3], [53.55, 7.25]];
const AMSTERDAM = [[52.345, 4.85], [52.395, 4.95]];
let map = null;
let layer = null;

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

export function renderMap(el, entries, onOpen) {
  const L = window.L;
  if (!L) { el.innerHTML = '<p class="hint">Map could not load.</p>'; return; }
  if (!map) {
    const dark = matchMedia('(prefers-color-scheme: dark)').matches;
    map = L.map(el, { zoomSnap: 0.5 });
    L.tileLayer(`https://{s}.basemaps.cartocdn.com/${dark ? 'dark_all' : 'light_all'}/{z}/{x}/{y}{r}.png`, {
      subdomains: 'abcd', maxZoom: 19, attribution: '© OpenStreetMap contributors © CARTO',
    }).addTo(map);
    layer = L.layerGroup().addTo(map);
    map.on('popupopen', (ev) => {
      ev.popup.getElement()?.querySelector('[data-open]')?.addEventListener('click', (e) => onOpen(e.currentTarget.dataset.open));
    });
  }
  layer.clearLayers();

  const pts = entries.filter((e) => e.pos?.lat != null).sort((a, b) => a.ts - b.ts);
  const days = new Map();
  for (const e of pts) {
    const d = new Date(e.ts).toDateString();
    days.set(d, [...(days.get(d) || []), e]);
  }
  for (const list of days.values()) {
    if (list.length > 1) L.polyline(list.map((e) => [e.pos.lat, e.pos.lon]), { color: '#c8501e', weight: 2, opacity: 0.55, dashArray: '4 6' }).addTo(layer);
  }
  for (const e of pts) {
    const date = new Date(e.ts).toLocaleString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' });
    L.circleMarker([e.pos.lat, e.pos.lon], {
      radius: 7, weight: 2, color: '#ffffff', fillOpacity: 1, fillColor: e.mode === 'camera' ? '#1d3557' : '#c8501e',
    }).bindPopup(`<b>${esc(e.article?.headline)}</b><br><span style="color:#5e6670">${esc(e.article?.place)} · ${esc(date)}</span><br>
      <button class="btn" style="margin-top:8px;padding:6px 10px;font-size:14px" data-open="${esc(e.id)}">Open article</button>`).addTo(layer);
  }
  return pts;
}

export function fitMap(which, entries) {
  if (!map) return;
  map.invalidateSize();
  const L = window.L;
  const pts = entries.filter((e) => e.pos?.lat != null).map((e) => [e.pos.lat, e.pos.lon]);
  if (which === 'nl') return map.fitBounds(NL);
  if (which === 'ams') return map.fitBounds(AMSTERDAM);
  if (!pts.length) return map.fitBounds(NL);
  map.fitBounds(L.latLngBounds(pts).pad(0.15), { maxZoom: 15 });
}

export function refreshMapSize() { map?.invalidateSize(); }
