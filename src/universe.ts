// Universe builder. In live mode this is where the CoinGecko megafilter
// enumeration lands (DataSource.getPoolsRaw); the builder applies the run
// filters (DEX allowlist, created-before, cap) and — critically — tags each
// pool alive/dead from its CURRENT state. The full snapshot (dead included)
// is the honest universe; filtering it to survivors is the bias we measure.

import type { DataSource } from './datasource.ts';
import type { PoolMeta, UniverseSnapshot } from './types.ts';

export interface UniverseFilter {
  dexAllowlist?: string[];
  /** only pools created at or before this unix timestamp */
  createdBefore?: number;
  /** hard cap on universe size (largest current reserves first) */
  cap?: number;
}

export const DEFAULT_FILTER: UniverseFilter = {
  // Prefix-matched: live CoinGecko dex ids carry suffixes (raydium-clmm,
  // meteora-damm-v2, pump-fun, pumpswap); fixtures use the plain names.
  dexAllowlist: ['raydium', 'orca', 'meteora', 'pump'],
  cap: 600,
};

const DAY = 86_400;

export async function buildUniverse(ds: DataSource, filter: UniverseFilter = DEFAULT_FILTER): Promise<UniverseSnapshot> {
  let pools = await ds.getPoolsRaw();

  if (filter.dexAllowlist) {
    pools = pools.filter((p) => filter.dexAllowlist!.some((d) => p.dex.startsWith(d)));
  }
  if (filter.createdBefore !== undefined) pools = pools.filter((p) => p.createdAt <= filter.createdBefore!);

  // Tag alive/dead from candle recency where candles are available: a pool is
  // dead if it has not traded (volume > 0) in the 7 days before the snapshot,
  // or its latest reserves are dust. Falls back to the source's own tag.
  let asOf = 0;
  const tagged: PoolMeta[] = [];
  for (const pool of pools) {
    const candles = await ds.getCandles(pool.address);
    if (candles.length === 0) { tagged.push(pool); continue; }
    const last = candles[candles.length - 1];
    asOf = Math.max(asOf, last.t + DAY);
    const recent = candles.filter((c) => c.t > last.t - 7 * DAY);
    const tradedRecently = recent.some((c) => c.v > 1000);
    const alive = tradedRecently && last.reserveUsd > 10_000;
    let deathAt = pool.deathAt;
    if (!alive && deathAt === undefined) {
      const lastTrade = [...candles].reverse().find((c) => c.v > 1000);
      deathAt = lastTrade ? lastTrade.t + DAY : pool.createdAt;
    }
    tagged.push({ ...pool, alive, deathAt: alive ? undefined : deathAt });
  }

  tagged.sort((a, b) => b.createdAt - a.createdAt);
  const capped = filter.cap ? tagged.slice(0, filter.cap) : tagged;
  return { asOf, source: ds.name, pools: capped };
}

/** The biased view: only pools still alive today. This is what every naive
    backtest silently uses. */
export function survivorsOnly(snapshot: UniverseSnapshot): PoolMeta[] {
  return snapshot.pools.filter((p) => p.alive);
}

export function deathRate(snapshot: UniverseSnapshot): number {
  if (snapshot.pools.length === 0) return 0;
  return snapshot.pools.filter((p) => !p.alive).length / snapshot.pools.length;
}
