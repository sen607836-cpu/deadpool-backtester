// Bias-report arithmetic on a tiny hand-checkable fixture, run through the
// REAL engine (runBiasReport -> runBacktest) with costs switched off.
//
// Fixture: 15 daily candles, two pools, $1,000 start, top-1 momentum (7d),
// rebalance every 7 days (days 7 and 14), reserves $1,000,000, clean tokens.
//   SURV close[i] = 100 * 1.02^i                        (alive)
//   DEAD close[i] = 100 * 1.05^i          for i <= 10   (dead today)
//                 = 100 * 1.05^10 * 0.5^(i-10) for i > 10
//
// Hand computation:
//   Day 7:  ret7(DEAD) = 1.05^7 - 1 = +40.7%  beats  ret7(SURV) = +14.9%.
//     - Full universe buys DEAD at 100*1.05^7.
//     - Survivors-only buys SURV at 100*1.02^7.
//   Day 14: DEAD close = 100 * 1.05^10 / 16, so the full run exits at
//     equity = 1000 * (1.05^10/16) / 1.05^7 = 1000 * 1.05^3 / 16 = $72.35.
//     The survivors run holds SURV: equity = 1000 * 1.02^7 = $1,148.69.
//   Return inflation = (1148.69 - 72.35) / 1000 = 107.63 percentage points.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { DataSource } from '../src/datasource.ts';
import type { Candle, HolderEntry, PoolMeta, TokenRiskInfo, UniverseSnapshot } from '../src/types.ts';
import { runBiasReport } from '../src/bias.ts';
import { DEFAULT_BACKTEST, runBacktest, type BacktestConfig } from '../src/backtest.ts';

const DAY = 86_400;
const T0 = 1_764_547_200;

function series(fn: (i: number) => number): Candle[] {
  return Array.from({ length: 15 }, (_, i) => {
    const c = fn(i);
    return { t: T0 + i * DAY, o: c, h: c, l: c, c, v: 100_000, reserveUsd: 1_000_000 };
  });
}

const survPool: PoolMeta = {
  address: 'surv', name: 'SURV/SOL', dex: 'orca', baseMint: 'mintSurv', quoteMint: 'mintSOL',
  createdAt: T0, feeTier: 0, alive: true,
};
const deadPool: PoolMeta = {
  address: 'dead', name: 'DEAD/SOL', dex: 'raydium', baseMint: 'mintDead', quoteMint: 'mintSOL',
  createdAt: T0, feeTier: 0, alive: false, deathAt: T0 + 14 * DAY,
};
const candles: Record<string, Candle[]> = {
  surv: series((i) => 100 * 1.02 ** i),
  dead: series((i) => (i <= 10 ? 100 * 1.05 ** i : 100 * 1.05 ** 10 * 0.5 ** (i - 10))),
};
const cleanInfo = (mint: string): TokenRiskInfo => ({
  mint, symbol: mint, mintAuthority: null, freezeAuthority: null, gtScore: 90, holderCount: 5000,
});

class MemDS implements DataSource {
  name = 'test fixture (in-memory)';
  async getPoolsRaw(): Promise<PoolMeta[]> { return [survPool, deadPool]; }
  async getCandles(addr: string): Promise<Candle[]> { return candles[addr] ?? []; }
  async getTokenInfo(mint: string): Promise<TokenRiskInfo> { return cleanInfo(mint); }
  async getTopHolders(): Promise<HolderEntry[]> { return [{ address: 'a', pct: 0.05 }]; }
}

const cfg: BacktestConfig = {
  ...DEFAULT_BACKTEST,
  startCash: 1000, topK: 1, rebalanceDays: 7, costMultiplier: 0,
};
const snapshot: UniverseSnapshot = { asOf: T0 + 15 * DAY, source: 'test', pools: [survPool, deadPool] };

test('full-universe run eats the dead pool crash: final equity $72.35', async () => {
  const r = await runBacktest(new MemDS(), [survPool, deadPool], cfg, 'full');
  const expected = (1000 * 1.05 ** 3) / 16; // 72.3515625
  assert.ok(Math.abs(r.finalEquity - expected) < 1e-6, `got ${r.finalEquity}, want ${expected}`);
});

test('survivors-only run never touches the dead pool: final equity $1,148.69', async () => {
  const r = await runBacktest(new MemDS(), [survPool], cfg, 'survivors');
  const expected = 1000 * 1.02 ** 7; // 1148.685668...
  assert.ok(Math.abs(r.finalEquity - expected) < 1e-6, `got ${r.finalEquity}, want ${expected}`);
});

test('bias report delta = 107.63 points of overstated return', async () => {
  const r = await runBiasReport(new MemDS(), snapshot, cfg);
  const expectedInflation = (1000 * 1.02 ** 7 - (1000 * 1.05 ** 3) / 16) / 1000;
  assert.ok(Math.abs(r.returnInflation - expectedInflation) < 1e-9,
    `got ${r.returnInflation}, want ${expectedInflation}`);
  assert.equal(r.universeSize, 2);
  assert.equal(r.survivorCount, 1);
  assert.equal(r.deathRate, 0.5);
});

test('turning costs on strictly reduces the full-universe result', async () => {
  const ds = new MemDS();
  const off = await runBacktest(ds, [survPool, deadPool], cfg, 'off');
  const on = await runBacktest(ds, [survPool, deadPool], { ...cfg, costMultiplier: 1 }, 'on');
  assert.ok(on.finalEquity < off.finalEquity);
  assert.ok(on.totalSlippageUsd > 0); // feeTier is 0 in this fixture, slippage is not
});
