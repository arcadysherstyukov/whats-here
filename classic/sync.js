// Sync saved articles with a private GitHub repository (one JSON file per article in entries/).
// Rules: local changes are uploaded; remote changes and remote deletions are pulled; local deletions
// are remembered as tombstones and removed remotely on the next sync.
const CFG_KEY = 'wh.sync';
const TOMB_KEY = 'wh.tombstones';

export function loadSyncCfg() {
  try { return { token: '', repo: '', last: 0, ...JSON.parse(localStorage.getItem(CFG_KEY) || '{}') }; }
  catch { return { token: '', repo: '', last: 0 }; }
}
export function saveSyncCfg(cfg) { try { localStorage.setItem(CFG_KEY, JSON.stringify(cfg)); } catch {} }
export const syncConfigured = () => { const c = loadSyncCfg(); return !!(c.token && c.repo); };

function tombstones() { try { return JSON.parse(localStorage.getItem(TOMB_KEY) || '[]'); } catch { return []; } }
function setTombstones(t) { try { localStorage.setItem(TOMB_KEY, JSON.stringify(t)); } catch {} }
export function addTombstone(id) { if (syncConfigured()) setTombstones([...new Set([...tombstones(), id])]); }

function b64encode(str) {
  const bytes = new TextEncoder().encode(str);
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}
function b64decode(b64) {
  const bin = atob(b64.replace(/\s/g, ''));
  return new TextDecoder().decode(Uint8Array.from(bin, (c) => c.charCodeAt(0)));
}

async function gh(cfg, path, opts = {}) {
  const r = await fetch(`https://api.github.com/repos/${cfg.repo}${path}`, {
    ...opts, cache: 'no-store',
    headers: { Authorization: `Bearer ${cfg.token}`, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28',
      ...(opts.body ? { 'Content-Type': 'application/json' } : {}) },
  });
  if (r.status === 401) throw new Error('GitHub token rejected (expired or wrong). Update it in Settings.');
  if (r.status === 404 || r.status === 409) return { status: r.status, data: null };
  if (r.status === 403) throw new Error('GitHub token has no access to this repository. It needs Contents: Read and write.');
  if (!r.ok) throw new Error(`GitHub error ${r.status}: ${(await r.text()).slice(0, 120)}`);
  return { status: r.status, data: r.status === 204 ? null : await r.json() };
}

let running = null;
// db: { getAll(), putSynced(entry), removeLocal(id) }
export function syncNow(db) {
  running ||= doSync(db).finally(() => { running = null; });
  return running;
}

async function doSync(db) {
  const cfg = loadSyncCfg();
  if (!cfg.token || !cfg.repo) return { skipped: true };
  const repo = await gh(cfg, '');
  if (!repo.data) throw new Error(`Repository ${cfg.repo} not found, or the token cannot see it.`);
  if (!repo.data.private) throw new Error(`${cfg.repo} is public. Your location history would be visible to anyone, so sync is refused. Make the repository private.`);
  const tree = await gh(cfg, `/git/trees/${encodeURIComponent(repo.data.default_branch || 'main')}?recursive=1`);
  const remote = new Map();
  for (const t of tree.data?.tree || []) {
    const m = /^entries\/(.+)\.json$/.exec(t.path);
    if (m && t.type === 'blob') remote.set(m[1], t.sha);
  }
  // Only trust "missing remotely means deleted" when we actually got the full file list.
  const remoteKnown = !!tree.data && !tree.data.truncated;
  const n = { up: 0, down: 0, deleted: 0 };

  for (const id of tombstones()) {
    const sha = remote.get(id);
    if (sha) {
      await gh(cfg, `/contents/entries/${encodeURIComponent(id)}.json`, { method: 'DELETE', body: JSON.stringify({ message: `Delete ${id}`, sha }) });
      remote.delete(id); n.deleted++;
    }
    setTombstones(tombstones().filter((t) => t !== id));
  }

  const local = await db.getAll();
  const localIds = new Set(local.map((e) => e.id));
  for (const e of local) {
    const rsha = remote.get(e.id);
    if (e._dirty || !e._sha) {
      const { _sha, _dirty, ...clean } = e;
      const res = await gh(cfg, `/contents/entries/${encodeURIComponent(e.id)}.json`, {
        method: 'PUT',
        body: JSON.stringify({ message: `Save ${clean.article?.place || e.id}`, content: b64encode(JSON.stringify(clean)), ...(rsha ? { sha: rsha } : {}) }),
      });
      await db.putSynced({ ...clean, _sha: res.data.content.sha });
      n.up++;
    } else if (!rsha) {
      if (!remoteKnown) continue;
      await db.removeLocal(e.id); n.deleted++; // deleted on another device
    } else if (rsha !== e._sha) {
      await pull(cfg, db, rsha); n.down++;
    }
  }
  for (const [id, sha] of remote) {
    if (!localIds.has(id)) { await pull(cfg, db, sha); n.down++; }
  }
  saveSyncCfg({ ...loadSyncCfg(), last: Date.now() });
  return n;
}

async function pull(cfg, db, sha) {
  const blob = await gh(cfg, `/git/blobs/${sha}`);
  if (!blob.data) return;
  const entry = JSON.parse(b64decode(blob.data.content));
  if (entry?.id && entry.article) await db.putSynced({ ...entry, _sha: sha });
}
