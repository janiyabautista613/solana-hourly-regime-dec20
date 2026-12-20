// SPDX-License-Identifier: MIT
// Hourly Solana regime bot (make.fun bars-replay/v1).
//
// Idea, in one paragraph: over a 72-hour long-only window the biggest lever is not which of
// seven highly-correlated Solana assets you pick, it is how much of the book is invested at
// all. Buy-and-hold is 100% invested the whole window, so it wins big in a rally and bleeds
// in a slide. This bot keeps a near-equal-weight book (equal weight rebalanced is itself a
// mild contrarian harvester) but scales total exposure by a majors-led trend regime:
// full exposure when the liquid majors (SOL/JITOSOL/WETH) are trending up on both a 24h
// return and a 6h/24h moving-average test, ~45% when both tests fail, in between when they
// disagree. A small cross-sectional tilt overweights recent laggards (hourly crypto
// cross-sections mean-revert more than they trend at 6-24h horizons, and the tilt is kept
// deliberately small so turnover stays cheap), and a low-volatility tilt is added when
// risk-off. Rebalances happen every 12 bars, or after 6 bars if the regime exposure has
// moved a lot, and only for positions at least ~1.2% of equity away from target, because
// a round trip costs roughly 30-60 bps (10 bps fee + 5 bps slippage + pool impact) and
// churn is the easiest way to lose to buy-and-hold. A drawdown guard cuts exposure if the
// book falls 7-10% from its peak, well inside the 25% guardrail.
//
// Protocol notes: orders decided on a batch fill at the next bar's open (latency 1), and
// sell proceeds only land then, so a rebalance that needs sells sends the sells first and
// the buys on the following batch. Targets are capped at 24% (under the 25% weight cap,
// leaving room for the fill bar to move) and buys are capped by cash and weight room.
// Everything is deterministic: no clock, no randomness, stable symbol order.

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const MAX_SLIPPAGE_BPS = 120;
const REBALANCE_BARS = 12;
const REGIME_CHECK_BARS = 6;
const MAX_TARGET_WEIGHT = 0.24;
const MAJORS = ['SOL', 'JITOSOL', 'WETH'];

const closes = new Map<string, number[]>();
let lastTradeScored = -1_000;
let lastExposure = -1;
let peakEquity = 0n;
let tradesSent = 0;
let pendingTarget: Map<string, number> | null = null;

const clamp = (x: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, x));
const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);
const median = (xs: number[]) => {
  if (!xs.length) return 0;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)]!;
};

interface Features {
  r3: number;
  r6: number;
  r24: number;
  maRatio: number;
  vol: number;
}

function features(symbol: string): Features {
  const c = closes.get(symbol) ?? [];
  const n = c.length;
  const ret = (k: number) => (n > k && c[n - 1 - k]! > 0 ? c[n - 1]! / c[n - 1 - k]! - 1 : 0);
  const ma = (k: number) => mean(c.slice(-Math.min(k, n)));
  const lr: number[] = [];
  for (let i = Math.max(1, n - 24); i < n; i++) lr.push(Math.log(c[i]! / c[i - 1]!));
  const m = mean(lr);
  const vol = lr.length > 2 ? Math.sqrt(mean(lr.map((x) => (x - m) ** 2))) : 0.008;
  const ma24 = ma(24);
  return { r3: ret(3), r6: ret(6), r24: ret(24), maRatio: ma24 > 0 ? ma(6) / ma24 - 1 : 0, vol };
}

