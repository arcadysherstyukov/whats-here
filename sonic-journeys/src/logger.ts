import { pino } from "pino";

export const logger = pino({
  level: process.env.LOG_LEVEL ?? "info",
  redact: {
    paths: ["*.authorization", "*.Authorization", "*.token", "*.apiKey", "*.api_key", "*.password", "*.refresh_token"],
    censor: "[redacted]",
  },
});
export type Logger = typeof logger;
