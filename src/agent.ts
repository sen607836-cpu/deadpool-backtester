// Paper-trading agent. One step = fetch latest data, score momentum, run the
// risk layer, simulate fills at current pool prices with the same cost model
// as the backtest, and append every decision to an append-only JSONL log that
// ships in the repo (judges can audit the live record).
//
// Verifiability: every logged entry carries
//   - mode       'fixture' (bundled synthetic dataset) or 'live' (CoinGecko
//                Analyst API) — the data provenance of the decision
//   - signal     the momentum score (and trailing returns) behind the call
//   - priceHash  sha256 of the canonical price snapshot the step used
//                (close + reserves per pool at the decision time), so any
//                figure in the log can be re-derived from the data
//   - seq / prevHash / hash   a hash chain over the log (append-only proof)
// `npm run verify` recomputes the chain; any edited, deleted or reordered
// line fails verification.
//
// Hourly loop: `agent --loop` (or cron + `agent --once`) runs one step per
// hour. A step is appended ONLY when the data timestamp has advanced since
// the last logged step — no new data, no new decision — so the log never
// contains duplicate evidence and a double-run in the same hour is a no-op.

import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname } from 'node:path';
import type { DataSource } from './datasource.ts';
import type { PoolMeta, RiskVerdict, UniverseSnapshot } from './types.ts';
import { buyFillPrice, feeCost, sellFillPrice } from './costs.ts';
import { checkPool } from './risk.ts';
import { momentumSignals, SeriesView, DEFAULT_STRATEGY, type StrategyConfig } from './strategy.ts';
import { DEFAULT_BACKTEST } from './backtest.ts';

export interface PaperPosition { amount: number; costBasisUsd: number }
export interface PaperState { cash: number; positions: Record<string, PaperPosition>; startedAt: number | null }

/** One decision, as stored in decision-log.jsonl. Fields seq/prevHash/hash
    are assigned by appendDecisionLog (the hash chain); the rest are set by
    runPaperStep. */
export interface DecisionEntry {
  ts: number;
  kind: 'buy' | 'sell' | 'veto' | 'cap' | 'hold' | 'info';
  poolAddress: string | null;
  detail: string;
  verdict?: RiskVerdict;
  /** 'fixture' = bundled synthetic dataset, 'live' = CoinGecko Analyst API */
  mode?: 'fixture' | 'live';
  /** the momentum signal behind a buy/veto/cap decision */
  signal?: { score: number; retShort: number; retLong: number | null };
  /** sha256 of the canonical price snapshot this step decided on */
  priceHash?: string;
  /** hash-chain fields (append-only proof), assigned at append time */
  seq?: number;
  prevHash?: string;
  hash?: string;
}

/** Canonical JSON: object keys sorted recursively, so a hash is stable
    regardless of key insertion order. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const obj = value as Record<string, unknown>;
  return `{${Object.keys(obj).sort().map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`).join(',')}}`;
}

export function sha256Hex(s: string): string {
  return createHash('sha256').update(s, 'utf8').digest('hex');
}

/** Hash of the price snapshot a step decided on: one row per pool with a
    candle at the decision time (address, timestamp, close, reserves). */
export function priceSnapshotHash(
  views: Map<string, SeriesView>,
  now: number,
  pools: PoolMeta[],
): string {
  const rows = pools
    .map((p) => {
      const c = views.get(p.address)?.at(now);
      return c ? { address: p.address, t: c.t, close: c.c, reserveUsd: c.reserveUsd } : null;
    })
    .filter((r): r is NonNullable<typeof r> => r !== null)
    .sort((a, b) => (a.address < b.address ? -1 : 1));
  return sha256Hex(canonicalJson(rows));
}

export function loadPaperState(path: string, startCash: number): PaperState {
  if (existsSync(path)) return JSON.parse(readFileSync(path, 'utf8')) as PaperState;
  return { cash: startCash, positions: {}, startedAt: null };
}

export function savePaperState(path: string, state: PaperState): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(state, null, 1));
}

export function readDecisionLog(path: string): DecisionEntry[] {
  if (!existsSync(path)) return [];
  return readFileSync(path, 'utf8')
    .split('\n')
    .filter((l) => l.trim())
    .map((l) => JSON.parse(l) as DecisionEntry);
}

/** Verify the append-only log: sequence numbers, hash chain, per-entry hash,
    and non-decreasing timestamps. Returns every problem found. */
