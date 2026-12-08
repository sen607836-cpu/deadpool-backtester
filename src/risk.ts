// Risk layer. Every pool the strategy touches is checked; hard flags veto the
// trade in BOTH backtest and paper modes, and every verdict (pass / cap /
// veto) is returned with human-readable reasons so it can be logged and shown
// on the dashboard. Rules are explicit constants, stated in the README.
//
// Data: token info (mint/freeze authority, GT score) + top holders, both from
// CoinGecko. Unknown data is flagged as a warning, never silently passed.

import type { HolderEntry, PoolMeta, RiskVerdict, TokenRiskInfo } from './types.ts';

export const RISK_RULES = {
  /** freeze authority live AND top-10 holders own >= this share -> veto */
  freezeConcentrationVeto: 0.60,
  /** mint authority live AND top-10 holders own >= this share -> veto */
  mintConcentrationVeto: 0.70,
  /** pools thinner than this (USD reserves, point-in-time) -> veto */
  thinLiquidityUsd: 25_000,
  /** hard position cap: never more than this share of pool reserves */
  maxPositionPctOfReserves: 0.02,
  /** GT score below this -> warning */
  gtScoreWarn: 40,
  /** top-10 concentration above this (without authority flags) -> warning */
  concentrationWarn: 0.40,
} as const;

export function top10Concentration(holders: HolderEntry[]): number | null {
  if (holders.length === 0) return null;
  const sorted = [...holders].sort((a, b) => b.pct - a.pct).slice(0, 10);
  return sorted.reduce((s, h) => s + h.pct, 0);
}

export function checkPool(args: {
  pool: PoolMeta;
  info: TokenRiskInfo;
  holders: HolderEntry[];
  /** point-in-time reserves (from the candle at decision time) */
  reserveUsd: number;
  intendedNotionalUsd: number;
  t?: number;
}): RiskVerdict {
  const { pool, info, holders, reserveUsd, intendedNotionalUsd } = args;
  const reasons: string[] = [];
  let veto = false;

  const conc = top10Concentration(holders);
  const maxNotionalUsd = RISK_RULES.maxPositionPctOfReserves * reserveUsd;

  if (info.freezeAuthority && conc !== null && conc >= RISK_RULES.freezeConcentrationVeto) {
    veto = true;
    reasons.push(
      `VETO: freeze authority is live and top-10 holders control ${(conc * 100).toFixed(1)}% of supply ` +
      `(>= ${(RISK_RULES.freezeConcentrationVeto * 100).toFixed(0)}%): holders can be frozen while insiders dominate supply`);
  }
  if (info.mintAuthority && conc !== null && conc >= RISK_RULES.mintConcentrationVeto) {
    veto = true;
    reasons.push(
      `VETO: mint authority is live and top-10 holders control ${(conc * 100).toFixed(1)}% of supply ` +
      `(>= ${(RISK_RULES.mintConcentrationVeto * 100).toFixed(0)}%): supply can be inflated by a concentrated insider set`);
  }
  if (reserveUsd < RISK_RULES.thinLiquidityUsd) {
    veto = true;
    reasons.push(
      `VETO: pool reserves $${Math.round(reserveUsd).toLocaleString('en-US')} below thin-liquidity floor ` +
      `$${RISK_RULES.thinLiquidityUsd.toLocaleString('en-US')}`);
  }

  // Warnings (do not block, always surfaced).
  if (info.mintAuthority) reasons.push('warn: mint authority is live (supply can be inflated)');
  if (info.freezeAuthority) reasons.push('warn: freeze authority is live (holder balances can be frozen)');
  if (conc === null) reasons.push('warn: holder distribution unknown (no top-holder data)');
  else if (conc >= RISK_RULES.concentrationWarn) {
    reasons.push(`warn: top-10 holder concentration ${(conc * 100).toFixed(1)}%`);
  }
  if (info.gtScore === null) reasons.push('warn: GT score unknown');
  else if (info.gtScore < RISK_RULES.gtScoreWarn) {
    reasons.push(`warn: GT score ${info.gtScore} below ${RISK_RULES.gtScoreWarn}`);
  }

  let decision: RiskVerdict['decision'] = 'pass';
  if (veto) decision = 'veto';
  else if (intendedNotionalUsd > maxNotionalUsd) {
    decision = 'cap';
    reasons.push(
      `capped: intended position $${Math.round(intendedNotionalUsd).toLocaleString('en-US')} exceeds ` +
      `${(RISK_RULES.maxPositionPctOfReserves * 100).toFixed(0)}% of pool reserves; capped at $${Math.round(maxNotionalUsd).toLocaleString('en-US')}`);
  }

  return { poolAddress: pool.address, mint: pool.baseMint, decision, maxNotionalUsd, reasons, t: args.t };
}
