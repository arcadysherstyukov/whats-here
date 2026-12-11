import { describe, expect, it } from "vitest";
import { selectArchaeology, selectMasterGluck, selectTrackStory } from "../src/selection.js";
import type { PickedTrack } from "../src/types.js";
import { trackKey } from "../src/util/normalize.js";

const t = (i: number, playcount: number): PickedTrack => ({ artist: `A${i}`, song: `S${i}`, playcount, rank: i });
const first = () => 0;
const last = () => 0.9999;

describe("Listening Archaeology", () => {
  const allTime = Array.from({ length: 100 }, (_, i) => t(i + 1, 100 - i)); // playcount 100..1

  it("excludes last-month top 30 and picks among the top 10 remaining candidates", () => {
    const month = [t(1, 0), t(2, 0), t(3, 0)];
    expect(selectArchaeology(allTime, month, new Set(), first)!.track.song).toBe("S4");
    expect(selectArchaeology(allTime, month, new Set(), last)!.track.song).toBe("S13"); // 10th candidate
  });

  it("requires playcount > 20", () => {
    const low = allTime.map((x) => ({ ...x, playcount: 20 }));
    const r = selectArchaeology(low, [], new Set(), first)!;
    expect(r.fallback).toBe(true);
  });

  it("falls back to random from the top 20 when no candidate qualifies", () => {
    const month = allTime.slice(0, 30);
    const r = selectArchaeology(allTime.slice(0, 30), month, new Set(), last)!;
    expect(r.fallback).toBe(true);
    expect(r.track.song).toBe("S20");
  });

  it("skips tracks used in earlier issues", () => {
    const used = new Set([trackKey("A1", "S1")]);
    expect(selectArchaeology(allTime, [], used, first)!.track.song).toBe("S2");
  });
});

describe("Master Gluck Mixtapes", () => {
  it("keeps playcount >= 80 and picks among the top 20", () => {
    const all = Array.from({ length: 40 }, (_, i) => t(i + 1, 120 - i * 2)); // 120, 118, ...
    const r = selectMasterGluck(all, new Set(), last)!;
    expect(r.fallback).toBe(false);
    expect(r.track.song).toBe("S20");
    expect(r.track.playcount).toBeGreaterThanOrEqual(80);
  });

  it("includes exactly 80 plays", () => {
    const r = selectMasterGluck([t(1, 80), t(2, 79)], new Set(), last)!;
    expect(r.track.song).toBe("S1");
    expect(r.fallback).toBe(false);
  });

  it("falls back to random from the top 30", () => {
    const all = Array.from({ length: 50 }, (_, i) => t(i + 1, 10));
    const r = selectMasterGluck(all, new Set(), last)!;
    expect(r.fallback).toBe(true);
    expect(r.track.song).toBe("S30");
  });

  it("never repeats a used track while others qualify", () => {
    const all = [t(1, 100), t(2, 90)];
    expect(selectMasterGluck(all, new Set([trackKey("A1", "S1")]), first)!.track.song).toBe("S2");
  });
});

describe("Track Story", () => {
  it("picks among the first 30 recent tracks, skipping duplicates and used ones", () => {
    const recent = [t(1, 0), t(1, 0), t(2, 0), ...Array.from({ length: 40 }, (_, i) => t(i + 3, 0))];
    expect(selectTrackStory(recent, new Set([trackKey("A1", "S1")]), first)!.song).toBe("S2");
    expect(selectTrackStory(recent, new Set(), last)!.song).toBe("S29"); // 29 unique within the first 30
  });

  it("uses a used track only when nothing else is left", () => {
    expect(selectTrackStory([t(1, 0)], new Set([trackKey("A1", "S1")]), first)!.song).toBe("S1");
  });
});
