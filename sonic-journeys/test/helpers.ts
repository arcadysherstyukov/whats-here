import { pino } from "pino";
import { parseConfig } from "../src/config.js";
import { Store } from "../src/db.js";
import type { MailMessage, Mailer } from "../src/delivery/mailer.js";
import type { NotionApi } from "../src/delivery/notion.js";
import type { NotionBlock } from "../src/render/notionBlocks.js";
import type { Llm } from "../src/llm.js";
import type { Services } from "../src/services.js";
import type { LastfmApi } from "../src/sources/lastfm.js";
import type { SpotifyApi, SpotifyTrackItem } from "../src/sources/spotify.js";
import type { TodoistApi, TodoistTask } from "../src/sources/todoist.js";
import type { PickedTrack } from "../src/types.js";

export class FakeLlm implements Llm {
  calls: { system: string; prompt: string }[] = [];
  n = 0;
  fail = false;
  async generate({ schema, system, prompt }: Parameters<Llm["generate"]>[0]) {
    this.calls.push({ system, prompt });
    if (this.fail) throw new Error("LLM down");
    this.n++;
    // One object with every field any schema needs; zod drops the unknown keys.
    return schema.parse({
      title: `Title ${this.n}`,
      newsletter_content: `## Part one\n\nListen to {{track|Fela Kuti|Zombie}} by {{artist|Fela Kuti}}.\n\n- **bold** item\n- *italic* item`,
      similar_tracks: ["Tony Allen - Asiko", "Antibalas - Dirty Money", "Ebo Taylor - Love and Death", "extra - ignored"],
      region: `Tradition ${this.n}`,
      featured_artist: "Fela Kuti",
      featured_song: "Zombie",
      artist_1_name: "Fela Kuti",
      artist_2_name: "Tony Allen",
      artist_3_name: "",
      artist: "Radiohead",
      topic_type: "album",
      featured_item: `OK Computer ${this.n}`,
      related_artist_1: "Portishead",
      related_artist_2: "Massive Attack",
      song: "Song",
      album: "Album",
      essay_markdown: `An essay ${this.n}.`,
    });
  }
}

export class FakeMailer implements Mailer {
  sent: MailMessage[] = [];
  failWhen: (m: MailMessage) => boolean = () => false;
  async send(m: MailMessage) {
    if (this.failWhen(m)) throw new Error("SMTP down");
    this.sent.push(m);
    return { messageId: String(this.sent.length) };
  }
}

export class FakeNotion implements NotionApi {
  pages: { id: string; properties: Record<string, unknown>; children: NotionBlock[] }[] = [];
  failCreate = false;
  failAppendAfter = Infinity;
  appends = 0;
  async createPage(_db: string, properties: Record<string, unknown>, children: NotionBlock[]) {
    if (this.failCreate) throw new Error("Notion 503");
    const id = `page-${this.pages.length + 1}`;
    this.pages.push({ id, properties, children: [...children] });
    return { id, url: `https://notion.so/${id}` };
  }
  async appendBlocks(blockId: string, children: NotionBlock[]) {
    if (this.appends >= this.failAppendAfter) throw new Error("Notion 502");
    this.appends++;
    this.pages.find((p) => p.id === blockId)!.children.push(...children);
  }
  async archivePage() {}
  async retrieveDatabase() {
    return { properties: {} };
  }
}

export function track(artist: string, name: string, n = 1): SpotifyTrackItem {
  return { name, uri: `spotify:track:${n}`, external_urls: { spotify: `https://open.spotify.com/track/${n}` }, artists: [{ name: artist }] };
}

