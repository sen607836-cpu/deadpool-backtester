// The headline: survivorship-bias report. Identical strategy, identical
// dates, identical costs — the ONLY difference between the two runs is the
// pool list: (a) the full universe CoinGecko remembers, dead pools included,
// vs (b) survivors only (pools still alive today). The delta is the lie that
// naive backtests tell.

import type { DataSource } from './datasource.ts';
import type { BacktestResult, UniverseSnapshot } from './types.ts';
import { runBacktest, type BacktestConfig, DEFAULT_BACKTEST } from './backtest.ts';
import { deathRate, survivorsOnly } from './universe.ts';

export interface BiasReport {
  full: BacktestResult;
  survivors: BacktestResult;
  universeSize: number;
  survivorCount: number;
  deathRate: number;
  /** survivors-only minus full, in return fraction: the inflation */
  returnInflation: number;
  drawdownHidden: number;
}

export async function runBiasReport(
  ds: DataSource,
  snapshot: UniverseSnapshot,
  cfg: BacktestConfig = DEFAULT_BACKTEST,
): Promise<BiasReport> {
  const survivors = survivorsOnly(snapshot);
  const full = await runBacktest(ds, snapshot.pools, cfg, 'full universe (dead pools included)');
  const surv = await runBacktest(ds, survivors, cfg, 'survivors only (naive backtest)');
  return {
    full,
    survivors: surv,
    universeSize: snapshot.pools.length,
    survivorCount: survivors.length,
    deathRate: deathRate(snapshot),
    returnInflation: surv.totalReturn - full.totalReturn,
    drawdownHidden: full.maxDrawdown - surv.maxDrawdown,
  };
}

const pct = (x: number) => `${x >= 0 ? '+' : ''}${(x * 100).toFixed(1)}%`;
const usd = (x: number) => `$${x.toLocaleString('en-US', { maximumFractionDigits: 0 })}`;

export function formatBiasReport(r: BiasReport): string {
  const row = (label: string, f: (b: BacktestResult) => string) =>
    `  ${label.padEnd(18)} ${f(r.full).padStart(16)} ${f(r.survivors).padStart(16)}`;
  const lines = [
    '════════════════════════════════════════════════════════════════════',
    '  DeadPool — SURVIVORSHIP BIAS REPORT',
    '  Same strategy, same dates, same fees + slippage. Only the pool list differs.',
    '════════════════════════════════════════════════════════════════════',
    `  Universe: ${r.universeSize} pools (${r.survivorCount} alive today, ` +
      `${r.universeSize - r.survivorCount} dead — observed death rate ${(r.deathRate * 100).toFixed(0)}%)`,
    '',
    `  ${''.padEnd(18)} ${'FULL UNIVERSE'.padStart(16)} ${'SURVIVORS ONLY'.padStart(16)}`,
    row('Net return', (b) => pct(b.totalReturn)),
    row('Final equity', (b) => usd(b.finalEquity)),
    row('Max drawdown', (b) => `-${(b.maxDrawdown * 100).toFixed(1)}%`),
    row('Sharpe (ann.)', (b) => b.sharpe.toFixed(2)),
    row('Win rate', (b) => `${(b.winRate * 100).toFixed(0)}%`),
    row('Trades', (b) => String(b.tradeCount)),
    row('Fees paid', (b) => usd(b.totalFeesUsd)),
    row('Slippage paid', (b) => usd(b.totalSlippageUsd)),
    '',
    `  >>> Survivorship bias: the naive backtest overstates returns by ` +
      `${(r.returnInflation * 100).toFixed(1)} percentage points`,
    `  >>> and hides ${(r.drawdownHidden * 100).toFixed(1)} points of drawdown.`,
    '',
    '  Costs are modelled per trade (pool fee tier + constant-product price',
    '  impact vs reserves) and included in BOTH runs. We do not claim the',
    '  strategy is profitable — we claim the naive number is wrong.',
  ];
  return lines.join('\n');
}
