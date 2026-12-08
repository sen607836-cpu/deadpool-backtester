// Risk-layer unit tests: concentration arithmetic, the rug veto, the
// liquidity position cap, the thin-liquidity veto, and a clean pass.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkPool, top10Concentration } from '../src/risk.ts';
import type { HolderEntry, PoolMeta, TokenRiskInfo } from '../src/types.ts';

const holders = (pcts: number[]): HolderEntry[] => pcts.map((pct, i) => ({ address: `h${i}`, pct }));
const pool = (over: Partial<PoolMeta> = {}): PoolMeta => ({
  address: 'poolX', name: 'X/SOL', dex: 'raydium', baseMint: 'mintX', quoteMint: 'mintSOL',
  createdAt: 0, feeTier: 0.0025, alive: true, ...over,
});
const info = (over: Partial<TokenRiskInfo> = {}): TokenRiskInfo => ({
  mint: 'mintX', symbol: 'X', mintAuthority: null, freezeAuthority: null, gtScore: 80, holderCount: 1000, ...over,
});

test('top-10 concentration sums the ten largest holders', () => {
  const hs = holders([0.30, 0.20, 0.10, 0.05, 0.05, 0.04, 0.03, 0.02, 0.01, 0.005, 0.004, 0.002]);
  const conc = top10Concentration(hs);
  assert.ok(conc !== null && Math.abs(conc - 0.805) < 1e-12);
  assert.equal(top10Concentration([]), null); // unknown, not zero
});

test('rug profile (live mint+freeze, 85% top-10) is vetoed', () => {
  const v = checkPool({
    pool: pool(), holders: holders([0.40, 0.20, 0.10, 0.05, 0.04, 0.03, 0.02, 0.01, 0, 0]),
    info: info({ mintAuthority: 'auth', freezeAuthority: 'auth', gtScore: 12 }),
    reserveUsd: 1_200_000, intendedNotionalUsd: 3333,
  });
  assert.equal(v.decision, 'veto');
  assert.ok(v.reasons.some((r) => r.includes('freeze authority')));
  assert.ok(v.reasons.some((r) => r.includes('mint authority')));
});

test('position is capped at 2% of pool reserves', () => {
  const v = checkPool({
    pool: pool(), holders: holders([0.05, 0.04, 0.03]),
    info: info(), reserveUsd: 50_000, intendedNotionalUsd: 3333,
  });
  assert.equal(v.decision, 'cap');
  assert.equal(v.maxNotionalUsd, 1000); // 2% of $50,000
});

test('thin pool is vetoed regardless of token quality', () => {
  const v = checkPool({
    pool: pool(), holders: holders([0.05]), info: info(),
    reserveUsd: 10_000, intendedNotionalUsd: 100,
  });
  assert.equal(v.decision, 'veto');
});

test('clean pool passes with no reasons', () => {
  const v = checkPool({
    pool: pool(), holders: holders([0.06, 0.05, 0.04, 0.03]),
    info: info(), reserveUsd: 2_000_000, intendedNotionalUsd: 3333,
  });
  assert.equal(v.decision, 'pass');
  assert.equal(v.maxNotionalUsd, 40_000); // 2% of $2,000,000
  assert.deepEqual(v.reasons, []);
});
