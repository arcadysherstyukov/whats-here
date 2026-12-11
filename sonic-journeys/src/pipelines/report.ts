import { renderEmail } from "../render/html.js";
import type { Services } from "../services.js";
import { errorMessage } from "../util/http.js";

export interface StepError {
  pipeline: string;
  step: string;
  message: string;
  context?: string;
}

/** Log the errors and email the owner a short report. Never throws. */
export async function reportErrors(svc: Services, subject: string, errors: StepError[], warnings: string[] = []): Promise<void> {
  if (errors.length === 0 && warnings.length === 0) return;
  for (const e of errors) svc.log.error(e, "pipeline step failed");
  for (const w of warnings) svc.log.warn({ warning: w }, "pipeline warning");
  const to = svc.cfg.OWNER_EMAIL;
  if (!svc.mailer || !to) return;
  const md = [
    errors.length ? "## Errors\n" : "",
    ...errors.map((e) => `- **${e.pipeline} / ${e.step}**${e.context ? ` (${e.context})` : ""}: ${e.message.replace(/\n/g, " ").slice(0, 500)}`),
    warnings.length ? "\n## Warnings\n" : "",
    ...warnings.map((w) => `- ${w.slice(0, 500)}`),
    "\nSteps that failed are retried automatically every hour (up to 5 attempts). Use `sonic run daily` to retry now.",
  ].join("\n");
  try {
    const { html, text } = renderEmail({
      type: "Sonic Journeys",
      title: subject,
      markdown: md,
      style: { color: "#c0392b", emoji: "⚠️", subtitle: "Run report", label: "Sonic Journeys" },
    });
    await svc.mailer.send({ to, subject: `[Sonic Journeys] ${subject}`, html, text });
  } catch (e) {
    svc.log.error({ err: errorMessage(e) }, "could not send error report");
  }
}
