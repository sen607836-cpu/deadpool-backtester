// Generates the bundled fixture dataset deterministically (seeded PRNG).
// SYNTHETIC data for offline judge runs and development — clearly labelled in
// fixtures/manifest.json; live mode replaces it with real CoinGecko data.
// Archetypes are chosen so the survivorship-bias story is real in the data:
// momentum chases two pools that later die (pumpdump, mayfly), one pool is a
// textbook rug (live mint+freeze authority, 85% top-10) for the risk layer.

import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const DAY = 86_400;
const T0 = 1_764_547_200; // 2025-12-01T00:00:00Z
const N = 180;

function mulberry32(seed: number) {
  let a = seed >>> 0;
  return () => {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
function fakeAddr(rand: () => number, len = 44): string {
  let s = '';
  for (let i = 0; i < len; i++) s += B58[Math.floor(rand() * B58.length)];
  return s;
}

interface Archetype {
  key: string; name: string; dex: string; feeTier: number;
  startDay: number; startPrice: number; startReserve: number; turnover: number;
  drift: (day: number) => number; vol: number;
  reserveDrift: (day: number) => number;
  deadAfterDay?: number; // volume -> 0 from this day on
  token: { mintAuthority: boolean; freezeAuthority: boolean; gtScore: number; top10: number; holderCount: number };
}

const ARCH: Archetype[] = [
  { key: 'steady', name: 'STEADY/SOL', dex: 'orca', feeTier: 0.0025, startDay: 0, startPrice: 1.0, startReserve: 2_000_000, turnover: 0.06,
    drift: () => 0.004, vol: 0.010, reserveDrift: () => 0.001,
    token: { mintAuthority: false, freezeAuthority: false, gtScore: 82, top10: 0.18, holderCount: 12_400 } },
  { key: 'grower', name: 'GROW/SOL', dex: 'raydium', feeTier: 0.0025, startDay: 0, startPrice: 0.5, startReserve: 5_000_000, turnover: 0.09,
    drift: (d) => (d < 90 ? 0.010 : 0.0005), vol: 0.020, reserveDrift: (d) => (d < 90 ? 0.004 : 0.0005),
    token: { mintAuthority: false, freezeAuthority: false, gtScore: 76, top10: 0.24, holderCount: 31_200 } },
  { key: 'pumpdump', name: 'MOONX/SOL', dex: 'pumpfun', feeTier: 0.01, startDay: 0, startPrice: 0.02, startReserve: 250_000, turnover: 0.35,
    drift: (d) => (d < 20 ? 0.06 : -0.12), vol: 0.03, reserveDrift: (d) => (d < 20 ? 0.05 : -0.09),
    token: { mintAuthority: true, freezeAuthority: false, gtScore: 31, top10: 0.46, holderCount: 890 } },
  { key: 'slowbleed', name: 'FADE/SOL', dex: 'meteora', feeTier: 0.003, startDay: 0, startPrice: 2.0, startReserve: 600_000, turnover: 0.05,
    drift: () => -0.015, vol: 0.030, reserveDrift: () => -0.030, deadAfterDay: 150,
    token: { mintAuthority: false, freezeAuthority: false, gtScore: 44, top10: 0.38, holderCount: 2_150 } },
  { key: 'rug', name: 'SAFEMOON2/SOL', dex: 'raydium', feeTier: 0.0025, startDay: 0, startPrice: 0.10, startReserve: 1_200_000, turnover: 0.25,
    drift: (d) => (d < 15 ? 0.03 : d === 15 ? -0.95 : 0), vol: 0.02, reserveDrift: (d) => (d < 15 ? 0.02 : d === 15 ? -0.90 : 0),
    deadAfterDay: 16,
    token: { mintAuthority: true, freezeAuthority: true, gtScore: 12, top10: 0.85, holderCount: 312 } },
  { key: 'volatile', name: 'WILD/SOL', dex: 'orca', feeTier: 0.0025, startDay: 0, startPrice: 1.5, startReserve: 900_000, turnover: 0.12,
    drift: () => 0, vol: 0.060, reserveDrift: () => 0,
    token: { mintAuthority: false, freezeAuthority: true, gtScore: 63, top10: 0.29, holderCount: 5_670 } },
  { key: 'flat', name: 'STBLX/SOL', dex: 'meteora', feeTier: 0.001, startDay: 0, startPrice: 1.0, startReserve: 8_000_000, turnover: 0.03,
    drift: () => 0, vol: 0.001, reserveDrift: () => 0,
    token: { mintAuthority: false, freezeAuthority: false, gtScore: 88, top10: 0.15, holderCount: 48_900 } },
  { key: 'latebloomer', name: 'LATE/SOL', dex: 'raydium', feeTier: 0.0025, startDay: 0, startPrice: 0.8, startReserve: 1_500_000, turnover: 0.05,
    drift: (d) => (d < 120 ? 0 : 0.02), vol: 0.015, reserveDrift: (d) => (d < 120 ? 0 : 0.003),
    token: { mintAuthority: false, freezeAuthority: false, gtScore: 58, top10: 0.33, holderCount: 7_340 } },
  { key: 'mayfly', name: 'YOLO/SOL', dex: 'pumpfun', feeTier: 0.01, startDay: 100, startPrice: 0.05, startReserve: 300_000, turnover: 0.40,
    drift: (d) => (d - 100 < 12 ? 0.10 : -0.20), vol: 0.03, reserveDrift: (d) => (d - 100 < 12 ? 0.06 : -0.15),
    deadAfterDay: 132,
    token: { mintAuthority: true, freezeAuthority: false, gtScore: 22, top10: 0.55, holderCount: 640 } },
  { key: 'bluechip', name: 'BLUE/SOL', dex: 'orca', feeTier: 0.001, startDay: 0, startPrice: 25, startReserve: 50_000_000, turnover: 0.04,
    drift: () => 0.002, vol: 0.008, reserveDrift: () => 0.0005,
    token: { mintAuthority: false, freezeAuthority: false, gtScore: 95, top10: 0.11, holderCount: 210_000 } },
];

const outDir = join(process.cwd(), 'fixtures');
mkdirSync(outDir, { recursive: true });

const pools: any[] = [];
const candles: Record<string, any[]> = {};
const tokens: Record<string, any> = {};
const holders: Record<string, any[]> = {};

ARCH.forEach((a, idx) => {
  const rand = mulberry32(1337 + idx * 977);
  const address = fakeAddr(rand);
  const mint = fakeAddr(rand);
  const quoteMint = 'So11111111111111111111111111111111111111112'; // wSOL
  let price = a.startPrice;
  let reserve = a.startReserve;
  const series: any[] = [];
  let lastTradeDay = a.startDay;
  for (let d = a.startDay; d < N; d++) {
    const dead = a.deadAfterDay !== undefined && d >= a.deadAfterDay;
    const r = dead ? 0 : a.drift(d) + (rand() * 2 - 1) * a.vol;
    const open = price;
    price = Math.max(price * (1 + r), 1e-9);
    reserve = Math.max(reserve * (1 + (dead ? 0 : a.reserveDrift(d))), 0);
    const volume = dead ? 0 : reserve * a.turnover * (0.7 + 0.6 * rand());
    if (volume > 1000) lastTradeDay = d;
    series.push({
      t: T0 + d * DAY, o: open,
      h: Math.max(open, price) * (1 + Math.abs(r) * 0.3),
      l: Math.min(open, price) * (1 - Math.abs(r) * 0.3),
      c: price, v: Math.round(volume), reserveUsd: Math.round(reserve),
    });
  }
  const alive = lastTradeDay >= N - 8 && reserve > 10_000;
  pools.push({
    address, name: a.name, dex: a.dex, baseMint: mint, quoteMint,
    createdAt: T0 + a.startDay * DAY, feeTier: a.feeTier, alive,
    ...(alive ? {} : { deathAt: T0 + (lastTradeDay + 1) * DAY }),
  });
  candles[address] = series;
  tokens[mint] = {
    mint, symbol: a.name.split('/')[0],
    mintAuthority: a.token.mintAuthority ? fakeAddr(rand) : null,
    freezeAuthority: a.token.freezeAuthority ? fakeAddr(rand) : null,
    gtScore: a.token.gtScore, holderCount: a.token.holderCount,
  };
  // 12 holders; top-10 sum exactly to the archetype target.
  const weights = Array.from({ length: 10 }, (_, i) => 0.75 ** i);
  const wSum = weights.reduce((s, w) => s + w, 0);
  const hs = weights.map((w, i) => ({ address: fakeAddr(rand), pct: (w / wSum) * a.token.top10 }));
  hs.push({ address: fakeAddr(rand), pct: 0.004 }, { address: fakeAddr(rand), pct: 0.002 });
  holders[mint] = hs;
});

const asOf = T0 + N * DAY;
writeFileSync(join(outDir, 'universe.json'), JSON.stringify({ asOf, source: 'fixture generator (scripts/gen-fixtures.ts)', pools }, null, 1));
writeFileSync(join(outDir, 'candles.json'), JSON.stringify(candles));
writeFileSync(join(outDir, 'tokens.json'), JSON.stringify(tokens, null, 1));
writeFileSync(join(outDir, 'holders.json'), JSON.stringify(holders, null, 1));
writeFileSync(join(outDir, 'manifest.json'), JSON.stringify({
  warning: 'SYNTHETIC fixture data generated locally (seeded PRNG) for offline development and judge runs. It is NOT real CoinGecko data. Live mode (COINGECKO_MODE=live) replaces it with real CoinGecko Analyst API data.',
  generatedBy: 'scripts/gen-fixtures.ts', seedBase: 1337,
  pools: pools.length, days: N,
  windowStart: new Date(T0 * 1000).toISOString(), windowEnd: new Date(asOf * 1000).toISOString(),
  alive: pools.filter((p) => p.alive).length, dead: pools.filter((p) => !p.alive).length,
}, null, 1));
console.log(`fixtures written: ${pools.length} pools (${pools.filter((p) => p.alive).length} alive / ${pools.filter((p) => !p.alive).length} dead), ${N} days`);
