// Configuration: env-driven, with the CoinGecko client behind a mode flag so
// the Analyst key drops in later with zero refactoring (set COINGECKO_MODE=live
// and COINGECKO_API_KEY in .env; everything else is unchanged).

import { readFileSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';

export interface Config {
  mode: 'fixture' | 'live';
  apiKey: string | null;
  baseUrl: string;
  cacheTtlSec: number;
  dataDir: string;
  fixturesDir: string;
}

function loadDotEnv(path: string): void {
  if (!existsSync(path)) return;
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2];
  }
}

export function loadConfig(cwd = process.cwd()): Config {
  loadDotEnv(resolve(cwd, '.env'));
  const mode = (process.env.COINGECKO_MODE ?? 'fixture') === 'live' ? 'live' : 'fixture';
  return {
    mode,
    apiKey: process.env.COINGECKO_API_KEY ? process.env.COINGECKO_API_KEY : null,
    baseUrl: process.env.COINGECKO_BASE_URL ?? 'https://pro-api.coingecko.com/api/v3',
    cacheTtlSec: Number(process.env.COINGECKO_CACHE_TTL_SEC ?? 3600),
    dataDir: resolve(cwd, process.env.DEADPOOL_DATA_DIR ?? './data'),
    fixturesDir: resolve(cwd, 'fixtures'),
  };
}
