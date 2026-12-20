# Solana Hourly Regime Bot

[![make.fun](https://make.fun/badge/u-vinzsenzo-hourly-solana-trading-5475075b.svg)](https://make.fun/competitions/u-vinzsenzo-hourly-solana-trading-5475075b)
[![rank](https://make.fun/badge/u-vinzsenzo-hourly-solana-trading-5475075b/janiyabautista613/solana-hourly-regime-dec20/rank.svg)](https://make.fun/competitions/u-vinzsenzo-hourly-solana-trading-5475075b)
[![reward](https://make.fun/badge/u-vinzsenzo-hourly-solana-trading-5475075b/janiyabautista613/solana-hourly-regime-dec20/reward.svg)](https://make.fun/competitions/u-vinzsenzo-hourly-solana-trading-5475075b)

An hourly, long-only trading bot for the make.fun `solana-bars-1h` template: seven Solana
assets (FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH, WIF), $10,000 paper capital, orders
filled at the next bar's open, scored on net PnL over 72 hourly bars with at least
8 trades and at most 25% drawdown. An entry must beat equal-weight buy-and-hold to be
paid, so the strategy is designed around that bar.

## Strategy

The seven assets are highly correlated, so over 72 hours the biggest lever is total
exposure, not asset selection. Buy-and-hold is 100% invested throughout: it wins big in
a rally and bleeds in a slide.

- **Regime-scaled exposure.** The liquid majors (SOL, JITOSOL, WETH) vote with two trend
  tests — 24h return and 6h/24h moving-average ratio. Both up: 100% invested. Both down:
  ~45%. Split: 75%. Breadth across all seven assets and a volatility spike adjust this
  slightly, and a drawdown guard cuts exposure if the book falls 7–10% from its peak.
- **Near-equal weights with a mild contrarian tilt.** Within the exposure budget, weights
  start equal (periodic equal-weight rebalancing harvests cross-sectional dispersion)
  and tilt toward recent 6–24h laggards, z-scored across the universe and kept small.
  When risk-off, a low-volatility tilt is added.
- **Turnover control.** A round trip costs roughly 30–60 bps (10 bps fee, 5 bps
  slippage, pool-depth impact), so the bot rebalances every 12 bars — or after 6 bars if
  the regime exposure has moved by 30 points — and only touches positions at least
  ~1.2% of equity away from target. Targets cap at 24% per symbol (under the 25% cap,
  leaving room for the fill bar to move).
- **Protocol handling.** Sell proceeds land at the next open, so a rebalance needing
  sells sends sells first and buys on the following batch, sized from cash on hand and
  weight room. Warm-up bars are read for history but never traded. With no warm-up, the
  bot invests 85–90% immediately and switches to the full regime logic once 24 bars of
  history exist. No new buys are opened in the last few bars of a 72-bar window.
- **Deterministic.** No clock, no randomness, stable ordering — two executions produce
  identical order logs.

## Layout

- `main.ts` — the bot (run by the grader as `node /bot/main.ts`).
- `vendor/makefun-bars.ts` — the kit SDK, byte-identical copy.
- `tests/simulate.mjs` — exact-artifact simulator: spawns the bot, speaks
  bars-replay/v1, fills at next open with fee + slippage + pool impact, and compares
  against buy-and-hold. Run `node tests/simulate.mjs` for a synthetic tape, or
  `MAKEFUN_KIT=<kit dir> node tests/simulate.mjs` to replay the kit's dev bars on
  rolling 72-bar windows.

## Dev-window check (approximate fills)

On rolling 72-bar windows of the kit dev data the bot lost less than buy-and-hold in the
falling windows (e.g. −$303 vs −$509, −$222 vs −$312) and lagged it in the one rising
window (+$64 vs +$382) — the known cost of a trend gate that de-risks after a slide.
Max drawdown stayed under 3.5% and every window made 43+ trades, comfortably inside the
guardrails. These are in-sample dev numbers, not a promise about the forward window.

## License

MIT — see `LICENSE`.
