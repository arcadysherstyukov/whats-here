import { timingSafeEqual } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { extname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";
import { issueToJson } from "./db.js";
import { runClaudio } from "./pipelines/claudio.js";
import { processIssue, retryIncomplete, runDaily } from "./pipelines/daily.js";
import { markdownToSafeHtml } from "./render/html.js";
import { nextRuns } from "./scheduler.js";
import type { Services } from "./services.js";
import { NEWSLETTER_TYPES, STYLES, parseTypeOption } from "./types.js";
import { errorMessage } from "./util/http.js";
import { localDate } from "./util/time.js";

const WEB_DIR = fileURLToPath(new URL("../web/", import.meta.url));

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".webmanifest": "application/manifest+json",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".json": "application/json",
};

function send(res: ServerResponse, status: number, body: unknown) {
  const data = JSON.stringify(body);
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
  res.end(data);
}

function authorized(req: IncomingMessage, token: string): boolean {
  const h = req.headers.authorization ?? "";
  const given = Buffer.from(h.startsWith("Bearer ") ? h.slice(7) : "");
  const want = Buffer.from(token);
  return given.length === want.length && timingSafeEqual(given, want);
}

async function readBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  let raw = "";
  for await (const chunk of req) {
    raw += chunk;
    if (raw.length > 10_000) throw new Error("body too large");
  }
  return raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
}

async function serveStatic(res: ServerResponse, path: string) {
  const rel = normalize(path === "/" ? "/index.html" : path).replace(/^(\.\.[/\\])+/, "");
  const file = join(WEB_DIR, rel);
  if (!file.startsWith(WEB_DIR)) return send(res, 404, { error: "not found" });
  try {
    const data = await readFile(file);
    res.writeHead(200, {
      "Content-Type": MIME[extname(file)] ?? "application/octet-stream",
      "Cache-Control": rel === "/sw.js" || rel === "/index.html" ? "no-cache" : "public, max-age=3600",
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'",
    });
    res.end(data);
  } catch {
    send(res, 404, { error: "not found" });
  }
}

/** Runs started from the app proceed in the background; the app polls /api/status. */
function background(svc: Services, label: string, fn: () => Promise<unknown>) {
  fn().catch((e) => svc.log.error({ err: errorMessage(e) }, `${label} failed`));
}

export function startServer(svc: Services) {
  const token = svc.cfg.APP_TOKEN;
  if (!token || token.length < 24) throw new Error("Set APP_TOKEN (at least 24 random characters) before starting the server");

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://x");
    const path = url.pathname;
    try {
      if (path === "/healthz") return send(res, 200, { ok: true });
      if (!path.startsWith("/api/")) {
        if (req.method !== "GET") return send(res, 405, { error: "method not allowed" });
        return serveStatic(res, path);
      }
      if (!authorized(req, token)) return send(res, 401, { error: "unauthorized" });

      // GET /api/issues?before=&type=&limit=
      if (req.method === "GET" && path === "/api/issues") {
        const rows = svc.store.listIssues({
          limit: Math.min(Number(url.searchParams.get("limit") ?? 30), 100),
          beforeNumber: Number(url.searchParams.get("before")) || undefined,
          type: url.searchParams.get("type") || undefined,
        });
        return send(res, 200, { issues: rows.map(issueToJson), types: NEWSLETTER_TYPES, styles: STYLES });
      }

      // GET /api/issues/:number
      const m = path.match(/^\/api\/issues\/(\d+)$/);
      if (req.method === "GET" && m) {
        const row = svc.store.getIssueByNumber(Number(m[1]));
        if (!row) return send(res, 404, { error: "not found" });
        return send(res, 200, { issue: issueToJson(row), html: row.markdown ? markdownToSafeHtml(row.markdown) : "", style: STYLES[row.type] });
      }

      // POST /api/issues/:number/retry
      const r = path.match(/^\/api\/issues\/(\d+)\/retry$/);
      if (req.method === "POST" && r) {
        const row = svc.store.getIssueByNumber(Number(r[1]));
        if (!row) return send(res, 404, { error: "not found" });
        if (!svc.store.acquireLock("daily", svc.holder, 30 * 60_000)) return send(res, 409, { error: "a run is in progress" });
        background(svc, "retry", async () => {
          try {
            await processIssue(svc, row);
          } finally {
            svc.store.releaseLock("daily", svc.holder);
          }
        });
        return send(res, 202, { started: true });
      }

      if (req.method === "GET" && path === "/api/status") {
        const today = svc.store.issueForDate(localDate(svc.now(), svc.cfg.TZ));
        return send(res, 200, {
          now: svc.now().toISOString(),
          timezone: svc.cfg.TZ,
          nextIssueNumber: svc.store.peekNextIssueNumber(),
          today: today ? issueToJson(today) : null,
          schedule: await nextRuns(svc),
          running: { daily: !!svc.store.lockInfo("daily"), claudio: !!svc.store.lockInfo("claudio") },
          runs: svc.store.recentRuns(15),
          claudio: svc.store.listClaudio(10).map((t) => ({ content: t.content, title: t.title, status: t.status, emailedAt: t.emailed_at, lastError: t.last_error })),
          configured: {
            anthropic: !!svc.cfg.ANTHROPIC_API_KEY,
            spotify: !!svc.spotify,
            lastfm: !!svc.lastfm,
            notion: !!svc.notion,
            email: !!svc.mailer && !!svc.cfg.RECIPIENT_EMAIL,
            todoist: !!svc.todoist && !!svc.cfg.TODOIST_PROJECT_ID,
          },
        });
      }

      // POST /api/run/daily {type?, force?}
      if (req.method === "POST" && path === "/api/run/daily") {
        const body = await readBody(req);
        const type = typeof body.type === "string" && body.type ? parseTypeOption(body.type) : undefined;
        if (svc.store.lockInfo("daily")) return send(res, 409, { error: "a daily run is already in progress" });
        background(svc, "daily run", () => runDaily(svc, { type, force: body.force === true, trigger: "app" }));
        return send(res, 202, { started: true });
      }

      if (req.method === "POST" && path === "/api/run/claudio") {
        if (svc.store.lockInfo("claudio")) return send(res, 409, { error: "Claudio Says is already running" });
        background(svc, "claudio run", () => runClaudio(svc, "app"));
        return send(res, 202, { started: true });
      }

      if (req.method === "POST" && path === "/api/run/retry") {
        background(svc, "retry pass", () => retryIncomplete(svc, "app"));
        return send(res, 202, { started: true });
      }

      return send(res, 404, { error: "not found" });
    } catch (e) {
      svc.log.error({ err: errorMessage(e), path }, "request failed");
      return send(res, 500, { error: errorMessage(e) });
    }
  });

  server.listen(svc.cfg.PORT, () => svc.log.info({ port: svc.cfg.PORT }, "web app listening"));
  return server;
}
