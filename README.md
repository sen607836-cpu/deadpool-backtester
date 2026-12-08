# DeadPool — the survivorship-bias-free Solana DEX backtester

> Every Solana DEX backtest you've seen is lying to you, because it only tests
> pools that are still alive. DeadPool tests your strategy on the full universe
> CoinGecko remembers — **including the pools that died** — shows you exactly how
> much of your "edge" was survivorship bias, and then runs the surviving
> strategy live as a paper-trading agent with a public, append-only decision log.

Built for the **Superteam Long Tail Hackathon — Trading & Financial Markets
track (with CoinGecko data)**. Paper trading only; no real funds are touched.

## Quickstart (no API key needed)

Requires Node.js ≥ 22. There are **no dependencies to install** — the code runs
on Node's built-in TypeScript support and `fetch`.

```bash
npm run demo     # full pipeline on the bundled fixture dataset
npm test         # unit tests: cost math, risk rules, bias arithmetic
```

`npm run demo` prints the headline bias report, the risk panel, one
paper-agent step, and writes a static dashboard to `out/report.html`.

The bundled fixture dataset (`fixtures/`) is **synthetic** — generated locally
by `scripts/gen-fixtures.ts` (seeded PRNG, 10 archetype pools over 180 days,
40% of them dead) so judges can run everything offline. It is labelled as
synthetic in `fixtures/manifest.json` and in every report footer. Live mode
(below) replaces it with real CoinGecko data; nothing else changes.

## Live mode setup

1. Copy `.env.example` to `.env`.
2. Set `COINGECKO_MODE=live` and `COINGECKO_API_KEY=<your Analyst key>`.
   The key is sent only as the `x-cg-pro-api-key` header, is never logged,
   and must never be committed (a pre-commit hook in `.githooks/` greps staged
   changes for key-shaped strings; `.env` and `data/` are gitignored).
3. Run the same commands — responses are cached to disk under `data/cache/`
   (TTL configurable via `COINGECKO_CACHE_TTL_SEC`) with exponential backoff
   on HTTP 429.

## Commands

| Command | What it does |
|---|---|
| `npm run demo` | Bias report + risk panel + one paper step + HTML dashboard, on fixtures |
| `npm run universe` | Enumerate the pool universe (megafilter) and tag pools alive/dead |
| `npm run bias` | The survivorship-bias report: full universe vs survivors-only |
| `npm run risk` | Risk panel over the latest state of every pool in the universe |
| `npm run report` | Static HTML dashboard to `out/report.html` (+ `--json` also writes `out/report.json`) |
| `npm run agent:once` | One paper-trading step; appends to `decision-log.jsonl` if data is new |
| `npm run agent:loop` | Hourly loop: one paper step per hour until stopped (`--interval-min N --steps N`) |
| `npm run verify` | Verify the decision log's hash chain (fails if any line was edited) |
| `npm run screenshots` | Re-render `docs/screenshot-*.png` from `out/report.json` (needs Pillow) |

## How CoinGecko API is used

CoinGecko data is the product's backbone — specifically the parts only
CoinGecko provides: the retained history of **dead/delisted pools** and the
Analyst-only risk endpoints. All calls go through `src/client.ts` (disk cache
+ rate-limit backoff) behind a mode flag, so fixture and live runs share every
line of downstream logic.

| Endpoint | Used for |
|---|---|
| `GET /onchain/pools/megafilter` (Analyst) | Enumerate the Solana pool universe **including dead pools**, with point-in-time filters (creation date, DEX, liquidity) |
| `GET /onchain/networks/solana/pools/{pool}/ohlcv/{timeframe}` | Pool OHLCV (price, volume, reserves) that drives the backtest and the paper agent's marks |
| `GET /onchain/networks/solana/tokens/{mint}/info` | Risk layer: mint/freeze authority status, GT score, holder count |
| `GET /onchain/networks/solana/tokens/{mint}/top_holders` (Analyst) | Risk layer: top-10 holder concentration |

Every figure in a report can be traced to one of these endpoints plus the
parameters in the run config. Market data is attributed to CoinGecko wherever
it is shown (dashboard footer and this README), per CoinGecko's attribution
guide.

## How Solana is used

Everything traded, measured, or risk-checked here is Solana onchain data
(network `solana`): Raydium, Orca, Meteora and pump.fun pools; SPL token mints
and their mint/freeze authorities; holder distributions of Solana tokens. The
backtest universe, the risk vetoes, and the paper agent's fills are all priced
off real Solana pool state (reserves and OHLCV), and the risk layer's core
signals — a live mint authority, a live freeze authority, concentrated Solana
holders — are Solana-native token properties. Paper fills are simulated
against pool reserves with an explicit price-impact model; no wallet is
required and no transaction is signed.

## The numbers (so a judge can check them)

**Cost model** (`src/costs.ts`) — applied identically in backtests and paper
fills, and printed next to every result:

- Fee per trade = `notional × pool fee tier`
- Price impact = `notional / (reserves + notional)` (constant-product style);
  buys fill at `close × (1 + impact)`, sells at `close × (1 − impact)`
- Reported "slippage" ≈ `notional × impact`

