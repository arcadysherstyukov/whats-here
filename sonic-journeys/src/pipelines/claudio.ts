import { publishToNotion } from "../delivery/notion.js";
import { CLAUDIO_SYSTEM, claudioSchema } from "../generate.js";
import { renderEmail } from "../render/html.js";
import type { Services } from "../services.js";
import type { TodoistTask } from "../sources/todoist.js";
import { errorMessage } from "../util/http.js";
import { localDate } from "../util/time.js";
import { reportErrors, type StepError } from "./report.js";

const LOCK = "claudio";
const LOCK_TTL_MS = 30 * 60_000;
export const CLAUDIO_MAX_ATTEMPTS = 5;

export interface ClaudioResult {
  status: "noop" | "ok" | "partial" | "locked" | "not-configured";
  emailed: number;
  closed: number;
  errors: StepError[];
}

/**
 * A recurring Todoist task keeps its ID when closed (it moves to the next due date),
 * so the idempotency key includes the due date: each occurrence gets one essay.
 */
export function taskKey(t: TodoistTask): string {
  return `${t.id}:${t.due?.date ?? ""}`;
}

export async function runClaudio(svc: Services, trigger = "cli"): Promise<ClaudioResult> {
  const { cfg, store, todoist } = svc;
  if (!todoist || !cfg.TODOIST_PROJECT_ID) return { status: "not-configured", emailed: 0, closed: 0, errors: [] };
  if (!store.acquireLock(LOCK, svc.holder, LOCK_TTL_MS)) return { status: "locked", emailed: 0, closed: 0, errors: [] };

  const errors: StepError[] = [];
  const warnings: string[] = [];
  let emailed = 0;
  let closed = 0;
  let runId: number | undefined;
  try {
    let tasks: TodoistTask[];
    try {
      tasks = await todoist.openTasks(cfg.TODOIST_PROJECT_ID);
    } catch (e) {
      const err = { pipeline: "claudio", step: "fetch tasks", message: errorMessage(e) };
      // Hourly job: log every failure, but only email about it once per day.
      const today = localDate(svc.now(), cfg.TZ);
      if (store.getKv("claudio_fetch_error_reported") !== today) {
        store.setKv("claudio_fetch_error_reported", today);
        await reportErrors(svc, "Claudio Says could not read Todoist", [err]);
      } else svc.log.error(err, "Todoist fetch failed");
      return { status: "partial", emailed, closed, errors: [err] };
    }
    if (tasks.length === 0) return { status: "noop", emailed, closed, errors };

    runId = store.startRun("claudio", trigger);
    for (const task of tasks) {
      const key = taskKey(task);
      const rec = store.getClaudioTask(key);
      if (rec?.status === "closed") continue;
      if (!rec?.emailed_at && (rec?.attempts ?? 0) >= CLAUDIO_MAX_ATTEMPTS) continue; // gave up; reported earlier
      const ctx = `task "${task.content.slice(0, 80)}"`;
      let step = "generate";
      try {
        // 1. Essay (stored, so a retry re-sends the same text instead of paying for a new one).
        let title = rec?.title ?? null;
        let essay = rec?.essay_md ?? null;
        if (!rec?.emailed_at) {
          if (!essay) {
            if (!svc.llm) throw new Error("Anthropic is not configured");
            const prompt = `Topic: ${task.content}${task.description ? `\n\nNotes from the reader: ${task.description}` : ""}`;
            const r = await svc.llm.generate({ schema: claudioSchema, system: CLAUDIO_SYSTEM, prompt, maxTokens: 16000 });
            title = r.title;
            essay = r.essay_markdown;
            store.upsertClaudioTask({ task_key: key, task_id: task.id, content: task.content, status: "generated", title, essay_md: essay });
          }
          // 2. Email. The task is closed only after this succeeds.
          step = "email";
          if (!svc.mailer || !cfg.RECIPIENT_EMAIL) throw new Error("Email is not configured (SMTP_* / RECIPIENT_EMAIL)");
          const { html, text } = renderEmail({ type: "Claudio Says", title: title ?? task.content, markdown: essay!, preface: task.content });
          await svc.mailer.send({ to: cfg.RECIPIENT_EMAIL, subject: `Claudio Says: ${title ?? task.content}`, html, text });
          store.upsertClaudioTask({ task_key: key, task_id: task.id, content: task.content, status: "emailed", emailed_at: new Date().toISOString() });
          emailed++;
        }

        // 3. Optional Notion copy (off by default). Failure is a warning only.
        const cur = store.getClaudioTask(key)!;
        if (cfg.CLAUDIO_POST_TO_NOTION && svc.notion && cfg.NOTION_DATABASE_ID && cur.notion_status !== "done") {
          try {
            await publishToNotion(
              svc.notion,
              cfg.NOTION_DATABASE_ID,
              { title: cur.title ?? task.content, date: localDate(svc.now(), cfg.TZ), type: "Claudio Says", artistRegion: task.content.slice(0, 200), markdown: cur.essay_md ?? "" },
              { pageId: null, pageUrl: null, blocksDone: 0 },
              () => {},
            );
            store.upsertClaudioTask({ task_key: key, task_id: task.id, content: task.content, status: cur.status, notion_status: "done" });
          } catch (e) {
            store.upsertClaudioTask({ task_key: key, task_id: task.id, content: task.content, status: cur.status, notion_status: "failed" });
            warnings.push(`Claudio Says Notion copy failed for ${ctx}: ${errorMessage(e)}`);
          }
        }

        // 4. Close the task.
        step = "close task";
        await todoist.closeTask(task.id);
        store.upsertClaudioTask({ task_key: key, task_id: task.id, content: task.content, status: "closed", closed_at: new Date().toISOString(), last_error: null });
        closed++;
      } catch (e) {
        const cur = store.getClaudioTask(key);
        const attempts = (cur?.attempts ?? 0) + 1;
        store.upsertClaudioTask({
          task_key: key,
          task_id: task.id,
          content: task.content,
          status: cur?.emailed_at ? "emailed" : cur?.essay_md ? "generated" : "failed",
          attempts,
          last_error: errorMessage(e),
        });
        // Report the first failure and the last attempt; retry silently in between.
        if (attempts === 1 || attempts === CLAUDIO_MAX_ATTEMPTS) errors.push({ pipeline: "claudio", step, message: errorMessage(e), context: `${ctx}, attempt ${attempts}/${CLAUDIO_MAX_ATTEMPTS}` });
        else svc.log.warn({ step, err: errorMessage(e), attempts }, "Claudio task failed; will retry next hour");
      }
    }
    const status = errors.length || warnings.length ? "partial" : "ok";
    store.finishRun(runId, status, `${tasks.length} task(s): ${emailed} emailed, ${closed} closed`);
    if (errors.length || warnings.length) await reportErrors(svc, "Claudio Says had problems", errors, warnings);
    return { status, emailed, closed, errors };
  } catch (e) {
    if (runId !== undefined) store.finishRun(runId, "error", errorMessage(e));
    throw e;
  } finally {
    store.releaseLock(LOCK, svc.holder);
  }
}
