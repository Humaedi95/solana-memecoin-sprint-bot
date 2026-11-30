// Solana Memecoin Sprint Bot — 6-hour paper-trading on pump.fun replay data.
//
// Strategy: one long-only leg, no leverage, no shorts, at most 3 open positions.
//
//   Breadth leg: buy a fresh coin the first time its real SOL reserve crosses
//   3 SOL, size 0.03 SOL (the 1% cap at the crossing moment), TP +80%,
//   SL -5%, max hold 1000 slots — and only when >= 80% of its recent SOL
//   volume was buys.
//
// Why this shape: the dev replay showed every other shape loses. Dip-buying
// loses (pullbacks keep falling), buying "strong" big coins loses (they are
// already the top), and re-buys of a dying mint were the single biggest leak.
// What survives is the fat upside tail of fresh coins: ~8% of them run +80%
// or more, which at a tight -5% stop pays for the 90% that die — provided
// the round-trip fee stays low (bigger size dilutes the fixed tx fee) and the
// hold stays short (coins bleed ~5% every few hundred slots, so a dead coin
// is cut at 1000 slots, not left to rot).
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
const MIN_REAL = 3_000_000_000n; // 3 SOL real reserve: first cross
const SIZE = 30_000_000n; // 0.03 SOL per buy (the 1% cap at the crossing moment)
const MIN_BUY_SHARE = 0.8; // >= 80% of recent SOL volume was buys
const TP_BPS = 8000; // take profit +80%
const SL_BPS = 500; // stop loss -5%
const MAX_HOLD_SLOTS = 1000;
const MAX_POSITIONS = 3;

const FLOW_WINDOW_SLOTS = 1000; // window for the buy-share filter
const SLIPPAGE_BPS = 500; // 5% max slippage on every order
const MIN_BUY = 10_000_000n; // 0.01 SOL: smallest round trip that counts
const MAX_OPEN = 5; // harness cap (the bot self-limits to MAX_POSITIONS)

// --- per-mint memory --------------------------------------------------------
interface MintMemory {
  /** [slot, real quote reserve lamports] samples. */
  reals: Array<[number, bigint]>;
  /** [slot, is_buy, sol_amount lamports] samples for buy-flow share. */
  flow: Array<[number, boolean, bigint]>;
  crossed: boolean;
  lastBuySlot: number;
}

const memory = new Map<string, MintMemory>();
// Mints ever bought in this run.
const bought = new Set<string>();

function mem(mint: string): MintMemory {
  let m = memory.get(mint);
  if (m === undefined) {
    m = { reals: [], flow: [], crossed: false, lastBuySlot: -1_000_000_000 };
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
      const heldSlots = slot - mem(mint).lastBuySlot;
      const hasSellPending = [...state.pending.values()].some(
        (po) => po.order.side === 'sell' && po.order.mint === mint,
      );
      if (hasSellPending) continue;
      if (chgBps >= TP_BPS || chgBps <= -SL_BPS || heldSlots >= MAX_HOLD_SLOTS) {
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
    const openCount = state.committedPositionCount();
    if (openCount < MAX_POSITIONS && orders.length < 16) {
      for (const e of batch.events) {
        if (orders.length >= 16) break;
        if (openCount + queuedBuys >= MAX_POSITIONS) break;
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

        // First cross of 3 SOL real reserve, tiny size, buy-dominated flow.
        if (!m.crossed && real >= MIN_REAL) m.crossed = true;
        if (!m.crossed) continue;
        // Only the crossing batch itself buys (fresh cross, not any later dip).
        const justCrossed =
          real >= MIN_REAL &&
          (m.reals.length < 2 || m.reals[m.reals.length - 2]![1] < MIN_REAL);
        if (justCrossed && buyShare(m, slot, FLOW_WINDOW_SLOTS) >= MIN_BUY_SHARE) {
          const cap = state.maxBuyLamports(mint);
          const spend = SIZE < cap ? SIZE : cap;
          if (spend >= MIN_BUY && freeCash > spend + txFee) {
            orders.push({ side: 'buy', mint, quote_lamports: spend, max_slippage_bps: SLIPPAGE_BPS });
            m.lastBuySlot = slot;
            bought.add(mint);
            queuedBuys++;
            queuedSpend += spend + txFee;
            queuedMints.add(mint);
          }
        }
      }
    }

    return orders;
  },
});
