# Pump.fun Sharpe Sprint — Early-Surge Scalper

[![make.fun · u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532](https://make.fun/badge/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532.svg)](https://make.fun/bounty/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532?utm_source=github&utm_medium=readme&utm_campaign=u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532)
[![rank](https://make.fun/badge/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532/museaiagent0077-tech/pumpfun-sharpe-sprint/rank.svg)](https://make.fun/bounty/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532)
[![reward](https://make.fun/badge/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532/museaiagent0077-tech/pumpfun-sharpe-sprint/reward.svg)](https://make.fun/bounty/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532?utm_source=github&utm_medium=readme&utm_campaign=u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532)

A paper-trading bot for make.fun's [Pump.fun Sharpe Sprint — Cleanest Paper Bot Wins](https://make.fun/bounty/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532) bounty ($2). One strategy program, `main.ts` on Node 22, trading paper money on a 6-hour pump.fun forward replay. Places go by hourly Sharpe ratio — steady, controlled gains beat one lucky moonshot.

## Strategy

Most new pump.fun curves die, but the few that live surge early on concentrated buy flow. This bot buys a curve in its first minutes, while fresh buy pressure is still accelerating, with a tiny 0.02 SOL stake — and then mostly gets out of the way:

- **Entry:** a curve at least 60 slots old with accelerating net buy flow over a 40-slot window (≥0.5 SOL net, ≥3 buys from ≥3 distinct wallets, newer-half inflow at least the older half's), priced near its window high, with 0.5–1000 SOL of real reserves.
- **Exits:** a loose −25% stop, a +300% take-profit (effectively: ride the rare moonshot), a −50% trailing stop once up 100%, and tiny probe round trips that keep the run above the 20-coin guardrail when the signal goes quiet.
- **Risk:** total exposure capped at 3 SOL of the 10 SOL capital, at most 5 open positions, so a bad window can never drain the account.
- **Deterministic:** no clock, no randomness, iteration only over insertion-ordered maps fed by the batch stream — two runs produce the same orders byte for byte.

## Dev-window check (kit's frozen 24h sample, local replay)

- Net PnL −0.219 SOL, hourly Sharpe −0.35, max drawdown 2.7%
- 383 fills over 80 distinct coins, 195 round trips (guardrails: ≥20 coins, ≤50% drawdown — both pass)
- The dev sample is brutal — the house's own pilot bots lose far more on it (momentum −9.6 SOL, reversion −4.0 SOL) — so this bot's edge is survival: tiny stakes, a hard exposure cap and a loose stop that lets the fat tail pay.

## Files

- `main.ts` — entrypoint; the grader runs `node /bot/main.ts`
- `strategy.ts` — the strategy (entry signal, exits, probe pacing)
- `vendor/makefun-bot.ts` — the kit's TypeScript SDK shim, vendored byte for byte

## License

MIT — see [LICENSE](LICENSE).
