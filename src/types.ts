// Shared types for DeadPool. Plain interfaces only (Node type-stripping safe).

export interface Candle {
  /** unix seconds, start of the period */
  t: number;
  o: number; h: number; l: number; c: number;
  /** traded volume in USD over the period */
  v: number;
  /** pool reserves in USD at period end (point-in-time liquidity) */
  reserveUsd: number;
}

export interface PoolMeta {
  address: string;
  name: string;
  dex: string;               // raydium | orca | meteora | pumpfun | ...
  baseMint: string;
  quoteMint: string;
  createdAt: number;         // unix seconds
  /** pool fee tier as a fraction, e.g. 0.0025 = 25 bps */
  feeTier: number;
  /** tagged from CURRENT state: reserves/volume today. Using this to filter a
      historical backtest is exactly the survivorship bias we measure. */
  alive: boolean;
  deathAt?: number;          // first timestamp after which the pool never traded again
}

export interface UniverseSnapshot {
  asOf: number;              // unix seconds the snapshot describes
  source: string;            // provenance string for reports
  pools: PoolMeta[];
}

export interface TokenRiskInfo {
  mint: string;
  symbol: string;
  /** null = authority renounced/none; string = a live authority address */
  mintAuthority: string | null;
  freezeAuthority: string | null;
  /** GeckoTerminal/CoinGecko trust score 0..100, null if unknown */
  gtScore: number | null;
  holderCount: number | null;
}

export interface HolderEntry {
  address: string;
  /** share of supply held, 0..1 */
  pct: number;
}

export type RiskDecision = 'pass' | 'veto' | 'cap';

export interface RiskVerdict {
  poolAddress: string;
  mint: string;
  decision: RiskDecision;
  /** hard cap on position notional in USD implied by the liquidity rule */
  maxNotionalUsd: number;
  reasons: string[];
  /** decision timestamp (unix seconds), set when logged by backtest/agent */
  t?: number;
}

export interface Trade {
  t: number;
  poolAddress: string;
  side: 'buy' | 'sell';
  notionalUsd: number;       // intended notional before costs
  fillPrice: number;         // effective price after price impact
  tokenAmount: number;
  feeUsd: number;
  slippageUsd: number;
}

export interface BacktestResult {
  label: string;
  startCash: number;
  finalEquity: number;
  totalReturn: number;       // fraction
  maxDrawdown: number;       // fraction, >= 0
  sharpe: number;            // annualised, daily returns, sqrt(365)
  winRate: number;           // fraction of closed trades with pnl > 0
  tradeCount: number;
  totalFeesUsd: number;
  totalSlippageUsd: number;
  equityCurve: { t: number; equity: number }[];
  trades: Trade[];
  vetoes: RiskVerdict[];
}
