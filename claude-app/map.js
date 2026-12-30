// Schematic SVG map: country outlines, Amsterdam neighbourhoods, your places.
// No tiles (Claude pages can't load remote images), so everything is drawn from shapes.js.
import { SHAPES } from './shapes.js';

const VIEWS = { nl: [3.3, 50.72, 7.25, 53.58], ams: [4.76, 52.3, 5.03, 52.43] };
const CITIES = [['Amsterdam', 52.373, 4.893], ['Rotterdam', 51.922, 4.479], ['The Hague', 52.078, 4.288], ['Utrecht', 52.091, 5.122],
  ['Haarlem', 52.381, 4.636], ['Leiden', 52.16, 4.497], ['Delft', 52.012, 4.357], ['Groningen', 53.219, 6.567], ['Maastricht', 50.851, 5.691],
  ['Eindhoven', 51.441, 5.478], ['Zwolle', 52.512, 6.091], ['Arnhem', 51.985, 5.899], ['Leeuwarden', 53.201, 5.8], ['Den Bosch', 51.697, 5.304]];
const HOODS = { 'Jordaan': 'Jordaan', 'Oude Pijp': 'De Pijp', 'Burgwallen-Oude Zijde': 'Old centre', 'Vondelbuurt': 'Vondelpark',
  'Weesperbuurt/Plantage': 'Plantage', 'Oostelijke Eilanden/Kadijken': 'Eastern Docklands', 'Museumkwartier': 'Museum Quarter',
  'Grachtengordel-Zuid': 'Canal ring', 'Westerpark': 'Westerpark', 'Oosterparkbuurt': 'Oost' };
const NS = 'http://www.w3.org/2000/svg';
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const COLORS = { here: '#c8501e', camera: '#1d3557', typed: '#7a6a55' };

