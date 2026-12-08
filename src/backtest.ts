// Backtest engine. Deterministic, close-to-close, fills at the rebalance
// day's close adjusted by the cost model (fees + price impact). At each
// rebalance the portfolio targets equal weight across the top-K momentum
// slots; slots a pool cannot fill (risk veto, liquidity cap, negative
// momentum) stay in cash. The risk layer is consulted with point-in-time
// reserves; token authority/holder data is current (authorities rarely
// change; this caveat is printed in every report).
//
// The SAME engine runs the full universe and the survivors-only universe —
// the only difference is the pool list, which is what makes the bias delta
// an honest measurement.

import type { DataSource } from './datasource.ts';
import type { BacktestResult, PoolMeta, RiskVerdict, Trade } from './types.ts';
import { buyFillPrice, feeCost, sellFillPrice, slippageCost } from './costs.ts';
import { checkPool } from './risk.ts';
import { DAY, momentumSignals, SeriesView, type StrategyConfig, DEFAULT_STRATEGY } from './strategy.ts';

export interface BacktestConfig extends StrategyConfig {
  startCash: number;
  rebalanceDays: number;
  /** 1 = full costs; 0 = costs off (used by the hand-checkable unit tests) */
  costMultiplier: number;
  applyRisk: boolean;
}

export const DEFAULT_BACKTEST: BacktestConfig = {
  ...DEFAULT_STRATEGY,
  startCash: 10_000,
  rebalanceDays: 7,
  costMultiplier: 1,
  applyRisk: true,
};

interface Position { amount: number; costBasisUsd: number }

