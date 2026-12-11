import { describe, expect, it } from "vitest";
import { cleanSpotifyId } from "../src/config.js";
import { Store } from "../src/db.js";
import { emailSubject, parseTypeOption, typeForIssue } from "../src/types.js";

describe("rotation", () => {
  it("maps issue_number % 5 to the five types", () => {
    expect([1, 2, 3, 4, 5, 6].map(typeForIssue)).toEqual([
      "Sonic Journeys",
      "Deep Cuts",
      "Track Story",
      "Listening Archaeology",
      "Master Gluck Mixtapes",
      "Sonic Journeys",
    ]);
  });

  it("rejects invalid issue numbers", () => {
    expect(() => typeForIssue(0)).toThrow();
  });

  it("parses --type as remainder, 5, or name", () => {
    expect(parseTypeOption("0")).toBe("Master Gluck Mixtapes");
    expect(parseTypeOption("5")).toBe("Master Gluck Mixtapes");
    expect(parseTypeOption("2")).toBe("Deep Cuts");
    expect(parseTypeOption("track story")).toBe("Track Story");
    expect(() => parseTypeOption("9")).toThrow();
  });

  it("allocates issue numbers from a monotonic counter, not a row count", () => {
    const s = new Store(":memory:");
    const a = s.createIssue("2026-01-01", typeForIssue, false);
    const b = s.createIssue("2026-01-02", typeForIssue, false);
    s.db.prepare("DELETE FROM issues WHERE id = ?").run(a.id); // deleting a row must not shift the cycle
    const c = s.createIssue("2026-01-03", typeForIssue, false);
    expect([a.issue_number, b.issue_number, c.issue_number]).toEqual([1, 2, 3]);
    expect(c.type).toBe("Track Story");
  });

  it("formats subjects per type", () => {
    expect(emailSubject("Sonic Journeys", 6, "Gnawa", "x")).toBe("Sonic Journeys #6: Gnawa");
    expect(emailSubject("Track Story", 3, "T", "Karma Police")).toBe("Track Story #3: Karma Police");
    expect(emailSubject("Master Gluck Mixtapes", 5, "T", "Digital Love")).toBe("Master Gluck Mixtapes: Digital Love");
  });
});

describe("config", () => {
  it("strips share-link suffixes from the playlist id", () => {
    expect(cleanSpotifyId("37i9dQZF1DXcBWIGoYBM5M?si=abc123")).toBe("37i9dQZF1DXcBWIGoYBM5M");
    expect(cleanSpotifyId("https://open.spotify.com/playlist/37i9dQZF1DXcBWIGoYBM5M?si=x")).toBe("37i9dQZF1DXcBWIGoYBM5M");
    expect(cleanSpotifyId("spotify:playlist:37i9dQZF1DXcBWIGoYBM5M")).toBe("37i9dQZF1DXcBWIGoYBM5M");
    expect(cleanSpotifyId("")).toBeUndefined();
  });
});
