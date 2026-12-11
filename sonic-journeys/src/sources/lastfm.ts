import { requestJson } from "../util/http.js";
import type { PickedTrack } from "../types.js";

export type LastfmPeriod = "overall" | "7day" | "1month" | "3month" | "6month" | "12month";

export interface LastfmApi {
  topTracks(user: string, period: LastfmPeriod, limit: number): Promise<PickedTrack[]>;
  topArtists(user: string, period: LastfmPeriod, limit: number): Promise<{ name: string; playcount: number }[]>;
  recentTracks(user: string, limit: number): Promise<PickedTrack[]>;
}

const BASE = "https://ws.audioscrobbler.com/2.0/";

export class LastfmClient implements LastfmApi {
  constructor(
    private readonly apiKey: string,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  private async call<T>(params: Record<string, string>): Promise<T> {
    const q = new URLSearchParams({ ...params, api_key: this.apiKey, format: "json" });
    const r = await requestJson<T & { error?: number; message?: string }>(`${BASE}?${q}`, {}, { service: "Last.fm", fetchImpl: this.fetchImpl });
    if (r && typeof r === "object" && "error" in r && r.error) throw new Error(`Last.fm error ${r.error}: ${r.message}`);
    return r;
  }

  async topTracks(user: string, period: LastfmPeriod, limit: number): Promise<PickedTrack[]> {
    type R = { toptracks: { track: { name: string; playcount: string; artist: { name: string }; "@attr"?: { rank: string } }[] } };
    const r = await this.call<R>({ method: "user.gettoptracks", user, period, limit: String(limit) });
    return (r.toptracks?.track ?? []).map((t, i) => ({
      artist: t.artist.name,
      song: t.name,
      playcount: Number(t.playcount),
      rank: Number(t["@attr"]?.rank ?? i + 1),
    }));
  }

  async topArtists(user: string, period: LastfmPeriod, limit: number) {
    type R = { topartists: { artist: { name: string; playcount: string }[] } };
    const r = await this.call<R>({ method: "user.gettopartists", user, period, limit: String(limit) });
    return (r.topartists?.artist ?? []).map((a) => ({ name: a.name, playcount: Number(a.playcount) }));
  }

  async recentTracks(user: string, limit: number): Promise<PickedTrack[]> {
    type R = { recenttracks: { track: { name: string; artist: { "#text": string }; album?: { "#text": string } }[] } };
    const r = await this.call<R>({ method: "user.getrecenttracks", user, limit: String(limit) });
    return (r.recenttracks?.track ?? []).map((t, i) => ({
      artist: t.artist["#text"],
      song: t.name,
      album: t.album?.["#text"] || undefined,
      rank: i + 1,
    }));
  }
}
