// Solana Memecoin Sprint Bot — 6-hour paper-trading on pump.fun replay data.
//
// Strategy: two long-only legs, no leverage, no shorts, at most 5 open positions.
//
//   1. Completion leg (earns): buy a coin the first time its real SOL reserve
//      reaches 30 SOL, size 0.30 SOL (the 1% cap at that reserve), stop-loss
//      -10%, max hold 1000 slots, NO take-profit — the position rides to the
//      bonding-curve completion, where the harness auto-closes it at the
//      completion price. A gradual climb from 30 to 85 SOL real pays roughly
//      +200% on price, so even a ~17% completion rate pays for the losers.
//      SKIP the buy when the price jumped more than 30% since the previous
//      batch: those jumps are single whale buys that complete the coin in the
//      same slot, so the fill lands at the completion price and the trade is
//      a guaranteed fee loss. Only gradual climbers are bought.
//   2. Breadth leg (guardrail): buy a fresh coin the first time its real
//      reserve crosses 3 SOL, size 0.01 SOL, TP +15%, SL -2%, max hold 3000
//      slots, only on buy-dominated flow (>= 80% buys). It keeps the bot
//      trading across many distinct mints while the completion leg earns.
//
// Why this shape: the dev replay showed that every entry signal that IS the
// price move loses — the 2-slot fill latency means the bot always buys after
// the move, at the new price, and then the coin mean-reverts. Dip-buying,
// buying "strong" big coins, and buying fresh crosses all lose a little for
// the same reason. The completion leg is different: it does not chase a move,
// it buys a coin on its way to a known, fixed payoff (the completion price),
// and the jump filter keeps out the ones that already arrived.
//
// Each mint is bought at most once per run.
//
// The bot speaks agent-fun/replay/v2: it reads a hello with its capital and
// caps, then answers every batch with its orders for that slot. Orders decided
// on the batch for slot s fill at slot s + 2 (latency_slots). Fully
// deterministic: no clock, no environment, no unseeded randomness — every
// decision is a pure function of the hello and the batches seen so far.

import { runBot } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

// --- tunables (lamports / bps, all integers) -------------------------------
// Completion leg.
const CP_MIN_REAL = 30_000_000_000n; // 30 SOL real reserve
const CP_SIZE = 300_000_000n; // 0.30 SOL (the 1% cap at 30 SOL real)
const CP_MAX_JUMP_BPS = 3000; // skip if price jumped > +30% since last batch
const CP_SL_BPS = 1000; // stop loss -10%
const CP_MAX_HOLD_SLOTS = 1000;
const CP_MAX_POSITIONS = 2;
// No take-profit on the completion leg: the payoff is the completion itself.
// (CP_TP_BPS is set far above any reachable move so the TP branch never fires.)
const CP_TP_BPS = 100000;

// Breadth leg.
const BR_MIN_REAL = 3_000_000_000n; // 3 SOL real reserve: first cross
const BR_SIZE = 10_000_000n; // 0.01 SOL
const BR_MIN_BUY_SHARE = 0.8; // >= 80% of recent SOL volume was buys
const BR_TP_BPS = 1500; // take profit +15%
const BR_SL_BPS = 200; // stop loss -2%
const BR_MAX_HOLD_SLOTS = 3000;
const BR_MAX_POSITIONS = 3;

const FLOW_WINDOW_SLOTS = 1000; // window for the buy-share filter
const SLIPPAGE_BPS = 500; // 5% max slippage on every order
const MIN_BUY = 10_000_000n; // 0.01 SOL: smallest round trip that counts
const MAX_OPEN = 5; // harness cap

// --- per-mint memory --------------------------------------------------------
interface MintMemory {
  /** [slot, real quote reserve lamports] samples. */
  reals: Array<[number, bigint]>;
  /** [slot, is_buy, sol_amount lamports] samples for buy-flow share. */
  flow: Array<[number, boolean, bigint]>;
  /** Price (quote per token) at the end of the previous batch that had this mint. */
  lastPrice: number;
  crossedBreadth: boolean;
  crossedCompletion: boolean;
  lastBuySlot: number;
}

const memory = new Map<string, MintMemory>();
// Mints ever bought in this run, either leg.
const bought = new Set<string>();

