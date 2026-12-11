import cron, { type ScheduledTask } from "node-cron";
import { runClaudio } from "./pipelines/claudio.js";
import { retryIncomplete, runDaily } from "./pipelines/daily.js";
import type { Services } from "./services.js";
import { errorMessage } from "./util/http.js";
import { localDate, localTime, parseDailyCron } from "./util/time.js";

/**
 * The schedule lives here, in code: there is nothing to register externally and nothing
 * that can drift when functions are renamed.
 */
export function scheduleDefinitions(svc: Services) {
  return [
    { name: "daily-newsletter", cron: svc.cfg.DAILY_CRON, description: "Generate and send the daily newsletter" },
    { name: "hourly", cron: svc.cfg.HOURLY_CRON, description: "Claudio Says (Todoist) + retry failed delivery steps" },
  ];
}

export async function hourlyJob(svc: Services) {
  try {
    const r = await runClaudio(svc, "scheduler");
    if (r.status !== "noop" && r.status !== "not-configured") svc.log.info(r, "claudio run");
  } catch (e) {
    svc.log.error({ err: errorMessage(e) }, "claudio run crashed");
  }
  try {
    const r = await retryIncomplete(svc);
    if (r.retried) svc.log.info(r, "retry pass");
  } catch (e) {
    svc.log.error({ err: errorMessage(e) }, "retry pass crashed");
  }
}

export async function dailyJob(svc: Services) {
  try {
    const r = await runDaily(svc, { trigger: "scheduler" });
    svc.log.info({ status: r.status, message: r.message }, "daily run");
  } catch (e) {
    svc.log.error({ err: errorMessage(e) }, "daily run crashed");
  }
}

export function startScheduler(svc: Services): ScheduledTask[] {
  const tz = svc.cfg.TZ;
  svc.store.markInterruptedRuns();
  const tasks = [
    cron.schedule(svc.cfg.DAILY_CRON, () => dailyJob(svc), { name: "daily-newsletter", timezone: tz, noOverlap: true }),
    cron.schedule(svc.cfg.HOURLY_CRON, () => hourlyJob(svc), { name: "hourly", timezone: tz, noOverlap: true }),
  ];
  // A deploy or restart across 07:00 would otherwise skip a day.
  const daily = parseDailyCron(svc.cfg.DAILY_CRON);
  if (svc.cfg.CATCH_UP_ON_START && daily) {
    const now = svc.now();
    const t = localTime(now, tz);
    const past = t.hour > daily.hour || (t.hour === daily.hour && t.minute >= daily.minute);
    if (past && !svc.store.issueForDate(localDate(now, tz))) {
      svc.log.info("today's issue is missing after the scheduled time: catching up");
      void dailyJob(svc);
    }
  }
  return tasks;
}

/** Next fire times, computed by node-cron itself (DST-aware). The probe task never fires: it is destroyed at once. */
export async function nextRuns(svc: Services): Promise<{ name: string; cron: string; description: string; next: string | null }[]> {
  const out = [];
  for (const d of scheduleDefinitions(svc)) {
    const t = cron.createTask(d.cron, () => {}, { timezone: svc.cfg.TZ });
    await t.start();
    const next = t.getNextRun();
    await t.destroy();
    out.push({ ...d, next: next ? next.toISOString() : null });
  }
  return out;
}
