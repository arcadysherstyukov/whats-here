export const NEWSLETTER_TYPES = [
  "Sonic Journeys",
  "Deep Cuts",
  "Track Story",
  "Listening Archaeology",
  "Master Gluck Mixtapes",
] as const;
export type NewsletterType = (typeof NEWSLETTER_TYPES)[number];
export type IssueType = NewsletterType | "Claudio Says";

/** Rotation by remainder of issue_number % 5 (spec section 2). */
const BY_REMAINDER: Record<number, NewsletterType> = {
  1: "Sonic Journeys",
  2: "Deep Cuts",
  3: "Track Story",
  4: "Listening Archaeology",
  0: "Master Gluck Mixtapes",
};

export function typeForIssue(issueNumber: number): NewsletterType {
  if (!Number.isInteger(issueNumber) || issueNumber < 1) throw new Error(`Invalid issue number ${issueNumber}`);
  return BY_REMAINDER[issueNumber % 5]!;
}

/** `--type N` takes the remainder (0-4) as in the original, or 1-5 / a name. */
export function parseTypeOption(v: string): NewsletterType {
  const byName = NEWSLETTER_TYPES.find((t) => t.toLowerCase() === v.trim().toLowerCase());
  if (byName) return byName;
  const n = Number(v);
  if (Number.isInteger(n) && n >= 0 && n <= 5) return BY_REMAINDER[n % 5]!;
  throw new Error(`Unknown type "${v}". Use 0-4 (remainder) or one of: ${NEWSLETTER_TYPES.join(", ")}`);
}

export interface TypeStyle {
  color: string;
  emoji: string;
  subtitle: string;
}

export const STYLES: Record<IssueType, TypeStyle> = {
  "Sonic Journeys": { color: "#1DB954", emoji: "🎵", subtitle: "Your Daily Exploration of World Music" },
  "Deep Cuts": { color: "#1DB954", emoji: "🎸", subtitle: "Your Personal Music Magazine" },
  "Track Story": { color: "#1DB954", emoji: "🎶", subtitle: "Your Personal Song Analysis" },
  "Listening Archaeology": { color: "#9b4dca", emoji: "🕜", subtitle: "Your Personal Music Time Capsule" },
  "Master Gluck Mixtapes": { color: "#e67e22", emoji: "💼", subtitle: "From Your Musical Past" },
  "Claudio Says": { color: "#34495e", emoji: "🧠", subtitle: "Your Todoist-Powered Prompt Newsletter" },
};

export function emailSubject(type: NewsletterType, issueNumber: number, title: string, song: string): string {
  switch (type) {
    case "Sonic Journeys":
      return `Sonic Journeys #${issueNumber}: ${title}`;
    case "Deep Cuts":
      return `Deep Cuts #${issueNumber}: ${title}`;
    case "Track Story":
      return `Track Story #${issueNumber}: ${song || title}`;
    case "Listening Archaeology":
      return `Listening Archaeology: ${song || title}`;
    case "Master Gluck Mixtapes":
      return `Master Gluck Mixtapes: ${song || title}`;
  }
}

/** A track picked from listening data, input to the LLM. */
export interface PickedTrack {
  artist: string;
  song: string;
  album?: string;
  playcount?: number;
  rank?: number;
}

/** Normalized result of generation, independent of type. */
export interface GeneratedIssue {
  title: string;
  markdown: string;
  region: string; // tradition for Sonic Journeys; artist for all other types
  featuredArtist: string;
  featuredSong: string;
  similarTracks: string[];
  playcount: number | null;
  dedupeKey: string;
  extra: Record<string, unknown>;
}
