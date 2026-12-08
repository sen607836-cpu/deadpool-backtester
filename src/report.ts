// Static dashboard generator: one self-contained HTML file (inline SVG, no
// build step, no external assets). Shows the bias comparison, both equity
// curves, the risk panel, and a data-provenance footer with CoinGecko
// attribution on the page, per the attribution guide.

import type { BiasReport } from './bias.ts';
import type { DecisionEntry } from './agent.ts';
import type { RiskVerdict, UniverseSnapshot } from './types.ts';

const pct = (x: number) => `${x >= 0 ? '+' : ''}${(x * 100).toFixed(1)}%`;
const usd = (x: number) => `$${x.toLocaleString('en-US', { maximumFractionDigits: 0 })}`;
const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;');

function equitySvg(r: BiasReport): string {
  const W = 720, H = 220, PAD = 8;
  const all = [...r.full.equityCurve, ...r.survivors.equityCurve].map((p) => p.equity);
  const min = Math.min(...all) * 0.95, max = Math.max(...all) * 1.05;
  const tMin = Math.min(r.full.equityCurve[0]?.t ?? 0, r.survivors.equityCurve[0]?.t ?? 0);
  const tMax = Math.max(
    r.full.equityCurve[r.full.equityCurve.length - 1]?.t ?? 1,
    r.survivors.equityCurve[r.survivors.equityCurve.length - 1]?.t ?? 1);
  const path = (curve: { t: number; equity: number }[]) => curve.map((p) => {
    const x = PAD + ((p.t - tMin) / Math.max(tMax - tMin, 1)) * (W - 2 * PAD);
    const y = H - PAD - ((p.equity - min) / Math.max(max - min, 1)) * (H - 2 * PAD);
    return `${x.toFixed(1)},${y.toFixed(1)}`;
  }).join(' ');
  return `<svg viewBox="0 0 ${W} ${H}" width="100%" role="img" aria-label="Equity curves">
    <polyline fill="none" stroke="#e5484d" stroke-width="2" points="${path(r.full.equityCurve)}"/>
    <polyline fill="none" stroke="#30a46c" stroke-width="2" points="${path(r.survivors.equityCurve)}"/>
  </svg>
  <p class="legend"><span class="sw full"></span>Full universe (dead pools included) &nbsp;
  <span class="sw surv"></span>Survivors only (naive)</p>`;
}

export function renderReportHtml(args: {
  bias: BiasReport;
  snapshot: UniverseSnapshot;
  verdicts: RiskVerdict[];
  paperEntries: DecisionEntry[];
  generatedAt: Date;
  /** note shown above the paper table when it comes from the real log */
  paperLogNote?: string;
}): string {
  const { bias: r, snapshot, verdicts, paperEntries, generatedAt, paperLogNote } = args;
  const metricRows = [
    ['Net return', pct(r.full.totalReturn), pct(r.survivors.totalReturn)],
    ['Final equity', usd(r.full.finalEquity), usd(r.survivors.finalEquity)],
    ['Max drawdown', `-${(r.full.maxDrawdown * 100).toFixed(1)}%`, `-${(r.survivors.maxDrawdown * 100).toFixed(1)}%`],
    ['Sharpe (ann.)', r.full.sharpe.toFixed(2), r.survivors.sharpe.toFixed(2)],
    ['Win rate', `${(r.full.winRate * 100).toFixed(0)}%`, `${(r.survivors.winRate * 100).toFixed(0)}%`],
    ['Trades', String(r.full.tradeCount), String(r.survivors.tradeCount)],
    ['Fees + slippage', usd(r.full.totalFeesUsd + r.full.totalSlippageUsd), usd(r.survivors.totalFeesUsd + r.survivors.totalSlippageUsd)],
  ].map(([k, a, b]) => `<tr><td>${k}</td><td>${a}</td><td>${b}</td></tr>`).join('\n');

  const riskRows = verdicts.map((v) => {
    const pool = snapshot.pools.find((p) => p.address === v.poolAddress);
    return `<tr><td>${esc(pool?.name ?? v.poolAddress)}</td><td class="d-${v.decision}">${v.decision.toUpperCase()}</td>` +
      `<td>${esc(v.reasons.join(' · ') || 'no flags')}</td></tr>`;
  }).join('\n');

  const paperRows = paperEntries.slice(-12).map((e) =>
    `<tr><td>${new Date(e.ts * 1000).toISOString().slice(0, 10)}</td><td>${e.kind}</td><td>${esc(e.detail)}</td></tr>`).join('\n');

  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<title>DeadPool — Survivorship Bias Report</title>
<style>
  body { font-family: system-ui, sans-serif; margin: 2rem auto; max-width: 860px; padding: 0 1rem; color: #1a1d21; }
  table { border-collapse: collapse; width: 100%; margin: 1rem 0; }
  td, th { border-bottom: 1px solid #ddd; padding: .4rem .6rem; text-align: left; }
  .headline { background: #fff4e5; border: 1px solid #f0b35e; padding: 1rem; border-radius: 8px; }
  .sw { display: inline-block; width: 12px; height: 12px; border-radius: 2px; vertical-align: middle; }
  .sw.full { background: #e5484d; } .sw.surv { background: #30a46c; }
  .d-veto { color: #e5484d; font-weight: 700; } .d-cap { color: #d9820b; font-weight: 700; } .d-pass { color: #30a46c; font-weight: 700; }
  footer { color: #666; font-size: .85rem; margin-top: 2rem; }
</style></head><body>
<h1>DeadPool — the survivorship-bias-free Solana DEX backtester</h1>
<div class="headline">
  <strong>Headline:</strong> the naive (survivors-only) backtest overstates this strategy's return by
  <strong>${(r.returnInflation * 100).toFixed(1)} percentage points</strong> and hides
  <strong>${(r.drawdownHidden * 100).toFixed(1)} points of drawdown</strong>.
  Universe: ${r.universeSize} pools, ${r.universeSize - r.survivorCount} of them dead
  (observed death rate ${(r.deathRate * 100).toFixed(0)}%). Same strategy, same dates, same costs — only the pool list differs.
</div>
<h2>Equity curves</h2>
${equitySvg(r)}
<h2>Metrics</h2>
<table><tr><th>Metric</th><th>Full universe</th><th>Survivors only</th></tr>
${metricRows}</table>
<h2>Risk panel (latest state)</h2>
<table><tr><th>Pool</th><th>Verdict</th><th>Reasons</th></tr>
${riskRows || '<tr><td colspan="3">No pools checked.</td></tr>'}</table>
<h2>Paper-trading agent — latest decisions</h2>
${paperLogNote ? `<p>${esc(paperLogNote)}</p>` : ''}
<table><tr><th>Date</th><th>Kind</th><th>Detail</th></tr>
${paperRows || '<tr><td colspan="3">No decisions yet.</td></tr>'}</table>
<footer>
  Generated ${generatedAt.toISOString()} · Data source: ${esc(snapshot.source)} ·
  Market data by <a href="https://www.coingecko.com">CoinGecko</a> (fixture mode uses a bundled
  synthetic dataset, see fixtures/manifest.json). Costs: pool fee tier + constant-product price
  impact vs reserves, included in all figures. This tool does not claim the strategy is
  profitable; it measures how much of a naive backtest's result is survivorship bias.
</footer>
</body></html>`;
}
