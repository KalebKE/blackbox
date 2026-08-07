import fs from "node:fs";
import path from "node:path";
import { paths } from "./config";

/**
 * Subscription-plan catalog sync — the flat-fee side of pricing.
 *
 * WHY: both major agents here are subscription-billed (measured in the crew
 * ledger: claude $35k and codex $24k of LIST-priced spend against a fixed
 * monthly fee each), so every list dollar on the dashboard is an upper
 * bound, not cash. Turning list into EFFECTIVE dollars needs one number per
 * agent — the monthly fee — and the operator should pick a plan by name, not
 * transcribe prices.
 *
 * Source: https://www.aipricing.guru/subscriptions.json — a community
 * catalog (same trust model as LiteLLM's price DB, which rates already sync
 * from): versioned (`schemaVersion`), daily `lastUpdated`, stable plan ids
 * (`claude-max-20x`, `chatgpt-pro`, …). It is REFERENCE DATA the config
 * selects from; which plan you actually pay for stays your statement in
 * config.yaml (`subscriptions: { claude-code: claude-max-20x, … }`).
 *
 * Same guard rails as pricing-sync: a failed or unchanged fetch is a no-op
 * (stale-but-known beats zeroed), truncated or unknown-schema payloads are
 * refused, and everything downstream reads the local cache synchronously.
 */

const SUBS_URL = "https://www.aipricing.guru/subscriptions.json";

/** Schema this code knows how to read; anything else is refused, not guessed. */
const KNOWN_SCHEMA = 1;

/** A catalog with fewer plans than this is a truncated fetch, not a catalog. */
const MIN_PLANS = 10;

export interface Plan {
  id: string;
  name: string;
  provider: string;
  price: { monthly?: number | null; currency?: string };
}

export interface PlanFile {
  lastUpdated: string;
  schemaVersion: number;
  planCount?: number;
  plans: Plan[];
}

function cachePath(): string {
  return paths.subscriptionCacheFile();
}

function etagPath(): string {
  return cachePath() + ".etag";
}

/** Read the cached catalog synchronously; null when absent or unreadable. */
export function loadPlans(): PlanFile | null {
  try {
    const f = JSON.parse(fs.readFileSync(cachePath(), "utf8")) as PlanFile;
    return valid(f) ? f : null;
  } catch {
    return null;
  }
}

export function planById(id: string): Plan | null {
  return loadPlans()?.plans.find((p) => p.id === id) ?? null;
}

/** Monthly fee prorated over a window (average Gregorian month). */
export function proratedFee(monthlyUsd: number, windowDays: number): number {
  return (monthlyUsd * windowDays) / 30.437;
}

function valid(f: unknown): f is PlanFile {
  return (
    typeof f === "object" &&
    f !== null &&
    (f as PlanFile).schemaVersion === KNOWN_SCHEMA &&
    Array.isArray((f as PlanFile).plans) &&
    (f as PlanFile).plans.length >= MIN_PLANS
  );
}

export async function fetchPlans(
  url = SUBS_URL,
): Promise<{ file: PlanFile | null; fetched: boolean; reason?: string }> {
  const cached = loadPlans();
  let etag: string | null = null;
  try {
    etag = fs.readFileSync(etagPath(), "utf8").trim();
  } catch {
    etag = null;
  }

  let res: Response;
  try {
    res = await fetch(url, { headers: etag && cached ? { "If-None-Match": etag } : {} });
  } catch (e) {
    return { file: cached, fetched: false, reason: `fetch failed: ${String(e)}` };
  }

  if (res.status === 304 && cached) {
    return { file: cached, fetched: true, reason: "unchanged upstream (304)" };
  }
  if (!res.ok) {
    return { file: cached, fetched: false, reason: `upstream returned ${res.status}` };
  }

  let body: PlanFile;
  try {
    body = (await res.json()) as PlanFile;
  } catch (e) {
    return { file: cached, fetched: false, reason: `bad JSON upstream: ${String(e)}` };
  }
  if (!valid(body)) {
    return { file: cached, fetched: false, reason: "upstream payload truncated or unknown schema" };
  }

  try {
    fs.mkdirSync(path.dirname(cachePath()), { recursive: true });
    fs.writeFileSync(cachePath(), JSON.stringify(body));
    const tag = res.headers.get("etag");
    if (tag) fs.writeFileSync(etagPath(), tag);
  } catch {
    // best-effort cache; the fetch result still stands
  }
  return { file: body, fetched: true };
}
