// DataSource: everything downstream (universe, backtest, risk, agent) reads
// through this interface, so fixture mode (judge runs, no key, no network)
// and live mode (Analyst key) are interchangeable.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Candle, HolderEntry, PoolMeta, TokenRiskInfo, UniverseSnapshot } from './types.ts';
import type { Config } from './config.ts';
import { CoinGeckoClient } from './client.ts';

export interface DataSource {
  name: string;
  getPoolsRaw(): Promise<PoolMeta[]>;
  getCandles(poolAddress: string): Promise<Candle[]>;
  getTokenInfo(mint: string): Promise<TokenRiskInfo>;
  getTopHolders(mint: string): Promise<HolderEntry[]>;
}

function readJson<T>(path: string): T {
  return JSON.parse(readFileSync(path, 'utf8')) as T;
}

export class FixtureDataSource implements DataSource {
  name = 'fixture (bundled synthetic dataset, see fixtures/manifest.json)';
  private dir: string;
  private universe: UniverseSnapshot;
  private candles: Record<string, Candle[]>;
  private tokens: Record<string, TokenRiskInfo>;
  private holders: Record<string, HolderEntry[]>;

  constructor(fixturesDir: string) {
    this.dir = fixturesDir;
    this.universe = readJson(join(this.dir, 'universe.json'));
    this.candles = readJson(join(this.dir, 'candles.json'));
    this.tokens = readJson(join(this.dir, 'tokens.json'));
    this.holders = readJson(join(this.dir, 'holders.json'));
  }

  async getPoolsRaw(): Promise<PoolMeta[]> { return this.universe.pools; }
  async getCandles(poolAddress: string): Promise<Candle[]> { return this.candles[poolAddress] ?? []; }
  async getTokenInfo(mint: string): Promise<TokenRiskInfo> {
    const t = this.tokens[mint];
    if (!t) throw new Error(`fixture token info missing for mint ${mint}`);
    return t;
  }
  async getTopHolders(mint: string): Promise<HolderEntry[]> { return this.holders[mint] ?? []; }
}

/** Live mode. Response normalisation is deliberately defensive: fields the
    risk layer needs (mint/freeze authority, GT score, holder shares) are
    mapped here, and anything absent becomes null = "unknown", which the risk
    layer treats as a flag rather than a pass. Field mapping to be re-verified
    against real Analyst responses when the key lands. */
export class LiveDataSource implements DataSource {
  name = 'live (CoinGecko Analyst API)';
  private client: CoinGeckoClient;
  private cfg: Config;

  constructor(cfg: Config) {
    this.cfg = cfg;
    this.client = new CoinGeckoClient(cfg);
  }

  async getPoolsRaw(): Promise<PoolMeta[]> {
    const pools: PoolMeta[] = [];
    // Megafilter paginates; cap pages defensively (universe cap is applied
    // later by the universe builder's filters).
    for (let page = 1; page <= 20; page++) {
      const res = await this.client.megafilterPools({ page, sort: 'reserve_in_usd_desc' });
      const rows: any[] = res?.data ?? [];
      if (rows.length === 0) break;
      for (const r of rows) {
        const a = r.attributes ?? {};
        const rel = r.relationships ?? {};
        pools.push({
          address: r.id?.replace('solana_', '') ?? a.address,
          name: a.name ?? '',
          dex: rel.dex?.data?.id ?? 'unknown',
          baseMint: rel.base_token?.data?.id?.replace('solana_', '') ?? '',
          quoteMint: rel.quote_token?.data?.id?.replace('solana_', '') ?? '',
          createdAt: a.pool_created_at ? Date.parse(a.pool_created_at) / 1000 : 0,
          feeTier: 0.0025, // refined per-DEX in the universe builder defaults
          alive: Number(a.reserve_in_usd ?? 0) > 10_000,
        });
      }
    }
    return pools;
  }

  async getCandles(poolAddress: string): Promise<Candle[]> {
    const res = await this.client.poolOhlcv(poolAddress, 'day', { limit: 1000 });
    const list: any[] = res?.data?.attributes?.ohlcv_list ?? [];
    // GeckoTerminal returns [ts, o, h, l, c, volume] newest-first.
    return list
      .map((r) => ({ t: r[0], o: r[1], h: r[2], l: r[3], c: r[4], v: r[5], reserveUsd: 0 }))
      .sort((a, b) => a.t - b.t);
  }

  async getTokenInfo(mint: string): Promise<TokenRiskInfo> {
    const res = await this.client.tokenInfo(mint);
    const a = res?.data?.attributes ?? {};
    return {
      mint,
      symbol: a.symbol ?? '',
      mintAuthority: a.mint_authority ?? null,
      freezeAuthority: a.freeze_authority ?? null,
      gtScore: typeof a.gt_score === 'number' ? a.gt_score : null,
      holderCount: typeof a.holders?.count === 'number' ? a.holders.count : null,
    };
  }

  async getTopHolders(mint: string): Promise<HolderEntry[]> {
    const res = await this.client.topHolders(mint);
    const rows: any[] = res?.data ?? [];
    return rows.map((r) => ({
      address: r.attributes?.address ?? '',
      pct: Number(r.attributes?.amount_percentage ?? 0) / 100,
    }));
  }
}

export function makeDataSource(cfg: Config): DataSource {
  return cfg.mode === 'live' ? new LiveDataSource(cfg) : new FixtureDataSource(cfg.fixturesDir);
}
