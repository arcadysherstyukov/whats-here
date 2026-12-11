import { describe, expect, it } from "vitest";
import { Store } from "../src/db.js";
import { enrichMarkdown, matchTrack, similarTracksSection, SpotifyLinkResolver } from "../src/enrich/links.js";
import { artistMatches, titleMatches } from "../src/util/normalize.js";
import { FakeSpotify, track } from "./helpers.js";

describe("Spotify matching", () => {
  it("normalizes case, diacritics and punctuation", () => {
    expect(artistMatches("Björk", "bjork")).toBe(true);
    expect(artistMatches("The Beatles", "Beatles")).toBe(true);
    expect(artistMatches("Simon & Garfunkel", "Simon and Garfunkel")).toBe(true);
    expect(artistMatches("Fela Kuti", "Fela Anikulapo Kuti")).toBe(false);
    expect(titleMatches("Paranoid Android", "Paranoid Android - Remastered 2017")).toBe(true);
    expect(titleMatches("Zombie", "Zombie (Live)")).toBe(true);
    expect(titleMatches("Zombie", "Zombie Nation")).toBe(false);
  });

  it("rejects a same-title track by another artist (the original's bug)", () => {
    const items = [track("The Cranberries", "Zombie", 9)];
    expect(matchTrack("Fela Kuti", "Zombie", items)).toBeUndefined();
    expect(matchTrack("Fela Kuti", "Zombie", [...items, track("Fela Kuti", "Zombie", 1)])!.uri).toBe("spotify:track:1");
  });

  it("matches a featured credit on a multi-artist track", () => {
    const it2 = { ...track("Daft Punk", "Get Lucky", 7), artists: [{ name: "Daft Punk" }, { name: "Pharrell Williams" }] };
    expect(matchTrack("Daft Punk feat. Pharrell Williams", "Get Lucky", [it2])).toBeDefined();
  });

  it("links only confident matches and leaves the rest as plain text", async () => {
    const sp = new FakeSpotify();
    const r = new SpotifyLinkResolver(sp, new Store(":memory:"));
    const md = "Play {{track|Fela Kuti|Zombie}} and {{track|Nobody|Unknown Song}}; also {{artist|Fela Kuti}}.";
    const out = await enrichMarkdown(md, r, { linkArtists: true });
    expect(out.markdown).toBe(
      "Play [Zombie](https://open.spotify.com/track/1) and Unknown Song; also [Fela Kuti](https://open.spotify.com/artist/Fela%20Kuti).",
    );
    expect(out.linked).toBe(1);
    expect(out.unlinked).toBe(1);
  });

  it("caches resolutions, including misses", async () => {
    const sp = new FakeSpotify();
    const store = new Store(":memory:");
    const r = new SpotifyLinkResolver(sp, store);
    await r.resolveTrack("Fela Kuti", "Zombie");
    await r.resolveTrack("Nobody", "Unknown");
    const n = sp.searches;
    await r.resolveTrack("fela kuti", "ZOMBIE");
    await r.resolveTrack("Nobody", "Unknown");
    expect(sp.searches).toBe(n);
  });

  it("degrades to plain text when Spotify is down", async () => {
    const sp = new FakeSpotify();
    sp.down = true;
    const out = await enrichMarkdown("{{track|Fela Kuti|Zombie}}", new SpotifyLinkResolver(sp, new Store(":memory:")), { linkArtists: false });
    expect(out.markdown).toBe("Zombie");
    expect(out.warnings).toHaveLength(1);
  });

  it("renders the similar-tracks section", async () => {
    const r = new SpotifyLinkResolver(new FakeSpotify(), new Store(":memory:"));
    const s = await similarTracksSection(["Tony Allen - Asiko", "Not a pair"], r);
    expect(s).toContain("- Tony Allen – [Asiko](https://open.spotify.com/track/2)");
    expect(s).toContain("- Not a pair");
  });
});
