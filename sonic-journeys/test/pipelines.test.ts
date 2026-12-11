import { describe, expect, it } from "vitest";
import { runClaudio } from "../src/pipelines/claudio.js";
import { retryIncomplete, runDaily } from "../src/pipelines/daily.js";
import { makeServices } from "./helpers.js";

const days = (n: number) => Array.from({ length: n }, (_, i) => `2026-01-${String(i + 1).padStart(2, "0")}`);
const newsletters = (svc: ReturnType<typeof makeServices>) => svc.mailer.sent.filter((m) => !m.subject.startsWith("[Sonic Journeys]"));

describe("daily pipeline", () => {
  it("starts with Sonic Journeys and rotates through all five types", async () => {
    const svc = makeServices();
    const types: string[] = [];
    for (const d of days(6)) {
      svc.setDate(d);
      const r = await runDaily(svc);
      expect(r.status).toBe("complete");
      types.push(r.issue!.type);
    }
    expect(types).toEqual(["Sonic Journeys", "Deep Cuts", "Track Story", "Listening Archaeology", "Master Gluck Mixtapes", "Sonic Journeys"]);
    expect(newsletters(svc).map((m) => m.subject)).toEqual([
      "Sonic Journeys #1: Title 1",
      "Deep Cuts #2: Title 2",
      "Track Story #3: Song",
      "Listening Archaeology: Song 1",
      "Master Gluck Mixtapes: Digital Love",
      "Sonic Journeys #6: Title 6",
    ]);
    expect(svc.store.listIssues().every((i) => i.status === "complete")).toBe(true);
  });

  it("produces one email, one Notion page with properties and linked body, one archive row", async () => {
    const svc = makeServices();
    await runDaily(svc);
    expect(newsletters(svc)).toHaveLength(1);
    expect(newsletters(svc)[0]!.html).toContain("#1DB954");
    expect(newsletters(svc)[0]!.html).toContain('href="https://open.spotify.com/track/1"');
    expect(svc.notion.pages).toHaveLength(1);
    const page = svc.notion.pages[0]!;
    expect(page.properties).toMatchObject({ Type: { select: { name: "Sonic Journeys" } }, Issue: { number: 1 } });
    expect(JSON.stringify(page.children)).toContain('"url":"https://open.spotify.com/track/1"');
    expect(JSON.stringify(page.children)).not.toContain("**");
    const row = svc.store.listIssues()[0]!;
    expect(row.notion_page_url).toBe("https://notion.so/page-1");
    expect(row.spotify_url).toBe("https://open.spotify.com/track/1");
    expect(JSON.parse(row.similar_tracks)).toHaveLength(3);
    expect(row.markdown).toContain("## Similar tracks");
  });

  it("sends only one newsletter when run twice on the same date; --force makes another", async () => {
    const svc = makeServices();
    await runDaily(svc);
    const again = await runDaily(svc);
    expect(again.status).toBe("noop");
    expect(newsletters(svc)).toHaveLength(1);
    expect(svc.llm.calls).toHaveLength(1);
    const forced = await runDaily(svc, { force: true });
    expect(forced.issue!.issue_number).toBe(2);
    expect(newsletters(svc)).toHaveLength(2);
  });

  it("refuses to overlap with a running daily job", async () => {
    const svc = makeServices();
    svc.store.acquireLock("daily", "someone-else", 60_000);
    expect((await runDaily(svc)).status).toBe("locked");
    expect(newsletters(svc)).toHaveLength(0);
  });

  it("still emails when Notion is down, reports it, and retries only Notion", async () => {
    const svc = makeServices();
    svc.notion.failCreate = true;
    const r = await runDaily(svc);
    expect(r.status).toBe("partial");
    expect(r.errors.map((e) => e.step)).toEqual(["notion"]);
    expect(newsletters(svc)).toHaveLength(1);
    expect(svc.mailer.sent.some((m) => m.subject.startsWith("[Sonic Journeys]"))).toBe(true); // error report

    svc.notion.failCreate = false;
    await retryIncomplete(svc);
    expect(newsletters(svc)).toHaveLength(1); // no second email
    expect(svc.llm.calls).toHaveLength(1); // no regeneration
    expect(svc.notion.pages).toHaveLength(1);
    expect(svc.store.listIssues()[0]!.status).toBe("complete");
  });

  it("retries a failed email without regenerating or reposting", async () => {
    const svc = makeServices();
    svc.mailer.failWhen = (m) => m.to === "reader@example.com";
    expect((await runDaily(svc)).status).toBe("partial");
    svc.mailer.failWhen = () => false;
    const again = await runDaily(svc); // same day: resumes the failed step only
    expect(again.status).toBe("complete");
    expect(newsletters(svc)).toHaveLength(1);
    expect(svc.notion.pages).toHaveLength(1);
    expect(svc.llm.calls).toHaveLength(1);
  });

  it("keeps the issue number when generation fails, so the rotation does not shift", async () => {
    const svc = makeServices();
    svc.llm.fail = true;
    const r = await runDaily(svc);
    expect(r.status).toBe("failed");
    expect(r.issue!.failed_step).toBe("generate");
    svc.llm.fail = false;
    const again = await runDaily(svc);
    expect(again.issue!.issue_number).toBe(1);
    expect(again.issue!.type).toBe("Sonic Journeys");
    svc.setDate("2026-01-02");
    expect((await runDaily(svc)).issue!.type).toBe("Deep Cuts");
  });

  it("falls back to Last.fm when Spotify data is unavailable", async () => {
    const svc = makeServices();
    svc.spotify.down = true;
    const r = await runDaily(svc, { type: "Deep Cuts" });
    expect(r.issue!.status).toBe("complete");
    expect(svc.llm.calls[0]!.prompt).toContain("from Last.fm");
    expect(r.warnings.join(" ")).toMatch(/Spotify/);
  });

  it("adds the Master Gluck track to the playlist exactly once, and never reuses it", async () => {
    const svc = makeServices();
    const r = await runDaily(svc, { type: "Master Gluck Mixtapes" });
    expect(r.issue!.playlist_status).toBe("done");
    expect(svc.spotify.playlist).toEqual(["spotify:track:5"]);
    expect(svc.spotify.playlistsCreated).toBe(1);
    expect(svc.store.getKv("spotify_playlist_id")).toBe("PL1234567890");
    const second = await runDaily(svc, { type: "Master Gluck Mixtapes", force: true });
    expect(second.issue!.featured_song).not.toBe("Digital Love"); // dedupe: a different track
    expect(svc.spotify.playlist.filter((u) => u === "spotify:track:5")).toHaveLength(1);
  });

  it("dry run sends and saves nothing", async () => {
    const svc = makeServices();
    const r = await runDaily(svc, { dryRun: true });
    expect(r.status).toBe("dry-run");
    expect(r.preview!.subject).toBe("Sonic Journeys #1: Title 1");
    expect(svc.mailer.sent).toHaveLength(0);
    expect(svc.notion.pages).toHaveLength(0);
    expect(svc.store.listIssues()).toHaveLength(0);
    expect(svc.store.peekNextIssueNumber()).toBe(1);
  });

  it("passes used traditions to Sonic Journeys as a hard exclusion", async () => {
    const svc = makeServices();
    await runDaily(svc, { type: "Sonic Journeys" });
    await runDaily(svc, { type: "Sonic Journeys", force: true });
    expect(svc.llm.calls[1]!.prompt).toContain("you MUST choose a different tradition");
    expect(svc.llm.calls[1]!.prompt).toContain("- Tradition 1");
  });
});

