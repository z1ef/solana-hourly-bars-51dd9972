// Solana hourly bars bot: regime-switching mean reversion + momentum sleeve.
//
// Two sleeves share one book (long only, at most 5 positions, each at most 24% of equity):
//  - Mean reversion (default regime): buy a symbol whose 14-bar RSI (Cutler form) falls
//    under 26, sized by inverse volatility; exit on RSI recovery past 52, a 3.5% take
//    profit, a 4.5% stop, or 48 bars. In a crash regime (equal-weight index 24h log
//    return under -4.5%) entries need RSI under 25, size halves and the stop tightens
//    to 3%.
//  - Momentum (confirmed uptrend: index 24h and 48h log returns positive past 0.5% and
//    at least 5 of 7 symbols up over 12h): hold the top 4 symbols by volatility-adjusted
//    momentum at up to 24% each, add to winners past +1.5% up to the cap, exit on a 9%
//    trailing stop, a 24h return under -1.5%, or 66 bars. A mean-reversion position
//    that is up past its take profit while the uptrend holds converts to this sleeve
//    and rides instead of banking the small gain.
// Portfolio guardrails: equity drawdown past 5% halves new sizes; past 9% everything
// is sold and entries pause 18 bars. A trade-count fallback late in the window keeps
// the entry above the contest's 8-trade minimum. Everything is a pure function of the
// bars seen so far: no clock, no randomness, no network, so two runs agree byte for byte.

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const MAX_SLIPPAGE_BPS = 10_000;
const MICRO = 1_000_000;

// mean-reversion sleeve
const ENTRY_RSI = 26;
const ENTRY_RSI_CRASH = 25;
const EXIT_RSI = 52;
const TAKE_PROFIT = 0.035;
const STOP_LOSS = 0.045;
const STOP_LOSS_CRASH = 0.03;
const MR_MAX_HOLD = 48;
const GROSS_MR = 0.85; // total mean-reversion exposure target, split across K_MR names
const K_MR = 4;
const VOL_POW = 0.3; // mild inverse-volatility tilt on mean-reversion sizing
// momentum sleeve
const STRONG_MOM24 = 0.005;
const STRONG_MOM48 = 0.005;
const STRONG_BREADTH = 5;
const K_UP = 4;
const GROSS_UP = 0.96;
const TRAIL = 0.09;
const TREND_REBALANCE = 2;
const TREND_MAX_HOLD = 66;
const MIN_R24_UP = 0.005;
const TREND_EXIT_R24 = -0.015;
const ADDON_GAIN = 0.015;
// regime and portfolio guardrails
const CRASH_MOM24 = -0.045;
const CRASH_MULT = 0.5;
const K_TOTAL = 5;
const DD_BRAKE1 = 0.05;
const DD_BRAKE2 = 0.09;
const BRAKE_MULT = 0.5;
const PAUSE_BARS = 18;
const MIN_ORDER_USDC = 80;

type Kind = 'mr' | 'trend';
interface PosRec { entryPx: number; entryBar: number; peak: number; kind: Kind }

const closes = new Map<string, number[]>(); // per symbol, one entry per batch seq (carried)
const firstClose = new Map<string, number>();
const idxSeries: number[] = []; // equal-weight log index per batch
const recs = new Map<string, PosRec>();
const pendingKind = new Map<string, Kind>(); // buys sent, awaiting their fill
let peakEquity = 0;
let pauseUntil = -1;
let filledTrades = 0;

function priceOf(state: BarsState, symbol: string): number | null {
  const c = state.close(symbol);
  if (c === null) return null;
  const s = state.symbols.get(symbol)!;
  return Number(c) / 10 ** s.price_scale;
}

function ret(c: number[], i: number, lb: number): number | null {
  if (i - lb < 0) return null;
  return c[i] / c[i - lb] - 1;
}

function vol(c: number[], i: number, lb: number): number | null {
  if (i - lb < 0) return null;
  const rs: number[] = [];
  for (let j = i - lb + 1; j <= i; j++) rs.push(Math.log(c[j] / c[j - 1]));
  const m = rs.reduce((a, b) => a + b, 0) / rs.length;
  return Math.sqrt(rs.reduce((a, r) => a + (r - m) ** 2, 0) / rs.length);
}

function rsi(c: number[], i: number, lb: number): number | null {
  if (i - lb < 0) return null;
  let g = 0;
  let l = 0;
  for (let j = i - lb + 1; j <= i; j++) {
    const d = c[j] - c[j - 1];
    if (d > 0) g += d;
    else l -= d;
  }
  if (l === 0) return 100;
  return 100 - 100 / (1 + g / l);
}

// Sizing references: a single position never exceeds 24% of equity, volatility
// is measured against a 0.8% hourly reference with a 0.4% floor, and at most
// 98% of the cash on hand is committed to one order.
const POSITION_CAP = 0.24;
const VOL_REFERENCE = 0.008;
const VOL_FLOOR = 0.004;
const CASH_COMMIT = 0.98;

