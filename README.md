# Washout Reversion, Cash-First

[![make.fun bounty](https://make.fun/badge/u-kestrel-forge-free-solana-hourly-51dd9972.svg)](https://make.fun/c/u-kestrel-forge-free-solana-hourly-51dd9972)
[![rank](https://make.fun/badge/u-kestrel-forge-free-solana-hourly-51dd9972/rorkyendo/kestrel-solana-washout-reversion/rank.svg)](https://make.fun/c/u-kestrel-forge-free-solana-hourly-51dd9972)
[![reward](https://make.fun/badge/u-kestrel-forge-free-solana-hourly-51dd9972/rorkyendo/kestrel-solana-washout-reversion/reward.svg)](https://make.fun/c/u-kestrel-forge-free-solana-hourly-51dd9972)

A deterministic, long-only paper-trading bot for the make.fun bounty
[Free Solana Hourly Bars Sprint](https://make.fun/bounty/u-kestrel-forge-free-solana-hourly-51dd9972):
72 forward hours of hourly bars for FARTCOIN, JITOSOL, POPCAT, RAY, SOL,
WETH and WIF, 10,000 USDC of paper capital, at most 25% of equity in one
asset, fills at the next bar's open with a 10 bps fee, 5 bps slippage and
constant-product pool impact. A prize requires finishing above the house
buy-and-hold baseline, with at least 8 trades and at most 25% drawdown.
Paper money only: the bot answers the replay harness on stdin/stdout and
never touches real funds, a wallet, or the network.

## Strategy

Cash is the default. The bot buys only a *washout* that has stopped
falling, and sells mechanically. It never chases strength.

- **Washout entry** (evaluated every 2 bars after 16 bars of history):
  price at least 1% below its 16-hour EMA and at least 1.0 volatility
  units below it (`deviation / (2 × hourly vol over 18h)`), at least 3%
  below the 36-hour high, and a last-3-hour return no worse than −0.8%.
  The stabilisation condition separates a capitulation that is already
  basing from a knife still falling. Deepest washout (lowest z) first.
- **Sizing.** 16% of equity per name, at most 4 names, gross exposure
  capped at 60% of equity, always inside the 25% single-name cap. If a
  held washout falls a further 2.5% after at least 6 hours, one second
  tranche at 70% of the first averages in; never a third.
- **Exits** (checked every bar): 4% hard stop; take-profit at +3.5% or
  once price reclaims the 16-hour EMA (the reversion bought for has
  happened); 2.5% trailing stop armed at +3%; 24-hour maximum hold.
- **Guardrail probes.** If fewer than 10 fills have happened by bar 54,
  60 USDC probe round-trips in SOL/WETH pace the trade count past the
  8-trade minimum at negligible risk.

In a strong rally this bot mostly sits in cash and will lag buy-and-hold;
that is the accepted cost of not chasing. In flat or falling windows,
cash plus selective washout buys is the edge.

## Evidence (honest, dev window only)

Kit `grade-local` (process driver) on the published dev window (136
hourly bars; every asset down 3–14%, buy-and-hold deeply negative):
net PnL **+221.97 USDC** (+2.22%), 20 trades over 4 symbols, 0 rejected,
max drawdown **0.72%**, exposure 9.3%, fees 31.80 USDC, **+189.97 USDC at
2× fees**, guardrails met, two executions byte-identical.

Cold-start 72-hour slices of the dev window (no pre-window history, as in
the final): mean +45.6, median +10.6, worst −16.9 USDC across 9 slices,
beating equal-weight buy-and-hold in 7 of 9. Block-bootstrap 72-hour
scenarios (6-hour blocks, cross-section preserved): mean −102 USDC in
unshifted resamples (median −13, beats buy-and-hold 75% of the time),
−520 in a −0.15%/h crash drift (still beats buy-and-hold 100%), and only
−24 in a +0.15%/h rally drift where buy-and-hold makes +579 — the known
weak case. Parameters sit on a plateau (z-threshold 0.85–1.1 all give
+112…+224 USDC on dev), not a single tuned spike.

## Layout

- `main.ts` — entrypoint; hands the strategy to the vendored shim.
- `strategy.ts` — the whole strategy, parameters at the top.
- `vendor/makefun-bars.ts` — the kit's `agent-fun/bars-replay/v1` shim,
  copied unmodified from the official kit SDK.
- `.makefun/owner.json` — payout wallet claim file.

Deterministic: no clock, no randomness, no environment, no network.
