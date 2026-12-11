import { z } from "zod";
import type { Llm } from "./llm.js";
import type { LastfmApi } from "./sources/lastfm.js";
import type { SpotifyApi } from "./sources/spotify.js";
import type { Store } from "./db.js";
import { selectArchaeology, selectMasterGluck, selectTrackStory, type Rng } from "./selection.js";
import type { GeneratedIssue, NewsletterType, PickedTrack } from "./types.js";
import { norm, normArtist, trackKey } from "./util/normalize.js";
import { errorMessage } from "./util/http.js";
import type { Logger } from "./logger.js";

export interface GenerateDeps {
  llm: Llm;
  spotify?: SpotifyApi;
  lastfm?: LastfmApi;
  store: Store;
  rng: Rng;
  log: Logger;
  lastfmUserMain: string;
  lastfmUserOld: string;
}

const common = {
  title: z.string().describe("Headline only, plain text, no markers"),
  newsletter_content: z.string().describe("The full article in Markdown, using {{track|...}} / {{artist|...}} markers"),
  similar_tracks: z.array(z.string()).describe('Up to 3 entries, each formatted "Artist - Song"'),
};

const schemas = {
  "Sonic Journeys": z.object({
    ...common,
    region: z.string().describe("The tradition and its region, e.g. 'Gnawa, Morocco'"),
    featured_artist: z.string(),
    featured_song: z.string(),
    artist_1_name: z.string(),
    artist_2_name: z.string(),
    artist_3_name: z.string().describe("Empty string if only two artists are featured"),
  }),
  "Deep Cuts": z.object({
    ...common,
    artist: z.string(),
    topic_type: z.enum(["album", "song", "evolution"]),
    featured_item: z.string().describe("Album or song title; for 'evolution' a short description of the period"),
    featured_song: z.string().describe("The one song you most want the reader to play"),
    related_artist_1: z.string(),
    related_artist_2: z.string(),
  }),
  "Track Story": z.object({ ...common, artist: z.string(), song: z.string(), album: z.string() }),
  "Listening Archaeology": z.object(common),
  "Master Gluck Mixtapes": z.object(common),
} as const;

export const SYSTEM_PROMPT = `You write a personal music newsletter for one reader, in the voice of a knowledgeable, warm music journalist.

Rules for every issue:
- Write in Markdown: ## and ### headings, short paragraphs, **bold** and *italic* where useful, bullet lists only when they help.
- Never quote or reproduce song lyrics, not even a single line. Describe themes and imagery in your own words.
- Be accurate. If you are unsure of a date, personnel or chart fact, leave it out rather than guess.
- Every time you name a specific song or track in newsletter_content, write it as {{track|Artist Name|Song Title}} — exactly that syntax, with the performing artist's canonical name and the official song title, no quotation marks inside. The app turns these into Spotify links.
- The first time you name an artist in newsletter_content, write it as {{artist|Artist Name}}. After that, use the plain name.
- Do not put markers in the title. Do not add a "similar tracks" or "listen next" section to newsletter_content: put up to 3 recommendations in similar_tracks as "Artist - Song" instead; the app renders them.
- Length: roughly 800–1,200 words.`;

function list(items: string[], max = 60): string {
  const recent = items.slice(-max);
  return recent.length ? recent.map((t) => `- ${t}`).join("\n") : "- (none yet)";
}

function stripMarkers(s: string): string {
  return s.replace(/\{\{track\|([^|}]*)\|([^}]*)\}\}/g, "$2").replace(/\{\{artist\|([^}]*)\}\}/g, "$1");
}

function similar(arr: string[]): string[] {
  return arr.map((s) => s.trim()).filter(Boolean).slice(0, 3);
}

async function deepCutsArtists(d: GenerateDeps): Promise<{ names: string[]; source: string }> {
  if (d.spotify) {
    try {
      const a = await d.spotify.topArtists(20);
      if (a.length) return { names: a.map((x) => (x.genres.length ? `${x.name} (${x.genres.slice(0, 3).join(", ")})` : x.name)), source: "spotify" };
    } catch (e) {
      d.log.warn({ err: errorMessage(e) }, "Spotify top artists unavailable, falling back to Last.fm");
    }
  }
  if (!d.lastfm) throw new Error("Deep Cuts needs Spotify or Last.fm");
  const a = await d.lastfm.topArtists(d.lastfmUserMain, "overall", 20);
  return { names: a.map((x) => x.name), source: "lastfm" };
}

