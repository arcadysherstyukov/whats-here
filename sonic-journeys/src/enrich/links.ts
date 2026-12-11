import type { Store } from "../db.js";
import type { SpotifyApi, SpotifyTrackItem } from "../sources/spotify.js";
import { artistMatches, normArtist, titleMatches, trackKey } from "../util/normalize.js";

export interface ResolvedTrack {
  url: string;
  uri: string;
}

export interface LinkResolver {
  resolveTrack(artist: string, song: string): Promise<ResolvedTrack | null>;
  resolveArtist(name: string): Promise<string | null>;
}

const NEGATIVE_TTL_DAYS = 30;

/** Ways the requested artist may be written: whole string, and the first of "A, B" / "A feat. B" / "A & B". */
function artistVariants(artist: string): string[] {
  const out = [artist];
  const first = artist.split(/\s*(?:,|;|\bfeat\.|\bfeat\b|\bft\.|\bfeaturing\b|&)\s*/i)[0]?.trim();
  if (first && first !== artist) out.push(first);
  return out;
}

/** Accept a search result only if the title and at least one credited artist match. */
export function matchTrack(artist: string, song: string, items: SpotifyTrackItem[]): SpotifyTrackItem | undefined {
  const wanted = artistVariants(artist);
  return items.find(
    (it) => titleMatches(song, it.name) && it.artists.some((a) => wanted.some((w) => artistMatches(w, a.name))),
  );
}

function q(s: string): string {
  return s.replace(/"/g, "").trim();
}

export class SpotifyLinkResolver implements LinkResolver {
  constructor(
    private readonly spotify: SpotifyApi,
    private readonly store: Store,
  ) {}

  async resolveTrack(artist: string, song: string): Promise<ResolvedTrack | null> {
    const key = trackKey(artist, song);
    const cached = this.store.getLink(key, NEGATIVE_TTL_DAYS);
    if (cached) return cached.url && cached.uri ? { url: cached.url, uri: cached.uri } : null;

    const queries = [`track:"${q(song)}" artist:"${q(artist)}"`, `${q(artist)} ${q(song)}`];
    for (const query of queries) {
      const items = await this.spotify.searchTracks(query, 10);
      const hit = matchTrack(artist, song, items);
      if (hit) {
        const r = { url: hit.external_urls.spotify, uri: hit.uri };
        this.store.setLink(key, r.url, r.uri, `${hit.artists.map((a) => a.name).join(", ")} - ${hit.name}`);
        return r;
      }
    }
    this.store.setLink(key, null, null, null);
    return null;
  }

  async resolveArtist(name: string): Promise<string | null> {
    const key = `artist:${normArtist(name)}`;
    const cached = this.store.getLink(key, NEGATIVE_TTL_DAYS);
    if (cached) return cached.url;
    const items = await this.spotify.searchArtists(`artist:"${q(name)}"`, 5);
    const hit = items.find((a) => normArtist(a.name) === normArtist(name));
    this.store.setLink(key, hit?.external_urls.spotify ?? null, hit?.uri ?? null, hit?.name ?? null);
    return hit?.external_urls.spotify ?? null;
  }
}

const TRACK_RE = /\{\{track\|([^|{}]+)\|([^{}]+?)\}\}/g;
const ARTIST_RE = /\{\{artist\|([^{}]+?)\}\}/g;

function mdText(s: string): string {
  return s.replace(/([[\]\\])/g, "\\$1");
}

export interface EnrichResult {
  markdown: string;
  linked: number;
  unlinked: number;
  warnings: string[];
}

/**
 * Replace {{track|Artist|Song}} and {{artist|Name}} markers with Spotify links,
 * or with plain text when there is no confident match or Spotify is unavailable.
 */
export async function enrichMarkdown(markdown: string, resolver: LinkResolver | undefined, opts: { linkArtists: boolean }): Promise<EnrichResult> {
  const warnings: string[] = [];
  let linked = 0;
  let unlinked = 0;
  let spotifyDown = !resolver;

  const trackUrls = new Map<string, string | null>();
  for (const m of markdown.matchAll(TRACK_RE)) {
    const artist = m[1]!.trim();
    const song = m[2]!.trim();
    const k = trackKey(artist, song);
    if (trackUrls.has(k)) continue;
    if (spotifyDown) {
      trackUrls.set(k, null);
      continue;
    }
    try {
      trackUrls.set(k, (await resolver!.resolveTrack(artist, song))?.url ?? null);
    } catch (e) {
      spotifyDown = true;
      trackUrls.set(k, null);
      warnings.push(`Spotify search failed, remaining songs left unlinked: ${(e as Error).message}`);
    }
  }

  const artistUrls = new Map<string, string | null>();
  if (opts.linkArtists) {
    for (const m of markdown.matchAll(ARTIST_RE)) {
      const name = m[1]!.trim();
      const k = normArtist(name);
      if (artistUrls.has(k) || spotifyDown) continue;
      try {
        artistUrls.set(k, await resolver!.resolveArtist(name));
      } catch (e) {
        spotifyDown = true;
        warnings.push(`Spotify artist search failed: ${(e as Error).message}`);
      }
    }
  }

  let out = markdown.replace(TRACK_RE, (_all, a: string, s: string) => {
    const url = trackUrls.get(trackKey(a.trim(), s.trim()));
    if (url) {
      linked++;
      return `[${mdText(s.trim())}](${url})`;
    }
    unlinked++;
    return s.trim();
  });
  out = out.replace(ARTIST_RE, (_all, n: string) => {
    const url = artistUrls.get(normArtist(n.trim()));
    return url ? `[${mdText(n.trim())}](${url})` : n.trim();
  });
  // Any malformed leftover marker: keep its last field as text.
  out = out.replace(/\{\{(?:track|artist)\|([^{}]*)\}\}/g, (_all, inner: string) => inner.split("|").pop()!.trim());
  return { markdown: out, linked, unlinked, warnings };
}

/** "Artist - Song" -> parts (split on the first spaced dash). */
export function splitArtistSong(s: string): { artist: string; song: string } | undefined {
  const m = s.match(/^(.+?)\s+[-–—]\s+(.+)$/);
  return m ? { artist: m[1]!.trim(), song: m[2]!.trim() } : undefined;
}

/** Markdown section listing the similar tracks, linked where resolvable. */
export async function similarTracksSection(tracks: string[], resolver: LinkResolver | undefined): Promise<string> {
  if (tracks.length === 0) return "";
  const lines: string[] = [];
  for (const t of tracks) {
    const p = splitArtistSong(t);
    if (!p) {
      lines.push(`- ${t}`);
      continue;
    }
    let url: string | null = null;
    try {
      url = resolver ? ((await resolver.resolveTrack(p.artist, p.song))?.url ?? null) : null;
    } catch {
      url = null;
    }
    lines.push(`- ${p.artist} – ${url ? `[${mdText(p.song)}](${url})` : p.song}`);
  }
  return `\n\n## Similar tracks\n\n${lines.join("\n")}\n`;
}
