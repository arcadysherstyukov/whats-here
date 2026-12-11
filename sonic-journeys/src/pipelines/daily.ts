import type { IssueRow, StepStatus } from "../db.js";
import { publishToNotion } from "../delivery/notion.js";
import { enrichMarkdown, similarTracksSection, SpotifyLinkResolver, type LinkResolver } from "../enrich/links.js";
import { generateIssue } from "../generate.js";
import { renderEmail } from "../render/html.js";
import { markdownToNotionBlocks } from "../render/notionBlocks.js";
import type { Services } from "../services.js";
import { emailSubject, typeForIssue, type GeneratedIssue, type NewsletterType } from "../types.js";
import { errorMessage } from "../util/http.js";
import { localDate } from "../util/time.js";
import { reportErrors, type StepError } from "./report.js";

export const MAX_ATTEMPTS = 5;
const LOCK = "daily";
const LOCK_TTL_MS = 30 * 60_000;
export const PLAYLIST_NAME = "Master Gluck Mixtapes Collection";

export interface DailyOptions {
  type?: NewsletterType;
  force?: boolean;
  dryRun?: boolean;
  trigger?: string;
}

export interface DailyResult {
  status: "complete" | "partial" | "failed" | "noop" | "locked" | "dry-run";
  message: string;
  issue?: IssueRow;
  errors: StepError[];
  warnings: string[];
  preview?: { subject: string; html: string; markdown: string; notionBlocks: number };
}

function resolver(svc: Services): LinkResolver | undefined {
  return svc.spotify ? new SpotifyLinkResolver(svc.spotify, svc.store) : undefined;
}

function genDeps(svc: Services) {
  if (!svc.llm) throw new Error("Anthropic is not configured (ANTHROPIC_API_KEY)");
  return {
    llm: svc.llm,
    spotify: svc.spotify,
    lastfm: svc.lastfm,
    store: svc.store,
    rng: svc.rng,
    log: svc.log,
    lastfmUserMain: svc.cfg.LASTFM_USER_MAIN,
    lastfmUserOld: svc.cfg.LASTFM_USER_OLD,
  };
}

/** Generate + link enrichment. Pure with respect to delivery: sends nothing. */
async function produce(svc: Services, type: NewsletterType, issueNumber: number) {
  const gen = await generateIssue(type, issueNumber, genDeps(svc));
  const r = resolver(svc);
  const enriched = await enrichMarkdown(gen.markdown, r, { linkArtists: svc.cfg.LINK_ARTISTS });
  const markdown = enriched.markdown.trimEnd() + (await similarTracksSection(gen.similarTracks, enriched.warnings.length ? undefined : r));
  let featured: { url: string; uri: string } | null = null;
  if (r && gen.featuredArtist && gen.featuredSong && !enriched.warnings.length) {
    try {
      featured = await r.resolveTrack(gen.featuredArtist, gen.featuredSong);
    } catch (e) {
      enriched.warnings.push(`Featured track lookup failed: ${errorMessage(e)}`);
    }
  }
  if (!r) enriched.warnings.push("Spotify not configured: songs are not linked");
  return { gen, markdown, featured, warnings: enriched.warnings, stats: { linked: enriched.linked, unlinked: enriched.unlinked } };
}

function subjectFor(issue: Pick<IssueRow, "type" | "issue_number" | "title" | "featured_song">) {
  return emailSubject(issue.type, issue.issue_number, issue.title ?? "", issue.featured_song ?? "");
}

function emailFor(issue: IssueRow, publicUrl?: string) {
  const prettyDate = new Date(`${issue.date}T12:00:00Z`).toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });
  const links: { label: string; url: string }[] = [];
  if (issue.spotify_url) links.push({ label: `▶ Play ${issue.featured_song ?? "on Spotify"}`, url: issue.spotify_url });
  if (issue.notion_page_url) links.push({ label: "Open in Notion", url: issue.notion_page_url });
  if (publicUrl) links.push({ label: "Open in the app", url: `${publicUrl.replace(/\/$/, "")}/#/issue/${issue.issue_number}` });
  return renderEmail({
    type: issue.type,
    title: issue.title ?? "",
    markdown: issue.markdown ?? "",
    meta: `Issue #${issue.issue_number} · ${prettyDate}${issue.playcount ? ` · ${issue.playcount} plays` : ""}`,
    links,
  });
}

function finalStatus(i: IssueRow): IssueRow["status"] {
  const ok = (s: StepStatus) => s === "done" || s === "skipped";
  if (!i.markdown) return "failed";
  return ok(i.email_status) && ok(i.notion_status) && ok(i.playlist_status) ? "complete" : "partial";
}