/** Target weights (fractions of equity) plus the exposure they sum to. */
function targetWeights(state: BarsState, drawdown: number): { weights: Map<string, number>; exposure: number } {
  const symbols = state.hello.symbols.map((s) => s.symbol).filter((s) => state.close(s) !== null);
  const f = new Map(symbols.map((s) => [s, features(s)]));
  const history = Math.max(0, ...symbols.map((s) => (closes.get(s) ?? []).length));

  let exposure: number;
  if (history < 25) {
    // No (or short) warm-up: get mostly invested immediately so a rally is not missed,
    // but keep a cash buffer until the 24h trend tests have data.
    exposure = history < 7 ? 0.85 : 0.9;
  } else {
    const majors = MAJORS.filter((s) => f.has(s));
    const leaders = majors.length ? majors : symbols;
    const majorsR24 = mean(leaders.map((s) => f.get(s)!.r24));
    const majorsMa = mean(leaders.map((s) => f.get(s)!.maRatio));
    const breadth = symbols.filter((s) => f.get(s)!.r24 > 0).length / Math.max(1, symbols.length);
    const upTests = (majorsR24 > 0 ? 1 : 0) + (majorsMa > 0 ? 1 : 0);
    exposure = [0.45, 0.75, 1.0][upTests]!;
    if (breadth >= 5 / 7 && upTests >= 1) exposure = Math.min(1, exposure + 0.1);
    if (breadth <= 1 / 7) exposure *= 0.85;
    if (median(symbols.map((s) => f.get(s)!.vol)) > 0.016) exposure *= 0.8;
  }
  if (drawdown > 0.1) exposure = Math.min(exposure, 0.35);
  else if (drawdown > 0.07) exposure = Math.min(exposure, 0.55);

  // Cross-sectional tilt: overweight laggards, underweight extended names. Scores are
  // z-scored across the universe so the tilt size is comparable in calm and wild tapes.
  const rawScore = new Map(symbols.map((s) => [s, -(0.55 * f.get(s)!.r6 + 0.45 * f.get(s)!.r24)]));
  const scoreMean = mean([...rawScore.values()]);
  const scoreSd = Math.sqrt(mean([...rawScore.values()].map((x) => (x - scoreMean) ** 2))) || 1;
  const medVol = median(symbols.map((s) => f.get(s)!.vol));
  const raw = new Map<string, number>();
  for (const s of symbols) {
    const z = clamp((rawScore.get(s)! - scoreMean) / scoreSd, -2, 2);
    let w = Math.exp(0.18 * z);
    if (exposure < 0.6) w *= Math.exp(clamp(-8 * (f.get(s)!.vol - medVol), -0.25, 0.25));
    raw.set(s, w);
  }

  // Normalise to the exposure, respecting the per-symbol cap, redistributing excess.
  const weights = new Map(symbols.map((s) => [s, 0]));
  let remaining = exposure;
  let active = [...symbols];
  for (let round = 0; round < 4 && active.length && remaining > 1e-9; round++) {
    const total = active.reduce((a, s) => a + raw.get(s)!, 0);
    const next: string[] = [];
    let spent = 0;
    for (const s of active) {
      const want = (remaining * raw.get(s)!) / total;
      const room = MAX_TARGET_WEIGHT - weights.get(s)!;
      const give = Math.min(want, room);
      weights.set(s, weights.get(s)! + give);
      spent += give;
      if (want > room + 1e-9) {
        // capped; leave the active set
      } else {
        next.push(s);
      }
    }
    remaining -= spent;
    if (next.length === active.length) break;
    active = next;
  }
  return { weights, exposure };
}

