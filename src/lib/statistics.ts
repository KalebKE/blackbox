/** Linearly interpolated sample quantile; never mutates the supplied observations. */
export function quantile(
  values: readonly number[],
  probability: number,
): number | null {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const position = (sorted.length - 1) * probability;
  const low = Math.floor(position),
    high = Math.ceil(position);
  return sorted[low] + (sorted[high] - sorted[low]) * (position - low);
}

/** 95% Wilson interval for a binary success rate; absent when no outcomes exist. */
export function wilsonInterval(
  success: number,
  n: number,
): [number, number] | null {
  if (!n) return null;
  const z = 1.96,
    p = success / n,
    d = 1 + (z * z) / n;
  const middle = (p + (z * z) / (2 * n)) / d;
  const half = (z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n))) / d;
  return [Math.max(0, middle - half), Math.min(1, middle + half)];
}