export function verifyDecisionLog(path: string): { ok: boolean; entries: number; errors: string[] } {
  const errors: string[] = [];
  const entries = readDecisionLog(path);
  let prevHash = 'genesis';
  entries.forEach((e, i) => {
    if (e.seq !== i + 1) errors.push(`line ${i + 1}: seq ${e.seq}, expected ${i + 1}`);
    if (e.prevHash !== prevHash) errors.push(`line ${i + 1}: prevHash does not match previous entry's hash`);
    const { hash, ...rest } = e;
    if (hash !== sha256Hex(canonicalJson(rest))) {
      errors.push(`line ${i + 1}: hash mismatch — entry was edited after it was logged`);
    }
    if (i > 0 && e.ts < entries[i - 1].ts) errors.push(`line ${i + 1}: timestamp went backwards`);
    prevHash = hash ?? prevHash;
  });
  return { ok: errors.length === 0, entries: entries.length, errors };
}

export async function runPaperStep(
  ds: DataSource,
  snapshot: UniverseSnapshot,
  state: PaperState,
  cfg: StrategyConfig = DEFAULT_STRATEGY,
  startCash = 10_000,
  mode: 'fixture' | 'live' = 'fixture',
): Promise<{ state: PaperState; entries: DecisionEntry[]; equity: number; now: number }> {
  const views = new Map<string, SeriesView>();
  let now = 0;
  for (const pool of snapshot.pools) {
    const candles = await ds.getCandles(pool.address);
    if (candles.length) {
      views.set(pool.address, new SeriesView(candles));
      now = Math.max(now, candles[candles.length - 1].t);
    }
  }
  if (state.startedAt === null) state.startedAt = now;

  const entries: DecisionEntry[] = [];
  const poolByAddr = new Map(snapshot.pools.map((p) => [p.address, p]));
  const priceHash = priceSnapshotHash(views, now, snapshot.pools);
  const equityAt = (): number => {
    let eq = state.cash;
    for (const [addr, pos] of Object.entries(state.positions)) {
      const v = views.get(addr);
      if (v) eq += pos.amount * v.candles[v.candles.length - 1].c;
    }
    return eq;
  };
  const equity = equityAt();

  const signals = momentumSignals(snapshot.pools, views, now, cfg).slice(0, cfg.topK);
  const signalByAddr = new Map(signals.map((s) => [s.poolAddress, { score: s.score, retShort: s.retShort, retLong: s.retLong }]));
  const target = new Map<string, number>();
  for (const sig of signals) {
    const pool = poolByAddr.get(sig.poolAddress)!;
    const candle = views.get(sig.poolAddress)!.at(now)!;
    const info = await ds.getTokenInfo(pool.baseMint);
    const holders = await ds.getTopHolders(pool.baseMint);
    const intended = equity / cfg.topK;
    const verdict = checkPool({ pool, info, holders, reserveUsd: candle.reserveUsd, intendedNotionalUsd: intended, t: now });
    const signal = { score: sig.score, retShort: sig.retShort, retLong: sig.retLong };
    if (verdict.decision === 'veto') {
      entries.push({ ts: now, kind: 'veto', poolAddress: pool.address, detail: `signal score ${sig.score.toFixed(3)} but risk layer vetoed the trade`, verdict, mode, signal, priceHash });
      continue;
    }
    if (verdict.decision === 'cap') {
      entries.push({ ts: now, kind: 'cap', poolAddress: pool.address, detail: `position capped by liquidity rule`, verdict, mode, signal, priceHash });
    }
    target.set(sig.poolAddress, Math.min(intended, verdict.maxNotionalUsd));
  }

  for (const [addr, pos] of Object.entries(state.positions)) {
    const v = views.get(addr);
    if (!v) continue;
    const candle = v.candles[v.candles.length - 1];
    const current = pos.amount * candle.c;
    const want = target.get(addr) ?? 0;
    if (current > want + 1e-9) {
      const sellAmount = want === 0 ? pos.amount : (current - want) / candle.c;
      const fill = sellFillPrice(candle.c, sellAmount * candle.c, candle.reserveUsd);
      const gross = sellAmount * fill;
      const fee = feeCost(gross, poolByAddr.get(addr)!.feeTier);
      state.cash += gross - fee;
      if (want === 0) delete state.positions[addr];
      else state.positions[addr] = { amount: pos.amount - sellAmount, costBasisUsd: pos.costBasisUsd * (1 - sellAmount / pos.amount) };
      entries.push({ ts: now, kind: 'sell', poolAddress: addr, detail: `sold ${sellAmount.toFixed(4)} @ ${fill.toFixed(6)} (fee $${fee.toFixed(2)})`, mode, priceHash });
    }
  }
  for (const [addr, want] of target) {
    const v = views.get(addr)!;
    const candle = v.candles[v.candles.length - 1];
    const current = (state.positions[addr]?.amount ?? 0) * candle.c;
    const need = Math.min(want - current, Math.max(state.cash, 0));
    if (need > 1e-9) {
      const fill = buyFillPrice(candle.c, need, candle.reserveUsd);
      const fee = feeCost(need, poolByAddr.get(addr)!.feeTier);
      const amount = need / fill;
      state.cash -= need + fee;
      const prev = state.positions[addr] ?? { amount: 0, costBasisUsd: 0 };
      state.positions[addr] = { amount: prev.amount + amount, costBasisUsd: prev.costBasisUsd + need + fee };
      entries.push({ ts: now, kind: 'buy', poolAddress: addr, detail: `bought ${amount.toFixed(4)} @ ${fill.toFixed(6)} (fee $${fee.toFixed(2)})`, mode, signal: signalByAddr.get(addr), priceHash });
    } else if (current > 0) {
      entries.push({ ts: now, kind: 'hold', poolAddress: addr, detail: `holding at target weight`, mode, priceHash });
    }
  }
  if (entries.length === 0) {
    entries.push({ ts: now, kind: 'info', poolAddress: null, detail: 'no actionable signals this step', mode, priceHash });
  }
  return { state, entries, equity: equityAt(), now };
}

