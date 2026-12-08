// Paper-agent tests: verifiable decision log (hash chain), price-snapshot
// hash, hourly-loop guard, and signal/veto fields on logged entries.
// Runs on a tiny in-memory datasource — no network, no fixtures.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DataSource } from '../src/datasource.ts';
import type { Candle, HolderEntry, PoolMeta, TokenRiskInfo, UniverseSnapshot } from '../src/types.ts';
import {
  appendDecisionLog, appendIfNew, priceSnapshotHash, readDecisionLog,
  runHourlyLoop, runPaperStep, verifyDecisionLog,
} from '../src/agent.ts';
import { SeriesView } from '../src/strategy.ts';

const DAY = 86_400;
const T0 = 1_764_547_200;
const NOW = T0 + 39 * DAY;

function series(fn: (i: number) => number): Candle[] {
  return Array.from({ length: 40 }, (_, i) => {
    const c = fn(i);
    return { t: T0 + i * DAY, o: c, h: c, l: c, c, v: 100_000, reserveUsd: 1_000_000 };
  });
}

const cleanPool: PoolMeta = {
  address: 'clean', name: 'CLEAN/SOL', dex: 'orca', baseMint: 'mintClean', quoteMint: 'mintSOL',
  createdAt: T0, feeTier: 0.0025, alive: true,
};
const rugPool: PoolMeta = {
  address: 'rug', name: 'RUG/SOL', dex: 'raydium', baseMint: 'mintRug', quoteMint: 'mintSOL',
  createdAt: T0, feeTier: 0.0025, alive: true,
};
const flatPool: PoolMeta = {
  address: 'flat', name: 'FLAT/SOL', dex: 'meteora', baseMint: 'mintFlat', quoteMint: 'mintSOL',
  createdAt: T0, feeTier: 0.0025, alive: true,
};
const pools = [cleanPool, rugPool, flatPool];
const candles: Record<string, Candle[]> = {
  clean: series((i) => 100 * 1.01 ** i),
  rug: series((i) => 100 * 1.01 ** i),
  flat: series(() => 100),
};
const cleanInfo = (mint: string): TokenRiskInfo => ({
  mint, symbol: mint, mintAuthority: null, freezeAuthority: null, gtScore: 90, holderCount: 5000,
});
const rugInfo: TokenRiskInfo = {
  mint: 'mintRug', symbol: 'RUG', mintAuthority: 'auth1', freezeAuthority: 'auth2',
  gtScore: 12, holderCount: 50,
};

class MemDS implements DataSource {
  name = 'test fixture (in-memory)';
  async getPoolsRaw(): Promise<PoolMeta[]> { return pools; }
  async getCandles(addr: string): Promise<Candle[]> { return candles[addr] ?? []; }
  async getTokenInfo(mint: string): Promise<TokenRiskInfo> {
    return mint === 'mintRug' ? rugInfo : cleanInfo(mint);
  }
  async getTopHolders(mint: string): Promise<HolderEntry[]> {
    return mint === 'mintRug'
      ? [{ address: 'a', pct: 0.5 }, { address: 'b', pct: 0.35 }]
      : [{ address: 'a', pct: 0.05 }];
  }
}

const snapshot: UniverseSnapshot = { asOf: NOW, source: 'test', pools };

test('price snapshot hash is deterministic and changes when a price changes', () => {
  const views = new Map(pools.map((p) => [p.address, new SeriesView(candles[p.address])]));
  const h1 = priceSnapshotHash(views, NOW, pools);
  const h2 = priceSnapshotHash(views, NOW, pools);
  assert.equal(h1, h2);
  assert.match(h1, /^[0-9a-f]{64}$/);
  const moved = new Map(views);
  const bumped = candles.clean.map((c) => (c.t === NOW ? { ...c, c: c.c * 1.1 } : c));
  moved.set('clean', new SeriesView(bumped));
  assert.notEqual(priceSnapshotHash(moved, NOW, pools), h1);
});