**Strategy v1** (`src/strategy.ts`) — long-only momentum: at each weekly
rebalance, eligible pools (age ≥ 7d, point-in-time reserves ≥ $50k, volume ≥
$5k) are scored `0.5 × ret(7d) + 0.5 × ret(30d)` (7d only for younger pools);
the top 3 with positive score are held at equal weight, unfilled slots stay in
cash. Eligibility uses only data available at the decision time — no
look-ahead. The one exception, disclosed here and in the code: risk-layer
authority/holder data is current rather than historical (authorities rarely
change), and it is held constant across both bias runs so the delta stays
clean.

**Risk rules** (`src/risk.ts`) — hard vetoes, logged with reasons, applied in
backtest and paper modes alike:

- Freeze authority live **and** top-10 holders ≥ 60% of supply → veto
- Mint authority live **and** top-10 holders ≥ 70% of supply → veto
- Point-in-time reserves < $25,000 → veto (thin liquidity)
- Position size hard-capped at **2% of pool reserves** (cap, logged)
- Warnings (surfaced, not blocking): either authority live alone, top-10
  concentration ≥ 40%, GT score < 40, unknown holder/GT data

**The bias measurement** (`src/bias.ts`) — the identical engine, strategy,
dates and costs run on (a) the full universe and (b) survivors only. The delta
is the survivorship bias. We do not claim the strategy is profitable; we claim
the naive number is wrong.

## Paper-trading agent — hourly loop & decision log

The agent runs the same momentum strategy + risk layer as the backtest, live,
one step per hour, starting with $10,000 of paper cash. Two ways to run it —
they are interchangeable and can never double-log the same hour:

```bash
npm run agent:loop                    # long-running process, one step/hour
# or, from cron (recommended on a server):
0 * * * * cd /path/to/deadpool && npm run agent:once >> agent-cron.log 2>&1
```

Every step is appended to `decision-log.jsonl` — one JSON object per line,
append-only — so judges can audit the live record instead of trusting a
screenshot. Each entry carries:

| Field | Meaning |
|---|---|
| `ts` | Decision time (unix seconds, from the latest candle) |
| `kind` | `buy` / `sell` / `veto` / `cap` / `hold` / `info` |
| `poolAddress` | The Solana pool the decision concerns (null for `info`) |
| `detail` | Human-readable fill / veto summary |
| `verdict` | Full risk-layer verdict (decision + reasons) on veto/cap entries |
| `signal` | The momentum score (`score`, `retShort` 7d, `retLong` 30d) behind the call |
| `priceHash` | sha256 of the canonical price snapshot the step decided on (close + reserves per pool at `ts`) — any figure in the log can be re-derived from the data |
| `mode` | `fixture` (bundled synthetic dataset) or `live` (CoinGecko Analyst API) |
| `seq` / `prevHash` / `hash` | Hash chain over the log (append-only proof) |

Verify the log any time:

```bash
npm run verify   # "Decision log: N entries, hash chain VERIFIED OK"
```

Any edited, deleted or reordered line fails verification (the per-entry hash
no longer matches, or the chain breaks).

**One guard, by design:** a step is appended **only when the data timestamp
has advanced** past the last logged step. Re-running on unchanged data (the
fixture dataset is static, or two runs inside the same hour) is a no-op —
the portfolio state is not moved either, so state and log can never drift
apart. In fixture mode the loop therefore logs exactly one step and then
skips; the live record accrues once `COINGECKO_MODE=live` is set and fresh
candles arrive. The current log (fixture mode) holds the first real step:
3 buys on 2026-05-29, equity $9,969 after fees.

## Project layout

```
src/        client (CoinGecko + cache) · datasource (fixture/live) · universe
            strategy · backtest · costs · risk · bias · agent · report · cli
fixtures/   bundled synthetic dataset + manifest (judge mode, no key)
scripts/    gen-fixtures.ts · check-no-secrets.sh (pre-commit guard) ·
            render-screenshots.py (Pillow; draws docs/*.png from out/report.json)
test/       node:test — cost math, risk rules, hand-checkable bias arithmetic,
            agent log verifiability + hourly-loop guard
docs/       dashboard screenshots (regenerated with `npm run screenshots`)
data/       gitignored: live response cache + paper-portfolio state
decision-log.jsonl   append-only paper-agent record (created by `agent:once`)
```

## Screenshots

Rendered from the bundled fixture dataset (`npm run screenshots`; the VM has
no headless browser, so the PNGs are drawn with Pillow from the same
`out/report.json` the HTML dashboard is built from — identical numbers).
All three are labelled synthetic in their footers.

![Bias report: headline, equity curves, metrics](docs/screenshot-bias.png)

![Risk panel: vetoes and warnings per pool](docs/screenshot-risk.png)

![Paper-trading agent: latest decisions from the verified log](docs/screenshot-paper.png)

## Caveats

- Fixture results demonstrate the pipeline, not real market performance; live
  results depend on the data the Analyst key returns, and dead-pool OHLCV
  history may be thinner than the fixture's — the death rate we measure on
  real data is printed in the live report.
- Paper trading only. Nothing here is financial advice.

Data: [CoinGecko](https://www.coingecko.com).
