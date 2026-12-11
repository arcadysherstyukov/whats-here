import { HttpError, requestJson } from "../util/http.js";
import type { PickedTrack } from "../types.js";

export interface SpotifyTrackItem {
  name: string;
  uri: string;
  external_urls: { spotify: string };
  artists: { name: string }[];
  album?: { name: string };
}

export interface SpotifyArtistItem {
  name: string;
  uri: string;
  external_urls: { spotify: string };
}

export interface SpotifyApi {
  topArtists(limit: number): Promise<{ name: string; genres: string[] }[]>;
  recentlyPlayed(limit: number): Promise<PickedTrack[]>;
  searchTracks(query: string, limit: number): Promise<SpotifyTrackItem[]>;
  searchArtists(query: string, limit: number): Promise<SpotifyArtistItem[]>;
  createPrivatePlaylist(name: string, description: string): Promise<string>;
  playlistExists(id: string): Promise<boolean>;
  playlistContains(id: string, uri: string): Promise<boolean>;
  addToPlaylist(id: string, uri: string): Promise<void>;
}

export interface SpotifyCreds {
  clientId: string;
  clientSecret: string;
  refreshToken: string;
}

const API = "https://api.spotify.com/v1";

export class SpotifyClient implements SpotifyApi {
  private token: { value: string; expiresAt: number } | undefined;

  constructor(
    private readonly creds: SpotifyCreds,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  private async accessToken(): Promise<string> {
    if (this.token && this.token.expiresAt > Date.now() + 60_000) return this.token.value;
    const basic = Buffer.from(`${this.creds.clientId}:${this.creds.clientSecret}`).toString("base64");
    const res = await requestJson<{ access_token: string; expires_in: number }>(
      "https://accounts.spotify.com/api/token",
      {
        method: "POST",
        headers: { Authorization: `Basic ${basic}`, "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: this.creds.refreshToken }),
      },
      { service: "Spotify auth", fetchImpl: this.fetchImpl },
    );
    this.token = { value: res.access_token, expiresAt: Date.now() + res.expires_in * 1000 };
    return res.access_token;
  }

  private async call<T>(path: string, init: RequestInit = {}): Promise<T> {
    const token = await this.accessToken();
    return requestJson<T>(
      path.startsWith("http") ? path : `${API}${path}`,
      { ...init, headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", ...(init.headers ?? {}) } },
      { service: "Spotify", fetchImpl: this.fetchImpl },
    );
  }

  /** Try endpoints in order, moving on only when one does not exist (404/405/410). */
  private async callFirst<T>(paths: string[], init: RequestInit = {}): Promise<T> {
    let last: unknown;
    for (const p of paths) {
      try {
        return await this.call<T>(p, init);
      } catch (e) {
        last = e;
        if (!(e instanceof HttpError && [404, 405, 410].includes(e.status))) throw e;
      }
    }
    throw last;
  }

  async topArtists(limit: number) {
    const r = await this.call<{ items: { name: string; genres?: string[] }[] }>(`/me/top/artists?time_range=long_term&limit=${limit}`);
    return r.items.map((a) => ({ name: a.name, genres: a.genres ?? [] }));
  }

  async recentlyPlayed(limit: number): Promise<PickedTrack[]> {
    const r = await this.call<{ items: { track: SpotifyTrackItem }[] }>(`/me/player/recently-played?limit=${limit}`);
    return r.items.map((i, idx) => ({
      artist: i.track.artists.map((a) => a.name).join(", "),
      song: i.track.name,
      album: i.track.album?.name,
      rank: idx + 1,
    }));
  }

  async searchTracks(query: string, limit: number) {
    const q = new URLSearchParams({ q: query, type: "track", limit: String(limit) });
    const r = await this.call<{ tracks: { items: (SpotifyTrackItem | null)[] } }>(`/search?${q}`);
    return r.tracks.items.filter((x): x is SpotifyTrackItem => !!x);
  }

  async searchArtists(query: string, limit: number) {
    const q = new URLSearchParams({ q: query, type: "artist", limit: String(limit) });
    const r = await this.call<{ artists: { items: (SpotifyArtistItem | null)[] } }>(`/search?${q}`);
    return r.artists.items.filter((x): x is SpotifyArtistItem => !!x);
  }

  async createPrivatePlaylist(name: string, description: string): Promise<string> {
    const body = JSON.stringify({ name, description, public: false });
    try {
      const r = await this.call<{ id: string }>("/me/playlists", { method: "POST", body });
      return r.id;
    } catch (e) {
      if (!(e instanceof HttpError && [404, 405].includes(e.status))) throw e;
      const me = await this.call<{ id: string }>("/me");
      const r = await this.call<{ id: string }>(`/users/${encodeURIComponent(me.id)}/playlists`, { method: "POST", body });
      return r.id;
    }
  }

  async playlistExists(id: string): Promise<boolean> {
    try {
      await this.call(`/playlists/${id}?fields=id`);
      return true;
    } catch (e) {
      if (e instanceof HttpError && e.status === 404) return false;
      throw e;
    }
  }

  async playlistContains(id: string, uri: string): Promise<boolean> {
    type Page = { items: { track?: { uri?: string } | null; item?: { uri?: string } | null }[]; next: string | null };
    let page = await this.callFirst<Page>([`/playlists/${id}/items?limit=100`, `/playlists/${id}/tracks?limit=100`]);
    for (;;) {
      if (page.items.some((i) => (i.item?.uri ?? i.track?.uri) === uri)) return true;
      if (!page.next) return false;
      page = await this.call<Page>(page.next);
    }
  }

  async addToPlaylist(id: string, uri: string): Promise<void> {
    await this.callFirst([`/playlists/${id}/items`, `/playlists/${id}/tracks`], {
      method: "POST",
      body: JSON.stringify({ uris: [uri] }),
    });
  }
}