async function addToPlaylist(svc: Services, issue: IssueRow, uri: string): Promise<void> {
  const sp = svc.spotify!;
  let id = svc.cfg.SPOTIFY_PLAYLIST_ID ?? svc.store.getKv("spotify_playlist_id");
  if (!id || !(await sp.playlistExists(id))) {
    id = await sp.createPrivatePlaylist(PLAYLIST_NAME, "Tracks featured in Master Gluck Mixtapes issues.");
    svc.store.setKv("spotify_playlist_id", id);
    svc.log.info({ playlistId: id }, "created Spotify playlist (set SPOTIFY_PLAYLIST_ID to pin it)");
  }
  if (svc.store.playlistHas(id, uri) || (await sp.playlistContains(id, uri))) {
    svc.store.recordPlaylistTrack(id, uri, issue.issue_number);
    return;
  }
  await sp.addToPlaylist(id, uri);
  svc.store.recordPlaylistTrack(id, uri, issue.issue_number);
}

/**
 * Bring one issue as far as it can go. Each step runs only if it is not done yet,
 * so calling this again retries just the failed steps (no second email, no second page).
 */
export async function processIssue(svc: Services, start: IssueRow): Promise<{ issue: IssueRow; errors: StepError[]; warnings: string[] }> {
  const { store, cfg } = svc;
  const id = start.id;
  const errors: StepError[] = [];
  const warnings: string[] = [];
  const ctx = `issue #${start.issue_number}, ${start.type}`;
  const fail = (step: string, e: unknown) => {
    const message = errorMessage(e);
    errors.push({ pipeline: "daily", step, message, context: ctx });
    return message;
  };

  // 1. Generate (+ enrich). Stored before any delivery, so retries never regenerate.
  if (!store.getIssue(id)!.markdown) {
    try {
      const p = await produce(svc, start.type, start.issue_number);
      warnings.push(...p.warnings);
      store.updateIssue(id, {
        title: p.gen.title,
        region: p.gen.region,
        markdown: p.markdown,
        featured_artist: p.gen.featuredArtist,
        featured_song: p.gen.featuredSong,
        similar_tracks: JSON.stringify(p.gen.similarTracks),
        spotify_url: p.featured?.url ?? null,
        playcount: p.gen.playcount,
        dedupe_key: p.gen.dedupeKey,
        extra: JSON.stringify({ ...p.gen.extra, spotify_uri: p.featured?.uri ?? null, links: p.stats, warnings: p.warnings }),
        status: "generated",
        failed_step: null,
        last_error: null,
        email_status: "pending",
        notion_status: svc.notion && cfg.NOTION_DATABASE_ID ? "pending" : "skipped",
        playlist_status: start.type === "Master Gluck Mixtapes" ? "pending" : "skipped",
      });
    } catch (e) {
      const cur = store.getIssue(id)!;
      store.updateIssue(id, { status: "failed", failed_step: "generate", last_error: fail("generate", e), attempts: cur.attempts + 1 });
      return { issue: store.getIssue(id)!, errors, warnings };
    }
  }

  // 2. Playlist (Master Gluck only).
  let issue = store.getIssue(id)!;
  if (issue.playlist_status === "pending" || issue.playlist_status === "failed") {
    const uri = (JSON.parse(issue.extra) as { spotify_uri?: string | null }).spotify_uri;
    if (!svc.spotify) {
      store.updateIssue(id, { playlist_status: "skipped" });
      warnings.push("Spotify not configured: track not added to the playlist");
    } else if (!uri) {
      store.updateIssue(id, { playlist_status: "skipped" });
      warnings.push(`No confident Spotify match for "${issue.featured_artist} - ${issue.featured_song}": not added to the playlist`);
    } else {
      try {
        await addToPlaylist(svc, issue, uri);
        store.updateIssue(id, { playlist_status: "done" });
      } catch (e) {
        store.updateIssue(id, { playlist_status: "failed", failed_step: "playlist", last_error: fail("playlist", e) });
      }
    }
  }

  // 3. Notion before email, so the email can link to the page. A Notion failure never blocks the email.
  issue = store.getIssue(id)!;
  if (issue.notion_status === "pending" || issue.notion_status === "failed") {
    try {
      await publishToNotion(
        svc.notion!,
        cfg.NOTION_DATABASE_ID!,
        { title: issue.title!, date: issue.date, type: issue.type, artistRegion: issue.region ?? "", issueNumber: issue.issue_number, markdown: issue.markdown! },
        { pageId: issue.notion_page_id, pageUrl: issue.notion_page_url, blocksDone: issue.notion_blocks_done },
        (p) => store.updateIssue(id, { notion_page_id: p.pageId, notion_page_url: p.pageUrl, notion_blocks_done: p.blocksDone }),
      );
      store.updateIssue(id, { notion_status: "done" });
    } catch (e) {
      store.updateIssue(id, { notion_status: "failed", failed_step: "notion", last_error: fail("notion", e) });
    }
  }

  // 4. Email.
  issue = store.getIssue(id)!;
  if (issue.email_status === "pending" || issue.email_status === "failed") {
    if (!svc.mailer || !cfg.RECIPIENT_EMAIL) {
      store.updateIssue(id, { email_status: "skipped" });
      warnings.push("Email not configured (SMTP_* / RECIPIENT_EMAIL): issue was not emailed");
    } else {
      try {
        const { html, text } = emailFor(issue, cfg.PUBLIC_URL);
        await svc.mailer.send({ to: cfg.RECIPIENT_EMAIL, subject: subjectFor(issue), html, text });
        store.updateIssue(id, { email_status: "done", email_sent_at: new Date().toISOString() });
      } catch (e) {
        store.updateIssue(id, { email_status: "failed", failed_step: "email", last_error: fail("email", e) });
      }
    }
  }

  issue = store.getIssue(id)!;
  const status = finalStatus(issue);
  store.updateIssue(id, {
    status,
    attempts: issue.attempts + 1,
    ...(status === "complete" ? { failed_step: null, last_error: null } : {}),
  });
  return { issue: store.getIssue(id)!, errors, warnings };
}

