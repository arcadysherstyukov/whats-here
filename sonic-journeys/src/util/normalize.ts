/** Lowercase, strip diacritics and punctuation, collapse whitespace. */
export function norm(s: string): string {
  return s
    .normalize("NFKD")
    .replace(/\p{M}+/gu, "")
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/[’'`"]/g, "")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim()
    .replace(/\s+/g, " ");
}

/** Normalize an artist name: drop a leading "the". */
export function normArtist(s: string): string {
  return norm(s).replace(/^the /, "");
}

/** Normalize a track title: drop "(...)", "[...]" and " - Remastered 2011"-style suffixes, and "feat." parts. */
export function normTitle(s: string): string {
  const stripped = s
    .replace(/\s*[([][^)\]]*[)\]]/g, " ")
    .replace(/\s+[-–—]\s+.*$/, " ")
    .replace(/\s+(feat|ft|featuring)\.?\s+.*$/i, " ");
  return norm(stripped) || norm(s);
}

function bigrams(s: string): Map<string, number> {
  const m = new Map<string, number>();
  const t = s.replace(/\s/g, "");
  for (let i = 0; i < t.length - 1; i++) {
    const g = t.slice(i, i + 2);
    m.set(g, (m.get(g) ?? 0) + 1);
  }
  return m;
}

/** Sørensen–Dice coefficient on character bigrams, 0..1. */
export function similarity(a: string, b: string): number {
  if (a === b) return 1;
  if (a.length < 2 || b.length < 2) return 0;
  const A = bigrams(a);
  const B = bigrams(b);
  let inter = 0;
  for (const [g, n] of A) inter += Math.min(n, B.get(g) ?? 0);
  const total = [...A.values()].reduce((x, y) => x + y, 0) + [...B.values()].reduce((x, y) => x + y, 0);
  return (2 * inter) / total;
}

export function artistMatches(wanted: string, candidate: string): boolean {
  const a = normArtist(wanted);
  const b = normArtist(candidate);
  if (!a || !b) return false;
  return a === b || similarity(a, b) >= 0.88;
}

export function titleMatches(wanted: string, candidate: string): boolean {
  const a = normTitle(wanted);
  const b = normTitle(candidate);
  if (!a || !b) return false;
  return a === b || similarity(a, b) >= 0.9;
}

/** Stable key for "artist + track" dedupe. */
export function trackKey(artist: string, song: string): string {
  return `track:${normArtist(artist)}|${normTitle(song)}`;
}
