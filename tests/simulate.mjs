// SPDX-License-Identifier: MIT
// Exact-artifact simulator: spawns `node main.ts`, speaks bars-replay/v1 to it, fills
// orders at the next bar's open with 10 bps fee + 5 bps slippage + pool-depth impact,
// and reports net PnL / trades / max drawdown versus an equal-weight buy-and-hold.
// With MAKEFUN_KIT=<kit dir> it replays the kit's dev bars on rolling 72-bar windows
// (64 warm-up bars before each); otherwise it runs a synthetic up/down tape.
import { spawn } from 'node:child_process';
import { readFileSync, existsSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const SYMBOLS = ['FARTCOIN', 'JITOSOL', 'POPCAT', 'RAY', 'SOL', 'WETH', 'WIF'];

function loadKitBars(kit) {
  const bars = {};
  for (const s of SYMBOLS) {
    const text = gunzipSync(readFileSync(join(kit, 'dataset', 'bars', `${s}.ndjson.gz`))).toString();
    bars[s] = text.trim().split('\n').map((l) => JSON.parse(l));
  }
  return bars;
}

function syntheticBars() {
  // Deterministic tape: 64 warm-up bars drifting down, then 72 scored bars rallying.
  const bars = {};
  SYMBOLS.forEach((s, si) => {
    bars[s] = [];
    let price = 1_000_000_000 + si * 100_000_000;
    for (let i = 0; i < 136; i++) {
      const drift = i < 64 ? -0.0015 : 0.0022;
      const wave = Math.sin(i / 5 + si) * 0.004;
      const o = price;
      price = Math.round(price * (1 + drift + wave));
      bars[s].push({
        t: 1793235600000 + i * 3600000, o: String(o), h: String(Math.max(o, price)),
        l: String(Math.min(o, price)), c: String(price), v: null,
        o_depth: ['3000000000000'], c_depth: ['3000000000000'],
      });
    }
  });
  return bars;
}

async function runWindow(bars, start, warmup = 64, scoredBars = 72) {
  const child = spawn('node', [join(ROOT, 'main.ts')], { stdio: ['pipe', 'pipe', 'inherit'] });
  let buffer = '';
  const replies = [];
  child.stdout.on('data', (d) => {
    buffer += d;
    let idx;
    while ((idx = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, idx);
      buffer = buffer.slice(idx + 1);
      if (line.trim()) replies.push(JSON.parse(line));
    }
  });
  const send = (obj) => child.stdin.write(JSON.stringify(obj) + '\n');
  const waitReply = async (seq) => {
    for (let i = 0; i < 500; i++) {
      const r = replies.find((x) => x.seq === seq);
      if (r) return r;
      await new Promise((res) => setTimeout(res, 10));
    }
    throw new Error(`no reply for seq ${seq}`);
  };

  send({
    type: 'hello', protocol: 'agent-fun/bars-replay/v1', seed: '1',
    symbols: SYMBOLS.map((symbol) => ({ symbol, mint: 'x', price_scale: 7, qty_scale: 6 })),
    capital: { quote: 'USDC', quote_scale: 6, quote_units: '10000000000' },
    bar_interval: '1h', first_close_ms: bars.SOL[start].t,
    caps: { max_open_positions: 10, max_orders_per_bar: 16, max_weight_bps: 2500, shorts: false, leverage: false },
    fees: { fee_bps: 10, slippage_bps: 5, min_notional_quote_units: '1000000' },
    latency_bars: 1, warmup_bars: warmup,
  });

  let cash = 10000;
  const qty = Object.fromEntries(SYMBOLS.map((s) => [s, 0])); // units
  let pending = [];
  let trades = 0;
  let peak = 10000;
  let maxDd = 0;
  const total = warmup + scoredBars;
  const priceUsd = (raw) => Number(raw) / 1e7;
  const impact = (bar, usd) => usd * bar.o_depth.reduce((a, d) => a + 1 / (Number(d) / 1e6), 0);

  for (let seq = 0; seq < total; seq++) {
    const i = start + seq;
    const fills = [];
    if (seq >= warmup) {
      for (const order of pending) {
        const bar = bars[order.symbol][i];
        const open = priceUsd(bar.o);
        if (order.side === 'buy') {
          const usd = Number(order.notional_quote_units) / 1e6;
          if (usd > cash + 1e-9 || usd < 1) { fills.push({ ...order, status: 'rejected' }); continue; }
          const cost = usd * (0.0015 + impact(bar, usd));
          qty[order.symbol] += (usd - cost) / open;
          cash -= usd;
        } else {
          const units = Math.min(Number(order.qty) / 1e6, qty[order.symbol]);
          const usd = units * open;
          if (usd < 1) { fills.push({ ...order, status: 'rejected' }); continue; }
          cash += usd - usd * (0.0015 + impact(bar, usd));
          qty[order.symbol] -= units;
        }
        trades++;
        fills.push({ ...order, status: 'filled' });
      }
    }
    pending = [];
    const equity = cash + SYMBOLS.reduce((a, s) => a + qty[s] * priceUsd(bars[s][i].c), 0);
    if (seq >= warmup) { peak = Math.max(peak, equity); maxDd = Math.max(maxDd, 1 - equity / peak); }
    send({
      type: 'batch', seq, t: bars.SOL[i].t,
      bars: SYMBOLS.map((s) => ({ symbol: s, ...bars[s][i] })),
      fills: fills.map((f) => ({
        client_id: f.client_id, symbol: f.symbol, side: f.side, status: f.status,
        reason: f.status === 'filled' ? null : 'insufficient_cash',
        decided_bar: seq - 1, fill_bar: seq, price: bars[f.symbol][i].o,
        qty: '0', notional_quote_units: '0', fee_quote_units: '0',
      })),
      account: {
        cash_quote_units: String(Math.round(cash * 1e6)),
        positions: SYMBOLS.filter((s) => qty[s] > 1e-12).map((s) => ({
          symbol: s, qty: String(Math.round(qty[s] * 1e6)), cost_quote_units: '0',
        })),
        equity_quote_units: String(Math.round(equity * 1e6)),
      },
    });
    const reply = await waitReply(seq);
    if (reply.type !== 'reply' || !Array.isArray(reply.orders)) throw new Error(`bad reply seq ${seq}`);
    if (seq < warmup && reply.orders.length) throw new Error(`orders during warmup seq ${seq}`);
    pending = reply.orders;
  }
  const last = start + total - 1;
  let finalEquity = cash;
  for (const s of SYMBOLS) {
    const usd = qty[s] * priceUsd(bars[s][last].c);
    if (usd > 1) { finalEquity += usd - usd * (0.0015 + impact(bars[s][last], usd)); trades++; }
    else finalEquity += usd;
  }
  send({ type: 'done', seq: total, reason: 'end_of_data', account: { cash_quote_units: '0', positions: [], equity_quote_units: String(Math.round(finalEquity * 1e6)) } });
  child.stdin.end();
  await new Promise((res) => child.on('close', res));

  // Buy-and-hold: equal slices bought at the first scored bar's next open, flattened at end.
  const buyIdx = start + warmup + 1;
  let bh = 0;
  for (const s of SYMBOLS) {
    const slice = 10000 / SYMBOLS.length;
    const units = (slice - slice * (0.0015 + impact(bars[s][buyIdx], slice))) / priceUsd(bars[s][buyIdx].o);
    const usd = units * priceUsd(bars[s][last].c);
    bh += usd - usd * (0.0015 + impact(bars[s][last], usd));
  }
  return { pnl: finalEquity - 10000, bhPnl: bh - 10000, trades, maxDd };
}

const kit = process.env.MAKEFUN_KIT;
const bars = kit && existsSync(kit) ? loadKitBars(kit) : syntheticBars();
const starts = kit ? [0, 16, 32, 48, 64] : [64];
let failures = 0;
for (const start of starts) {
  // Kit windows are fresh 72-bar windows with no warm-up, like the final phase;
  // the synthetic tape uses 64 warm-up bars before its scored window.
  const r = kit
    ? await runWindow(bars, start, 0, 72).catch((e) => ({ error: e.message }))
    : await runWindow(bars, 0, start, 72).catch((e) => ({ error: e.message }));
  if (r.error) { console.log(`start ${start}: ERROR ${r.error}`); failures++; continue; }
  console.log(`window@${start}: pnl $${r.pnl.toFixed(2)}  buy-hold $${r.bhPnl.toFixed(2)}  trades ${r.trades}  maxDD ${(r.maxDd * 100).toFixed(2)}%`);
  if (r.trades < 8) { console.log('  FAIL: fewer than 8 trades'); failures++; }
  if (r.maxDd > 0.25) { console.log('  FAIL: drawdown over 25%'); failures++; }
}
process.exit(failures ? 1 : 0);
