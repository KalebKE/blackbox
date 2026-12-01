import type { CostDistribution } from "@/lib/deliveries/insights";

const money = (n: number) =>
  new Intl.NumberFormat("en-US", {
    style: "currency",
    currency: "USD",
    maximumFractionDigits: 2,
  }).format(n);
export function CostSpread({
  distribution: d,
  color,
  maximum,
}: {
  distribution: CostDistribution;
  color: string;
  maximum: number;
}) {
  if (d.median === null || d.p90 === null)
    return (
      <span className="candidate-spread spread-empty">
        —<small>No priced PRs</small>
      </span>
    );
  const x = (cost: number) => 8 + (384 * cost) / maximum;
  return (
    <span className="candidate-spread">
      <svg
        viewBox="0 0 400 28"
        role="img"
        aria-label={`Median ${money(d.median)}, 90th percentile ${money(d.p90)}; ${d.unsuccessful_costs.length} priced unsuccessful PRs`}
      >
        <line x1="8" x2="392" y1="12" y2="12" stroke="var(--spread-track)" />
        <line
          x1={x(d.median)}
          x2={x(d.p90)}
          y1="12"
          y2="12"
          stroke={color}
          strokeWidth="4"
        />
        {d.unsuccessful_costs.map((cost, i) => (
          <path
            key={`failed:${i}`}
            d={`M${x(cost) - 3} 19l6 6m-6 0l6-6`}
            stroke="var(--series-unmerged)"
            strokeWidth="1.5"
            data-unsuccessful-cost={cost}
          >
            <title>{`Unsuccessful PR: ${money(cost)}`}</title>
          </path>
        ))}
        {d.unknown_costs.map((cost, i) => (
          <path
            key={`unknown:${i}`}
            d={`M${x(cost)} 18l4 4-4 4-4-4Z`}
            fill="none"
            stroke="var(--text-secondary)"
            data-unknown-cost={cost}
          >
            <title>{`Unknown outcome: ${money(cost)}`}</title>
          </path>
        ))}
        <circle cx={x(d.median)} cy="12" r="4" fill={color}>
          <title>{`Median: ${money(d.median)}`}</title>
        </circle>
        <circle
          cx={x(d.p90)}
          cy="12"
          r="4"
          fill="var(--bg-page)"
          stroke={color}
          strokeWidth="2"
        >
          <title>{`90th percentile: ${money(d.p90)}`}</title>
        </circle>
      </svg>
      <span className="spread-values">
        <span>
          Median <b>{money(d.median)}</b>
        </span>
        <span>
          P90 <b>{money(d.p90)}</b>
        </span>
      </span>
      {!!d.unpriced && (
        <small>
          {d.priced} priced · {d.unpriced} unpriced
        </small>
      )}
    </span>
  );
}
