import { describe, it, expect } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { TaskCostComparison } from "@/components/task-cost-comparison";
import type {
  ComparisonCell,
  TaskComparison,
} from "@/lib/deliveries/task-comparison";

const cell = (bucket: string, cost: number): ComparisonCell => ({
  bucket,
  n: 40,
  successes: 40,
  failures: 0,
  outcomes: 40,
  unknown: 0,
  known_cost: cost * 40,
  missing_cost: 0,
  cost_per_success: cost,
  cost_per_work_unit: cost,
  success_rate: 1,
  interval: [0.912, 1],
  mean_work_units: 1,
  cost_distribution: {
    priced: 40,
    unpriced: 0,
    median: cost,
    p90: cost,
    unsuccessful_costs: [],
    unknown_costs: [],
  },
});
const data = (): TaskComparison => ({
  buckets: ["<0.5", "0.5–<1", "1–<2"],
  models: [],
  combinations: [],
  workflows: [],
  coverage: {
    total: 0,
    unsized: 0,
    unattributed: 0,
    single_model: 0,
    mixed_model: 0,
    unknown_model: 0,
  },
});

describe("ranked task-cost comparison", () => {
  it("shows every qualifying model ranked, in both the chart and ranked list", () => {
    const d = data();
    d.models = [5, 2, 1, 4, 3].map((n) => ({
      key: `model-${n}`,
      label: `model-${n}`,
      observed: true,
      cells: [cell("1–<2", n)],
    }));
    const html = renderToStaticMarkup(
      <TaskCostComparison data={d} initialBucket="1–<2" />,
    );
    const list = html.slice(html.indexOf("candidate-ranking"));
    expect(list.match(/class="qualified"/g)).toHaveLength(5);
    for (let n = 1; n < 5; n++)
      expect(list.indexOf(`model-${n}`)).toBeLessThan(
        list.indexOf(`model-${n + 1}`),
      );
    expect(html).toContain("5 qualifying models");
    const legend = html.slice(html.indexOf('aria-label="Chart series"'), html.indexOf('class="bucket-ranking'));
    for (let n = 1; n <= 5; n++) expect(legend).toContain(`model-${n}`);
    expect(html).toContain("all qualifying models");
    expect(html).toContain("Model combinations");
    expect(html).not.toContain(">Workflows</button>");
  });
  it("does not connect observations across an unqualified or empty bucket", () => {
    const d = data();
    d.models = [
      {
        key: "a",
        label: "a",
        observed: true,
        cells: [cell("<0.5", 1), cell("1–<2", 2)],
      },
    ];
    const html = renderToStaticMarkup(<TaskCostComparison data={d} />);
    expect(html).not.toMatch(/<line[^>]*stroke-width="2"/);
    expect(html).toContain("No qualifier");
  });
  it("keeps a zero-success alternative inspectable without a dollar estimate", () => {
    const d = data();
    d.models = [
      {
        key: "failed",
        label: "failed",
        observed: true,
        cells: [
          {
            ...cell("1–<2", 1),
            successes: 0,
            failures: 40,
            success_rate: 0,
            interval: [0, 0.088],
            cost_per_success: null,
            cost_per_work_unit: null,
          },
        ],
      },
    ];
    const html = renderToStaticMarkup(<TaskCostComparison data={d} />);
    expect(html).toContain("No qualifying model for this size");
    expect(html).toContain("No successes");
    expect(html).toContain("<strong>—</strong>");
    expect(html).toContain('class="other-candidates" open=""');
  });
});

it('renders separate provider/model/effort/billing selectors and an immediate qualifying count', () => {
  const d = data();
  d.models = [{ key: '[null,"claude-opus","high"]', label: 'claude-opus high', observed: true, cells: [cell('1–<2', 2)] }];
  const html = renderToStaticMarkup(<TaskCostComparison data={d} />);
  for (const label of ['Comparison provider', 'Comparison model', 'Comparison effort', 'Comparison billing'])
    expect(html).toContain(`aria-label="${label}"`);
  expect(html).toContain('Anthropic');
  expect(html).toContain('<option value="metered">API</option>');
  expect(html).toContain('<option value="subscription">Subscription</option>');
  expect(html).toContain('role="status">1 qualifying models');
  expect(html.slice(html.indexOf('aria-label="Chart series"'), html.indexOf('class="bucket-ranking'))).not.toContain('<button');
});