export class FakeSpotify implements SpotifyApi {
  catalog: SpotifyTrackItem[] = [
    track("Fela Kuti", "Zombie", 1),
    track("Tony Allen", "Asiko", 2),
    track("Some Cover Band", "Zombie", 3),
    track("Radiohead", "Song", 4),
    track("Daft Punk", "Digital Love", 5),
  ];
  searches = 0;
  playlist: string[] = [];
  playlistsCreated = 0;
  down = false;
  async topArtists() {
    if (this.down) throw new Error("Spotify 403");
    return [{ name: "Radiohead", genres: ["art rock"] }];
  }
  async recentlyPlayed(): Promise<PickedTrack[]> {
    if (this.down) throw new Error("Spotify 403");
    return [{ artist: "Radiohead", song: "Song", album: "Album" }];
  }
  async searchTracks(query: string) {
    this.searches++;
    if (this.down) throw new Error("Spotify 503");
    const words = query.toLowerCase().replace(/(track|artist):/g, "").replace(/"/g, "");
    return this.catalog.filter((t) => words.includes(t.name.toLowerCase()));
  }
  async searchArtists(query: string) {
    const name = query.replace(/^artist:"|"$/g, "");
    return [{ name, uri: `spotify:artist:${name}`, external_urls: { spotify: `https://open.spotify.com/artist/${encodeURIComponent(name)}` } }];
  }
  async createPrivatePlaylist() {
    this.playlistsCreated++;
    return "PL1234567890";
  }
  async playlistExists(id: string) {
    return id === "PL1234567890" && this.playlistsCreated > 0;
  }
  async playlistContains(_id: string, uri: string) {
    return this.playlist.includes(uri);
  }
  async addToPlaylist(_id: string, uri: string) {
    this.playlist.push(uri);
  }
}

export class FakeLastfm implements LastfmApi {
  top: Record<string, PickedTrack[]> = {
    Humbleseeker: Array.from({ length: 100 }, (_, i) => ({ artist: `Artist ${i + 1}`, song: `Song ${i + 1}`, playcount: 200 - i, rank: i + 1 })),
    master_gluck: [
      { artist: "Daft Punk", song: "Digital Love", playcount: 150, rank: 1 },
      ...Array.from({ length: 40 }, (_, i) => ({ artist: `Old ${i + 2}`, song: `Old Song ${i + 2}`, playcount: 120 - i * 3, rank: i + 2 })),
    ],
  };
  month: PickedTrack[] = [];
  async topTracks(user: string, period: string) {
    return period === "1month" ? this.month : (this.top[user] ?? []);
  }
  async topArtists() {
    return [{ name: "Radiohead", playcount: 1000 }];
  }
  async recentTracks() {
    return [{ artist: "Radiohead", song: "Song" }];
  }
}

export class FakeTodoist implements TodoistApi {
  tasks: TodoistTask[] = [];
  closed: string[] = [];
  failClose = new Set<string>();
  async openTasks() {
    return this.tasks.filter((t) => !this.closed.includes(t.id));
  }
  async closeTask(id: string) {
    if (this.failClose.has(id)) throw new Error("Todoist 500");
    this.closed.push(id);
  }
}

export function makeServices(overrides: Partial<Services> = {}, env: Record<string, string> = {}) {
  const cfg = parseConfig({
    TZ: "Europe/Amsterdam",
    RECIPIENT_EMAIL: "reader@example.com",
    NOTION_DATABASE_ID: "db",
    TODOIST_PROJECT_ID: "proj",
    ...env,
  });
  let clock = new Date("2026-01-01T07:00:00Z");
  const svc: Services & { setDate(d: string): void; llm: FakeLlm; mailer: FakeMailer; notion: FakeNotion; spotify: FakeSpotify; lastfm: FakeLastfm; todoist: FakeTodoist } = {
    cfg,
    store: new Store(":memory:"),
    log: pino({ level: "silent" }),
    llm: new FakeLlm(),
    spotify: new FakeSpotify(),
    lastfm: new FakeLastfm(),
    notion: new FakeNotion(),
    mailer: new FakeMailer(),
    todoist: new FakeTodoist(),
    rng: () => 0,
    now: () => clock,
    holder: "test",
    setDate(d: string) {
      clock = new Date(`${d}T07:00:00Z`);
    },
    ...(overrides as object),
  } as never;
  return svc;
}
