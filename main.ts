// Buy-at-open BTC race bot for btc-race-24h-20261201-1800 (TWEAKED: trailing-TP activation).
//
// The user's design, built exactly as specified -- no extra cleverness:
//   - Buy 100% of cash (the full $1,000) on the first tradeable batch.
//   - NO stop-loss of any kind. The only exit is a floating take-profit.
//   - Floating/trailing take-profit with ACTIVATION: the trail only ARMS
//     once the close is at least ACTIVATE_BPS above the entry (fill) price.
//     Before arming, the bot holds through any move -- no trail exit, so a
//     small early pullback cannot shake it out. Once armed, the trail stays
//     armed for that position: sell the whole position when the close falls
//     TRAIL_BPS below the highest close since entry (the peak).
//   - After a trail sale, re-buy in full when the close makes a new high
//     above the previous peak, so the bot rides a rally in legs instead of
//     selling once and sitting in cash.
//   - No max hold: the harness sells whatever is held at the window end.
//   - Long only, one open position, deterministic, no clock, no randomness,
//     no network, no files. All comparisons are integer (bigint) math, so
//     two runs on the same bars give the same orders.
//
// Rules check (kit RULES.txt): no stop-loss is required -- the guardrails
// are only >= 1 trade and max drawdown <= 25%. A buy may take a position
// to 100% of equity. Buying on the first batch is the house buy-and-hold
// bot's own pattern. A trailing take-profit is an ordinary exit rule.
// The dev gate (net PnL > $0 on the dev window) is the binding constraint.

// How the activation arithmetic works (all integer, no floats):
//   - Arm when close >= entry * (10000 + ACTIVATE_BPS) / 10000.
//     With ACTIVATE_BPS = 100 that is entry * 1.01: the trail arms only
//     after a genuine +1% move, never on opening noise.
//   - Sell when close <= peak * (10000 - TRAIL_BPS) / 10000.
//     With TRAIL_BPS = 100 that is peak * 0.99: a 1% give-back from the
//     best close since entry.
//   - The peak is the highest close since the current entry, and it is
//     frozen into prevPeak at a trail sale, so a re-buy needs the close
//     to print strictly above that frozen peak -- a new high, not a
//     bounce back to the old level.

import { runBars, type BarsState, type Batch, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';

// --- the two tunable parameters ---
const ACTIVATE_BPS = 100; // trail arms only once the close is this far above the entry price
const TRAIL_BPS = 100; // once armed, sell when the close falls this far below the peak since entry

const MAX_SLIPPAGE_BPS = 200; // per order, vs the latest close

// --- state (one process run = one window, so module state is the run state) ---
let orderNo = 0;
const pending = new Map<string, 'buy' | 'sell'>();
let boughtOnce = false; // the opening buy has filled at least once
let holding = false; // a full-size buy has filled and not yet sold
let peak: bigint | null = null; // highest close since the current entry (starts at the fill price)
let prevPeak: bigint | null = null; // peak frozen at the last trail sale (re-buy needs a new high above it)
let entryPx: bigint | null = null; // fill price of the current position (the activation reference)
let armed = false; // the trail has armed for the current position (latched once true)

// Fold the fills of the orders decided on the previous batch into the state.
function applyFills(state: BarsState, batch: Batch): void {
  for (const f of batch.fills) {
    const side = pending.get(f.client_id);
    pending.delete(f.client_id);
    if (f.status !== 'filled' || side === undefined) continue;
    if (side === 'buy') {
      holding = true;
      boughtOnce = true;
      peak = BigInt(f.price); // the peak starts at the fill price
      entryPx = BigInt(f.price); // activation is measured from the fill price
      armed = false; // a new position starts unarmed
    } else {
      holding = false;
      prevPeak = peak; // remember the peak so re-entry needs a genuine new high
      peak = null;
      entryPx = null;
      armed = false;
    }
  }
}

await runBars({
  onBatch(state: BarsState, batch: Batch): (BuyInput | SellInput)[] {
    applyFills(state, batch);
    if (state.warmingUp) return [];
    const bar = batch.bars.find((b) => b.symbol === SYMBOL);
    if (bar === undefined) return [];
    const close = BigInt(bar.c);

    const held = state.positions.get(SYMBOL);
    const totalQty = held === undefined ? 0n : held.qty;
    const minNotional = BigInt(state.hello.fees.min_notional_quote_units);

    // --- exit: the trailing take-profit (the ONLY exit) --------------------
    if (holding && totalQty > 0n && peak !== null && entryPx !== null) {
      if (close > peak) peak = close;
      // Arm the trail the first time the close is ACTIVATE_BPS above entry.
      // Before arming, hold through any move -- no trail exit at all.
      if (!armed && close * 10000n >= entryPx * BigInt(10000 + ACTIVATE_BPS)) {
        armed = true;
      }
      // Once armed, sell everything when the close falls TRAIL_BPS below the peak.
      if (armed && close * 10000n <= peak * BigInt(10000 - TRAIL_BPS)) {
        const id = `o${++orderNo}`;
        pending.set(id, 'sell');
        return [{ side: 'sell', symbol: SYMBOL, qty: totalQty, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: id }];
      }
      return [];
    }

// Why the re-buy is safe to run at full size:
//   - It fires only after a trail sale (boughtOnce is true and holding
//     is false) AND the close is strictly above the frozen prevPeak.
//     A sideways market never triggers it; a falling market never
//     triggers it. It only fires when the market has already made a
//     new high after the sale, which is the confirmation the uptrend
//     is still alive.
//   - The pending-buy guard above means a re-buy can never stack on
//     top of an in-flight buy: at most one buy is ever outstanding.

    // --- entries ------------------------------------------------------------
    // Never send a second buy while one is already in flight.
    for (const s of pending.values()) if (s === 'buy') return [];

    if (totalQty === 0n && !holding) {
      let buy = false;
      if (!boughtOnce) {
        // The opening trade: full size on the first tradeable batch.
        buy = true;
      } else if (prevPeak !== null && close > prevPeak) {
        // Re-entry after a trail sale: only on a new high above the old peak.
        buy = true;
      }
      if (buy) {
        const notional = state.cash; // 100% of cash
        if (notional >= minNotional && notional > 0n) {
          const id = `o${++orderNo}`;
          pending.set(id, 'buy');
          return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: notional, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: id }];
        }
      }
    }
    return [];
  },
});