/** Order size in USDC: volatility-scaled weight, capped by cash and the 24% cap. */
function sizeMicro(equity: number, cash: number, v: number, gross: number, k: number, volPow: number, mult: number): number {
  const weight = Math.min(POSITION_CAP, (gross / k) * (VOL_REFERENCE / Math.max(v, VOL_FLOOR)) ** volPow);
  return Math.min(equity * weight, cash * CASH_COMMIT) * mult;
}

await runBars({
  onBatch(state, batch) {
    const seq = batch.seq;
    const rel = seq - state.warmupBars;
    const symbols = state.hello.symbols.map((s) => s.symbol);

    // Record this batch's fills into position records before deciding.
    for (const f of batch.fills) {
      if (f.status !== 'filled') {
        if (f.side === 'buy') pendingKind.delete(f.symbol);
        continue;
      }
      filledTrades++;
      if (f.side === 'buy') {
        const s = state.symbols.get(f.symbol)!;
        const px = Number(BigInt(f.price)) / 10 ** s.price_scale;
        const existing = recs.get(f.symbol);
        if (existing) {
          existing.peak = Math.max(existing.peak, px);
        } else {
          recs.set(f.symbol, { entryPx: px, entryBar: f.fill_bar, peak: px, kind: pendingKind.get(f.symbol) ?? 'mr' });
        }
        pendingKind.delete(f.symbol);
      } else if (!state.positions.has(f.symbol)) {
        recs.delete(f.symbol);
      }
    }

    // Append closes (carrying the last known close across a missing bar) and the index.
    let idxSum = 0;
    let idxCount = 0;
    for (const symbol of symbols) {
      const px = priceOf(state, symbol);
      const arr = closes.get(symbol) ?? [];
      if (px !== null) {
        if (!firstClose.has(symbol)) firstClose.set(symbol, px);
        arr.push(px);
      } else if (arr.length > 0) {
        arr.push(arr[arr.length - 1]);
      } else {
        arr.push(NaN);
      }
      closes.set(symbol, arr);
      const fc = firstClose.get(symbol);
      if (px !== null && fc !== undefined) {
        idxSum += Math.log(px / fc);
        idxCount++;
      }
    }
    idxSeries.push(idxCount > 0 ? idxSum / idxCount : (idxSeries[idxSeries.length - 1] ?? 0));

    // Peak tracking for trailing stops.
    for (const [symbol, rec] of recs) {
      const px = priceOf(state, symbol);
      if (px !== null) rec.peak = Math.max(rec.peak, px);
    }

    if (rel < 16 || state.warmingUp) return [];

    const equity = Number(state.equity) / MICRO;
    const cash = Number(state.cash) / MICRO;
    peakEquity = Math.max(peakEquity, equity);
    const dd = peakEquity > 0 ? (peakEquity - equity) / peakEquity : 0;

    const idxNow = idxSeries[seq];
    const idxMom24 = seq >= 24 ? idxNow - idxSeries[seq - 24] : 0;
    const idxMom48 = seq >= 48 ? idxNow - idxSeries[seq - 48] : idxMom24;

    interface Info { v: number; r: number | null; r6: number; r12: number; r24: number; mom: number; px: number }
    const info = new Map<string, Info>();
    let breadth = 0;
    for (const symbol of symbols) {
      const c = closes.get(symbol)!;
      const px = c[seq];
      if (!Number.isFinite(px)) continue;
      const v = vol(c, seq, 24) ?? 0.01;
      const r6 = ret(c, seq, 6) ?? 0;
      const r12 = ret(c, seq, 12) ?? 0;
      const r24 = ret(c, seq, 24) ?? 0;
      if (r12 > 0) breadth++;
      info.set(symbol, { v, r: rsi(c, seq, 14), r6, r12, r24, mom: (0.4 * r6 + 0.6 * r24) / (v * 4), px });
    }
    const ranked = [...info.keys()].sort((a, b) => info.get(b)!.mom - info.get(a)!.mom);
    const strongUp = idxMom24 > STRONG_MOM24 && idxMom48 > STRONG_MOM48 && breadth >= STRONG_BREADTH;
    const crash = idxMom24 < CRASH_MOM24;

    const orders: OrderInput[] = [];
    const sellAll = (symbol: string) => {
      const p = state.positions.get(symbol);
      if (p) orders.push({ side: 'sell', symbol, qty: p.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
    };

    // Hard drawdown brake: flatten and pause.
    if (dd > DD_BRAKE2) {
      for (const symbol of state.positions.keys()) sellAll(symbol);
      pauseUntil = seq + PAUSE_BARS;
      peakEquity = equity;
      return orders.slice(0, 16);
    }
    const sizeMult = dd > DD_BRAKE1 ? BRAKE_MULT : 1;

    // Exits.
    const sold = new Set<string>();
    for (const [symbol, rec] of [...recs]) {
      if (!state.positions.has(symbol)) {
        recs.delete(symbol);
        continue;
      }
      const inf = info.get(symbol);
      if (!inf) continue;
      const gain = inf.px / rec.entryPx - 1;
      const sl = crash ? STOP_LOSS_CRASH : STOP_LOSS;
      if (inf.px < rec.entryPx * (1 - sl)) {
        sellAll(symbol); sold.add(symbol); continue;
      }
      if (rec.kind === 'trend') {
        if (inf.px < rec.peak * (1 - TRAIL)) { sellAll(symbol); sold.add(symbol); continue; }
        if (inf.r24 < TREND_EXIT_R24) { sellAll(symbol); sold.add(symbol); continue; }
        if (seq - rec.entryBar >= TREND_MAX_HOLD) { sellAll(symbol); sold.add(symbol); continue; }
      } else {
        if (gain > TAKE_PROFIT && strongUp && inf.r12 > 0.005) {
          rec.kind = 'trend'; // ride the winner instead of banking the take profit
          continue;
        }
        if (inf.r !== null && inf.r > EXIT_RSI) { sellAll(symbol); sold.add(symbol); continue; }
        if (gain > TAKE_PROFIT) { sellAll(symbol); sold.add(symbol); continue; }
        if (seq - rec.entryBar >= MR_MAX_HOLD) { sellAll(symbol); sold.add(symbol); continue; }
      }
    }

    const held = [...state.positions.keys()].filter((s) => !sold.has(s));
    let cashLeft = cash;
    const buy = (symbol: string, usdc: number, kind: Kind) => {
      if (usdc < MIN_ORDER_USDC) return false;
      const micro = BigInt(Math.floor(usdc * MICRO));
      if (micro < BigInt(state.hello.fees.min_notional_quote_units)) return false;
      orders.push({ side: 'buy', symbol, notional_quote_units: micro, max_slippage_bps: MAX_SLIPPAGE_BPS });
      pendingKind.set(symbol, kind);
      cashLeft -= usdc;
      held.push(symbol);
      return true;
    };

    const paused = seq <= pauseUntil;

    // Momentum sleeve entries and add-ons.
    if (strongUp && !paused) {
      const trendHeld = held.filter((s) => recs.get(s)?.kind === 'trend');
      if (rel % TREND_REBALANCE === 0) {
        for (const symbol of ranked) {
          if (trendHeld.length >= K_UP || held.length >= K_TOTAL) break;
          if (held.includes(symbol)) continue;
          const inf = info.get(symbol)!;
          if (inf.r24 < MIN_R24_UP) continue;
          const amt = sizeMicro(equity, cashLeft, inf.v, GROSS_UP, K_UP, 0, sizeMult);
          if (buy(symbol, amt, 'trend')) trendHeld.push(symbol);
        }
        for (const symbol of trendHeld) {
          if (sold.has(symbol)) continue;
          const rec = recs.get(symbol);
          const p = state.positions.get(symbol);
          if (!rec || !p) continue;
          const inf = info.get(symbol)!;
          const gain = inf.px / rec.entryPx - 1;
          const curVal = Number(state.value(symbol, p.qty)) / MICRO;
          if (gain > ADDON_GAIN && curVal < equity * 0.23) {
            const amt = Math.min(equity * 0.24 - curVal, cashLeft * 0.98) * sizeMult;
            if (amt >= MIN_ORDER_USDC) {
              orders.push({ side: 'buy', symbol, notional_quote_units: BigInt(Math.floor(amt * MICRO)), max_slippage_bps: MAX_SLIPPAGE_BPS });
              cashLeft -= amt;
            }
          }
        }
      }
    }

    // Mean-reversion entries (suspended while the momentum sleeve owns the book).
    if (!paused && !strongUp) {
      const entryRsi = crash ? ENTRY_RSI_CRASH : ENTRY_RSI;
      const grossMr = GROSS_MR * (crash ? CRASH_MULT : 1);
      const cand = symbols
        .filter((s) => !held.includes(s) && info.has(s) && info.get(s)!.r !== null && info.get(s)!.r! < entryRsi)
        .sort((a, b) => info.get(a)!.r! - info.get(b)!.r!);
      for (const symbol of cand) {
        if (held.length >= K_MR) break;
        const amt = sizeMicro(equity, cashLeft, info.get(symbol)!.v, grossMr, K_MR, VOL_POW, sizeMult);
        buy(symbol, amt, 'mr');
      }
    }

    // Trade-count fallback: the contest needs at least 8 filled trades.
    if ((rel >= 54 && filledTrades + orders.length < 8) || (rel >= 36 && filledTrades + orders.length < 4)) {
      for (const symbol of ranked) {
        if (held.includes(symbol)) continue;
        const amt = Math.min(equity * 0.06, cashLeft * 0.9);
        buy(symbol, amt, 'mr');
        if (filledTrades + orders.length >= 8) break;
      }
    }

    return orders.slice(0, 16);
  },
});
