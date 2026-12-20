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

The seven assets are highly correlated, so over 72 hours two levers matter most:
how much of the book is invested, and whether it concentrates on the assets leading
the tape. Buy-and-hold is 100% invested from bar 0: it wins a rally by construction
and bleeds through a slide.

- **Regime-scaled exposure.** The liquid majors (SOL, JITOSOL, WETH) vote with two
  trend tests — 24h return and 6h/24h moving-average ratio. Both up: 100% invested.
  Both down: ~45%. Split: 75%. Breadth across all seven assets and a volatility spike
  adjust this slightly, and a drawdown guard cuts exposure if the book falls 7–10%
  from its peak.
- **Patient first entry.** With no warm-up history the bot waits for the first 24 bars
  before entering: buying blind at bar 0 is buy-and-hold with extra fees, while a day
  of tape reveals the regime and the leaders. With a warm-up it enters immediately.
- **Momentum-tilted weights.** Within the exposure budget, weights tilt toward
  risk-adjusted 12–24h momentum leaders (z-scored across the universe, with a small
  penalty for a vertical last 3 hours), capped at 23.5% per symbol under the 25% cap.
  No symbol is dropped to zero, so rotations are trims/adds, not full exits. When
  risk-off, a low-volatility tilt is added.
- **Turnover control.** A round trip costs roughly 30–60 bps (10 bps fee, 5 bps
  slippage, pool-depth impact), so the bot rebalances every 24 bars — earlier only if
  the regime exposure jumps 30+ points or drawdown passes 10% — and only touches
  positions at least ~1.2% of equity away from target.
- **Protocol handling.** Sell proceeds land at the next open, so a rebalance needing
  sells sends sells first and buys on the following batch, sized from cash on hand and
  weight room. Warm-up bars are read for history but never traded.
- **Deterministic.** No clock, no randomness, stable ordering — two executions produce
  identical order logs (verified by the kit's local grader, byte for byte).

## Layout

- `main.ts` — the bot (run by the grader as `node /bot/main.ts`).
- `vendor/makefun-bars.ts` — the kit SDK, byte-identical copy.
- `tests/simulate.mjs` — exact-artifact simulator: spawns the bot, speaks
  bars-replay/v1, fills at next open with fee + slippage + pool impact, and compares
  against buy-and-hold. `node tests/simulate.mjs` runs a synthetic tape;
  `MAKEFUN_KIT=<kit dir> node tests/simulate.mjs` replays fresh 72-bar windows of the
  kit's dev bars.

## Dev-window check

Kit local grader (`grade-local --driver process`) on the full dev window: net PnL
−$252 vs buy-and-hold's −$869, 44 trades, max drawdown 4.6%, guardrails met, two
executions reproduced byte for byte. On fresh 72-bar dev windows the bot beat
buy-and-hold in four of five (the exception was a flat window where waiting cost
more than the slide it avoided). In a synthetic rally it captures most of the move
(+$1,213 vs buy-and-hold +$1,671) — the known cost of a trend gate. These are
in-sample dev numbers, not a promise about the forward window.

## License

MIT — see `LICENSE`.
