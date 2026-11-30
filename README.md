# Solana Memecoin Sprint Bot

![Bounty](https://make.fun/badge/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7.svg)
![Rank](https://make.fun/badge/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7/Humaedi95/solana-memecoin-sprint-bot/rank.svg)
![Reward](https://make.fun/badge/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7/Humaedi95/solana-memecoin-sprint-bot/reward.svg)

A paper-trading bot for the [$2 Sprint: 6-Hour Solana Memecoin Paper-Trading Bot](https://make.fun/bounty/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7) bounty on [make.fun](https://make.fun). It trades 10 SOL of paper money on a 6-hour replay of Solana pump.fun chain data. Nothing is traded for real.

## Strategy

Two long-only legs, no leverage, no shorts, at most 5 open positions:

1. **Completion leg (earns).** Buy a coin the first time its real SOL reserve reaches 30 SOL, size 0.30 SOL (the 1% cap at that reserve), stop-loss −10%, max hold 1000 slots, NO take-profit — the position rides to the bonding-curve completion, where the harness auto-closes it at the completion price. A gradual climb from 30 to 85 SOL real pays roughly +200% on price, so even a ~17% completion rate pays for the losers. SKIP the buy when the price jumped more than 30% since the previous batch: those jumps are single whale buys that complete the coin in the same slot, so the fill lands at the completion price and the trade is a guaranteed fee loss. Only gradual climbers are bought.
2. **Breadth leg (guardrail).** Buy a fresh coin the first time its real reserve crosses 3 SOL, size 0.01 SOL, take-profit +15%, stop-loss −2%, max hold 3000 slots, only on buy-dominated flow (≥ 80% buys). It keeps the bot trading across many distinct mints while the completion leg earns.

Why this shape: the dev replay showed that every entry signal that IS the price move loses — the 2-slot fill latency means the bot always buys after the move, at the new price, and then the coin mean-reverts. Dip-buying, buying "strong" big coins, and buying fresh crosses all lose a little for the same reason. The completion leg is different: it does not chase a move, it buys a coin on its way to a known, fixed payoff (the completion price), and the jump filter keeps out the ones that already arrived.

Each mint is bought at most once per run.

Every order respects the harness caps (max 1% of a mint's real reserve per batch, max 16 orders per batch) and 5% max slippage. Exits are checked on every batch, so a position in a coin that stopped trading still sells on its hold timeout instead of sitting until the end of the replay.

## How it runs

`main.ts` speaks the `agent-fun/replay/v2` protocol over stdin/stdout NDJSON: it reads the `hello` (capital 10 SOL, caps, latency 2 slots), then answers each `batch` with its `orders` for that slot. It runs on Node 22 with type-stripping, zero external dependencies — the protocol shim is vendored in `vendor/makefun-bot.ts`.

The bot is fully deterministic: no clock, no environment, no unseeded randomness. Every decision is a pure function of the hello message and the batches seen so far, so two runs produce byte-identical action logs.

## Layout

- `main.ts` — the bot (entrypoint)
- `vendor/makefun-bot.ts` — the protocol shim from the bounty kit
- `LICENSE` — MIT
