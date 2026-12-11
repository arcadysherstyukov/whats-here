import type { PickedTrack } from "./types.js";
import { trackKey } from "./util/normalize.js";

export type Rng = () => number;

export function pickRandom<T>(items: T[], rng: Rng): T | undefined {
  if (items.length === 0) return undefined;
  return items[Math.min(items.length - 1, Math.floor(rng() * items.length))];
}

const notUsed = (used: Set<string>) => (t: PickedTrack) => !used.has(trackKey(t.artist, t.song));

/**
 * Listening Archaeology: from all-time top 100, drop tracks in the last-month top 30,
 * keep playcount > 20, pick randomly from the top 10 candidates.
 * Fallback: random from the all-time top 20. Tracks already used in earlier issues are excluded
 * at every stage while any unused track remains.
 */
export function selectArchaeology(allTime: PickedTrack[], lastMonth: PickedTrack[], used: Set<string>, rng: Rng): { track: PickedTrack; fallback: boolean } | undefined {
  const recent = new Set(lastMonth.slice(0, 30).map((t) => trackKey(t.artist, t.song)));
  const top100 = allTime.slice(0, 100);
  const candidates = top100
    .filter((t) => !recent.has(trackKey(t.artist, t.song)))
    .filter((t) => (t.playcount ?? 0) > 20)
    .filter(notUsed(used))
    .slice(0, 10);
  const pick = pickRandom(candidates, rng);
  if (pick) return { track: pick, fallback: false };
  const top20 = allTime.slice(0, 20);
  const fb = pickRandom(top20.filter(notUsed(used)), rng) ?? pickRandom(top20, rng);
  return fb ? { track: fb, fallback: true } : undefined;
}

/**
 * Master Gluck Mixtapes: tracks with playcount >= 80, random from the top 20 candidates.
 * Fallback: random from the top 30. Used tracks are excluded while any unused track remains.
 */
export function selectMasterGluck(allTime: PickedTrack[], used: Set<string>, rng: Rng): { track: PickedTrack; fallback: boolean } | undefined {
  const candidates = allTime.filter((t) => (t.playcount ?? 0) >= 80).filter(notUsed(used)).slice(0, 20);
  const pick = pickRandom(candidates, rng);
  if (pick) return { track: pick, fallback: false };
  const top30 = allTime.slice(0, 30);
  const fb = pickRandom(top30.filter(notUsed(used)), rng) ?? pickRandom(top30, rng);
  return fb ? { track: fb, fallback: true } : undefined;
}

/** Track Story: random among the first 30 recently played, unused first, de-duplicated. */
export function selectTrackStory(recent: PickedTrack[], used: Set<string>, rng: Rng): PickedTrack | undefined {
  const seen = new Set<string>();
  const first30 = recent.slice(0, 30).filter((t) => {
    const k = trackKey(t.artist, t.song);
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
  return pickRandom(first30.filter(notUsed(used)), rng) ?? pickRandom(first30, rng);
}