function sellOrders(state: BarsState, weights: Map<string, number>, thresholdUsd: number): OrderInput[] {
  const equityUsd = Number(state.equity) / 1e6;
  const orders: OrderInput[] = [];
  for (const [symbol, pos] of state.positions) {
    const currentUsd = Number(state.value(symbol, pos.qty)) / 1e6;
    const targetUsd = (weights.get(symbol) ?? 0) * equityUsd;
    const excess = currentUsd - targetUsd;
    if (excess > thresholdUsd && currentUsd > 0) {
      const fraction = clamp(excess / currentUsd, 0, 1);
      const qty = (pos.qty * BigInt(Math.floor(fraction * 1e9))) / 1_000_000_000n;
      if (qty > 0n) orders.push({ side: 'sell', symbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
    }
  }
  return orders;
}

function buyOrders(state: BarsState, weights: Map<string, number>, thresholdUsd: number): OrderInput[] {
  const equityUsd = Number(state.equity) / 1e6;
  const minNotional = Number(BigInt(state.hello.fees.min_notional_quote_units)) / 1e6;
  const wants: { symbol: string; usd: number }[] = [];
  for (const [symbol, weight] of weights) {
    const pos = state.positions.get(symbol);
    const currentUsd = pos ? Number(state.value(symbol, pos.qty)) / 1e6 : 0;
    const shortfall = weight * equityUsd - currentUsd;
    if (shortfall > thresholdUsd) wants.push({ symbol, usd: shortfall });
  }
  if (!wants.length) return [];
  // Never promise more than the cash on hand (sell proceeds from the previous batch have
  // landed by the time pending buys run; same-batch sells are never relied on).
  const cashUsd = (Number(state.cash) / 1e6) * 0.995;
  const totalWant = wants.reduce((a, w) => a + w.usd, 0);
  const scale = totalWant > cashUsd ? cashUsd / totalWant : 1;
  const orders: OrderInput[] = [];
  for (const { symbol, usd } of wants) {
    const roomUsd = (Number(state.weightRoom(symbol)) / 1e6) * 0.98;
    const spend = Math.min(usd * scale, roomUsd);
    if (spend >= Math.max(minNotional, 25)) {
      orders.push({
        side: 'buy',
        symbol,
        notional_quote_units: BigInt(Math.floor(spend * 1e6)),
        max_slippage_bps: MAX_SLIPPAGE_BPS,
      });
    }
  }
  return orders.slice(0, state.hello.caps.max_orders_per_bar);
}

await runBars({
  onBatch(state, batch) {
    for (const bar of batch.bars) {
      const list = closes.get(bar.symbol) ?? [];
      list.push(Number(BigInt(bar.c)));
      closes.set(bar.symbol, list);
    }
    if (state.warmingUp) return [];
    if (state.equity > peakEquity) peakEquity = state.equity;
    const drawdown = peakEquity > 0n ? 1 - Number(state.equity) / Number(peakEquity) : 0;
    const scored = batch.seq - state.warmupBars;
    const equityUsd = Number(state.equity) / 1e6;

    if (pendingTarget) {
      const weights = pendingTarget;
      pendingTarget = null;
      const orders = scored >= 68 ? [] : buyOrders(state, weights, Math.max(60, equityUsd * 0.006));
      tradesSent += orders.length;
      return orders;
    }

    const { weights, exposure } = targetWeights(state, drawdown);
    const sinceTrade = scored - lastTradeScored;
    const regimeShift = lastExposure >= 0 && Math.abs(exposure - lastExposure) >= 0.3;
    const due =
      lastTradeScored < 0 ||
      sinceTrade >= REBALANCE_BARS ||
      (regimeShift && sinceTrade >= REGIME_CHECK_BARS) ||
      (drawdown > 0.1 && sinceTrade >= REGIME_CHECK_BARS);
    if (!due) return [];

    // Late in a 72-bar window, stop opening new risk; existing positions flatten at the end.
    const threshold = Math.max(120, equityUsd * 0.012);
    const sells = sellOrders(state, weights, threshold);
    lastTradeScored = scored;
    lastExposure = exposure;
    if (sells.length) {
      pendingTarget = weights;
      tradesSent += sells.length;
      return sells.slice(0, state.hello.caps.max_orders_per_bar);
    }
    const orders = scored >= 68 ? [] : buyOrders(state, weights, threshold);
    tradesSent += orders.length;
    // Guardrail insurance: if somehow fewer than 8 trades have been sent by bar 54
    // (e.g. fills were rejected), force a small rotation next check.
    if (scored >= 54 && tradesSent < 8) lastTradeScored = scored - REBALANCE_BARS;
    return orders;
  },
});
