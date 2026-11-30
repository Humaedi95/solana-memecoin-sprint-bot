// Solana Memecoin Sprint Bot — 6-hour paper-trading on pump.fun replay data.
//
// Strategy (two long-only legs, no leverage, no shorts, at most 5 open positions):
//   1. Strength leg (main): buy a coin the moment it becomes strong — real SOL
//      reserve >= 10 SOL and >= 80% of its recent SOL volume was buys. Size
//      0.10 SOL, TP +50%, SL -5%, max hold 5000 slots. The dev replay's
//      winning entries were exactly these: big, buy-dominated coins; churn
//      (busy two-sided flow) and small, sell-driven dips almost never paid.
//   2. Breadth leg: buy a fresh coin the first time its real reserve crosses
//      3 SOL, minimum size (0.010 SOL), TP +50%, SL -5%, also only on
//      buy-dominated flow. It keeps the bot trading across many distinct
//      mints (guardrail) while the strength leg does the earning.
//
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

// --- tunables (lamports / bps, all integers) -------------------------------
const STR_MIN_REAL = 10_000_000_000n; // 10 SOL real reserve before a strength buy
const STR_SIZE = 100_000_000n; // 0.10 SOL per strength buy (the 1% cap at 10 SOL)
const STR_MIN_BUY_SHARE = 0.8; // >= 80% of recent SOL volume was buys
const STR_TP_BPS = 5000; // take profit +50%
const STR_SL_BPS = 500; // stop loss -5%
const STR_MAX_HOLD_SLOTS = 5000;
const STR_MAX_POSITIONS = 3;

const BR_MIN_REAL = 3_000_000_000n; // 3 SOL real reserve: first cross
const BR_SIZE = 10_000_000n; // 0.010 SOL per breadth buy (minimum that counts)
const BR_MIN_BUY_SHARE = 0.8; // >= 80% of recent SOL volume was buys
const BR_TP_BPS = 5000; // take profit +50%
const BR_SL_BPS = 500; // stop loss -5%
const BR_MAX_HOLD_SLOTS = 3000;
const BR_MAX_POSITIONS = 2; // breadth never takes more than 2 of the 5 slots

const FLOW_WINDOW_SLOTS = 1000; // window for the buy-share filter
const SLIPPAGE_BPS = 500; // 5% max slippage on every order
const MIN_BUY = 10_000_000n; // 0.01 SOL: smallest round trip that counts
const MAX_OPEN = 5;

// --- per-mint memory --------------------------------------------------------
interface MintMemory {
  /** [slot, real quote reserve lamports] samples. */
  reals: Array<[number, bigint]>;
  /** [slot, is_buy, sol_amount lamports] samples for buy-flow share. */
  flow: Array<[number, boolean, bigint]>;
  crossedBreadth: boolean;
  strongSeen: boolean;
  lastBuySlot: number;
}

const memory = new Map<string, MintMemory>();
// Mints ever bought in this run, either leg.
const bought = new Set<string>();

function mem(mint: string): MintMemory {
  let m = memory.get(mint);
  if (m === undefined) {
    m = { reals: [], flow: [], crossedBreadth: false, strongSeen: false, lastBuySlot: -1_000_000_000 };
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
    // are touched, so a batch with no events costs nothing.
    for (const e of batch.events) {
      if (e.event !== 'TradeEvent') continue;
      const curve = state.curves.get(e.mint);
      if (curve === undefined) continue;
      const m = mem(e.mint);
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
      const tp = isBreadth ? BR_TP_BPS : STR_TP_BPS;
      const sl = isBreadth ? BR_SL_BPS : STR_SL_BPS;
      const hold = isBreadth ? BR_MAX_HOLD_SLOTS : STR_MAX_HOLD_SLOTS;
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
    // Local accounting for the orders queued in this batch: the shim only
    // records them after onBatch returns, so state.* cannot see them yet.
    let queuedBuys = 0;
    let queuedSpend = 0n;
    const queuedMints = new Set<string>();
    let breadthQueued = 0;
    let strengthQueued = 0;
    const openCount = state.committedPositionCount();
    if (openCount < MAX_OPEN && orders.length < 16) {
      const breadthOpen =
        [...state.positions.values()].filter((h) => h.cost_lamports <= BR_SIZE + 200_000n).length +
        [...state.pending.values()].filter(
          (po) => po.order.side === 'buy' && BigInt(po.order.quote_lamports) <= BR_SIZE + 200_000n,
        ).length;
      const strengthOpen =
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
        const share = buyShare(m, slot, FLOW_WINDOW_SLOTS);

        // Strength leg: buy the moment the coin becomes strong.
        const strong = real >= STR_MIN_REAL && share >= STR_MIN_BUY_SHARE;
        if (strong && !m.strongSeen && strengthOpen + strengthQueued < STR_MAX_POSITIONS) {
          const cap = state.maxBuyLamports(mint);
          const spend = STR_SIZE < cap ? STR_SIZE : cap;
          if (spend >= MIN_BUY && freeCash > spend + txFee) {
            orders.push({ side: 'buy', mint, quote_lamports: spend, max_slippage_bps: SLIPPAGE_BPS });
            m.lastBuySlot = slot;
            bought.add(mint);
            queuedBuys++;
            queuedSpend += spend + txFee;
            queuedMints.add(mint);
            strengthQueued++;
          }
        }
        m.strongSeen = strong;

        // Breadth leg: first cross of 3 SOL real reserve, tiny size.
        if (!m.crossedBreadth && real >= BR_MIN_REAL) m.crossedBreadth = true;
        if (m.crossedBreadth && breadthOpen + breadthQueued < BR_MAX_POSITIONS) {
          // Only the crossing batch itself buys (fresh cross, not any later dip),
          // and only when the flow is buy-dominated.
          const justCrossed =
            real >= BR_MIN_REAL &&
            (m.reals.length < 2 || m.reals[m.reals.length - 2]![1] < BR_MIN_REAL);
          if (justCrossed && share >= BR_MIN_BUY_SHARE) {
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
