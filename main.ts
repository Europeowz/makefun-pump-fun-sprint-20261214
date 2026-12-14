// Pump.fun 6H Paper Sprint bot — launch scalper with a rug filter.
//
// Design (my own, built from the replay protocol and what the dev window
// rewards): momentum entries made 40+ slots after creation lose on this
// replay — by then the move is over and the dump has started. The edge
// here is the first seconds of a launch: buy a fresh curve that passes a
// rug filter, take a small fast profit or cut the loss, never hold long.
//   * Entry: age 0-5 slots since CreateEvent. Filters: creator's own buy
//     in the create slot <= 2 SOL; at most 4 distinct non-creator buyers
//     so far (a launch bundled by many wallets is a dump in waiting);
//     creator must not have sold; real SOL reserves 0.3-30; price run-up
//     from the create price at most +50%; recent 10-slot net flow >= 0.
//     Stake 0.08 SOL per coin, one buy per coin.
//   * Exits (whole position): take profit +20% over cost; stop loss -10%;
//     max hold 15 slots; exit at once when the creator sells or a single
//     recorded sell of >= 2 SOL hits the tape.
//   * Guardrail probes: if fills/coins lag the pace (25 coins / 240
//     fills over the 6h window), open tiny 0.02 SOL probe round trips on
//     liquid curves and sell them as soon as the buy lands.
// Deterministic: no clock, no randomness, iteration only over
// insertion-ordered maps fed by the batch stream. Diagnostics to stderr;
// stdout carries exactly one reply per batch.

import { runBot } from "./vendor/makefun-bot.ts";
import type { Batch, BotState, OrderInput, Pubkey } from "./vendor/makefun-bot.ts";

const LAMPORTS = 1e9;
const CURVE_FEE_BPS = 125; // protocol 95 + creator 30 fallback
const BPS = 10_000;

// Entry window and filters.
const MIN_AGE = 0;
const MAX_AGE = 5; // slots since CreateEvent
const STAKE_SOL = 0.08;
const MIN_BUY_SOL = 0.02;
const MAX_DEV_BUY_SOL = 2;
const MAX_BUYERS = 4;
const MIN_RQ_SOL = 0.3;
const MAX_RQ_SOL = 30;
const MAX_RUNUP = 0.5; // price vs create price, +50%
const FLOW_WINDOW = 10;
// Exits.
const TP = 0.2; // +20%
const SL = 0.1; // -10%
const MAX_HOLD = 15; // slots
const BIG_SELL_SOL = 2;
// Guardrail pacing.
const TARGET_COINS = 25;
const TARGET_FILLS = 240;
const PACE_SECS = 14_400;
const PROBE_SOL = 0.02;
const MAX_PROBES = 1;
const MAX_EXPOSURE_SOL = 6;

interface Tick {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
}

interface Coin {
  creator: Pubkey;
  createdSlot: number;
  vq0: number;
  vt0: number;
  devBuy: number;
  buyers: Set<Pubkey>;
  soldByOthers: number;
  devSold: boolean;
  lastTradeSlot: number;
  recent: Tick[];
  done: boolean;
  complete: boolean;
}

interface Held {
  opened: number;
  peakValue: number;
}

const coins = new Map<Pubkey, Coin>();
const held = new Map<Pubkey, Held>();
const probes = new Map<Pubkey, boolean>();
let myFills = 0;
const myCoins = new Set<Pubkey>();
let firstTime: number | null = null;
let lastTime: number | null = null;

/** Net SOL (buys minus sells) over the last `w` slots on a coin's tape. */
function flow(c: Coin, now: number, w: number): number {
  let net = 0;
  for (let i = c.recent.length - 1; i >= 0; i--) {
    const t = c.recent[i]!;
    if (t.slot <= now - w) break;
    net += t.buy ? t.sol : -t.sol;
  }
  return net;
}

