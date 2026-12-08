// Momentum strategy v1 (the concept's baseline strategy).
// At each rebalance, eligible pools are scored by trailing returns:
//   score = ret(7d)                       if the pool is younger than 30d
//         = 0.5 * ret(7d) + 0.5 * ret(30d) otherwise
// Eligibility (all point-in-time, no look-ahead): pool age >= 7d, a fresh
// candle at t, reserves >= minReserveUsd, volume >= minVolumeUsd.
// Only positive scores are bought (long-only momentum).

import type { Candle, PoolMeta } from './types.ts';

export const DAY = 86_400;

export interface StrategyConfig {
  lookbackShort: number;   // days
  lookbackLong: number;    // days
  topK: number;
  minReserveUsd: number;
  minVolumeUsd: number;
}

export const DEFAULT_STRATEGY: StrategyConfig = {
  lookbackShort: 7,
  lookbackLong: 30,
  topK: 3,
  minReserveUsd: 50_000,
  minVolumeUsd: 5_000,
};

export interface Signal {
  poolAddress: string;
  score: number;
  retShort: number;
  retLong: number | null;
}

/** Candle lookup helpers over a per-pool series (sorted by t). */
export class SeriesView {
  private byT: Map<number, Candle>;
  readonly candles: Candle[];
  constructor(candles: Candle[]) {
    this.candles = candles;
    this.byT = new Map(candles.map((c) => [c.t, c]));
  }
  at(t: number): Candle | undefined { return this.byT.get(t); }
  /** trailing return over `days`, or null if the window is not fully covered */
  trailingReturn(t: number, days: number): number | null {
    const now = this.byT.get(t);
    const then = this.byT.get(t - days * DAY);
    if (!now || !then || then.c <= 0) return null;
    return now.c / then.c - 1;
  }
}

export function momentumSignals(
  pools: PoolMeta[],
  views: Map<string, SeriesView>,
  t: number,
  cfg: StrategyConfig,
): Signal[] {
  const signals: Signal[] = [];
  for (const pool of pools) {
    const view = views.get(pool.address);
    if (!view) continue;
    const candle = view.at(t);
    if (!candle) continue;
    if (t - pool.createdAt < cfg.lookbackShort * DAY) continue;      // too young
    if (candle.reserveUsd < cfg.minReserveUsd) continue;            // too thin (point-in-time)
    if (candle.v < cfg.minVolumeUsd) continue;                       // no trading
    const retShort = view.trailingReturn(t, cfg.lookbackShort);
    if (retShort === null) continue;
    const retLong = view.trailingReturn(t, cfg.lookbackLong);
    const score = retLong === null ? retShort : 0.5 * retShort + 0.5 * retLong;
    if (score > 0) signals.push({ poolAddress: pool.address, score, retShort, retLong });
  }
  return signals.sort((a, b) => b.score - a.score);
}