/** Append decisions to the append-only log (one JSON object per line),
    assigning the hash-chain fields (seq, prevHash, hash). */
export function appendDecisionLog(path: string, entries: DecisionEntry[]): void {
  const existing = readDecisionLog(path);
  let seq = existing.length;
  let prevHash = existing.length ? existing[existing.length - 1].hash ?? 'genesis' : 'genesis';
  const chained = entries.map((e) => {
    const withMeta = { ...e, seq: seq + 1, prevHash };
    const hash = sha256Hex(canonicalJson(withMeta));
    seq += 1;
    prevHash = hash;
    return { ...withMeta, hash };
  });
  mkdirSync(dirname(path), { recursive: true });
  appendFileSync(path, chained.map((e) => JSON.stringify(e)).join('\n') + '\n');
}

/** Append a step's entries ONLY if the data timestamp has advanced past the
    last logged step. Guards the log against duplicate evidence: re-running a
    step on unchanged data (fixture mode, or two runs in the same hour) is a
    no-op instead of a second, identical decision. */
export function appendIfNew(
  path: string,
  entries: DecisionEntry[],
  now: number,
): { appended: boolean; reason: string } {
  const existing = readDecisionLog(path);
  const lastTs = existing.length ? existing[existing.length - 1].ts : null;
  if (lastTs !== null && lastTs >= now) {
    return {
      appended: false,
      reason: `data timestamp ${new Date(now * 1000).toISOString().slice(0, 10)} already logged ` +
        `(last step ${new Date(lastTs * 1000).toISOString().slice(0, 10)}) — no new data, step skipped`,
    };
  }
  appendDecisionLog(path, entries);
  return { appended: true, reason: `${entries.length} decision(s) appended` };
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** The hourly loop: one paper step per interval, forever (or maxSteps).
    Each iteration re-reads state, runs the step on a draft copy, and only
    saves state + appends when the data timestamp has advanced — so a
    long-running process and a cron-driven `agent --once` are interchangeable,
    can never double-log the same hour, and can never move the portfolio
    without logging the decision that moved it. */
export async function runHourlyLoop(args: {
  ds: DataSource;
  snapshot: UniverseSnapshot;
  statePath: string;
  logPath: string;
  mode: 'fixture' | 'live';
  intervalMs: number;
  maxSteps?: number;
  onTick?: (info: { step: number; appended: boolean; reason: string; equity: number; now: number }) => void;
}): Promise<{ stepsRun: number; appended: number; skipped: number }> {
  let stepsRun = 0;
  let appended = 0;
  let skipped = 0;
  while (args.maxSteps === undefined || stepsRun < args.maxSteps) {
    try {
      const state = loadPaperState(args.statePath, DEFAULT_BACKTEST.startCash);
      const draft: PaperState = JSON.parse(JSON.stringify(state)) as PaperState;
      const step = await runPaperStep(args.ds, args.snapshot, draft, DEFAULT_STRATEGY, DEFAULT_BACKTEST.startCash, args.mode);
      const res = appendIfNew(args.logPath, step.entries, step.now);
      if (res.appended) {
        savePaperState(args.statePath, draft);
        appended += 1;
      } else {
        skipped += 1; // draft discarded: no state change without a logged decision
      }
      stepsRun += 1;
      args.onTick?.({ step: stepsRun, appended: res.appended, reason: res.reason, equity: step.equity, now: step.now });
    } catch (err) {
      // A transient API failure (timeout, 5xx) must not kill the loop:
      // skip this tick, keep state untouched, retry next interval.
      stepsRun += 1;
      skipped += 1;
      const msg = err instanceof Error ? err.message : String(err);
      args.onTick?.({ step: stepsRun, appended: false, reason: `step failed, will retry next interval: ${msg}`, equity: 0, now: 0 });
    }
    if (args.maxSteps !== undefined && stepsRun >= args.maxSteps) break;
    await sleep(args.intervalMs);
  }
  return { stepsRun, appended, skipped };
}
