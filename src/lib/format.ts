/** Number formatting matching the design reference's formatters. */

/**
 * Token counts: ≥1M → "8739.7M", ≥1k → "812k", else raw. The k step exists so
 * adjacent rows straddling a threshold stay comparable — bare "999999" beside
 * "1M" reads as two different kinds of number.
 */
export function fmtTokens(v: number): string {
  const a = Math.abs(v);
  if (a >= 1_000_000) return `${trimZeros((v / 1_000_000).toFixed(2))}M`;
  if (a >= 1_000) return `${trimZeros((v / 1_000).toFixed(1))}k`;
  return String(Math.round(v));
}

/** Plain integer with thousands separators: "1,294,556". */
export function fmtCount(v: number): string {
  return Math.round(v).toLocaleString("en-US");
}

/**
 * Story points: one decimal below 10, whole numbers above. Attributed SP is
 * genuinely fractional, and `Math.round` printed "0 SP" beside a finite $/SP —
 * a ratio the reader could not reproduce from the numbers shown.
 */
export function fmtSp(v: number): string {
  if (v === 0) return "0";
  return Math.abs(v) < 10 ? trimZeros(v.toFixed(1)) : String(Math.round(v));
}

/** Money: "$7078.41" (2dp, no thousands separators — per the reference). */
export function fmtMoney(v: number): string {
  return `$${v.toFixed(2)}`;
}

/** Percent from a 0..1 ratio: "99%". */
export function fmtPct(ratio: number): string {
  return `${Math.round(ratio * 100)}%`;
}

export function trimZeros(s: string): string {
  return s.includes(".") ? s.replace(/\.?0+$/, "") : s;
}

/** Short "M/D" date label from "YYYY-MM-DD". */
export function fmtDay(date: string): string {
  const [, m, d] = date.split("-");
  return `${parseInt(m, 10)}/${parseInt(d, 10)}`;
}