export function createMap(el, onPick) {
  const svg = document.createElementNS(NS, 'svg');
  el.prepend(svg);
  let pts = [], picked = null;
  let view = { cx: 5.3, cy: 52.15, span: 4 }; // span = degrees of longitude across the width
  let W = 0, H = 0;

  const kx = () => Math.cos((view.cy * Math.PI) / 180);
  const scale = () => W / view.span; // pixels per degree of longitude
  const px = (lon) => W / 2 + (lon - view.cx) * scale();
  const py = (lat) => H / 2 - ((lat - view.cy) * scale()) / kx();

  const path = (ring) => ring.map(([x, y], i) => `${i ? 'L' : 'M'}${px(x).toFixed(1)},${py(y).toFixed(1)}`).join('') + 'Z';
  const centroid = (r) => r.reduce((a, [x, y]) => [a[0] + x / r.length, a[1] + y / r.length], [0, 0]);

  function draw() {
    W = el.clientWidth; H = el.clientHeight;
    if (!W || !H) return;
    svg.setAttribute('viewBox', `0 0 ${W} ${H}`);
    const span = view.span;
    let s = '';
    for (const k of ['de', 'be']) for (const r of SHAPES[k]) s += `<path d="${path(r)}" fill="var(--land2)" stroke="var(--line)" stroke-width="1"/>`;
    for (const r of SHAPES.nl) s += `<path d="${path(r)}" fill="var(--land)" stroke="var(--muted)" stroke-width="1.2" stroke-linejoin="round"/>`;
    const fine = span < 0.6;
    for (const h of SHAPES.ams) s += `<path d="${path(h.r)}" fill="var(--hood)" stroke="${fine ? 'var(--line)' : 'none'}" stroke-width="1"/>`;
    if (span > 0.7) {
      for (const [n, lat, lon] of CITIES) {
        const x = px(lon), y = py(lat);
        if (x < -40 || x > W + 40 || y < -20 || y > H + 20) continue;
        s += `<circle cx="${x}" cy="${y}" r="2.5" fill="var(--muted)"/><text x="${x + 5}" y="${y - 4}" font-size="12" fill="var(--muted)">${esc(n)}</text>`;
      }
    } else if (span >= 0.13) {
      s += `<text x="${px(4.9)}" y="${py(52.415)}" font-size="13" font-weight="600" text-anchor="middle" fill="var(--muted)">Amsterdam</text>`;
    } else {
      for (const h of SHAPES.ams) {
        const label = HOODS[h.n];
        if (!label) continue;
        const [lon, lat] = centroid(h.r);
        s += `<text x="${px(lon)}" y="${py(lat)}" font-size="12" text-anchor="middle" fill="var(--muted)">${esc(label)}</text>`;
      }
    }
    // one dashed line per day, in time order
    const days = new Map();
    for (const e of [...pts].sort((a, b) => a.ts - b.ts)) {
      const d = new Date(e.ts).toDateString();
      if (!days.has(d)) days.set(d, []);
      days.get(d).push(e);
    }
    for (const list of days.values()) if (list.length > 1)
      s += `<polyline points="${list.map((e) => `${px(e.pos.lon).toFixed(1)},${py(e.pos.lat).toFixed(1)}`).join(' ')}" fill="none" stroke="var(--accent)" stroke-width="2" stroke-dasharray="5 5" opacity=".7"/>`;
    for (const e of pts) {
      const c = COLORS[e.mode] || COLORS.here, x = px(e.pos.lon), y = py(e.pos.lat), on = e.id === picked;
      const hollow = e.mode === 'typed' || e.pos.approx;
      s += `<circle data-id="${esc(e.id)}" cx="${x}" cy="${y}" r="${on ? 9 : 7}" fill="${hollow ? 'var(--card)' : c}" stroke="${hollow ? c : '#fff'}" stroke-width="${hollow ? 3 : 2}" style="cursor:pointer"/>`;
    }
    svg.innerHTML = s;
  }

  let raf = 0;
  const redraw = () => { cancelAnimationFrame(raf); raf = requestAnimationFrame(draw); };
  new ResizeObserver(redraw).observe(el);

  function fitBounds(b) {
    W = el.clientWidth || 360; H = el.clientHeight || 400;
    const [w, s, e, n] = b;
    view.cx = (w + e) / 2; view.cy = (s + n) / 2;
    const k = Math.cos((view.cy * Math.PI) / 180);
    // py uses lat*scale/k, so a lat range fits when (n-s)*W/span/k <= H  =>  span >= (n-s)*W/(H*k)
    view.span = Math.max((e - w) * 1.1, ((n - s) * 1.1 * W) / (H * k));
    redraw();
  }

  function fit(which) {
    if (which === 'nl' || which === 'ams') return fitBounds(VIEWS[which]);
    if (!pts.length) return fitBounds(VIEWS.nl);
    const lons = pts.map((e) => e.pos.lon), lats = pts.map((e) => e.pos.lat);
    let [w, e, s, n] = [Math.min(...lons), Math.max(...lons), Math.min(...lats), Math.max(...lats)];
    const minSpan = 0.012;
    if (e - w < minSpan) { const c = (w + e) / 2; w = c - minSpan / 2; e = c + minSpan / 2; }
    if (n - s < minSpan * 0.6) { const c = (s + n) / 2; s = c - minSpan * 0.3; n = c + minSpan * 0.3; }
    fitBounds([w, s, e, n]);
  }

  // pan, pinch and wheel zoom
  const ptrs = new Map();
  let start = null, moved = false;
  el.addEventListener('pointerdown', (ev) => {
    if (ev.target.closest('.zoom')) return;
    el.setPointerCapture(ev.pointerId);
    ptrs.set(ev.pointerId, [ev.clientX, ev.clientY]);
    start = { view: { ...view }, pts: new Map(ptrs) };
    moved = false;
  });
  el.addEventListener('pointermove', (ev) => {
    if (!ptrs.has(ev.pointerId) || !start) return;
    ptrs.set(ev.pointerId, [ev.clientX, ev.clientY]);
    const sc = W / start.view.span, k = Math.cos((start.view.cy * Math.PI) / 180);
    const a = [...ptrs.values()], b = [...start.pts.values()];
    if (a.length === 1 && b.length === 1) {
      const dx = a[0][0] - b[0][0], dy = a[0][1] - b[0][1];
      if (Math.abs(dx) + Math.abs(dy) > 4) moved = true;
      view.cx = start.view.cx - dx / sc;
      view.cy = start.view.cy + (dy / sc) * k;
    } else if (a.length >= 2 && b.length >= 2) {
      moved = true;
      const d = (p) => Math.hypot(p[0][0] - p[1][0], p[0][1] - p[1][1]);
      view.span = Math.min(8, Math.max(0.004, start.view.span * (d(b) / Math.max(10, d(a)))));
    }
    redraw();
  });
  const end = (ev) => {
    const wasTap = ptrs.size === 1 && !moved;
    ptrs.delete(ev.pointerId);
    start = ptrs.size ? { view: { ...view }, pts: new Map(ptrs) } : null;
    if (wasTap && ev.type === 'pointerup') {
      const r = el.getBoundingClientRect();
      const x = ev.clientX - r.left, y = ev.clientY - r.top;
      let best = null, bd = 24;
      for (const e of pts) { const dd = Math.hypot(px(e.pos.lon) - x, py(e.pos.lat) - y); if (dd < bd) { bd = dd; best = e; } }
      if (best) { picked = best.id; redraw(); onPick(best.id); }
    }
  };
  el.addEventListener('pointerup', end);
  el.addEventListener('pointercancel', end);
  el.addEventListener('wheel', (ev) => { ev.preventDefault(); zoom(ev.deltaY > 0 ? 1.25 : 0.8); }, { passive: false });

  function zoom(f) { view.span = Math.min(8, Math.max(0.004, view.span * f)); redraw(); }

  return { update(list) { pts = list; redraw(); }, fit, zoom };
}
