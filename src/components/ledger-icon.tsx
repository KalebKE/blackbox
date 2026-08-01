import type { SVGProps } from "react";

/** The Ledger mark (design handoff, geometry frozen): four spend bars on a
 * shared baseline, the outlier lit. The peak bar carries burn state; the
 * other three stay neutral. Colors come from the --bb-* tokens. */

export type Burn = "nominal" | "improving" | "elevated" | "over_budget" | "no_data";

const PEAK: Record<Burn, string> = {
  nominal: "var(--bb-peak)",
  improving: "var(--bb-pass)",
  elevated: "var(--bb-warn)",
  over_budget: "var(--bb-fail)",
  no_data: "var(--bb-bar-idle)",
};

export function LedgerIcon({
  size = 24,
  burn = "nominal",
  title = "BlackBox",
  ...rest
}: {
  size?: number;
  burn?: Burn;
  title?: string;
} & SVGProps<SVGSVGElement>) {
  const bar = burn === "no_data" ? "var(--bb-bar-idle)" : "var(--bb-bar)";
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      role="img"
      aria-label={title}
      {...rest}
    >
      <title>{title}</title>
      <rect x="2.6" y="13.4" width="4" height="8" rx="1.4" fill={bar} />
      <rect x="7.5" y="9.4" width="4" height="12" rx="1.4" fill={bar} />
      <rect x="12.4" y="15.8" width="4" height="5.6" rx="1.4" fill={bar} />
      <rect x="17.3" y="2.6" width="4" height="18.8" rx="1.4" fill={PEAK[burn]} />
    </svg>
  );
}
