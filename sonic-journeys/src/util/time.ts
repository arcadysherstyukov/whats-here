/** Calendar date (YYYY-MM-DD) of `d` in time zone `tz`. */
export function localDate(d: Date, tz: string): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" }).format(d);
}

/** Local hour/minute of `d` in tz. */
export function localTime(d: Date, tz: string): { hour: number; minute: number } {
  const p = new Intl.DateTimeFormat("en-US", { timeZone: tz, hourCycle: "h23", hour: "numeric", minute: "numeric" }).formatToParts(d);
  return { hour: Number(p.find((x) => x.type === "hour")?.value), minute: Number(p.find((x) => x.type === "minute")?.value) };
}

/** "0 7 * * *" -> {hour:7, minute:0}; undefined for anything fancier. */
export function parseDailyCron(expr: string): { hour: number; minute: number } | undefined {
  const m = expr.trim().match(/^(\d{1,2})\s+(\d{1,2})\s+\*\s+\*\s+\*$/);
  return m ? { minute: Number(m[1]), hour: Number(m[2]) } : undefined;
}
