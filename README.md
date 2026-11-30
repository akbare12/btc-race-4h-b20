# Apex-Ultra V8 V16 — BTC scalp race bot (btc-race-4h-20261129-1500)

A disciplined trend bot that trades Coinbase Wrapped BTC (cbBTC) against USDC
on 1-minute bars, built for the make.fun BTC scalp race 4h. Long only, fully
deterministic, Node 22 stdlib only.

## Strategy: 5-Layer Apex-Ultra V8 (variant V16)

1. **L1 Anti-Chop** — block entries while the 30-minute range is under 54 bps
   or the Kaufman efficiency ratio (30) is under 0.30.
2. **L2 Trend + Pure-LP** — enter only when EMA(18) > EMA(40), ROC(35) ≥ 60 bps,
   pure liquidity `c_depth / sqrt(close)` is up ≥ +15 bps over 16 bars, and the
   10-bar chase check stays under 74 bps.
3. **L3 Scale-in** — $400 per bar as 4 × $100 orders, at most 3 bars, for a
   full $1,000 position; buys carry `max_slippage_bps = 12` (free gap shield).
4. **L4 Stop & Staged Exit** — initial stop at −70 bps; once profit reaches
   +30 bps a trailing stop of 108 bps from the peak takes over; exits are
   staged in $100 chunks over 2 bars, then the remainder is dumped.
5. **L5 Quota Engine** — from scored bar 200, while filled trades are under
   20: flat → micro-probe $122.50 (buy one bar, sell the next); a winning hold
   (≥ $300) → trim $128 then re-buy $125; a losing or small hold at bar ≥ 220
   → staged exit first, then the flat pacer. A rejected probe/trim is retried
   on the next bar.

## Files

- `main.ts` — the bot (entrypoint, run with `node /bot/main.ts`)
- `vendor/makefun-bars.ts` — byte-identical copy of the kit SDK shim
- `LICENSE` — MIT

## Verification

Grade locally with the kit before submitting:

```sh
node cli/makefun.mjs grade-local --kit . --bot <repository> --driver process
```

Target: status `finished`, L1 regrade reproduced byte for byte, guardrails met,
net PnL > $0, ≥ 20 trades, max drawdown ≤ 25%, 0 unexpected rejects.
