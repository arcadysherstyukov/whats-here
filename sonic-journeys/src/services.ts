import { randomUUID } from "node:crypto";
import { join } from "node:path";
import type { Config } from "./config.js";
import { Store } from "./db.js";
import { SmtpMailer, type Mailer } from "./delivery/mailer.js";
import { NotionClient, type NotionApi } from "./delivery/notion.js";
import { AnthropicLlm, type Llm } from "./llm.js";
import { logger, type Logger } from "./logger.js";
import type { Rng } from "./selection.js";
import { LastfmClient, type LastfmApi } from "./sources/lastfm.js";
import { SpotifyClient, type SpotifyApi } from "./sources/spotify.js";
import { TodoistClient, type TodoistApi } from "./sources/todoist.js";

export interface Services {
  cfg: Config;
  store: Store;
  log: Logger;
  llm?: Llm;
  spotify?: SpotifyApi;
  lastfm?: LastfmApi;
  notion?: NotionApi;
  mailer?: Mailer;
  todoist?: TodoistApi;
  rng: Rng;
  now: () => Date;
  /** Identifies this process when holding run locks. */
  holder: string;
}

export function buildServices(cfg: Config, store?: Store): Services {
  return {
    cfg,
    store: store ?? new Store(join(cfg.DATA_DIR, "sonic.db")),
    log: logger,
    llm: new AnthropicLlm({ apiKey: cfg.ANTHROPIC_API_KEY, model: cfg.ANTHROPIC_MODEL, effort: cfg.ANTHROPIC_EFFORT, fallbacks: cfg.ANTHROPIC_FALLBACKS }),
    spotify:
      cfg.SPOTIFY_CLIENT_ID && cfg.SPOTIFY_CLIENT_SECRET && cfg.SPOTIFY_REFRESH_TOKEN
        ? new SpotifyClient({ clientId: cfg.SPOTIFY_CLIENT_ID, clientSecret: cfg.SPOTIFY_CLIENT_SECRET, refreshToken: cfg.SPOTIFY_REFRESH_TOKEN })
        : undefined,
    lastfm: cfg.LASTFM_API_KEY ? new LastfmClient(cfg.LASTFM_API_KEY) : undefined,
    notion: cfg.NOTION_API_KEY && cfg.NOTION_DATABASE_ID ? new NotionClient(cfg.NOTION_API_KEY, cfg.NOTION_VERSION) : undefined,
    mailer:
      cfg.SMTP_HOST && cfg.SMTP_USER && cfg.SMTP_PASS && cfg.EMAIL_FROM
        ? new SmtpMailer({ host: cfg.SMTP_HOST, port: cfg.SMTP_PORT, user: cfg.SMTP_USER, pass: cfg.SMTP_PASS, from: cfg.EMAIL_FROM })
        : undefined,
    todoist: cfg.TODOIST_API_KEY ? new TodoistClient(cfg.TODOIST_API_KEY) : undefined,
    rng: Math.random,
    now: () => new Date(),
    holder: `${process.pid}-${randomUUID().slice(0, 8)}`,
  };
}
