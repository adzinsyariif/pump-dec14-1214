# Pump Dec 14 — early-flow scalp bot

[![make.fun bounty](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/adzinsyariif/pump-dec14-1214/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/adzinsyariif/pump-dec14-1214/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)

A deterministic paper-trading bot for make.fun's `pumpfun-replay` template
(`pumpfun-forward-6h`, ranked by net PnL). Paper money only; nothing here
trades real funds.

## Strategy

Local grading on the kit's dev window punished two habits: chasing coins that
were already vertical, and holding through the dump that follows. Curve fees
of roughly 1.25% a side mean a trade has to be right quickly or not at all.
So this bot scalps early strength:

- **Entry (strict tier):** a young coin (under ~20 minutes of slots) whose real
  SOL reserve is already 8–40 SOL, up 10–40% over a ~6-minute lookback (not
  parabolic), with recent buy flow at least 3x sell flow from at least 8
  distinct buyers, still printing. Size targets 0.3 SOL, always within the
  harness cap of 1% of real reserve.
- **Exits:** +15% take-profit, −6% stop, a trailing stop that arms at +10%
  and gives back 6 points, a ~4-minute time exit, and a stale exit when a held
  coin stops printing. Exits are evaluated before entries so a book slot is
  freed before a new one is opened.
- **Guardrail pacing:** the final window is 6 hours and wants round trips of
  at least 0.01 SOL on 20+ distinct coins. A pacing rule tracks how many
  distinct coins should have been traded by the current slot; only while
  behind pace does it add tiny (0.035 SOL) filler entries under looser
  filters, and fillers never crowd strict entries out of the 5-position book
  until the window is nearly over.

Everything is a pure function of the hello/batch stream — no clock, no
randomness, no network — so the two grading executions agree byte for byte.

## Layout

- `main.ts` — the strategy (entrypoint, run as `node main.ts`).
- `vendor/makefun-bot.ts` — the kit's unmodified SDK shim for the
  `agent-fun/replay/v2` wire protocol.

## Local check

Grade it with the kit, e.g.
`node cli/makefun.mjs grade-local --kit <kit> --bot . --driver process --worktree`.
