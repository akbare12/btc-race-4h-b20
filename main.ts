// Apex-Ultra V8 V16 — BTC scalp race bot (btc-race-4h-20261129-1500).
// 5-layer disciplined trend bot on 1-minute cbBTC/USDC bars: anti-chop filter,
// EMA trend + pure-liquidity confirmation, staged scale-in, stop + trailing
// stop with staged exits, and a quota-engine pacer that guarantees the
// 20-trade race guardrail. Long only, deterministic (float64 IEEE 754 +
// bigint, no clock / env / randomness), stdlib only via the vendored shim.
import { runBars, type BarsState, type Bar, type Batch, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const SYM = 'CBBTC';
// --- L1 anti-chop ---
const RANGE_WIN = 30, RANGE_MIN_BPS = 54, ER_SPAN = 30, ER_MIN = 0.30;
// --- L2 trend + pure-LP ---
const EMA_FAST = 18, EMA_SLOW = 40, ROC_WIN = 35, ROC_MIN_BPS = 60;
const PUREL_WIN = 16, PUREL_MIN_BPS = 15, CHASE_WIN = 10, CHASE_MAX_BPS = 74;
// --- L3 scale-in ---
const CHUNK = 100_000_000n; // $100 (min notional) per order
const SCALE_PER_BAR = 4, SCALE_MAX_BARS = 3, BUILD_MAX_BARS = 6, BUY_SLIP = 12;
// --- L4 stop & staged exit ---
const STOP_BPS = -70, TRAIL_ARM_BPS = 30, TRAIL_DROP_BPS = 108, SELL_SLIP = 100;
const EXIT_CHUNK = 100_000_000n, EXIT_CHUNK_BARS = 2;
// --- L5 quota engine ---
const PACER_FROM = 200, PACER_EXIT_FROM = 220, NEED_TRADES = 20;
const PROBE_AMT = 122_500_000n, TRIM_AMT = 128_000_000n, REBUY_AMT = 125_000_000n;
const WIN_HOLD_MIN = 300_000_000n, TRIM_COOLDOWN = 60;

interface Ema { span: number; warm: number[]; value: number | null; }
function stepEma(e: Ema, c: number): void {
  if (e.value !== null) { e.value += (2 / (e.span + 1)) * (c - e.value); return; }
  e.warm.push(c);
  if (e.warm.length === e.span) e.value = e.warm.reduce((a, x) => a + x, 0) / e.span;
}

const closes: number[] = [], highs: number[] = [], lows: number[] = [], pureLs: number[] = [];
const emaF: Ema = { span: EMA_FAST, warm: [], value: null };
const emaS: Ema = { span: EMA_SLOW, warm: [], value: null };
let filledTrades = 0;
let building = false, scaleBars = 0, buildStartBar = -1;
let exiting = false, exitBars = 0;
let peakGainBps: number | null = null;
let probe: 'idle' | 'sent' | 'held' = 'idle', probeSentBar = -1;
let trim: 'idle' | 'sent' = 'idle', trimSentBar = -1, lastTrimBar = -1_000_000, pendingRebuy = false;

// Qty (qty_scale 8) worth `amount` quote units at `close` (price_scale 5), rounded up
// so a sell is never below the $100 min notional: value = qty*close/10^7 quote units.
function qtyFor(amount: bigint, close: bigint): bigint {
  return (amount * 10_000_000n + close - 1n) / close;
}
function gainBps(state: BarsState, held: { qty: bigint; cost: bigint }): number {
  if (held.cost <= 0n) return 0;
  const value = state.value(SYM, held.qty);
  return Number(((value - held.cost) * 10_000n) / held.cost);
}
function rangeBps(i: number): number {
  let hi = -Infinity, lo = Infinity;
  for (let j = i - RANGE_WIN + 1; j <= i; j++) { if (highs[j]! > hi) hi = highs[j]!; if (lows[j]! < lo) lo = lows[j]!; }
  return ((hi - lo) / closes[i]!) * 10_000;
}
function kaufmanER(i: number): number {
  let sum = 0;
  for (let j = i - ER_SPAN + 1; j <= i; j++) sum += Math.abs(closes[j]! - closes[j - 1]!);
  if (sum === 0) return 1;
  return Math.abs(closes[i]! - closes[i - ER_SPAN]!) / sum;
}
function trendSignal(): boolean {
  const i = closes.length - 1;
  if (i < EMA_SLOW || emaF.value === null || emaS.value === null) return false;
  if (rangeBps(i) < RANGE_MIN_BPS || kaufmanER(i) < ER_MIN) return false; // L1 chop block
  if (!(emaF.value > emaS.value)) return false;
  if ((closes[i]! / closes[i - ROC_WIN]! - 1) * 10_000 < ROC_MIN_BPS) return false;
  if (pureLs[i - PUREL_WIN]! <= 0 || (pureLs[i]! / pureLs[i - PUREL_WIN]! - 1) * 10_000 < PUREL_MIN_BPS) return false;
  if ((closes[i]! / closes[i - CHASE_WIN]! - 1) * 10_000 >= CHASE_MAX_BPS) return false; // anti-chase
  return true;
}
function buyChunks(n: number): BuyInput[] {
  const out: BuyInput[] = [];
  for (let k = 0; k < n; k++) out.push({ side: 'buy', symbol: SYM, notional_quote_units: CHUNK, max_slippage_bps: BUY_SLIP });
  return out;
}
function exitStep(state: BarsState, held: { qty: bigint; cost: bigint }): SellInput[] {
  const close = state.close(SYM)!;
  const value = state.value(SYM, held.qty);
  if (exitBars >= EXIT_CHUNK_BARS || value <= EXIT_CHUNK) {
    exiting = false; exitBars = 0;
    return [{ side: 'sell', symbol: SYM, qty: held.qty, max_slippage_bps: SELL_SLIP }];
  }
  const q = qtyFor(EXIT_CHUNK, close);
  exitBars++;
  return [{ side: 'sell', symbol: SYM, qty: q < held.qty ? q : held.qty, max_slippage_bps: SELL_SLIP }];
}

await runBars({
  onBatch(state, batch: Batch) {
    const scored = state.seq - state.warmupBars;
    // Fold fills: count trades, drive the pacer state machines (anti-deadlock: a
    // rejected probe/trim falls back to idle and is retried on the next bar).
    for (const f of batch.fills) {
      if (f.status === 'filled' && !f.client_id.startsWith('_')) filledTrades++;
      if (f.client_id.startsWith('pb')) probe = f.status === 'filled' ? 'held' : 'idle';
      if (f.client_id.startsWith('ps')) probe = f.status === 'filled' ? 'idle' : 'held'; // retry a rejected probe sell
      if (f.client_id.startsWith('ts')) {
        if (f.status === 'filled') { pendingRebuy = true; trim = 'idle'; } else trim = 'idle';
      }
    }
    if (probe === 'sent' && scored - probeSentBar > 2) probe = 'idle';
    if (trim === 'sent' && scored - trimSentBar > 2) trim = 'idle';
    for (const bar of batch.bars) {
      if (bar.symbol !== SYM) continue;
      const c = Number(bar.c);
      closes.push(c); highs.push(Number(bar.h)); lows.push(Number(bar.l));
      stepEma(emaF, c); stepEma(emaS, c);
      const depth = bar.c_depth.length > 0 ? Number(bar.c_depth[0]) : 0;
      pureLs.push(depth > 0 && c > 0 ? depth / Math.sqrt(c) : 0);
    }
    if (state.warmingUp) return [];
    const held = state.positions.get(SYM);
    const close = state.close(SYM);
    if (close === null) return [];
    const pacerOn = scored >= PACER_FROM && filledTrades < NEED_TRADES;

    if (held !== undefined) {
      if (probe === 'held') { // L5 probe leg 2: sell the probe the bar after it filled.
        probe = 'idle';
        return [{ side: 'sell', symbol: SYM, qty: held.qty, max_slippage_bps: SELL_SLIP, client_id: `ps${scored}` }];
      }
      const gain = gainBps(state, held);
      if (peakGainBps === null || gain > peakGainBps) peakGainBps = gain;
      // L4: initial stop, then trailing stop once profit arms it.
      const stopHit = gain <= STOP_BPS || (peakGainBps >= TRAIL_ARM_BPS && gain <= peakGainBps - TRAIL_DROP_BPS);
      if (stopHit || exiting) { exiting = true; building = false; return exitStep(state, held); }
      if (pendingRebuy) { // L5 trim leg 2: buy back after a filled trim.
        pendingRebuy = false; lastTrimBar = scored;
        if (state.cash >= REBUY_AMT) return [{ side: 'buy', symbol: SYM, notional_quote_units: REBUY_AMT, max_slippage_bps: BUY_SLIP }];
      }
      if (pacerOn && !building) {
        const value = state.value(SYM, held.qty);
        if ((gain < 0 || value < WIN_HOLD_MIN) && scored >= PACER_EXIT_FROM) {
          exiting = true; return exitStep(state, held); // losing/small hold: exit, then flat pacer
        }
        if (gain >= 0 && value >= WIN_HOLD_MIN && trim === 'idle' && scored - lastTrimBar >= TRIM_COOLDOWN) {
          const q = qtyFor(TRIM_AMT, close);
          trim = 'sent'; trimSentBar = scored;
          return [{ side: 'sell', symbol: SYM, qty: q < held.qty ? q : held.qty, max_slippage_bps: SELL_SLIP, client_id: `ts${scored}` }];
        }
      }
      return [];
    }

    // Flat: reset hold state.
    peakGainBps = null; exiting = false; exitBars = 0;
    if (building) {
      if (scored - buildStartBar >= BUILD_MAX_BARS || scaleBars >= SCALE_MAX_BARS || state.cash < CHUNK) { building = false; }
      else {
        const room = state.weightRoom(SYM);
        const n = Math.min(SCALE_PER_BAR, Number(state.cash / CHUNK), Number(room / CHUNK));
        if (n > 0) { scaleBars++; return buyChunks(n); }
        building = false;
      }
    }
    if (trendSignal()) { // L2 entry: start the 3-bar scale-in.
      building = true; scaleBars = 0; buildStartBar = scored;
      const n = Math.min(SCALE_PER_BAR, Number(state.cash / CHUNK), Number(state.weightRoom(SYM) / CHUNK));
      if (n > 0) { scaleBars++; return buyChunks(n); }
      building = false;
    }
    if (pacerOn && probe === 'idle' && state.cash >= PROBE_AMT) {
      probe = 'sent'; probeSentBar = scored;
      return [{ side: 'buy', symbol: SYM, notional_quote_units: PROBE_AMT, max_slippage_bps: BUY_SLIP, client_id: `pb${scored}` }];
    }
    return [];
  },
});