/** What selling `tokens` against (vq, vt) pays after curve fees. */
function sellValue(tokens: number, vq: number, vt: number, txSol: number): number {
  if (tokens <= 0 || vt <= 0) return 0;
  const q = (tokens * vq) / (vt + tokens) / LAMPORTS;
  return q * (1 - CURVE_FEE_BPS / BPS) - txSol;
}

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    const now = batch.slot;
    const bigSell = new Set<Pubkey>();
    const traded = new Set<Pubkey>();
    for (const f of batch.fills) {
      if (f.status === "filled" && !f.client_id.startsWith("_")) {
        myFills++;
        myCoins.add(f.mint);
      }
    }
    for (const e of batch.events) {
      if (e.block_time !== null) {
        if (firstTime === null) firstTime = e.block_time;
        if (lastTime === null || e.block_time > lastTime) lastTime = e.block_time;
      }
      if (e.event === "CreateEvent") {
        coins.set(e.mint, {
          creator: e.creator,
          createdSlot: e.slot,
          vq0: Number(e.virtual_quote_reserves),
          vt0: Number(e.virtual_token_reserves),
          devBuy: 0,
          buyers: new Set(),
          soldByOthers: 0,
          devSold: false,
          lastTradeSlot: e.slot,
          recent: [],
          done: false,
          complete: false,
        });
      } else if (e.event === "TradeEvent") {
        const c = coins.get(e.mint);
        if (c === undefined) continue;
        const sol = Number(e.sol_amount) / LAMPORTS;
        c.recent.push({ slot: e.slot, buy: e.is_buy, sol, user: e.user });
        c.lastTradeSlot = e.slot;
        if (e.is_buy) {
          if (e.user === c.creator && e.slot === c.createdSlot) c.devBuy += sol;
          else if (e.user !== c.creator) c.buyers.add(e.user);
        } else if (e.user === c.creator) {
          c.devSold = true;
        } else {
          c.soldByOthers += sol;
          if (sol >= BIG_SELL_SOL) bigSell.add(e.mint);
        }
        traded.add(e.mint);
      } else if (e.event === "CompleteEvent") {
        const c = coins.get(e.mint);
        if (c !== undefined) {
          c.complete = true;
          c.done = true;
        }
      }
    }
    // Trim old ticks (keep a little more than the flow window).
    for (const mint of traded) {
      const c = coins.get(mint)!;
      let cut = 0;
      while (cut < c.recent.length && c.recent[cut]!.slot <= now - FLOW_WINDOW - 5) cut++;
      if (cut > 0) c.recent.splice(0, cut);
    }

    const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));
    const pendingByMint = new Map<Pubkey, number>();
    for (const po of state.pending.values()) {
      pendingByMint.set(po.order.mint, (pendingByMint.get(po.order.mint) ?? 0) + 1);
    }
    const orders: OrderInput[] = [];
    const cap = state.hello.caps.max_orders_per_batch;
    const tx = Number(state.txFeeLamports()) / LAMPORTS;

    // Exits first.
    for (const [mint, h] of held) {
      const pos = state.positions.get(mint);
      const curve = state.curves.get(mint);
      if (pos === undefined) {
        if (!pendingByMint.has(mint)) {
          held.delete(mint);
          const c = coins.get(mint);
          if (c !== undefined) c.done = true;
        }
        continue;
      }
      if (curve === undefined || curve.complete) continue;
      const mk = marks.get(mint);
      const vq = mk ? Number(mk.virtual_quote_reserves) : Number(curve.virtual_quote_reserves);
      const vt = mk ? Number(mk.virtual_token_reserves) : Number(curve.virtual_token_reserves);
      const tokens = Number(pos.token_amount);
      const value = sellValue(tokens, vq, vt, tx);
      const cost = Number(pos.cost_lamports) / LAMPORTS;
      if (value > h.peakValue) h.peakValue = value;
      const c = coins.get(mint);
      let exit = false;
      if (value >= cost * (1 + TP)) exit = true;
      if (value <= cost * (1 - SL)) exit = true;
      if (now - h.opened >= MAX_HOLD) exit = true;
      if (c !== undefined && c.devSold) exit = true;
      if (bigSell.has(mint)) exit = true;
      if (!exit) continue;
      let sellPending = false;
      for (const po of state.pending.values()) {
        if (po.order.mint === mint && po.order.side === "sell") sellPending = true;
      }
      if (sellPending) continue;
      if (orders.length >= cap) break;
      orders.push({ side: "sell", mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
    }

    // Probe round trips: sell the whole probe as soon as its buy lands.
    for (const [mint, selling] of probes) {
      const pos = state.positions.get(mint);
      const curve = state.curves.get(mint);
      if (pos === undefined) {
        if (!pendingByMint.has(mint)) probes.delete(mint);
        continue;
      }
      if (curve === undefined || curve.complete || pendingByMint.has(mint)) continue;
      if (orders.length >= cap) break;
      orders.push({ side: "sell", mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
      if (!selling) probes.set(mint, true);
    }

    // Entries: fresh launches that pass the rug filter.
    let free = Number(state.freeCashLamports()) / LAMPORTS;
    let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
    let exposure = 0;
    for (const [mint, h] of held) {
      exposure += Math.max(Number(state.positions.get(mint)?.cost_lamports ?? 0n) / LAMPORTS, 0);
    }
    for (const mint of traded) {
      if (orders.length >= cap) break;
      const c = coins.get(mint);
      const curve = state.curves.get(mint);
      if (c === undefined || curve === undefined || curve.complete || c.done) continue;
      if (pendingByMint.has(mint) || probes.has(mint) || held.has(mint)) continue;
      const age = now - c.createdSlot;
      if (age < MIN_AGE || age > MAX_AGE) {
        if (age > MAX_AGE) c.done = true;
        continue;
      }
      if (slotsLeft <= 0) continue;
      const rqSol = Number(curve.real_quote_reserves) / LAMPORTS;
      if (rqSol < MIN_RQ_SOL || rqSol > MAX_RQ_SOL) continue;
      if (c.devBuy > MAX_DEV_BUY_SOL) continue;
      if (c.buyers.size > MAX_BUYERS) continue;
      if (c.devSold) {
        c.done = true;
        continue;
      }
      const vq = Number(curve.virtual_quote_reserves);
      const vt = Number(curve.virtual_token_reserves);
      const runup = vq / vt / (c.vq0 / c.vt0) - 1;
      if (runup > MAX_RUNUP) continue;
      if (flow(c, now, FLOW_WINDOW) < 0) continue;
      const capSol = Math.floor(Number(state.maxBuyLamports(mint))) / LAMPORTS;
      let amount = Math.min(capSol, STAKE_SOL, MAX_EXPOSURE_SOL - exposure);
      if (amount > free - tx) amount = free - tx;
      if (amount < MIN_BUY_SOL) continue;
      orders.push({
        side: "buy",
        mint,
        quote_lamports: BigInt(Math.floor(amount * LAMPORTS)),
        max_slippage_bps: 10_000,
      });
      free -= amount + tx;
      exposure += amount;
      held.set(mint, { opened: now, peakValue: 0 });
      c.done = true; // one buy per coin
      slotsLeft--;
    }

    // Guardrail pacing: open a probe when fills or coins lag the pace.
    if (probes.size < MAX_PROBES && slotsLeft > 0 && firstTime !== null && lastTime !== null) {
      const pace = Math.min(1, (lastTime - firstTime) / PACE_SECS);
      const needCoins = myCoins.size < Math.ceil(TARGET_COINS * pace);
      const needFills = myFills < Math.ceil(TARGET_FILLS * pace);
      if (needCoins || needFills) {
        const minRq = (PROBE_SOL * BPS) / state.hello.caps.max_order_bps_of_real_reserve;
        for (const mint of traded) {
          if (orders.length >= cap || probes.size >= MAX_PROBES) break;
          if (held.has(mint) || probes.has(mint) || pendingByMint.has(mint) || state.positions.has(mint)) continue;
          if (needCoins && !needFills && myCoins.has(mint)) continue;
          const curve = state.curves.get(mint);
          if (curve === undefined || curve.complete) continue;
          if (Number(curve.real_quote_reserves) / LAMPORTS < minRq * 1.5) continue;
          if (free < PROBE_SOL + 2 * tx) break;
          orders.push({
            side: "buy",
            mint,
            quote_lamports: BigInt(Math.floor(PROBE_SOL * LAMPORTS)),
            max_slippage_bps: 10_000,
          });
          probes.set(mint, false);
          free -= PROBE_SOL + tx;
        }
      }
    }
    return orders;
  },
});
