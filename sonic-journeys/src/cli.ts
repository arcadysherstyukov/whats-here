#!/usr/bin/env node
import { writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { spotifyAuthFlow } from "./auth/spotifyAuth.js";
import { loadConfig, missing } from "./config.js";
import { notionCheck } from "./delivery/notion.js";
import { runClaudio } from "./pipelines/claudio.js";
import { retryIncomplete, runDaily } from "./pipelines/daily.js";
import { nextRuns, startScheduler } from "./scheduler.js";
import { startServer } from "./server.js";
import { buildServices } from "./services.js";
import { parseTypeOption } from "./types.js";

const HELP = `sonic — Sonic Journeys newsletter

  sonic serve                         Run the scheduler and the iPhone web app (production mode)
  sonic run daily [--type N] [--force] [--dry-run]
                                      Generate today's issue. Re-running the same day is a no-op
                                      (it only retries failed steps) unless --force.
                                      --type: 0-4 (remainder) or a name, e.g. "Deep Cuts"
                                      --dry-run: generate and render, send/save nothing, print result
  sonic run claudio                   Process open Todoist tasks into Claudio Says essays
  sonic run retry                     Retry failed delivery steps of the last 7 days
  sonic auth spotify                  One-off Spotify login; prints SPOTIFY_REFRESH_TOKEN
  sonic notion check                  Verify the Notion database; create + archive a test page
  sonic triggers status               Show the schedule (defined in code), next runs, recent runs
  sonic archive list [--limit N] [--type NAME]
  sonic archive show <issue-number>   Print an issue's Markdown
`;

async function main() {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: {
      type: { type: "string" },
      force: { type: "boolean", default: false },
      "dry-run": { type: "boolean", default: false },
      limit: { type: "string" },
      help: { type: "boolean", short: "h", default: false },
    },
  });
  const [cmd, sub, arg] = positionals;
  if (values.help || !cmd) {
    console.log(HELP);
    return;
  }
  const cfg = loadConfig();

  if (cmd === "auth" && sub === "spotify") {
    const miss = missing(cfg, ["SPOTIFY_CLIENT_ID", "SPOTIFY_CLIENT_SECRET"]);
    if (miss.length) throw new Error(`Set ${miss.join(", ")} first`);
    const token = await spotifyAuthFlow(cfg.SPOTIFY_CLIENT_ID!, cfg.SPOTIFY_CLIENT_SECRET!, cfg.SPOTIFY_REDIRECT_URI, (s) => console.log(s));
    console.log(`\nAdd this to your environment / secrets (do not commit it):\n\nSPOTIFY_REFRESH_TOKEN=${token}\n`);
    return;
  }

  const svc = buildServices(cfg);

  if (cmd === "serve") {
    startScheduler(svc);
    startServer(svc);
    for (const n of await nextRuns(svc)) svc.log.info(n, "scheduled");
    return; // keep running
  }

  try {
    if (cmd === "run" && sub === "daily") {
      if (values["dry-run"] && !cfg.ANTHROPIC_API_KEY) console.warn("ANTHROPIC_API_KEY not set; relying on other SDK credentials");
      const r = await runDaily(svc, {
        type: values.type ? parseTypeOption(values.type) : undefined,
        force: values.force,
        dryRun: values["dry-run"],
        trigger: "cli",
      });
      console.log(r.message);
      for (const w of r.warnings) console.log(`warning: ${w}`);
      for (const e of r.errors) console.log(`error: [${e.step}] ${e.message}`);
      if (r.preview) {
        mkdirSync(cfg.DATA_DIR, { recursive: true });
        const file = join(cfg.DATA_DIR, "preview.html");
        writeFileSync(file, r.preview.html);
        console.log(`\nSubject: ${r.preview.subject}\nNotion blocks: ${r.preview.notionBlocks}\nEmail preview: ${file}\n\n${r.preview.markdown}`);
      }
      process.exitCode = r.status === "failed" ? 1 : r.status === "partial" ? 2 : 0;
    } else if (cmd === "run" && sub === "claudio") {
      const r = await runClaudio(svc, "cli");
      console.log(`${r.status}: ${r.emailed} emailed, ${r.closed} closed`);
      for (const e of r.errors) console.log(`error: [${e.step}] ${e.context ?? ""} ${e.message}`);
      process.exitCode = r.errors.length ? 2 : 0;
    } else if (cmd === "run" && sub === "retry") {
      console.log(await retryIncomplete(svc, "cli"));
    } else if (cmd === "notion" && sub === "check") {
      if (!svc.notion || !cfg.NOTION_DATABASE_ID) throw new Error("Set NOTION_API_KEY and NOTION_DATABASE_ID");
      for (const line of await notionCheck(svc.notion, cfg.NOTION_DATABASE_ID)) console.log(line);
    } else if (cmd === "triggers" && sub === "status") {
      console.log(`Time zone: ${cfg.TZ}`);
      for (const n of await nextRuns(svc)) console.log(`${n.name.padEnd(18)} ${n.cron.padEnd(12)} next: ${n.next ?? "-"}   ${n.description}`);
      const lock = svc.store.lockInfo("daily");
      console.log(`Daily run lock: ${lock ? `held by ${lock.holder} until ${new Date(lock.expires_at).toISOString()}` : "free"}`);
      console.log("\nRecent runs:");
      for (const r of svc.store.recentRuns(10)) console.log(`  ${r.started_at}  ${r.kind.padEnd(8)} ${r.status.padEnd(8)} ${r.summary ?? ""}`);
    } else if (cmd === "archive" && sub === "list") {
      const rows = svc.store.listIssues({ limit: Number(values.limit ?? 30), type: values.type });
      for (const r of rows)
        console.log(
          `#${String(r.issue_number).padEnd(4)} ${r.date}  ${r.type.padEnd(22)} ${r.status.padEnd(9)} email:${r.email_status.padEnd(7)} notion:${r.notion_status.padEnd(7)} ${r.title ?? ""}`,
        );
      if (!rows.length) console.log("(archive is empty)");
    } else if (cmd === "archive" && sub === "show" && arg) {
      const r = svc.store.getIssueByNumber(Number(arg));
      if (!r) throw new Error(`No issue #${arg}`);
      console.log(`# ${r.title}\n\n${r.markdown ?? "(not generated)"}`);
    } else {
      console.log(HELP);
      process.exitCode = 1;
    }
  } finally {
    svc.store.close();
  }
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
