import Database from "better-sqlite3";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import type { IssueType, NewsletterType } from "./types.js";

export type StepStatus = "pending" | "done" | "failed" | "skipped";
export type IssueStatus = "generating" | "generated" | "complete" | "partial" | "failed";

export interface IssueRow {
  id: number;
  issue_number: number;
  date: string;
  type: NewsletterType;
  forced: number;
  status: IssueStatus;
  title: string | null;
  region: string | null;
  markdown: string | null;
  featured_artist: string | null;
  featured_song: string | null;
  similar_tracks: string; // JSON array
  spotify_url: string | null;
  playcount: number | null;
  dedupe_key: string | null;
  extra: string; // JSON
  email_status: StepStatus;
  email_sent_at: string | null;
  notion_status: StepStatus;
  notion_page_id: string | null;
  notion_page_url: string | null;
  notion_blocks_done: number;
  playlist_status: StepStatus;
  attempts: number;
  last_error: string | null;
  failed_step: string | null;
  created_at: string;
  updated_at: string;
}

export interface ClaudioTaskRow {
  task_key: string;
  task_id: string;
  content: string;
  status: "generated" | "emailed" | "closed" | "failed";
  title: string | null;
  essay_md: string | null;
  emailed_at: string | null;
  closed_at: string | null;
  notion_status: StepStatus;
  attempts: number;
  last_error: string | null;
}

