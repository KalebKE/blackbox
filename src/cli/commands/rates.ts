import { localAgents } from "../../lib/config";
import { ratesFor } from "../../lib/rates";
import { withStore } from "../../lib/store";

/**
 * Audit local-model SHADOW rates against LiteLLM's community pricing DB —
 * the same file ccusage prices from. Read-only: prints a comparison per
 * local model actually present in the store (our resolved rate vs every
 * provider entry, cheapest first) so drift is visible; editing pricing.yaml
 * stays a human decision.
 *
 *   blackbox rates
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

export async function run(): Promise<number> {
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
    console.log(`\n${model} — ours: $${ours.input_per_m}/$${ours.output_per_m} per M`);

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
      console.log("  (not in LiteLLM DB — verify against a provider's model page directly)");
      continue;
    }
    for (const h of hits) {
      const flag =
        Math.abs(h.input - ours.input_per_m) / Math.max(ours.input_per_m, 0.01) > 0.5 &&
        Math.abs(h.output - ours.output_per_m) / Math.max(ours.output_per_m, 0.01) > 0.5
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
