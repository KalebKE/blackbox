import { localAgents } from "../../lib/config";
import {
  applyRates,
  diffRates,
  fetchOpenRouterDb,
  fetchPriceDb,
  firstSeenDates,
  newModelDrift,
  type RateDrift,
  type SyncReport,
  type Unpriced,
} from "../../lib/pricing-sync";
import { ratesFor } from "../../lib/rates";
import { withStore } from "../../lib/store";
import { fetchPlans } from "../../lib/subscription-sync";
import { hasFlag, printJson } from "../args";

/**
 * Pricing commands.
 *
 *   blackbox rates                          local-model SHADOW rate audit
 *   blackbox rates --check [--json]         live hosted drift + unpriced report
 *   blackbox rates --apply                  write drifted rates as dated rows
 *   blackbox rates --apply-new              write only first rates for models
 *                                           with none (from their first use);
 *                                           the daily agent runs this
 *   blackbox rates --apply --backfill-initial
 *                                           one-time: backdate each correction
 *                                           to the model's first appearance
 *
 * `--check` exits 1 when anything drifted or is unpriced, so a scheduled run
 * (see scripts/install-rates-agent.sh) surfaces a non-zero status.
 *
 * The bare form stays read-only and unchanged: editing pricing.yaml is still a
 * human decision. `--apply` writes to model_rates, not to the yaml — the yaml
 * remains the family-level seed/floor.
 */

const DB_URL =
  "https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json";

interface DbEntry {
  input_cost_per_token?: number;
  output_cost_per_token?: number;
  litellm_provider?: string;
}

/** Models the local fleet actually runs (distinct store models, local agents). */
function localFleet(): string[] {
  const agents = localAgents()
    .map((a) => `'${a}'`)
    .join(", ");
  try {
    return withStore((db) =>
      (
        db
          .prepare(
            `SELECT DISTINCT model FROM usage_events WHERE agent IN (${agents}) ORDER BY model`,
          )
          .all() as { model: string }[]
      ).map((r) => r.model),
    );
  } catch {
    return [];
  }
}

/** DB-search needle: last path segment, lowercased ("qwen/Qwen3.5-9B" → "qwen3.5-9b"). */
function needleOf(model: string): string {
  const parts = model.toLowerCase().split("/");
  return parts[parts.length - 1];
}

const today = (): string => new Date().toISOString().slice(0, 10);

// -------------------------------------------------------------------
// --check / --apply
// -------------------------------------------------------------------

function fmtRate(r: { input_per_m: number; output_per_m: number }): string {
  return `$${r.input_per_m}/$${r.output_per_m}`;
}

/** "10.00x" / "∞ (priced at $0)" / "0.67x" — never a bare Infinity. */
function fmtRatio(ratio: number): string {
  if (!Number.isFinite(ratio)) return "∞ under (priced at $0)";
  const dir = ratio > 1 ? "under" : "over";
  return `${ratio.toFixed(2)}x ${dir}`;
}

const W = 32;

function printDrift(drift: RateDrift[], unpriced: Unpriced[]): void {
  if (unpriced.length > 0) {
    const fixable = unpriced.filter((u) => u.liveKey);
    console.log(
      `\nUNPRICED — no exact rate row, billed at a borrowed rate (${unpriced.length}, ${fixable.length} fixable):`,
    );
    for (const u of unpriced) {
      const fix = u.liveKey
        ? `→ '${u.liveKey}'`
        : "(not upstream either — needs a manual rate)";
      console.log(
        `  ${u.model.slice(0, W).padEnd(W)} via ${u.resolvedVia.padEnd(9)} ${fix}`,
      );
    }
  }
  if (drift.length > 0) {
    console.log(`\nDRIFT — stored rate differs from live (${drift.length}):`);
    for (const d of drift) {
      console.log(
        `  ${d.model.slice(0, W).padEnd(W)} ours ${fmtRate(d.current).padEnd(13)} live ${fmtRate(d.live).padEnd(13)} ${fmtRatio(d.ratio).padEnd(22)} [${d.dims.join(",")}]`,
      );
    }
  }
  if (drift.length === 0 && unpriced.length === 0) {
    console.log("pricing is current — no drift, every model has an exact rate");
  }
}

