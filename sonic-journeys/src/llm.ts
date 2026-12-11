import Anthropic from "@anthropic-ai/sdk";
import { betaZodOutputFormat } from "@anthropic-ai/sdk/helpers/beta/zod";
import type { z } from "zod";

export interface Llm {
  /** One structured-output call; returns data validated against `schema`. */
  generate<S extends z.ZodType>(args: { schema: S; system: string; prompt: string; maxTokens?: number }): Promise<z.infer<S>>;
}

export class LlmRefusalError extends Error {}

export interface AnthropicLlmOptions {
  apiKey?: string;
  model: string;
  effort: "low" | "medium" | "high" | "xhigh" | "max";
  fallbacks: boolean;
}

/** Models that accept server-side `fallbacks: "default"` (Haiku 5.5 has no server-side fallback). */
const FALLBACK_MODELS = /^claude-(opus-5|opus-5-5|sonnet-5-5|fable-5-[12])$/;

export class AnthropicLlm implements Llm {
  private readonly client: Anthropic;

  constructor(private readonly opts: AnthropicLlmOptions) {
    this.client = new Anthropic(opts.apiKey ? { apiKey: opts.apiKey } : {});
  }

  async generate<S extends z.ZodType>({ schema, system, prompt, maxTokens }: { schema: S; system: string; prompt: string; maxTokens?: number }) {
    const useFallbacks = this.opts.fallbacks && FALLBACK_MODELS.test(this.opts.model);
    let lastErr: unknown;
    // Structured outputs make malformed JSON very unlikely; one retry covers the rare
    // truncated or schema-failing reply instead of aborting the run.
    for (let attempt = 1; attempt <= 2; attempt++) {
      const stream = this.client.beta.messages.stream({
        model: this.opts.model,
        max_tokens: maxTokens ?? 32000,
        system,
        messages: [{ role: "user", content: prompt }],
        output_config: { effort: this.opts.effort, format: betaZodOutputFormat(schema) },
        ...(useFallbacks ? { betas: ["server-side-fallback-2026-07-01"], fallbacks: "default" as const } : {}),
      });
      const msg = await stream.finalMessage();
      if (msg.stop_reason === "refusal") {
        throw new LlmRefusalError(`Model declined the request (${msg.stop_details?.category ?? "unknown category"})`);
      }
      if (msg.stop_reason === "max_tokens") {
        lastErr = new Error("Model output hit max_tokens");
        continue;
      }
      const text = msg.content.map((b) => (b.type === "text" ? b.text : "")).join("");
      try {
        return schema.parse(JSON.parse(text)) as z.infer<S>;
      } catch (e) {
        lastErr = new Error(`Model output failed validation: ${(e as Error).message.slice(0, 300)}`);
      }
    }
    throw lastErr;
  }
}
