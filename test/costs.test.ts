// Hand-checkable unit tests for the cost model. Every expected value below
// can be re-derived with a pocket calculator from the formulas in src/costs.ts.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buyFillPrice, feeCost, priceImpact, sellFillPrice, slippageCost } from '../src/costs.ts';

const close = (a: number, b: number, eps = 1e-9) => Math.abs(a - b) < eps;

test('fee = notional * feeTier', () => {
  assert.ok(close(feeCost(1000, 0.0025), 2.5));       // $1,000 at 25 bps = $2.50
  assert.ok(close(feeCost(10_000, 0.01), 100));       // pump.fun-style 1% tier
  assert.ok(close(feeCost(0, 0.0025), 0));
});

test('price impact = notional / (reserves + notional)', () => {
  // $1,000 into a $100,000 pool: 1000/101000 = 0.990099...%
  assert.ok(close(priceImpact(1000, 100_000), 1000 / 101_000, 1e-12));
  // at the 2%-of-reserves position cap: 0.02/1.02 = 1.9608%
  assert.ok(close(priceImpact(2000, 100_000), 0.02 / 1.02, 1e-12));
  // no liquidity at all -> total impact
  assert.equal(priceImpact(500, 0), 1);
});

test('fill prices move against the trader by the impact', () => {
  const impact = 1000 / 101_000;
  assert.ok(close(buyFillPrice(2, 1000, 100_000), 2 * (1 + impact), 1e-12));
  assert.ok(close(sellFillPrice(2, 1000, 100_000), 2 * (1 - impact), 1e-12));
  assert.ok(close(slippageCost(1000, 100_000), 1000 * impact, 1e-9)); // ≈ $9.90
});
