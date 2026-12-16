// Washout Reversion, Cash-First — entrypoint for the make.fun Free Solana
// Hourly Bars Sprint. See strategy.ts for the full rationale and README.md
// for the summary. Paper money only: this bot only answers the replay
// harness on stdin/stdout and never touches real funds, a wallet, or the
// network.

import { runBars } from './vendor/makefun-bars.ts';
import { createStrategy } from './strategy.ts';

await runBars(createStrategy());
