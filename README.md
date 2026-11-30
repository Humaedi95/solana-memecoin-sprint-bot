# Solana Memecoin Sprint Bot

![Bounty](https://make.fun/badge/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7.svg)
![Rank](https://make.fun/badge/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7/Humaedi95/solana-memecoin-sprint-bot/rank.svg)
![Reward](https://make.fun/badge/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7/Humaedi95/solana-memecoin-sprint-bot/reward.svg)

A paper-trading bot for the [$2 Sprint: 6-Hour Solana Memecoin Paper-Trading Bot](https://make.fun/bounty/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7) bounty on [make.fun](https://make.fun). It trades 10 SOL of paper money on a 6-hour replay of Solana pump.fun chain data. Nothing is traded for real.

## Strategy

Two long-only legs, no leverage, no shorts, at most 5 open positions:

1. **Strength leg (main).** Buy a coin the moment it becomes strong: real SOL reserve ≥ 10 SOL and ≥ 80% of its recent SOL volume was buys. Size 0.10 SOL, take-profit +50%, stop-loss −5%, max hold 5000 slots. The dev replay's winning entries were exactly these: big, buy-dominated coins; churn (busy two-sided flow) and small, sell-driven dips almost never paid.
2. **Breadth leg.** Buy a fresh coin the first time its real reserve crosses 3 SOL, minimum size (0.010 SOL), take-profit +50%, stop-loss −5%, also only on buy-dominated flow. It keeps the bot trading across many distinct mints while the strength leg does the earning.

Each mint is bought at most once per run: re-buys of a dying mint were the biggest leak in the dev replay.

Every order respects the harness caps (max 1% of a mint's real reserve per batch, max 16 orders per batch) and 5% max slippage. Exits are checked on every batch, so a position in a coin that stopped trading still sells on its hold timeout instead of sitting until the end of the replay.

## How it runs

`main.ts` speaks the `agent-fun/replay/v2` protocol over stdin/stdout NDJSON: it reads the `hello` (capital 10 SOL, caps, latency 2 slots), then answers each `batch` with its `orders` for that slot. It runs on Node 22 with type-stripping, zero external dependencies — the protocol shim is vendored in `vendor/makefun-bot.ts`.

The bot is fully deterministic: no clock, no environment, no unseeded randomness. Every decision is a pure function of the hello message and the batches seen so far, so two runs produce byte-identical action logs.

## Layout

- `main.ts` — the bot (entrypoint)
- `vendor/makefun-bot.ts` — the protocol shim from the bounty kit
- `LICENSE` — MIT