export interface RunRow {
  id: number;
  kind: string;
  trigger: string;
  started_at: string;
  finished_at: string | null;
  status: "running" | "ok" | "partial" | "error" | "noop";
  summary: string | null;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS counters (name TEXT PRIMARY KEY, value INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS issues (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  issue_number INTEGER NOT NULL UNIQUE,
  date TEXT NOT NULL,
  type TEXT NOT NULL,
  forced INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'generating',
  title TEXT, region TEXT, markdown TEXT,
  featured_artist TEXT, featured_song TEXT,
  similar_tracks TEXT NOT NULL DEFAULT '[]',
  spotify_url TEXT, playcount INTEGER, dedupe_key TEXT,
  extra TEXT NOT NULL DEFAULT '{}',
  email_status TEXT NOT NULL DEFAULT 'pending', email_sent_at TEXT,
  notion_status TEXT NOT NULL DEFAULT 'pending', notion_page_id TEXT, notion_page_url TEXT,
  notion_blocks_done INTEGER NOT NULL DEFAULT 0,
  playlist_status TEXT NOT NULL DEFAULT 'skipped',
  attempts INTEGER NOT NULL DEFAULT 0, last_error TEXT, failed_step TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX IF NOT EXISTS issues_date ON issues(date);
CREATE INDEX IF NOT EXISTS issues_type ON issues(type);
CREATE TABLE IF NOT EXISTS link_cache (
  key TEXT PRIMARY KEY, url TEXT, uri TEXT, matched TEXT, resolved_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS playlist_tracks (
  playlist_id TEXT NOT NULL, uri TEXT NOT NULL, issue_number INTEGER, added_at TEXT NOT NULL,
  PRIMARY KEY (playlist_id, uri)
);
CREATE TABLE IF NOT EXISTS claudio_tasks (
  task_key TEXT PRIMARY KEY, task_id TEXT NOT NULL, content TEXT NOT NULL,
  status TEXT NOT NULL, title TEXT, essay_md TEXT,
  emailed_at TEXT, closed_at TEXT, notion_status TEXT NOT NULL DEFAULT 'skipped',
  attempts INTEGER NOT NULL DEFAULT 0, last_error TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE TABLE IF NOT EXISTS runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL, trigger TEXT NOT NULL,
  started_at TEXT NOT NULL, finished_at TEXT, status TEXT NOT NULL, summary TEXT
);
CREATE TABLE IF NOT EXISTS locks (name TEXT PRIMARY KEY, holder TEXT NOT NULL, expires_at INTEGER NOT NULL);
`;

const now = () => new Date().toISOString();

export class Store {
  readonly db: Database.Database;

  constructor(path: string) {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
    this.db = new Database(path);
    this.db.pragma("journal_mode = WAL");
    this.db.pragma("busy_timeout = 5000");
    this.db.exec(SCHEMA);
  }

  close() {
    this.db.close();
  }

  // ---------- counters / kv ----------
  counter(name: string): number {
    const r = this.db.prepare("SELECT value FROM counters WHERE name = ?").get(name) as { value: number } | undefined;
    return r?.value ?? 0;
  }

  getKv(key: string): string | undefined {
    const r = this.db.prepare("SELECT value FROM kv WHERE key = ?").get(key) as { value: string } | undefined;
    return r?.value;
  }

  setKv(key: string, value: string) {
    this.db.prepare("INSERT INTO kv(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(key, value);
  }

  // ---------- issues ----------
  /** The issue number the next created issue will get (no write). */
  peekNextIssueNumber(): number {
    return this.counter("daily_issue") + 1;
  }

  /** Atomically allocate the next issue number from the monotonic counter and create the row. */
  createIssue(date: string, typeFor: (n: number) => NewsletterType, forced: boolean): IssueRow {
    const tx = this.db.transaction(() => {
      const n = this.counter("daily_issue") + 1;
      this.db
        .prepare("INSERT INTO counters(name, value) VALUES ('daily_issue', ?) ON CONFLICT(name) DO UPDATE SET value = excluded.value")
        .run(n);
      const type = typeFor(n);
      const info = this.db
        .prepare("INSERT INTO issues(issue_number, date, type, forced, status) VALUES (?, ?, ?, ?, 'generating')")
        .run(n, date, type, forced ? 1 : 0);
      return this.getIssue(Number(info.lastInsertRowid))!;
    });
    return tx();
  }

  getIssue(id: number): IssueRow | undefined {
    return this.db.prepare("SELECT * FROM issues WHERE id = ?").get(id) as IssueRow | undefined;
  }

  getIssueByNumber(n: number): IssueRow | undefined {
    return this.db.prepare("SELECT * FROM issues WHERE issue_number = ?").get(n) as IssueRow | undefined;
  }

  /** The scheduled (non-forced) issue for a calendar date, if any. */
  issueForDate(date: string): IssueRow | undefined {
    return this.db
      .prepare("SELECT * FROM issues WHERE date = ? AND forced = 0 ORDER BY id ASC LIMIT 1")
      .get(date) as IssueRow | undefined;
  }

  updateIssue(id: number, patch: Partial<Omit<IssueRow, "id">>) {
    const keys = Object.keys(patch);
    if (keys.length === 0) return;
    const sets = keys.map((k) => `${k} = @${k}`).join(", ");
    this.db.prepare(`UPDATE issues SET ${sets}, updated_at = @__now WHERE id = @__id`).run({ ...patch, __now: now(), __id: id });
  }

  listIssues(opts: { limit?: number; beforeNumber?: number; type?: string } = {}): IssueRow[] {
    const where: string[] = [];
    const params: Record<string, unknown> = { limit: opts.limit ?? 50 };
    if (opts.beforeNumber) {
      where.push("issue_number < @before");
      params.before = opts.beforeNumber;
    }
    if (opts.type) {
      where.push("type = @type");
      params.type = opts.type;
    }
    const w = where.length ? `WHERE ${where.join(" AND ")}` : "";
    return this.db.prepare(`SELECT * FROM issues ${w} ORDER BY issue_number DESC LIMIT @limit`).all(params) as IssueRow[];
  }

  /** Issues with an unfinished delivery step, for the retry pass. */
  incompleteIssues(sinceDate: string): IssueRow[] {
    return this.db
      .prepare("SELECT * FROM issues WHERE date >= ? AND status IN ('partial','generated','failed','generating') ORDER BY id")
      .all(sinceDate) as IssueRow[];
  }

  /** Previously used titles and dedupe keys, for the given types (all if omitted). */
  usedTopics(types?: NewsletterType[]): { titles: string[]; keys: string[]; regions: string[] } {
    const rows = (
      types?.length
        ? this.db
            .prepare(`SELECT title, dedupe_key, region FROM issues WHERE title IS NOT NULL AND type IN (${types.map(() => "?").join(",")}) ORDER BY id`)
            .all(...types)
        : this.db.prepare("SELECT title, dedupe_key, region FROM issues WHERE title IS NOT NULL ORDER BY id").all()
    ) as { title: string; dedupe_key: string | null; region: string | null }[];
    return {
      titles: rows.map((r) => r.title),
      keys: rows.map((r) => r.dedupe_key).filter((k): k is string => !!k),
      regions: rows.map((r) => r.region).filter((k): k is string => !!k),
    };
  }

  // ---------- link cache ----------
  getLink(key: string, maxAgeDays: number): { url: string | null; uri: string | null } | undefined {
    const r = this.db.prepare("SELECT url, uri, resolved_at FROM link_cache WHERE key = ?").get(key) as
      | { url: string | null; uri: string | null; resolved_at: string }
      | undefined;
    if (!r) return undefined;
    // Positive hits are kept; negative hits expire so new releases get another chance.
    if (!r.url && Date.now() - Date.parse(r.resolved_at) > maxAgeDays * 86_400_000) return undefined;
    return { url: r.url, uri: r.uri };
  }

  setLink(key: string, url: string | null, uri: string | null, matched: string | null) {
    this.db
      .prepare(
        "INSERT INTO link_cache(key, url, uri, matched, resolved_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(key) DO UPDATE SET url=excluded.url, uri=excluded.uri, matched=excluded.matched, resolved_at=excluded.resolved_at",
      )
      .run(key, url, uri, matched, now());
  }

  // ---------- playlist ----------
  playlistHas(playlistId: string, uri: string): boolean {
    return !!this.db.prepare("SELECT 1 FROM playlist_tracks WHERE playlist_id = ? AND uri = ?").get(playlistId, uri);
  }

  recordPlaylistTrack(playlistId: string, uri: string, issueNumber: number | null) {
    this.db
      .prepare("INSERT OR IGNORE INTO playlist_tracks(playlist_id, uri, issue_number, added_at) VALUES (?, ?, ?, ?)")
      .run(playlistId, uri, issueNumber, now());
  }

  // ---------- Claudio Says ----------
  getClaudioTask(key: string): ClaudioTaskRow | undefined {
    return this.db.prepare("SELECT * FROM claudio_tasks WHERE task_key = ?").get(key) as ClaudioTaskRow | undefined;
  }

  upsertClaudioTask(row: Partial<ClaudioTaskRow> & { task_key: string; task_id: string; content: string; status: ClaudioTaskRow["status"] }) {
    const existing = this.getClaudioTask(row.task_key);
    if (!existing) {
      this.db
        .prepare(
          "INSERT INTO claudio_tasks(task_key, task_id, content, status, title, essay_md, emailed_at, closed_at, notion_status, attempts, last_error) VALUES (@task_key, @task_id, @content, @status, @title, @essay_md, @emailed_at, @closed_at, @notion_status, @attempts, @last_error)",
        )
        .run({
          title: null,
          essay_md: null,
          emailed_at: null,
          closed_at: null,
          notion_status: "skipped",
          attempts: 0,
          last_error: null,
          ...row,
        });
      return;
    }
    const { task_key, ...rest } = row;
    const keys = Object.keys(rest);
    const sets = keys.map((k) => `${k} = @${k}`).join(", ");
    this.db.prepare(`UPDATE claudio_tasks SET ${sets}, updated_at = @__now WHERE task_key = @task_key`).run({ ...rest, task_key, __now: now() });
  }

  listClaudio(limit = 50): ClaudioTaskRow[] {
    return this.db.prepare("SELECT * FROM claudio_tasks ORDER BY created_at DESC LIMIT ?").all(limit) as ClaudioTaskRow[];
  }

  // ---------- runs ----------
  startRun(kind: string, trigger: string): number {
    return Number(
      this.db.prepare("INSERT INTO runs(kind, trigger, started_at, status) VALUES (?, ?, ?, 'running')").run(kind, trigger, now()).lastInsertRowid,
    );
  }

  finishRun(id: number, status: RunRow["status"], summary: string) {
    this.db.prepare("UPDATE runs SET finished_at = ?, status = ?, summary = ? WHERE id = ?").run(now(), status, summary, id);
  }

  /** Runs left "running" by a process that died (deploy, crash). */
  markInterruptedRuns() {
    this.db.prepare("UPDATE runs SET status = 'error', finished_at = ?, summary = 'interrupted (process restarted)' WHERE status = 'running'").run(now());
  }

  recentRuns(limit = 20): RunRow[] {
    return this.db.prepare("SELECT * FROM runs ORDER BY id DESC LIMIT ?").all(limit) as RunRow[];
  }

  // ---------- locks ----------
  /** Acquire a named lock; returns false if someone else holds an unexpired one. */
  acquireLock(name: string, holder: string, ttlMs: number): boolean {
    const tx = this.db.transaction(() => {
      const t = Date.now();
      const r = this.db.prepare("SELECT holder, expires_at FROM locks WHERE name = ?").get(name) as
        | { holder: string; expires_at: number }
        | undefined;
      if (r && r.expires_at > t && r.holder !== holder) return false;
      this.db
        .prepare("INSERT INTO locks(name, holder, expires_at) VALUES (?, ?, ?) ON CONFLICT(name) DO UPDATE SET holder = excluded.holder, expires_at = excluded.expires_at")
        .run(name, holder, t + ttlMs);
      return true;
    });
    return tx.immediate();
  }

  releaseLock(name: string, holder: string) {
    this.db.prepare("DELETE FROM locks WHERE name = ? AND holder = ?").run(name, holder);
  }

  lockInfo(name: string): { holder: string; expires_at: number } | undefined {
    const r = this.db.prepare("SELECT holder, expires_at FROM locks WHERE name = ?").get(name) as
      | { holder: string; expires_at: number }
      | undefined;
    return r && r.expires_at > Date.now() ? r : undefined;
  }
}

export function issueToJson(r: IssueRow) {
  return {
    id: r.id,
    issueNumber: r.issue_number,
    date: r.date,
    type: r.type as IssueType,
    status: r.status,
    title: r.title,
    region: r.region,
    featuredArtist: r.featured_artist,
    featuredSong: r.featured_song,
    similarTracks: JSON.parse(r.similar_tracks) as string[],
    spotifyUrl: r.spotify_url,
    playcount: r.playcount,
    notionPageUrl: r.notion_page_url,
    emailStatus: r.email_status,
    emailSentAt: r.email_sent_at,
    notionStatus: r.notion_status,
    playlistStatus: r.playlist_status,
    lastError: r.last_error,
    failedStep: r.failed_step,
  };
}
