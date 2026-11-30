// Solana Memecoin Sprint Bot — 6-hour paper-trading on pump.fun replay data.
//
// Strategy (two legs, both long-only, no leverage, no shorts):
//   1. Dip leg (main): buy a coin that pulled back 5-20% from its 1500-slot
//      high while its real SOL reserve still grew >=50% over the same window —
//      a live coin on sale, not a dead one — and only when >= 80% of its
//      recent SOL volume was buys and its real reserve is >= 10 SOL.
//      Small size, TP +50%, SL -5%.
//   2. Breadth leg: buy a fresh coin the first time its real reserve crosses
//      3 SOL, minimum size, TP +50%, SL -5%, also only on buy-dominated flow.
//      It keeps the bot trading across many distinct mints (guardrail) while
//      the dip leg does the earning.
//   Each mint is bought at most once per run: re-buys of a dying mint were
//   the biggest leak in the dev replay.
//
// The bot speaks agent-fun/replay/v2: it reads a hello with its capital and
// caps, then answers every batch with its orders for that slot. Orders decided
// on the batch for slot s fill at slot s + 2 (latency_slots). Fully
// deterministic: no clock, no environment, no unseeded randomness — every
// decision is a pure function of the hello and the batches seen so far.

import { runBot } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const LAMPORTS_PER_SOL = 1_000_000_000n;

// --- tunables (lamports / bps, all integers) -------------------------------
const DIP_MIN_REAL = 10_000_000_000n; // 10 SOL real reserve before a dip buy
const DIP_SIZE = 40_000_000n; // 0.04 SOL per dip buy
const DIP_WINDOW_SLOTS = 1500;
const DIP_LO_BPS = 500; // pullback at least 5% off the window high
const DIP_HI_BPS = 2000; // ... but at most 20% (deeper = dying, skip it)
const DIP_GROWTH_BPS = 5000; // real reserve grew >= 50% over the window
const DIP_MIN_BUY_SHARE = 0.8; // >= 80% of recent SOL volume was buys
const DIP_TP_BPS = 5000; // take profit +50%
const DIP_SL_BPS = 500; // stop loss -5%
const DIP_MAX_HOLD_SLOTS = 5000;

const BR_MIN_REAL = 3_000_000_000n; // 3 SOL real reserve: first cross
const BR_SIZE = 10_000_000n; // 0.010 SOL per breadth buy (minimum that counts)
const BR_MIN_BUY_SHARE = 0.8; // >= 80% of recent SOL volume was buys
const BR_TP_BPS = 5000; // take profit +50%
const BR_SL_BPS = 500; // stop loss -5%
const BR_MAX_HOLD_SLOTS = 3000;
const BR_MAX_POSITIONS = 2; // breadth never takes more than 2 of the 5 slots

const COOLDOWN_SLOTS = 20000; // per mint, between buy attempts
const SLIPPAGE_BPS = 500; // 5% max slippage on every order
const MIN_BUY = 10_000_000n; // 0.01 SOL: smallest round trip that counts
const MAX_OPEN = 5;

// --- per-mint memory --------------------------------------------------------
interface MintMemory {
  /** [slot, price] samples, price = virtual quote / virtual token (lamports per token). */
  prices: Array<[number, number]>;
  /** [slot, real quote reserve lamports] samples. */
  reals: Array<[number, bigint]>;
  /** [slot, is_buy, sol_amount lamports] samples for buy-flow share. */
  flow: Array<[number, boolean, bigint]>;
  crossedBreadth: boolean;
  lastBuySlot: number;
}

const memory = new Map<string, MintMemory>();
// Mints ever bought in this run, either leg. A mint is bought at most once:
// the dev replay showed re-buys of the same dying mint were the single
// biggest leak (16 mints re-bought 65 extra times lost -0.074 SOL).
const bought = new Set<string>();

function mem(mint: string): MintMemory {
  let m = memory.get(mint);
  if (m === undefined) {
    m = { prices: [], reals: [], flow: [], crossedBreadth: false, lastBuySlot: -1_000_000_000 };
    memory.set(mint, m);
  }
  return m;
}

function priceOf(curve: { virtual_quote_reserves: bigint; virtual_token_reserves: bigint }): number {
  const q = curve.virtual_quote_reserves;
  const t = curve.virtual_token_reserves;
  if (t === 0n) return 0;
  return Number(q) / Number(t);
}

