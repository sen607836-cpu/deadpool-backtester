// DeadPool CLI.
//   npm run demo        full pipeline on the bundled fixture dataset (no key)
//   npm run universe    enumerate + tag the pool universe
//   npm run bias        survivorship-bias report (text)
//   npm run risk        risk panel over the latest pool state
//   npm run report      write the static HTML dashboard to out/report.html
//   npm run agent:once  one paper-trading step (appends to decision-log.jsonl)
//   npm run agent:loop  hourly loop: one step per hour until stopped
//   npm run verify      verify the append-only decision log's hash chain
// Mode (fixture/live) comes from .env — see .env.example.

import { mkdirSync, writeFileSync, existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { loadConfig } from './config.ts';
import { makeDataSource, type DataSource } from './datasource.ts';
import { buildUniverse, deathRate, DEFAULT_FILTER, survivorsOnly } from './universe.ts';
import { runBiasReport, formatBiasReport } from './bias.ts';
import { runBacktest, DEFAULT_BACKTEST } from './backtest.ts';
import { DEFAULT_STRATEGY } from './strategy.ts';
import { checkPool, top10Concentration } from './risk.ts';
import {
  appendIfNew, loadPaperState, readDecisionLog, runHourlyLoop, runPaperStep,
  savePaperState, verifyDecisionLog, type PaperState,
} from './agent.ts';
import { renderReportHtml } from './report.ts';
import type { RiskVerdict, UniverseSnapshot } from './types.ts';

const usd = (x: number) => `$${x.toLocaleString('en-US', { maximumFractionDigits: 0 })}`;

async function riskScan(ds: DataSource, snapshot: UniverseSnapshot, intendedNotional: number): Promise<RiskVerdict[]> {
  const verdicts: RiskVerdict[] = [];
  for (const pool of snapshot.pools) {
    const candles = await ds.getCandles(pool.address);
    const last = candles[candles.length - 1];
    if (!last) continue;
    const info = await ds.getTokenInfo(pool.baseMint);
    const holders = await ds.getTopHolders(pool.baseMint);
    verdicts.push(checkPool({ pool, info, holders, reserveUsd: last.reserveUsd, intendedNotionalUsd: intendedNotional, t: last.t }));
  }
  return verdicts;
}

function printRiskPanel(snapshot: UniverseSnapshot, verdicts: RiskVerdict[]): void {
  console.log('\n── Risk panel (latest state) ─────────────────────────────────────');
  for (const v of verdicts) {
    const pool = snapshot.pools.find((p) => p.address === v.poolAddress);
    console.log(`  ${v.decision.toUpperCase().padEnd(5)} ${pool?.name ?? v.poolAddress}` +
      `${pool && !pool.alive ? ' [dead]' : ''} — ${v.reasons.join(' · ') || 'no flags'}`);
  }
}

async function main(): Promise<void> {
  const cmd = process.argv[2] ?? 'demo';
  const cfg = loadConfig();
  const ds = makeDataSource(cfg);
  const snapshot = await buildUniverse(ds, DEFAULT_FILTER);

  if (cmd === 'universe') {
    console.log(`Universe from ${snapshot.source}`);
    console.log(`  ${snapshot.pools.length} pools · ${survivorsOnly(snapshot).length} alive · ` +
      `${snapshot.pools.length - survivorsOnly(snapshot).length} dead · death rate ${(deathRate(snapshot) * 100).toFixed(0)}%`);
    for (const p of snapshot.pools) {
      console.log(`  ${p.alive ? 'ALIVE' : 'DEAD '} ${p.name.padEnd(14)} ${p.dex.padEnd(8)} created ${new Date(p.createdAt * 1000).toISOString().slice(0, 10)}`);
    }
    return;
  }

  if (cmd === 'risk') {
    const verdicts = await riskScan(ds, snapshot, DEFAULT_BACKTEST.startCash / DEFAULT_BACKTEST.topK);
    printRiskPanel(snapshot, verdicts);
    return;
  }

  if (cmd === 'backtest' || cmd === 'bias' || cmd === 'report' || cmd === 'demo') {
    const report = await runBiasReport(ds, snapshot, DEFAULT_BACKTEST);
    console.log(formatBiasReport(report));
    const verdicts = await riskScan(ds, snapshot, DEFAULT_BACKTEST.startCash / DEFAULT_BACKTEST.topK);
    printRiskPanel(snapshot, verdicts);

    if (cmd === 'report' || cmd === 'demo') {
      // One paper step against a scratch state so `demo` never pollutes the
      // live decision log. The dashboard shows the real accumulated log when
      // one exists, otherwise this step's entries.
      const scratchState = loadPaperState(join(cfg.dataDir, 'demo-paper.json'), DEFAULT_BACKTEST.startCash);
      const step = await runPaperStep(ds, snapshot, scratchState, DEFAULT_STRATEGY, DEFAULT_BACKTEST.startCash, cfg.mode);
      console.log('\n── Paper agent (one step, fixture "now") ─────────────────────────');
      for (const e of step.entries) console.log(`  ${e.kind.toUpperCase().padEnd(5)} ${e.detail}`);
      console.log(`  Paper equity: ${usd(step.equity)} (start ${usd(DEFAULT_BACKTEST.startCash)})`);

      const outDir = resolve(process.cwd(), 'out');
      mkdirSync(outDir, { recursive: true });
      const logPath = resolve(process.cwd(), 'decision-log.jsonl');
      const logEntries = existsSync(logPath) ? readDecisionLog(logPath) : [];
      const logCheck = logEntries.length ? verifyDecisionLog(logPath) : null;
      const paperEntries = logEntries.length ? logEntries : step.entries;
      const paperLogNote = logEntries.length
        ? `Showing the accumulated decision log (${logEntries.length} entries, ` +
          `hash chain ${logCheck?.ok ? 'verified OK' : 'FAILED — see npm run verify'}) — ` +
          `not the one-off demo step above.`
        : undefined;
      if (process.argv.includes('--json')) {
        const reportJson = {
          generatedAt: new Date().toISOString(),
          mode: cfg.mode,
          source: snapshot.source,
          universe: { size: report.universeSize, survivors: report.survivorCount, deathRate: report.deathRate },
          full: { totalReturn: report.full.totalReturn, finalEquity: report.full.finalEquity, maxDrawdown: report.full.maxDrawdown, sharpe: report.full.sharpe, winRate: report.full.winRate, tradeCount: report.full.tradeCount, totalFeesUsd: report.full.totalFeesUsd, totalSlippageUsd: report.full.totalSlippageUsd, equityCurve: report.full.equityCurve },
          survivors: { totalReturn: report.survivors.totalReturn, finalEquity: report.survivors.finalEquity, maxDrawdown: report.survivors.maxDrawdown, sharpe: report.survivors.sharpe, winRate: report.survivors.winRate, tradeCount: report.survivors.tradeCount, totalFeesUsd: report.survivors.totalFeesUsd, totalSlippageUsd: report.survivors.totalSlippageUsd, equityCurve: report.survivors.equityCurve },
          returnInflation: report.returnInflation,
          drawdownHidden: report.drawdownHidden,
          risk: verdicts.map((v) => ({ pool: snapshot.pools.find((p) => p.address === v.poolAddress)?.name ?? v.poolAddress, decision: v.decision, reasons: v.reasons })),
          paper: paperEntries.slice(-12),
        };
        writeFileSync(join(outDir, 'report.json'), JSON.stringify(reportJson, null, 1));
        console.log(`  Machine-readable report written to out/report.json`);
      }
      const html = renderReportHtml({
        bias: report, snapshot, verdicts, paperEntries, generatedAt: new Date(), paperLogNote,
      });
      writeFileSync(join(outDir, 'report.html'), html);
      console.log(`\n  Dashboard written to out/report.html`);
    }
    return;
  }

  if (cmd === 'verify') {
    const logPath = resolve(process.cwd(), 'decision-log.jsonl');
    if (!existsSync(logPath)) {
      console.log('No decision log yet — run `npm run agent:once` first.');
      return;
    }
    const res = verifyDecisionLog(logPath);
    console.log(`Decision log: ${res.entries} entries, hash chain ${res.ok ? 'VERIFIED OK' : 'FAILED'}`);
    for (const e of res.errors) console.log(`  ✗ ${e}`);
    if (!res.ok) process.exitCode = 1;
    return;
  }

  if (cmd === 'agent') {
    const statePath = join(cfg.dataDir, 'paper-portfolio.json');
    const logPath = resolve(process.cwd(), 'decision-log.jsonl');
    const flag = (name: string): string | undefined => {
      const i = process.argv.indexOf(name);
      return i >= 0 ? process.argv[i + 1] : undefined;
    };

    if (process.argv.includes('--loop')) {
      const intervalMin = Number(flag('--interval-min') ?? 60);
      const steps = flag('--steps') ? Number(flag('--steps')) : undefined;
      console.log(`Paper agent loop: one step every ${intervalMin} min, mode ${cfg.mode}` +
        (steps ? `, ${steps} step(s)` : ', until stopped') + '. Ctrl-C to stop.');
      const res = await runHourlyLoop({
        ds, snapshot, statePath, logPath, mode: cfg.mode,
        intervalMs: intervalMin * 60_000, maxSteps: steps,
        onTick: (t) => console.log(
          `[step ${t.step}] ${new Date(t.now * 1000).toISOString().slice(0, 10)} · ` +
          `${t.appended ? 'logged' : 'skipped'} · ${t.reason} · equity ${usd(t.equity)}`),
      });
      console.log(`Loop ended: ${res.stepsRun} step(s), ${res.appended} logged, ${res.skipped} skipped (no new data).`);
      return;
    }

    const state = loadPaperState(statePath, DEFAULT_BACKTEST.startCash);
    const draft: PaperState = JSON.parse(JSON.stringify(state)) as PaperState;
    const step = await runPaperStep(ds, snapshot, draft, DEFAULT_STRATEGY, DEFAULT_BACKTEST.startCash, cfg.mode);
    const res = appendIfNew(logPath, step.entries, step.now);
    if (res.appended) savePaperState(statePath, draft); // no state change without a logged decision
    for (const e of step.entries) console.log(`${e.kind.toUpperCase().padEnd(5)} ${e.detail}`);
    console.log(`Paper equity: ${usd(step.equity)} · ${res.reason}`);
    return;
  }

  console.error(`unknown command: ${cmd}`);
  process.exitCode = 1;
}

main().catch((err) => { console.error(err); process.exitCode = 1; });
