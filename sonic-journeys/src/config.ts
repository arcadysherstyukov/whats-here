import { existsSync } from "node:fs";
import { z } from "zod";

/** Strip a Spotify share-link suffix ("?si=...") or a full URL down to the bare playlist ID. */
export function cleanSpotifyId(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  let id = raw.trim();
  const m = id.match(/playlist[/:]([A-Za-z0-9]+)/);
  if (m?.[1]) id = m[1];
  id = id.split(/[?#&]/)[0]!.trim();
  return /^[A-Za-z0-9]{10,40}$/.test(id) ? id : undefined;
}

const bool = (def: boolean) =>
  z
    .string()
    .optional()
    .transform((v) => (v === undefined || v === "" ? def : /^(1|true|yes|on)$/i.test(v)));

const optional = z
  .string()
  .optional()
  .transform((v) => (v && v.trim() !== "" ? v.trim() : undefined));

const EnvSchema = z.object({
  TZ: z.string().default("Europe/Amsterdam"),
  DATA_DIR: z.string().default("./data"),
  LOG_LEVEL: z.string().default("info"),

  ANTHROPIC_API_KEY: optional,
  ANTHROPIC_MODEL: z.string().default("claude-opus-5-5"),
  ANTHROPIC_EFFORT: z.enum(["low", "medium", "high", "xhigh", "max"]).default("high"),
  ANTHROPIC_FALLBACKS: bool(true),

  SPOTIFY_CLIENT_ID: optional,
  SPOTIFY_CLIENT_SECRET: optional,
  SPOTIFY_REFRESH_TOKEN: optional,
  SPOTIFY_PLAYLIST_ID: optional,
  SPOTIFY_REDIRECT_URI: z.string().default("http://127.0.0.1:8888/callback"),
  LINK_ARTISTS: bool(true),

  LASTFM_API_KEY: optional,
  LASTFM_USER_MAIN: z.string().default("Humbleseeker"),
  LASTFM_USER_OLD: z.string().default("master_gluck"),

  NOTION_API_KEY: optional,
  NOTION_DATABASE_ID: optional,
  NOTION_VERSION: z.string().default("2022-06-28"),

  TODOIST_API_KEY: optional,
  TODOIST_PROJECT_ID: optional,
  CLAUDIO_POST_TO_NOTION: bool(false),

  RECIPIENT_EMAIL: optional,
  OWNER_EMAIL: optional,
  EMAIL_FROM: optional,
  SMTP_HOST: optional,
  SMTP_PORT: z.coerce.number().default(465),
  SMTP_USER: optional,
  SMTP_PASS: optional,

  PORT: z.coerce.number().default(8080),
  APP_TOKEN: optional,
  PUBLIC_URL: optional,
  CATCH_UP_ON_START: bool(true),
  DAILY_CRON: z.string().default("0 7 * * *"),
  HOURLY_CRON: z.string().default("0 * * * *"),
});

export type Config = ReturnType<typeof parseConfig>;

export function parseConfig(env: NodeJS.ProcessEnv) {
  const c = EnvSchema.parse(env);
  return {
    ...c,
    SPOTIFY_PLAYLIST_ID: cleanSpotifyId(c.SPOTIFY_PLAYLIST_ID),
    OWNER_EMAIL: c.OWNER_EMAIL ?? c.RECIPIENT_EMAIL,
    EMAIL_FROM: c.EMAIL_FROM ?? c.SMTP_USER,
  };
}

let cached: Config | undefined;
export function loadConfig(): Config {
  if (cached) return cached;
  if (existsSync(".env")) process.loadEnvFile(".env");
  cached = parseConfig(process.env);
  return cached;
}

/** Names of required settings that are missing for a given capability. */
export function missing(c: Config, keys: (keyof Config)[]): string[] {
  return keys.filter((k) => c[k] === undefined || c[k] === "") as string[];
}
