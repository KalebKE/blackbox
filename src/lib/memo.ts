import fs from "node:fs";

/**
 * Store-version memoization. usage_events are immutable and everything else
 * changes only when a scan/retag/tag writes, so any committed write moves the
 * db or -wal file stats. Results cached under the current stat stamp are
 * exact, never stale: a new version drops the whole cache.
 *
 * The -shm file is excluded on purpose — reads can touch it, and a spurious
 * invalidation would cost a recompute where a missed one would serve stale
 * numbers. Writes always land in -wal (or the db on checkpoint).
 */
function storeVersion(storePath: string): string | null {
  const stamp = (p: string): string => {
    try {
      const s = fs.statSync(p, { bigint: true });
      return `${s.mtimeNs}:${s.size}`;
    } catch {
      return "absent";
    }
  };
  const main = stamp(storePath);
  if (main === "absent") return null;
  // The computed results also depend on TODAY: every window is `now − N days`,
  // so a result cached yesterday would keep serving yesterday's cutoff until
  // an unrelated write happened to move the store.
  return [main, stamp(storePath + "-wal"), new Date().toDateString()].join("|");
}

/**
 * Wrap a compute function so results are cached per (args, store version).
 * The wrapper takes the store path first; a missing store means the version
 * is unknowable, so it computes every time rather than caching blind.
 */
export function memoByStoreVersion<A extends unknown[], R>(
  name: string,
  compute: (...args: A) => R,
): (storePath: string, ...args: A) => R {
  let version: string | null = null;
  const cache = new Map<string, R>();
  return (storePath: string, ...args: A): R => {
    const v = storeVersion(storePath);
    if (v === null) return compute(...args);
    const versionKey = `${storePath}|${v}`;
    if (versionKey !== version) {
      version = versionKey;
      cache.clear();
    }
    const key = `${name}|${JSON.stringify(args)}`;
    if (cache.has(key)) return cache.get(key) as R;
    const out = compute(...args);
    cache.set(key, out);
    return out;
  };
}