export async function runBacktest(
  ds: DataSource,
  pools: PoolMeta[],
  cfg: BacktestConfig,
  label: string,
): Promise<BacktestResult> {
  const views = new Map<string, SeriesView>();
  const poolByAddr = new Map<string, PoolMeta>();
  const timelineSet = new Set<number>();
  for (const pool of pools) {
    const candles = await ds.getCandles(pool.address);
    if (candles.length === 0) continue;
    views.set(pool.address, new SeriesView(candles));
    poolByAddr.set(pool.address, pool);
    for (const c of candles) timelineSet.add(c.t);
  }
  const timeline = [...timelineSet].sort((a, b) => a - b);

  // Risk inputs fetched once per pool (current token state; see header note).
  const riskInputs = new Map<string, { info: Awaited<ReturnType<DataSource['getTokenInfo']>>; holders: Awaited<ReturnType<DataSource['getTopHolders']>> }>();
  if (cfg.applyRisk) {
    for (const pool of pools) {
      riskInputs.set(pool.address, {
        info: await ds.getTokenInfo(pool.baseMint),
        holders: await ds.getTopHolders(pool.baseMint),
      });
    }
  }

  let cash = cfg.startCash;
  const positions = new Map<string, Position>();
  const trades: Trade[] = [];
  const vetoes: RiskVerdict[] = [];
  const equityCurve: { t: number; equity: number }[] = [];
  let totalFeesUsd = 0;
  let totalSlippageUsd = 0;
  let closedWins = 0;
  let closedCount = 0;

  const closeAt = (addr: string, t: number): number | null => {
    const v = views.get(addr);
    if (!v) return null;
    const exact = v.at(t);
    if (exact) return exact.c;
    // last close at or before t
    let last: number | null = null;
    for (const c of v.candles) { if (c.t <= t) last = c.c; else break; }
    return last;
  };
  const equityAt = (t: number): number => {
    let eq = cash;
    for (const [addr, pos] of positions) {
      const px = closeAt(addr, t);
      if (px !== null) eq += pos.amount * px;
    }
    return eq;
  };

  const sell = (addr: string, t: number, amount: number) => {
    const pool = poolByAddr.get(addr)!;
    const view = views.get(addr)!;
    const candle = view.at(t) ?? view.candles[view.candles.length - 1];
    const pos = positions.get(addr)!;
    const grossMid = amount * candle.c;
    const fill = sellFillPrice(candle.c, grossMid, candle.reserveUsd);
    const gross = amount * (cfg.costMultiplier === 0 ? candle.c : fill);
    const fee = feeCost(gross, pool.feeTier) * cfg.costMultiplier;
    const slip = cfg.costMultiplier === 0 ? 0 : slippageCost(grossMid, candle.reserveUsd) * cfg.costMultiplier;
    cash += gross - fee;
    totalFeesUsd += fee;
    totalSlippageUsd += slip;
    const basisOut = pos.costBasisUsd * (amount / pos.amount);
    if (amount >= pos.amount - 1e-12) {
      closedCount++;
      if (gross - fee > basisOut) closedWins++;
      positions.delete(addr);
    } else {
      pos.amount -= amount;
      pos.costBasisUsd -= basisOut;
    }
    trades.push({ t, poolAddress: addr, side: 'sell', notionalUsd: grossMid, fillPrice: cfg.costMultiplier === 0 ? candle.c : fill, tokenAmount: amount, feeUsd: fee, slippageUsd: slip });
  };

  const buy = (addr: string, t: number, notionalUsd: number) => {
    const pool = poolByAddr.get(addr)!;
    const view = views.get(addr)!;
    const candle = view.at(t)!;
    const fill = cfg.costMultiplier === 0 ? candle.c : buyFillPrice(candle.c, notionalUsd, candle.reserveUsd);
    const fee = feeCost(notionalUsd, pool.feeTier) * cfg.costMultiplier;
    const slip = cfg.costMultiplier === 0 ? 0 : slippageCost(notionalUsd, candle.reserveUsd) * cfg.costMultiplier;
    const amount = notionalUsd / fill;
    cash -= notionalUsd + fee;
    totalFeesUsd += fee;
    totalSlippageUsd += slip;
    const pos = positions.get(addr) ?? { amount: 0, costBasisUsd: 0 };
    pos.amount += amount;
    pos.costBasisUsd += notionalUsd + fee;
    positions.set(addr, pos);
    trades.push({ t, poolAddress: addr, side: 'buy', notionalUsd, fillPrice: fill, tokenAmount: amount, feeUsd: fee, slippageUsd: slip });
  };

  timeline.forEach((t, i) => {
    const isRebalance = i % cfg.rebalanceDays === 0 && i >= cfg.lookbackShort;
    if (isRebalance) {
      const equity = equityAt(t);
      const signals = momentumSignals(pools, views, t, cfg).slice(0, cfg.topK);
      const target = new Map<string, number>(); // addr -> target notional USD
      for (const sig of signals) {
        const pool = poolByAddr.get(sig.poolAddress)!;
        const candle = views.get(sig.poolAddress)!.at(t)!;
        let notional = equity / cfg.topK;
        if (cfg.applyRisk) {
          const ri = riskInputs.get(sig.poolAddress)!;
          const verdict = checkPool({
            pool, info: ri.info, holders: ri.holders,
            reserveUsd: candle.reserveUsd, intendedNotionalUsd: notional, t,
          });
          if (verdict.decision === 'veto') { vetoes.push(verdict); continue; }
          if (verdict.decision === 'cap') { vetoes.push(verdict); notional = Math.min(notional, verdict.maxNotionalUsd); }
        }
        target.set(sig.poolAddress, notional);
      }
      // Sells first: exits and trims.
      for (const [addr, pos] of [...positions]) {
        const px = closeAt(addr, t);
        if (px === null) continue;
        const current = pos.amount * px;
        const want = target.get(addr) ?? 0;
        if (current > want + 1e-9) {
          const sellAmount = want === 0 ? pos.amount : (current - want) / px;
          sell(addr, t, Math.min(sellAmount, pos.amount));
        }
      }
      // Then buys up to target.
      for (const [addr, want] of target) {
        const px = closeAt(addr, t)!;
        const current = (positions.get(addr)?.amount ?? 0) * px;
        const need = want - current;
        if (need > 1e-9) buy(addr, t, Math.min(need, Math.max(cash, 0)));
      }
    }
    equityCurve.push({ t, equity: equityAt(t) });
  });

  // Metrics.
  const finalEquity = equityCurve.length ? equityCurve[equityCurve.length - 1].equity : cfg.startCash;
  let peak = -Infinity;
  let maxDrawdown = 0;
  for (const p of equityCurve) {
    peak = Math.max(peak, p.equity);
    if (peak > 0) maxDrawdown = Math.max(maxDrawdown, (peak - p.equity) / peak);
  }
  const rets: number[] = [];
  for (let i = 1; i < equityCurve.length; i++) {
    const prev = equityCurve[i - 1].equity;
    if (prev > 0) rets.push(equityCurve[i].equity / prev - 1);
  }
  const mean = rets.length ? rets.reduce((s, r) => s + r, 0) / rets.length : 0;
  const variance = rets.length > 1 ? rets.reduce((s, r) => s + (r - mean) ** 2, 0) / (rets.length - 1) : 0;
  const std = Math.sqrt(variance);
  const sharpe = std > 0 ? (mean / std) * Math.sqrt(365) : 0;

  return {
    label,
    startCash: cfg.startCash,
    finalEquity,
    totalReturn: finalEquity / cfg.startCash - 1,
    maxDrawdown,
    sharpe,
    winRate: closedCount ? closedWins / closedCount : 0,
    tradeCount: trades.length,
    totalFeesUsd,
    totalSlippageUsd,
    equityCurve,
    trades,
    vetoes,
  };
}