test('paper step logs mode, price hash and signal; veto carries verdict reasons', async () => {
  const { entries, now } = await runPaperStep(new MemDS(), snapshot, { cash: 10_000, positions: {}, startedAt: null });
  assert.equal(now, NOW);
  const buy = entries.find((e) => e.kind === 'buy');
  assert.ok(buy, 'expected a buy entry');
  assert.equal(buy.mode, 'fixture');
  assert.match(buy.priceHash ?? '', /^[0-9a-f]{64}$/);
  assert.ok(buy.signal && buy.signal.score > 0, 'buy must carry its momentum signal');
  const veto = entries.find((e) => e.kind === 'veto');
  assert.ok(veto, 'expected a veto entry for the rug pool');
  assert.equal(veto.poolAddress, 'rug');
  assert.ok(veto.signal && veto.signal.score > 0, 'veto must carry the signal it blocked');
  assert.ok(veto.verdict && veto.verdict.reasons.some((r) => r.includes('freeze authority')),
    'veto must carry the risk-layer reasons');
});

test('appended log verifies; tampering with one line breaks the chain', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'deadpool-agent-'));
  const logPath = join(dir, 'decision-log.jsonl');
  const { entries } = await runPaperStep(new MemDS(), snapshot, { cash: 10_000, positions: {}, startedAt: null });
  appendDecisionLog(logPath, entries);
  const ok = verifyDecisionLog(logPath);
  assert.ok(ok.ok, `expected clean log to verify, got: ${ok.errors.join('; ')}`);
  assert.equal(ok.entries, entries.length);
  const stored = readDecisionLog(logPath);
  assert.equal(stored[0].seq, 1);
  assert.equal(stored[0].prevHash, 'genesis');
  assert.ok(stored.every((e) => e.hash && e.mode === 'fixture'));

  // Tamper: change one detail string in place, keep everything else.
  const lines = readFileSync(logPath, 'utf8').trim().split('\n');
  const tampered = JSON.parse(lines[0]) as Record<string, unknown>;
  tampered.detail = `${tampered.detail} (edited)`;
  lines[0] = JSON.stringify(tampered);
  writeFileSync(logPath, lines.join('\n') + '\n');
  const bad = verifyDecisionLog(logPath);
  assert.ok(!bad.ok, 'tampered log must fail verification');
  assert.ok(bad.errors.some((e) => e.includes('hash mismatch')));
});

test('hourly guard: same data timestamp appends once, a later timestamp appends again', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'deadpool-agent-'));
  const logPath = join(dir, 'decision-log.jsonl');
  const { entries, now } = await runPaperStep(new MemDS(), snapshot, { cash: 10_000, positions: {}, startedAt: null });
  const first = appendIfNew(logPath, entries, now);
  assert.ok(first.appended);
  const second = appendIfNew(logPath, entries, now);
  assert.ok(!second.appended, 're-running the same step must not duplicate the log');
  assert.equal(readDecisionLog(logPath).length, entries.length);
  const third = appendIfNew(logPath, entries, now + DAY);
  assert.ok(third.appended, 'a step on newer data must append');
  assert.equal(readDecisionLog(logPath).length, entries.length * 2);
  assert.ok(verifyDecisionLog(logPath).ok);
});

test('hourly loop on static data: 3 ticks, 1 logged, 2 skipped', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'deadpool-agent-'));
  const res = await runHourlyLoop({
    ds: new MemDS(), snapshot,
    statePath: join(dir, 'paper-portfolio.json'),
    logPath: join(dir, 'decision-log.jsonl'),
    mode: 'fixture', intervalMs: 5, maxSteps: 3,
  });
  assert.equal(res.stepsRun, 3);
  assert.equal(res.appended, 1);
  assert.equal(res.skipped, 2);
  assert.ok(verifyDecisionLog(join(dir, 'decision-log.jsonl')).ok);
});