/** Drop samples older than `horizon` slots behind `slot` (arrays are slot-ordered). */
function prune(m: MintMemory, slot: number, horizon: number): void {
  const cut = slot - horizon;
  while (m.prices.length > 0 && m.prices[0]![0] < cut) m.prices.shift();
  while (m.reals.length > 0 && m.reals[0]![0] < cut) m.reals.shift();
  while (m.flow.length > 0 && m.flow[0]![0] < cut) m.flow.shift();
  // Keep the arrays bounded even for very chatty mints.
  if (m.prices.length > 600) m.prices.splice(0, m.prices.length - 600);
  if (m.reals.length > 600) m.reals.splice(0, m.reals.length - 600);
  if (m.flow.length > 600) m.flow.splice(0, m.flow.length - 600);
}

/** Share of SOL volume that was buys over the last `win` slots (1 when no flow yet). */
function buyShare(m: MintMemory, slot: number, win: number): number {
  let buy = 0n;
  let total = 0n;
  for (let i = m.flow.length - 1; i >= 0; i--) {
    const [s, isBuy, sol] = m.flow[i]!;
    if (s <= slot - win) break;
    total += sol;
    if (isBuy) buy += sol;
  }
  if (total === 0n) return 1;
  return Number((buy * 10000n) / total) / 10000;
}

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    const orders: OrderInput[] = [];
    const slot = batch.slot;

    // Fold this batch's events into per-mint memory. Only mints with an event
    // are touched, so a batch with no events costs nothing.
    for (const e of batch.events) {
      if (e.event !== 'TradeEvent') continue;
      const curve = state.curves.get(e.mint);
      if (curve === undefined) continue;
      const m = mem(e.mint);
      const p = priceOf(curve);
      if (p > 0) m.prices.push([e.slot, p]);
      m.reals.push([e.slot, curve.real_quote_reserves]);
      m.flow.push([e.slot, e.is_buy, BigInt(e.sol_amount)]);
      prune(m, e.slot, DIP_WINDOW_SLOTS + 200);
    }

    // --- exits: check every open position on every batch -------------------
    // (A position's price only moves on its own mint's trades, but the hold
    // timeout must fire even for a coin that stopped trading entirely.)
    for (const [mint, holding] of state.positions) {
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      const p = priceOf(curve);
      if (p <= 0) continue;
      const avgPrice = Number(holding.cost_lamports) / Number(holding.token_amount);
      if (avgPrice <= 0) continue;
      const chgBps = Math.floor(((p - avgPrice) / avgPrice) * 10000);
      // Which leg owns this position? Breadth positions are the small ones.
      const isBreadth = holding.cost_lamports <= BR_SIZE + 200_000n;
      const tp = isBreadth ? BR_TP_BPS : DIP_TP_BPS;
      const sl = isBreadth ? BR_SL_BPS : DIP_SL_BPS;
      const hold = isBreadth ? BR_MAX_HOLD_SLOTS : DIP_MAX_HOLD_SLOTS;
      const buySlot = mem(mint).lastBuySlot;
      // lastBuySlot tracks the buy attempt, not the fill; use the position's
      // age via the batch slot minus the slot we recorded at decision time.
      // (Filled slots lag decisions by latency_slots, a constant offset.)
      const heldSlots = slot - buySlot;
      const hasSellPending = [...state.pending.values()].some(
        (po) => po.order.side === 'sell' && po.order.mint === mint,
      );
      if (hasSellPending) continue;
      if (chgBps >= tp || chgBps <= -sl || heldSlots >= hold) {
        orders.push({
          side: 'sell',
          mint,
          token_amount: holding.token_amount,
          max_slippage_bps: SLIPPAGE_BPS,
        });
      }
    }

    // --- entries: only mints that traded in this batch ----------------------
    // Local accounting for the orders queued in this batch: the shim only
    // records them after onBatch returns, so state.* cannot see them yet.
    let queuedBuys = 0;
    let queuedSpend = 0n;
    const queuedMints = new Set<string>();
    let breadthQueued = 0;
    const openCount = state.committedPositionCount();
    if (openCount < MAX_OPEN && orders.length < 16) {
      const breadthOpen =
        [...state.positions.values()].filter((h) => h.cost_lamports <= BR_SIZE + 200_000n).length +
        [...state.pending.values()].filter(
          (po) => po.order.side === 'buy' && BigInt(po.order.quote_lamports) <= BR_SIZE + 200_000n,
        ).length;
      for (const e of batch.events) {
        if (orders.length >= 16) break;
        if (openCount + queuedBuys >= MAX_OPEN) break;
        if (e.event !== 'TradeEvent') continue;
        const mint = e.mint;
        if (state.positions.has(mint)) continue;
        if (queuedMints.has(mint)) continue;
        if (bought.has(mint)) continue;
        if (state.curves.get(mint)?.complete) continue;
        if ([...state.pending.values()].some((po) => po.order.mint === mint)) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined) continue;
        const m = mem(mint);
        if (slot - m.lastBuySlot < COOLDOWN_SLOTS) continue;
        const p = priceOf(curve);
        if (p <= 0) continue;
        const real = curve.real_quote_reserves;
        const freeCash = state.freeCashLamports() - queuedSpend;
        const txFee = state.txFeeLamports();

        // Dip leg: live coin on sale.
        if (real >= DIP_MIN_REAL) {
          let high = 0;
          let oldReal: bigint | null = null;
          for (let i = m.prices.length - 1; i >= 0; i--) {
            const [s, pp] = m.prices[i]!;
            if (s <= slot - DIP_WINDOW_SLOTS) break;
            if (pp > high) high = pp;
          }
          for (let i = m.reals.length - 1; i >= 0; i--) {
            const [s, rr] = m.reals[i]!;
            if (s <= slot - DIP_WINDOW_SLOTS) {
              oldReal = rr;
              break;
            }
          }
          if (high > 0 && oldReal !== null) {
            const dipBps = Math.floor(((high - p) / high) * 10000);
            const growthBps =
              oldReal > 0n ? Number(((real - oldReal) * 10000n) / oldReal) : 10000;
            // Only buy when the recent flow is still buy-dominated: the dev
            // replay's winning entries had >= 80% buy share; churn (busy
            // two-sided flow) almost never bounced.
            if (
              dipBps >= DIP_LO_BPS &&
              dipBps <= DIP_HI_BPS &&
              growthBps >= DIP_GROWTH_BPS &&
              buyShare(m, slot, 1000) >= DIP_MIN_BUY_SHARE
            ) {
              const cap = state.maxBuyLamports(mint);
              const spend = DIP_SIZE < cap ? DIP_SIZE : cap;
              if (spend >= MIN_BUY && freeCash > spend + txFee) {
                orders.push({ side: 'buy', mint, quote_lamports: spend, max_slippage_bps: SLIPPAGE_BPS });
                m.lastBuySlot = slot;
                bought.add(mint);
                queuedBuys++;
                queuedSpend += spend + txFee;
                queuedMints.add(mint);
                continue;
              }
            }
          }
        }

        // Breadth leg: first cross of 3 SOL real reserve, tiny size.
        if (!m.crossedBreadth && real >= BR_MIN_REAL) m.crossedBreadth = true;
        if (m.crossedBreadth && breadthOpen + breadthQueued < BR_MAX_POSITIONS) {
          // Only the crossing batch itself buys (fresh cross, not any later dip),
          // and only when the flow is buy-dominated.
          const justCrossed = real >= BR_MIN_REAL && (m.reals.length < 2 || m.reals[m.reals.length - 2]![1] < BR_MIN_REAL);
          if (justCrossed && buyShare(m, slot, 1000) >= BR_MIN_BUY_SHARE) {
            const cap = state.maxBuyLamports(mint);
            const spend = BR_SIZE < cap ? BR_SIZE : cap;
            if (spend >= MIN_BUY && freeCash > spend + txFee) {
              orders.push({ side: 'buy', mint, quote_lamports: spend, max_slippage_bps: SLIPPAGE_BPS });
              m.lastBuySlot = slot;
              bought.add(mint);
              queuedBuys++;
              queuedSpend += spend + txFee;
              queuedMints.add(mint);
              breadthQueued++;
            }
          }
        }
      }
    }

    return orders;
  },
});
