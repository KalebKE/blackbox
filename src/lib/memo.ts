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
 * Wrap a compute function so results are cached per (args, store version), with a TTL.
 *
 * The store version alone is not a usable cache key here: blackbox ingests continuously
 * (OTLP traces land on the server's own /v1/traces while it renders), so the db/-wal stat
 * stamp moves between almost every render and the cache was thrown away before it was ever
 * read. Measured on the live store: two identical `/?window=all` requests cost 116s then
 * 88s — the delta was OS page cache, not a memo hit.
 *
 * So the version is consulted only once the TTL has lapsed. Inside the window a cached
 * result is served even if the store has moved: these are trend aggregates over months,
 * where a minute of lag is invisible and a 40s recompute is not. After the TTL, an
 * unchanged version refreshes the entry in place rather than recomputing, so a quiet store
 * still costs nothing.
 *
 * The version also carries the current date, so a result cached before midnight cannot
 * outlive the `now - N days` cutoff it was computed against.
 *
 * A missing store means the version is unknowable, so it computes every time rather than
 * caching blind.
 */
const DEFAULT_TTL_MS = 60_000;

export function memoByStoreVersion<A extends unknown[], R>(
  name: string,
  compute: (...args: A) => R,
  opts: { ttlMs?: number; now?: () => number } = {},
): (storePath: string, ...args: A) => R {
  const ttlMs = opts.ttlMs ?? DEFAULT_TTL_MS;
  const now = opts.now ?? Date.now;
  let version: string | null = null;
  const cache = new Map<string, { value: R; checkedAt: number }>();

  return (storePath: string, ...args: A): R => {
    const key = `${name}|${JSON.stringify(args)}`;
    const at = now();
    const entry = cache.get(key);
    if (entry !== undefined && at - entry.checkedAt < ttlMs) return entry.value;

    const v = storeVersion(storePath);
    if (v === null) {
      cache.delete(key);
      return compute(...args);
    }

    const versionKey = `${storePath}|${v}`;
    if (versionKey !== version) {
      version = versionKey;
      cache.clear();
    } else if (entry !== undefined) {
      // TTL lapsed but nothing actually changed — keep the result, restart the clock.
      entry.checkedAt = at;
      return entry.value;
    }

    const out = compute(...args);
    cache.set(key, { value: out, checkedAt: at });
    return out;
  };
}
