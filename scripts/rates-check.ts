import fs from "node:fs";
import path from "node:path";
import yaml from "js-yaml";

/**
 * Audit local-model SHADOW rates against LiteLLM's community pricing DB —
 * the same file ccusage prices from. Read-only: prints a comparison table
 * per local model (our yaml rate vs every provider entry in the DB, cheapest
 * first) so drift is visible; editing pricing.yaml stays a human decision.
 *
 *   npm run rates:check
 */

const DB_URL =
  "https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json";

// yaml key → substrings that identify the model in LiteLLM's DB keys.
const MATCH: Record<string, string[]> = {
  "qwen/qwen3.6-35b": ["qwen3.6-35b"],
  "qwen/qwen3.5-35b": ["qwen3.5-35b"],
  "qwen/qwen3.6-27b": ["qwen3.6-27b"],
  "qwen/qwen3.5-9b": ["qwen3.5-9b"],
  "qwen3-14b": ["qwen3-14b"],
  "qwen3-next-80b": ["qwen3-next-80b"],
  "gemma-4": ["gemma-4-31b"],
};

interface DbEntry {
  input_cost_per_token?: number;
  output_cost_per_token?: number;
  litellm_provider?: string;
}

interface YamlRate {
  input_per_m: number;
  output_per_m: number;
}

async function main(): Promise<void> {
  const pricingPath = path.join(process.cwd(), "data", "pricing.yaml");
  const pricing = yaml.load(fs.readFileSync(pricingPath, "utf8")) as {
    models: Record<string, YamlRate>;
  };

  const res = await fetch(DB_URL);
  if (!res.ok) throw new Error(`LiteLLM DB fetch failed: ${res.status}`);
  const db = (await res.json()) as Record<string, DbEntry>;

  for (const [yamlKey, needles] of Object.entries(MATCH)) {
    const ours = pricing.models[yamlKey];
    if (!ours) {
      console.log(`\n${yamlKey}: MISSING from pricing.yaml`);
      continue;
    }
    console.log(`\n${yamlKey} — ours: $${ours.input_per_m}/$${ours.output_per_m} per M`);

    const hits = Object.entries(db)
      .filter(([k, v]) => {
        const lk = k.toLowerCase();
        return (
          needles.some((n) => lk.includes(n)) &&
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
      console.log("  (not in LiteLLM DB — verify against DeepInfra's model page directly)");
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
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
