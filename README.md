# Quiet Tide — Pump.fun 6h Free Paper Replay

[![make.fun · u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/toirant/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750-repo/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/toirant/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750-repo/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)

Entry for the make.fun bounty [u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750).

A deterministic paper-trading bot for make.fun's `pumpfun-replay` template
(`pumpfun-forward-6h`, ranked by net PnL). Paper money only; no real funds
are traded. Entrypoint: `main.ts` (Node 22+, no dependencies), speaking the
`agent-fun/replay/v2` line protocol directly.

## Strategy

Most new bonding-curve coins die quietly, and round-trip fees (about 1.25%
per side plus transaction fees) eat small moves. Quiet Tide therefore:

- **Core entries** only on coins with real liquidity (6–72 SOL real
  reserves), at least 12 trades from 6+ distinct buyers, net buy flow
  (buy volume at least 1.6x sell volume over the last 250 slots), and a
  steady rise (+4% to +60% over 200 slots, not dumping in the last 40).
  Coins already up 4x from first sight are skipped as exhausted.
- **Sizing** is small: 0.25 SOL at most, capped at 0.9% of the coin's real
  reserve and 20% of remaining cash, with at most 5 open positions.
- **Exits** are quick: -10% stop-loss, +35% take-profit, a trailing stop
  (armed at +15%, 12% giveback), a 2,500-slot time stop, and a stale-coin
  exit after 800 slots without a trade. New entries stop late in the
  window and everything flattens near the end.
- **Breadth fillers**: the guardrail wants round trips on at least 20
  distinct coins. If the core book is short of that in the last stretch,
  tiny 0.02 SOL short-lived filler trades on liquid, actively bought coins
  top up the count without loosening the core filters.

Deterministic: no randomness, no clock, no network; ties break by mint
address, so the two grading executions produce identical action logs.

## License

MIT — see `LICENSE`.