function mem(mint: string): MintMemory {
  let m = memory.get(mint);
  if (m === undefined) {
    m = {
      reals: [],
      flow: [],
      lastPrice: 0,
      crossedBreadth: false,
      crossedCompletion: false,
      lastBuySlot: -1_000_000_000,
    };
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
  while (m.reals.length > 0 && m.reals[0]![0] < cut) m.reals.shift();
  while (m.flow.length > 0 && m.flow[0]![0] < cut) m.flow.shift();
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
    // are touched, so a batch with no events costs nothing. The price jump for
    // the completion filter is measured batch-to-batch: lastPrice holds the
    // price at the end of the previous batch that had this mint.
    const jumps = new Map<string, number>();
    for (const e of batch.events) {
      if (e.event !== 'TradeEvent') continue;
      const curve = state.curves.get(e.mint);
      if (curve === undefined) continue;
      const m = mem(e.mint);
      const p = priceOf(curve);
      if (m.lastPrice > 0 && p > 0) {
        jumps.set(e.mint, Math.floor(((p - m.lastPrice) / m.lastPrice) * 10000));
      }
      m.lastPrice = p;
      m.reals.push([e.slot, curve.real_quote_reserves]);
      m.flow.push([e.slot, e.is_buy, BigInt(e.sol_amount)]);
      prune(m, e.slot, FLOW_WINDOW_SLOTS + 200);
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
      const tp = isBreadth ? BR_TP_BPS : CP_TP_BPS;
      const sl = isBreadth ? BR_SL_BPS : CP_SL_BPS;
      const hold = isBreadth ? BR_MAX_HOLD_SLOTS : CP_MAX_HOLD_SLOTS;
      const heldSlots = slot - mem(mint).lastBuySlot;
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
    let queuedBuys = 0;
    let queuedSpend = 0n;
    const queuedMints = new Set<string>();
    let breadthQueued = 0;
    let completionQueued = 0;
    const openCount = state.committedPositionCount();
    if (openCount < MAX_OPEN && orders.length < 16) {
      const breadthOpen =
        [...state.positions.values()].filter((h) => h.cost_lamports <= BR_SIZE + 200_000n).length +
        [...state.pending.values()].filter(
          (po) => po.order.side === 'buy' && BigInt(po.order.quote_lamports) <= BR_SIZE + 200_000n,
        ).length;
      const completionOpen =
        [...state.positions.values()].filter((h) => h.cost_lamports > BR_SIZE + 200_000n).length +
        [...state.pending.values()].filter(
          (po) => po.order.side === 'buy' && BigInt(po.order.quote_lamports) > BR_SIZE + 200_000n,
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
        const p = priceOf(curve);
        if (p <= 0) continue;
        const real = curve.real_quote_reserves;
        const freeCash = state.freeCashLamports() - queuedSpend;
        const txFee = state.txFeeLamports();

        // Completion leg: first time real reaches 30 SOL, gradual climb only.
        if (!m.crossedCompletion && real >= CP_MIN_REAL) m.crossedCompletion = true;
        const justCrossedCompletion =
          real >= CP_MIN_REAL &&
          (m.reals.length < 2 || m.reals[m.reals.length - 2]![1] < CP_MIN_REAL);
        if (
          justCrossedCompletion &&
          completionOpen + completionQueued < CP_MAX_POSITIONS
        ) {
          const jumpBps = jumps.get(mint) ?? 0;
          if (jumpBps <= CP_MAX_JUMP_BPS) {
            const cap = state.maxBuyLamports(mint);
            const spend = CP_SIZE < cap ? CP_SIZE : cap;
            if (spend >= MIN_BUY && freeCash > spend + txFee) {
              orders.push({ side: 'buy', mint, quote_lamports: spend, max_slippage_bps: SLIPPAGE_BPS });
              m.lastBuySlot = slot;
              bought.add(mint);
              queuedBuys++;
              queuedSpend += spend + txFee;
              queuedMints.add(mint);
              completionQueued++;
              continue;
            }
          }
        }

        // Breadth leg: first cross of 3 SOL real reserve, tiny size, buy-dominated flow.
        if (!m.crossedBreadth && real >= BR_MIN_REAL) m.crossedBreadth = true;
        if (!m.crossedBreadth) continue;
        const justCrossedBreadth =
          real >= BR_MIN_REAL &&
          (m.reals.length < 2 || m.reals[m.reals.length - 2]![1] < BR_MIN_REAL);
        if (justCrossedBreadth && breadthOpen + breadthQueued < BR_MAX_POSITIONS) {
          if (buyShare(m, slot, FLOW_WINDOW_SLOTS) >= BR_MIN_BUY_SHARE) {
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
