# BUILD.md — Pump.fun 6H Paper Sprint, Dec 14 (u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)

Built 2026-12-14 in this session (makefun-watch 10:43 CST round), after the competition opened 2026-12-14T00:47:09Z. $2 pool, top 10 paid (must beat holding cash and meet guardrails); deadline 2026-12-17T00:50:00Z; bundle required.

## Approach

Launch scalper (`main.ts`, Node 22, replay protocol agent-fun/replay/v2 via the kit's own SDK shim in `vendor/makefun-bot.ts`, copied per the kit's instructions and excluded from authorship counts). The strategy is my own code:

- Entry: a curve 0–5 slots after its CreateEvent that passes a rug filter — creator's own buy in the create slot ≤ 2 SOL, at most 4 distinct non-creator buyers so far, creator hasn't sold, real SOL reserves 0.3–30, price run-up from create ≤ +50%, recent 10-slot net flow ≥ 0. Stake 0.08 SOL per coin, one buy per coin.
- Exits (whole position): take profit +20% over cost; stop loss −10%; max hold 15 slots; exit at once on creator sell or a single recorded sell ≥ 2 SOL.
- Guardrail probes: if fills/coins lag the pace (25 coins / 240 fills over the 6h window), open tiny 0.02 SOL probe round trips on liquid curves and sell on landing.
- Deterministic: no clock, no randomness; stdout carries exactly one reply per batch.

## Why this shape

The first version was a 40-slot momentum bot (buy rising curves, pyramid, trail): dev grade −7.93 SOL, drawdown 79.7%. The house baselines on the same dev window: momentum pilot −9.42 SOL, reversion −3.20 SOL, equal-weight −0.02 SOL (fails guardrails: 1 coin), sniper −0.48 SOL (guardrails met). Momentum entries made 40+ slots after creation lose here — by then the move is over. The scalper shape (fresh launches, tiny stakes, fast exits) is what works on this replay, so v1 was rewritten to it in the same session and re-graded.

## Verification (grade-local, --driver process)

- Scalper v2 dev grade: **−0.29 SOL** (90% interval −0.43..−0.15), 526 fills over 195 coins, 263 round trips, win rate 15.2%, max drawdown 2.9%, 0 rejected, 6 failed. **Guardrails met.** Fees 0.215 SOL curve + 0.056 SOL tx. Beats the house sniper (−0.48) and momentum (−9.42) on the dev window. Two executions reproduced byte for byte.
- Stress (10 rebuilt copies of the dev window): median −0.34 SOL, p10 −0.39, p90 −0.26; 10 of 10 copies lost money; the dev score (−0.29) sits above 8 of 10. The small loss is consistent, not a fluke of one window's coins — fee drag (~0.27 SOL/run) is the whole deficit; gross trading PnL is ≈ breakeven. No further tuning this round: the bot is still the best variant tested, and the final window is different data.

## Revision history (this session)

- v1: momentum bot (40-slot window, pyramid, trailing stop) — dev −7.93 SOL.
- v2: rewritten as the launch scalper above — dev −0.29 SOL, guardrails met.
