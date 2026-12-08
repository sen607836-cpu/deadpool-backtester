// Explicit cost model. Every number a backtest reports is net of these costs,
// and both are printed next to every result. Deliberately simple and stated
// in the README so a judge can re-derive any figure by hand:
//
//   fee      = notional * poolFeeTier                       (paid in cash)
//   impact   = notional / (reserveUsd + notional)           (constant-product
//              style price impact against the pool's reserves)
//   buy fill = close * (1 + impact),  sell fill = close * (1 - impact)
//   slippageUsd ≈ notional * impact

export function feeCost(notionalUsd: number, feeTier: number): number {
  return notionalUsd * feeTier;
}

export function priceImpact(notionalUsd: number, reserveUsd: number): number {
  if (reserveUsd <= 0) return 1; // no liquidity: total impact
  return notionalUsd / (reserveUsd + notionalUsd);
}

export function buyFillPrice(close: number, notionalUsd: number, reserveUsd: number): number {
  return close * (1 + priceImpact(notionalUsd, reserveUsd));
}

export function sellFillPrice(close: number, notionalUsd: number, reserveUsd: number): number {
  return close * (1 - priceImpact(notionalUsd, reserveUsd));
}

export function slippageCost(notionalUsd: number, reserveUsd: number): number {
  return notionalUsd * priceImpact(notionalUsd, reserveUsd);
}
