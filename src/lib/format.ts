/** Number formatting matching the design reference's formatters. */

/** Token counts: ≥1M → "8739.7M" (2dp, trailing zeros trimmed); else raw. */
export function fmtTokens(v: number): string {
  if (Math.abs(v) >= 1_000_000) {
    const m = v / 1_000_000;
    return `${trimZeros(m.toFixed(2))}M`;
  }
  return String(Math.round(v));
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