export async function runDaily(svc: Services, opts: DailyOptions = {}): Promise<DailyResult> {
  const { store, cfg } = svc;
  const date = localDate(svc.now(), cfg.TZ);

  if (opts.dryRun) {
    const n = store.peekNextIssueNumber();
    const type = opts.type ?? typeForIssue(n);
    const p = await produce(svc, type, n);
    const fake = {
      ...({} as IssueRow),
      issue_number: n,
      date,
      type,
      title: p.gen.title,
      markdown: p.markdown,
      featured_song: p.gen.featuredSong,
      spotify_url: p.featured?.url ?? null,
      playcount: p.gen.playcount,
      notion_page_url: null,
    } as IssueRow;
    const { html } = emailFor(fake, cfg.PUBLIC_URL);
    return {
      status: "dry-run",
      message: `Dry run of issue #${n} (${type}); nothing was sent or saved`,
      errors: [],
      warnings: p.warnings,
      preview: { subject: subjectFor(fake), html, markdown: p.markdown, notionBlocks: markdownToNotionBlocks(p.markdown).length },
    };
  }

  const runId = store.startRun("daily", opts.trigger ?? "cli");
  if (!store.acquireLock(LOCK, svc.holder, LOCK_TTL_MS)) {
    store.finishRun(runId, "noop", "Another daily run is in progress");
    return { status: "locked", message: "Another daily run is in progress", errors: [], warnings: [] };
  }
  try {
    const existing = opts.force ? undefined : store.issueForDate(date);
    if (existing?.status === "complete") {
      const message = `Issue #${existing.issue_number} for ${date} was already sent; nothing to do (use --force for another)`;
      store.finishRun(runId, "noop", message);
      return { status: "noop", message, issue: existing, errors: [], warnings: [] };
    }
    const issue = existing ?? store.createIssue(date, (n) => opts.type ?? typeForIssue(n), !!opts.force);
    const r = await processIssue(svc, issue);
    const status = r.issue.status === "complete" ? "complete" : r.issue.status === "failed" ? "failed" : "partial";
    const message = `Issue #${r.issue.issue_number} (${r.issue.type}) "${r.issue.title ?? ""}": ${status}`;
    store.finishRun(runId, status === "complete" ? "ok" : status === "failed" ? "error" : "partial", message);
    if (r.errors.length) await reportErrors(svc, `Daily newsletter ${status}: ${message}`, r.errors, r.warnings);
    return { status, message, issue: r.issue, errors: r.errors, warnings: r.warnings };
  } catch (e) {
    const err = { pipeline: "daily", step: "run", message: errorMessage(e) };
    store.finishRun(runId, "error", err.message);
    await reportErrors(svc, "Daily newsletter failed", [err]);
    return { status: "failed", message: err.message, errors: [err], warnings: [] };
  } finally {
    store.releaseLock(LOCK, svc.holder);
  }
}

/** Hourly: retry failed steps of recent issues. Reports only when an issue runs out of attempts. */
export async function retryIncomplete(svc: Services, trigger = "scheduler"): Promise<{ retried: number; gaveUp: number }> {
  const { store } = svc;
  const since = localDate(new Date(svc.now().getTime() - 7 * 86_400_000), svc.cfg.TZ);
  const candidates = store.incompleteIssues(since).filter((i) => i.attempts < MAX_ATTEMPTS);
  if (candidates.length === 0) return { retried: 0, gaveUp: 0 };
  if (!store.acquireLock(LOCK, svc.holder, LOCK_TTL_MS)) return { retried: 0, gaveUp: 0 };
  const runId = store.startRun("retry", trigger);
  let gaveUp = 0;
  try {
    for (const c of candidates) {
      const r = await processIssue(svc, store.getIssue(c.id)!);
      if (r.issue.status !== "complete" && r.issue.attempts >= MAX_ATTEMPTS) {
        gaveUp++;
        await reportErrors(svc, `Gave up on issue #${r.issue.issue_number} after ${MAX_ATTEMPTS} attempts`, r.errors, r.warnings);
      }
    }
    store.finishRun(runId, gaveUp ? "partial" : "ok", `Retried ${candidates.length} issue(s)`);
  } finally {
    store.releaseLock(LOCK, svc.holder);
  }
  return { retried: candidates.length, gaveUp };
}

export type { GeneratedIssue };