async function recentTracks(d: GenerateDeps): Promise<{ tracks: PickedTrack[]; source: string }> {
  if (d.spotify) {
    try {
      const t = await d.spotify.recentlyPlayed(50);
      if (t.length) return { tracks: t, source: "spotify" };
    } catch (e) {
      d.log.warn({ err: errorMessage(e) }, "Spotify recently-played unavailable, falling back to Last.fm");
    }
  }
  if (!d.lastfm) throw new Error("Track Story needs Spotify or Last.fm");
  return { tracks: await d.lastfm.recentTracks(d.lastfmUserMain, 50), source: "lastfm" };
}

export async function generateIssue(type: NewsletterType, issueNumber: number, d: GenerateDeps): Promise<GeneratedIssue> {
  const header = `This is issue #${issueNumber} (${type}).`;

  switch (type) {
    case "Sonic Journeys": {
      const used = d.store.usedTopics(["Sonic Journeys"]);
      const prompt = `${header}

Write a deep dive into one world-music tradition: its history and cultural setting, its characteristic instruments and how they sound, 2–3 key artists (with one featured artist and one featured song to start with), and how the tradition has evolved in modern music.

Traditions already covered — you MUST choose a different tradition (not a near-duplicate or sub-style of these):
${list(used.regions, 200)}

Earlier titles, for reference:
${list(used.titles)}`;
      const r = await d.llm.generate({ schema: schemas["Sonic Journeys"], system: SYSTEM_PROMPT, prompt });
      return {
        title: stripMarkers(r.title),
        markdown: r.newsletter_content,
        region: r.region,
        featuredArtist: r.featured_artist,
        featuredSong: r.featured_song,
        similarTracks: similar(r.similar_tracks),
        playcount: null,
        dedupeKey: `region:${norm(r.region)}`,
        extra: { artists: [r.artist_1_name, r.artist_2_name, r.artist_3_name].filter(Boolean) },
      };
    }

    case "Deep Cuts": {
      const { names, source } = await deepCutsArtists(d);
      const used = d.store.usedTopics(["Deep Cuts"]);
      const prompt = `${header}

Write a Rolling Stone-style feature about ONE artist from the reader's favourites below. Choose one angle: a specific album, a specific song, or the artist's evolution over a period. Set topic_type accordingly.

The reader's top artists (long-term, from ${source === "spotify" ? "Spotify" : "Last.fm"}):
${list(names, 20)}

Previously covered (prefer a different artist; if you repeat one, take a clearly new angle):
${list(used.titles)}`;
      const r = await d.llm.generate({ schema: schemas["Deep Cuts"], system: SYSTEM_PROMPT, prompt });
      return {
        title: stripMarkers(r.title),
        markdown: r.newsletter_content,
        region: r.artist,
        featuredArtist: r.artist,
        featuredSong: r.featured_song,
        similarTracks: similar(r.similar_tracks),
        playcount: null,
        dedupeKey: `artist:${normArtist(r.artist)}|${r.topic_type}:${norm(r.featured_item)}`,
        extra: { topic_type: r.topic_type, featured_item: r.featured_item, related_artists: [r.related_artist_1, r.related_artist_2], source },
      };
    }

    case "Track Story": {
      const { tracks, source } = await recentTracks(d);
      const used = d.store.usedTopics(["Track Story"]);
      const pick = selectTrackStory(tracks, new Set(used.keys), d.rng);
      if (!pick) throw new Error("No recently played tracks found");
      const prompt = `${header}

Write an analysis of this track the reader played recently:
Artist: ${pick.artist}
Song: ${pick.song}${pick.album ? `\nAlbum: ${pick.album}` : ""}

Cover: how and when it was created, its musical elements (structure, instrumentation, production, harmony/rhythm), its cultural and historical context, and why it resonates. Recommend 3 similar tracks in similar_tracks.

Previously covered (for reference, avoid repeating their angles):
${list(used.titles, 30)}`;
      const r = await d.llm.generate({ schema: schemas["Track Story"], system: SYSTEM_PROMPT, prompt });
      return {
        title: stripMarkers(r.title),
        markdown: r.newsletter_content,
        region: pick.artist,
        featuredArtist: pick.artist,
        featuredSong: pick.song,
        similarTracks: similar(r.similar_tracks),
        playcount: null,
        dedupeKey: trackKey(pick.artist, pick.song),
        extra: { album: r.album || pick.album || "", source },
      };
    }

    case "Listening Archaeology": {
      if (!d.lastfm) throw new Error("Listening Archaeology needs Last.fm");
      const [allTime, lastMonth] = await Promise.all([
        d.lastfm.topTracks(d.lastfmUserMain, "overall", 100),
        d.lastfm.topTracks(d.lastfmUserMain, "1month", 30),
      ]);
      const used = d.store.usedTopics(["Listening Archaeology", "Master Gluck Mixtapes"]);
      const sel = selectArchaeology(allTime, lastMonth, new Set(used.keys), d.rng);
      if (!sel) throw new Error(`No Last.fm top tracks for ${d.lastfmUserMain}`);
      const t = sel.track;
      const prompt = `${header}

Write a personal "time capsule" piece about a song the reader loved and has drifted away from:
Artist: ${t.artist}
Song: ${t.song}
All-time plays: ${t.playcount ?? "unknown"} (all-time rank #${t.rank ?? "?"}); not in the reader's top 30 of the last month.

Explore the song itself, the moment it came from, and why someone might have played it this much — then invite the reader to rediscover it. Address the reader as "you".
The title must be exactly: Listening Archaeology: ${t.song}`;
      const r = await d.llm.generate({ schema: schemas["Listening Archaeology"], system: SYSTEM_PROMPT, prompt });
      return {
        title: `Listening Archaeology: ${t.song}`,
        markdown: r.newsletter_content,
        region: t.artist,
        featuredArtist: t.artist,
        featuredSong: t.song,
        similarTracks: similar(r.similar_tracks),
        playcount: t.playcount ?? null,
        dedupeKey: trackKey(t.artist, t.song),
        extra: { fallback: sel.fallback, rank: t.rank },
      };
    }

    case "Master Gluck Mixtapes": {
      if (!d.lastfm) throw new Error("Master Gluck Mixtapes needs Last.fm");
      const allTime = await d.lastfm.topTracks(d.lastfmUserOld, "overall", 100);
      const used = d.store.usedTopics(["Listening Archaeology", "Master Gluck Mixtapes"]);
      const sel = selectMasterGluck(allTime, new Set(used.keys), d.rng);
      if (!sel) throw new Error(`No Last.fm top tracks for ${d.lastfmUserOld}`);
      const t = sel.track;
      const prompt = `${header}

Write a piece about a song from the reader's old listening account ("${d.lastfmUserOld}"), one they played deeply in an earlier chapter of life:
Artist: ${t.artist}
Song: ${t.song}
Plays on that account: ${t.playcount ?? "unknown"}

Tell the song's story, what made it a repeat-play song, and what it says about that earlier listener. Address the reader as "you".
The title must be exactly: Master Gluck Mixtapes: ${t.song}`;
      const r = await d.llm.generate({ schema: schemas["Master Gluck Mixtapes"], system: SYSTEM_PROMPT, prompt });
      return {
        title: `Master Gluck Mixtapes: ${t.song}`,
        markdown: r.newsletter_content,
        region: t.artist,
        featuredArtist: t.artist,
        featuredSong: t.song,
        similarTracks: similar(r.similar_tracks),
        playcount: t.playcount ?? null,
        dedupeKey: trackKey(t.artist, t.song),
        extra: { fallback: sel.fallback, rank: t.rank },
      };
    }
  }
}

// ---------------- Claudio Says ----------------

export const CLAUDIO_SYSTEM = `You are Claudio, an essayist in the tradition of The New Yorker. Given a topic, write an essay of 400–600 words in Markdown:
- Open with a vivid, scene-setting hook.
- Weave in historical, scientific or cultural context.
- Use evocative, precise language and include a few genuinely surprising facts (only ones you are confident are true).
- End with a thought-provoking conclusion.
Use at most a couple of ## subheadings. Do not quote song lyrics or long passages from copyrighted texts.`;

export const claudioSchema = z.object({
  title: z.string().describe("A short, evocative essay title, plain text"),
  essay_markdown: z.string(),
});
