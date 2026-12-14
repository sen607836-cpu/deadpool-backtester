// CoinGecko client (Pro/Analyst API). Fetch-based, zero dependencies.
// - Disk cache under <dataDir>/cache, keyed by sha256(method + url), TTL from config.
// - Exponential backoff on HTTP 429 (Analyst: 500 RPM / 500k calls; our full
//   build budget is well under 50k calls, but dead-pool history is paginated).
// - The API key is read from config (env) and sent ONLY as the
//   x-cg-pro-api-key header. It is never logged and never written to cache keys
//   in plaintext (the hash input includes the path + params, not the key).

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Config } from './config.ts';

interface CacheEntry { fetchedAt: number; url: string; body: unknown }

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export class CoinGeckoClient {
  private cfg: Config;
  private cacheDir: string;

  constructor(cfg: Config) {
    this.cfg = cfg;
    this.cacheDir = join(cfg.dataDir, 'cache');
    mkdirSync(this.cacheDir, { recursive: true });
  }

  private cacheFile(url: string): string {
    const h = createHash('sha256').update(`GET ${url}`).digest('hex');
    return join(this.cacheDir, `${h}.json`);
  }

  async getJson(path: string, params: Record<string, string | number | undefined> = {}): Promise<any> {
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) if (v !== undefined) qs.set(k, String(v));
    const url = `${this.cfg.baseUrl}${path}${qs.toString() ? `?${qs}` : ''}`;

    const file = this.cacheFile(url);
    if (existsSync(file)) {
      const entry = JSON.parse(readFileSync(file, 'utf8')) as CacheEntry;
      if (Date.now() / 1000 - entry.fetchedAt < this.cfg.cacheTtlSec) return entry.body;
    }

    let lastErr: unknown = null;
    for (let attempt = 0; attempt < 4; attempt++) {
      try {
        const res = await fetch(url, {
          headers: this.cfg.apiKey ? { 'x-cg-pro-api-key': this.cfg.apiKey } : {},
        });
        if (res.status === 429) {
          const wait = Number(res.headers.get('retry-after') ?? 2 ** attempt * 2) * 1000;
          await sleep(Math.min(wait, 60_000));
          continue;
        }
        if (!res.ok) throw new Error(`CoinGecko ${res.status} for ${path}`);
        const body = await res.json();
        const entry: CacheEntry = { fetchedAt: Date.now() / 1000, url, body };
        writeFileSync(file, JSON.stringify(entry));
        return body;
      } catch (err) {
        lastErr = err;
        await sleep(2 ** attempt * 500);
      }
    }
    throw lastErr instanceof Error ? lastErr : new Error(`CoinGecko request failed: ${path}`);
  }

  /** Analyst-only: enumerate the Solana pool universe, INCLUDING dead pools
      CoinGecko retains. Params follow the onchain pools megafilter endpoint;
      they are isolated here so they can be adjusted in one place when the
      Analyst key lands and responses can be inspected. */
  async megafilterPools(params: Record<string, string | number | undefined>): Promise<any> {
    return this.getJson('/onchain/pools/megafilter', { networks: 'solana', ...params });
  }

  /** Pool OHLCV (GeckoTerminal-style path under the Pro base URL). */
  async poolOhlcv(poolAddress: string, timeframe: 'day' | 'hour', opts: {
    aggregate?: number; beforeTimestamp?: number; limit?: number;
  } = {}): Promise<any> {
    return this.getJson(`/onchain/networks/solana/pools/${poolAddress}/ohlcv/${timeframe}`, {
      aggregate: opts.aggregate ?? 1,
      before_timestamp: opts.beforeTimestamp,
      limit: opts.limit ?? 1000,
      currency: 'usd',
      token: 'base',
    });
  }

  async tokenInfo(mint: string): Promise<any> {
    return this.getJson(`/onchain/networks/solana/tokens/${mint}/info`);
  }

  async topHolders(mint: string): Promise<any> {
    return this.getJson(`/onchain/networks/solana/tokens/${mint}/top_holders`);
  }
}
