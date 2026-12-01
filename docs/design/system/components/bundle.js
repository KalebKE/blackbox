/* @ds-bundle: {"format":4,"namespace":"Blackbox","components":[]} */
/* blackbox — plain helpers, no React. The dashboard's components are React/Next.js
   and are shown here as static renditions; these two helpers reproduce the parts
   a consumer needs to match them exactly. */
(function () {
  var PEAK = {
    nominal: "var(--bb-peak)",
    improving: "var(--bb-pass)",
    elevated: "var(--bb-warn)",
    over_budget: "var(--bb-fail)",
    no_data: "var(--bb-bar-idle)"
  };
  function esc(s) {
    return String(s).replace(/[&<>"]/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c];
    });
  }
  /* SVG markup for the mark, as src/components/ledger-icon.tsx draws it. */
  function ledgerIcon(opts) {
    opts = opts || {};
    var size = opts.size || 24, burn = PEAK[opts.burn] ? opts.burn : "nominal";
    var title = esc(opts.title || "BlackBox");
    var bar = burn === "no_data" ? "var(--bb-bar-idle)" : "var(--bb-bar)";
    return '<svg width="' + size + '" height="' + size + '" viewBox="0 0 24 24" fill="none" role="img" aria-label="' + title + '"><title>' + title + "</title>" +
      '<rect x="2.6" y="13.4" width="4" height="8" rx="1.4" style="fill:' + bar + '"/>' +
      '<rect x="7.5" y="9.4" width="4" height="12" rx="1.4" style="fill:' + bar + '"/>' +
      '<rect x="12.4" y="15.8" width="4" height="5.6" rx="1.4" style="fill:' + bar + '"/>' +
      '<rect x="17.3" y="2.6" width="4" height="18.8" rx="1.4" style="fill:' + PEAK[burn] + '"/></svg>';
  }
  /* A model's or combination's chart color, as src/components/task-cost-comparison.tsx derives it. */
  function candidateColor(key) {
    var h = 2166136261;
    for (var i = 0; i < key.length; i++) h = Math.imul(h ^ key.charCodeAt(i), 16777619);
    return "hsl(" + ((h >>> 0) % 360) + " 72% 66%)";
  }
  window.Blackbox = Object.assign(window.Blackbox || {}, { ledgerIcon: ledgerIcon, candidateColor: candidateColor });
})();