async function runSync(argv: string[]): Promise<number> {
  const json = hasFlag(argv, "--json");
  const newOnly = hasFlag(argv, "--apply-new");
  const apply = hasFlag(argv, "--apply") || newOnly;
  const backfill = hasFlag(argv, "--backfill-initial");
  const asOf = today();

  const {
    db: priceDb,
    fetched: lFetched,
    reason: lReason,
  } = await fetchPriceDb(DB_URL);
  // Second feed, LAST rung — passed to diffRates as an explicit fallback,
  // never merged: OpenRouter prices are the cheapest routed offer, and a
  // merge let them shadow litellm's exact list rates (see diffRates).
  const or = await fetchOpenRouterDb();
  if (!or.fetched && !json)
    console.warn(`openrouter feed not refreshed: ${or.reason}`);
  const fetched = lFetched || or.fetched;
  const reason = lReason ?? or.reason;
  // Piggyback the subscription-plan catalog on the same daily touchpoint.
  // Failure is a shrug: the effective-dollar lane just keeps its cached fees.
  const subs = await fetchPlans();
  if (!subs.fetched && !json)
    console.warn(`subscription catalog not refreshed: ${subs.reason}`);
  if (!priceDb) {
    const report: SyncReport = {
      fetched: false,
      reason: reason ?? "no pricing data available",
      drift: [],
      unpriced: [],
      applied: 0,
    };
    if (json) printJson(report);
    else
      console.error(
        `pricing fetch failed and no cache available: ${report.reason}`,
      );
    return 1;
  }

  return withStore((store) => {
    const { drift, unpriced } = diffRates(
      store,
      priceDb,
      asOf,
      or.db ?? undefined,
    );
    let applied = 0;
    if (apply && fetched) {
      applied = applyRates(
        store,
        newOnly ? newModelDrift(store, drift) : drift,
        asOf,
        backfill ? firstSeenDates(store) : undefined,
      );
    }

    const report: SyncReport = { fetched, reason, drift, unpriced, applied };
    if (json) {
      printJson(report);
    } else {
      if (!fetched)
        console.warn(
          `warning: using cached pricing (${reason}) — not applying`,
        );
      printDrift(drift, unpriced);
      if (apply) {
        console.log(
          fetched
            ? `\napplied ${applied} dated rate row(s), effective ${backfill ? "from each model's first-seen date" : asOf}`
            : "\nnot applied — the fetch did not succeed",
        );
        if (applied > 0) {
          console.log("re-scan to reprice history: npm run backfill -- --full");
        }
      }
    }
    // Exit non-zero only on ACTIONABLE findings. Models absent from the
    // upstream DB (local/self-hosted builds) need a hand-written rate and
    // will never resolve on their own — failing on them daily would train the
    // operator to ignore the job. They still print. `--apply` resolves the
    // drift it just wrote, so it only fails if something remains.
    const actionable = drift.length + unpriced.filter((u) => u.liveKey).length;
    // --apply-new leaves changes to already-priced models for review.
    if (newOnly) return actionable - applied > 0 ? 1 : 0;
    return actionable > 0 && !apply ? 1 : 0;
  });
}

// -------------------------------------------------------------------
// bare: local shadow-rate audit (unchanged)
// -------------------------------------------------------------------

async function runLocalAudit(): Promise<number> {
  const fleet = localFleet();
  if (fleet.length === 0) {
    console.log("no local-agent usage in the store yet — nothing to audit");
    return 0;
  }

  const res = await fetch(DB_URL);
  if (!res.ok) {
    console.error(`LiteLLM DB fetch failed: ${res.status}`);
    return 1;
  }
  const db = (await res.json()) as Record<string, DbEntry>;

  for (const model of fleet) {
    const ours = ratesFor(model);
    const needle = needleOf(model);
    console.log(
      `\n${model} — ours: $${ours.input_per_m}/$${ours.output_per_m} per M`,
    );

    const hits = Object.entries(db)
      .filter(([k, v]) => {
        return (
          k.toLowerCase().includes(needle) &&
          typeof v.input_cost_per_token === "number" &&
          typeof v.output_cost_per_token === "number"
        );
      })
      .map(([k, v]) => ({
        key: k,
        provider: v.litellm_provider ?? "?",
        input: (v.input_cost_per_token as number) * 1e6,
        output: (v.output_cost_per_token as number) * 1e6,
      }))
      .sort((a, b) => a.input + a.output - (b.input + b.output));

    if (hits.length === 0) {
      console.log(
        "  (not in LiteLLM DB — verify against a provider's model page directly)",
      );
      continue;
    }
    for (const h of hits) {
      const flag =
        Math.abs(h.input - ours.input_per_m) /
          Math.max(ours.input_per_m, 0.01) >
          0.5 &&
        Math.abs(h.output - ours.output_per_m) /
          Math.max(ours.output_per_m, 0.01) >
          0.5
          ? "  <-- differs >50%"
          : "";
      console.log(
        `  $${h.input.toFixed(3)}/$${h.output.toFixed(3)}  ${h.provider.padEnd(16)} ${h.key}${flag}`,
      );
    }
  }
  console.log("");
  return 0;
}

export async function run(argv: string[] = []): Promise<number> {
  if (hasFlag(argv, "--check") || hasFlag(argv, "--apply"))
    return runSync(argv);
  return runLocalAudit();
}