describe("Claudio Says", () => {
  it("does nothing when there are no tasks", async () => {
    const svc = makeServices();
    const r = await runClaudio(svc);
    expect(r.status).toBe("noop");
    expect(svc.mailer.sent).toHaveLength(0);
    expect(svc.store.recentRuns()).toHaveLength(0);
  });

  it("emails and closes each task", async () => {
    const svc = makeServices();
    svc.todoist.tasks = [
      { id: "1", content: "Why are bells tuned?" },
      { id: "2", content: "The history of salt" },
    ];
    const r = await runClaudio(svc);
    expect(r).toMatchObject({ status: "ok", emailed: 2, closed: 2 });
    expect(svc.mailer.sent.map((m) => m.subject)).toEqual(["Claudio Says: Title 1", "Claudio Says: Title 2"]);
    expect(svc.mailer.sent[0]!.html).toContain("Why are bells tuned?");
    expect(svc.todoist.closed).toEqual(["1", "2"]);
  });

  it("isolates a failing task and never closes a task whose email failed", async () => {
    const svc = makeServices();
    svc.todoist.tasks = [
      { id: "1", content: "A" },
      { id: "2", content: "B" },
      { id: "3", content: "C" },
    ];
    svc.mailer.failWhen = (m) => m.html.includes(">Your prompt:</strong> B<");
    const r = await runClaudio(svc);
    expect(r.emailed).toBe(2);
    expect(svc.todoist.closed).toEqual(["1", "3"]);
    expect(r.errors).toHaveLength(1);

    svc.mailer.failWhen = () => false;
    await runClaudio(svc);
    expect(svc.todoist.closed).toEqual(["1", "3", "2"]);
    expect(svc.mailer.sent.filter((m) => m.subject.startsWith("Claudio Says")).map((m) => m.subject)).toHaveLength(3);
    expect(svc.llm.calls).toHaveLength(3); // the stored essay is re-sent, not regenerated
  });

  it("does not send a second email when closing the task failed", async () => {
    const svc = makeServices();
    svc.todoist.tasks = [{ id: "1", content: "A" }];
    svc.todoist.failClose.add("1");
    await runClaudio(svc);
    svc.todoist.failClose.clear();
    await runClaudio(svc);
    expect(svc.mailer.sent.filter((m) => m.subject.startsWith("Claudio Says"))).toHaveLength(1);
    expect(svc.todoist.closed).toEqual(["1"]);
  });

  it("treats each occurrence of a recurring task separately", async () => {
    const svc = makeServices();
    svc.todoist.tasks = [{ id: "r", content: "Daily idea", due: { date: "2026-01-01", is_recurring: true } }];
    await runClaudio(svc);
    // Closing a recurring task reopens it with the next due date and the same ID.
    svc.todoist.closed = [];
    svc.todoist.tasks = [{ id: "r", content: "Daily idea", due: { date: "2026-01-02", is_recurring: true } }];
    await runClaudio(svc);
    expect(svc.mailer.sent.filter((m) => m.subject.startsWith("Claudio Says"))).toHaveLength(2);
  });
});
