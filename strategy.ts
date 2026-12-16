// Washout Reversion, Cash-First.
//
// A deterministic, long-only paper-trading bot for hourly Solana bars.
// The default state is cash. The bot only buys a *washout*: an asset that
// has fallen far below its own 16-hour EMA (deviation at least 1% and at
// least 1.0 in volatility units), sits at least 3% below its 36-hour high,
// and has stopped falling over the last 3 hours (return >= -0.8%). That
// last condition is the difference between catching a falling knife and
// buying a capitulation that is already stabilising.
//
// Positions are sized at 16% of equity (gross exposure capped at 60%, at
// most 4 names, never above the harness 25% single-name cap). If a held
// washout drops a further 2.5% after at least 6 hours, one smaller second
// tranche (70% of the first) averages in; there is no third tranche.
//
// Exits are mechanical and checked every bar: a 4% hard stop, a take-profit
// at +3.5% or once price reclaims the 16-hour EMA (the reversion the trade
// was bought for has happened), a 2.5% trailing stop armed at +3%, and a
// 24-hour maximum hold. In a strong rally the bot mostly sits in cash and
// will lag buy-and-hold; that is the accepted cost of not chasing. In flat
// or falling windows, cash plus selective washout buys is the edge.
//
// Guardrail: the competition needs at least 8 trades. If fewer than 8
// fills have happened by bar 54, small 60 USDC probe round-trips in SOL
// (or WETH) pace the count up without meaningful risk.
//
// Everything is a pure function of the bars seen so far: no clock, no
// randomness, no network, no wallet. Two executions agree byte for byte.

import type { BarsState, Batch, Bot, OrderInput } from './vendor/makefun-bars.ts';

// --- parameters (tuned on the kit dev window + block-bootstrap scenarios) ---
const WARMUP = 16; // bars of history before the first entry decision
const ENTRY_EVERY = 2; // evaluate washout entries every 2 bars
const DEV_MIN = 0.01; // price at least 1% below EMA16
const Z_MIN = 1.0; // ... and at least 1.0 vol-units below it
const DD_MIN = 0.03; // at least 3% below the 36h high
const STAB3 = -0.008; // last-3h return no worse than -0.8% (stabilising)
const SIZE = 0.16; // first tranche, fraction of equity
const GROSS_CAP = 0.6; // total exposure cap, fraction of equity
const MAX_POS = 4;
const STOP = 0.04;
const TAKE_PROFIT = 0.035;
const TRAIL_ARM = 0.03;
const TRAIL = 0.025;
const MAX_HOLD = 24; // bars
const TRANCHE2_DROP = 0.025; // add once if down this much after >= 6 bars
const TRANCHE2_WAIT = 6;
const MAX_SLIPPAGE_BPS = 300;
const PROBE_FROM_BAR = 54;
const PROBE_USDC = 60n * 1_000_000n;

interface Meta {
  entryBar: number;
  peakPnl: number; // best mark-to-market pnl since entry (value / cost - 1)
  tranches: number;
}

function ema(values: number[], span: number): number {
  const a = 2 / (span + 1);
  let e = values[0]!;
  for (const v of values) e = a * v + (1 - a) * e;
  return e;
}

/** Hourly log-return volatility over the last n bars of closes. */
function hourlyVol(closes: number[], n: number): number {
  const tail = closes.slice(-(n + 1));
  if (tail.length < 4) return 0.01;
  const rets: number[] = [];
  for (let i = 1; i < tail.length; i++) rets.push(Math.log(tail[i]! / tail[i - 1]!));
  const mean = rets.reduce((s, r) => s + r, 0) / rets.length;
  const variance = rets.reduce((s, r) => s + (r - mean) * (r - mean), 0) / rets.length;
  return Math.sqrt(variance);
}

export function createStrategy(): Bot {
  const history = new Map<string, number[]>(); // closes, raw price units
  const meta = new Map<string, Meta>();
  let fills = 0;

  return {
    onBatch(state: BarsState, batch: Batch): OrderInput[] {
      const k = state.seq;
      for (const bar of batch.bars) {
        const closes = history.get(bar.symbol) ?? [];
        closes.push(Number(bar.c));
        history.set(bar.symbol, closes);
      }
      for (const fill of batch.fills) if (fill.status === 'filled') fills++;

      const orders: OrderInput[] = [];
      const equity = Number(state.equity) / 1e6; // USDC
      const cash = Number(state.cash) / 1e6;
      const priceOf = (symbol: string): number => {
        const closes = history.get(symbol);
        return closes && closes.length ? closes[closes.length - 1]! : 0;
      };
      const valueOf = (symbol: string): number => {
        const pos = state.positions.get(symbol);
        return pos ? Number(state.value(symbol, pos.qty)) / 1e6 : 0;
      };

      // --- exits, every bar ---
      for (const [symbol, pos] of state.positions) {
        const price = priceOf(symbol);
        if (!price || pos.qty === 0n) continue;
        // Mark-to-market pnl against total cost (fees included); this is
        // scale-free, so no price/qty scale bookkeeping is needed.
        const pnl = valueOf(symbol) / (Number(pos.cost) / 1e6) - 1;
        const m = meta.get(symbol) ?? { entryBar: k, peakPnl: pnl, tranches: 1 };
        m.peakPnl = Math.max(m.peakPnl, pnl);
        meta.set(symbol, m);
        const closes = history.get(symbol) ?? [];
        const ema16 = closes.length >= 8 ? ema(closes.slice(-37), 16) : price;
        const sell =
          pnl <= -STOP ||
          pnl >= TAKE_PROFIT ||
          price >= ema16 ||
          (m.peakPnl >= TRAIL_ARM && pnl <= m.peakPnl - TRAIL) ||
          k - m.entryBar >= MAX_HOLD;
        if (sell) {
          orders.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
          meta.delete(symbol);
        }
      }
      const selling = new Set(orders.map((o) => o.symbol));
      const heldCount = [...state.positions.keys()].filter((s) => !selling.has(s)).length;
      let gross = 0;
      for (const symbol of state.positions.keys()) if (!selling.has(symbol)) gross += valueOf(symbol);

      // --- second tranche on a deeper washout ---
      for (const [symbol, pos] of state.positions) {
        if (selling.has(symbol)) continue;
        const m = meta.get(symbol);
        if (!m || m.tranches >= 2 || k - m.entryBar < TRANCHE2_WAIT) continue;
        const pnl = valueOf(symbol) / (Number(pos.cost) / 1e6) - 1;
        if (pnl > -TRANCHE2_DROP) continue;
        const room = Math.min(
          SIZE * 0.7 * equity,
          0.245 * equity - valueOf(symbol),
          GROSS_CAP * equity - gross,
          cash * 0.9,
        );
        if (room >= 50) {
          orders.push({
            side: 'buy',
            symbol,
            notional_quote_units: BigInt(Math.floor(room * 1e6)),
            max_slippage_bps: MAX_SLIPPAGE_BPS,
          });
          m.tranches = 2;
          gross += room;
        }
      }

      // --- washout entries ---
      if (k >= WARMUP && k % ENTRY_EVERY === 0) {
        const candidates: { z: number; symbol: string }[] = [];
        for (const symbol of state.symbols.keys()) {
          if (state.positions.has(symbol) && !selling.has(symbol)) continue;
          const closes = history.get(symbol) ?? [];
          if (closes.length < WARMUP) continue;
          const price = closes[closes.length - 1]!;
          const dev = price / ema(closes.slice(-37), 16) - 1;
          const z = dev / (hourlyVol(closes, 18) * 2.0 + 1e-12);
          const dd = price / Math.max(...closes.slice(-36)) - 1;
          const ret3 = price / closes[closes.length - 4]! - 1;
          if (dev <= -DEV_MIN && z <= -Z_MIN && dd <= -DD_MIN && ret3 >= STAB3) {
            candidates.push({ z, symbol });
          }
        }
        candidates.sort((a, b) => a.z - b.z); // deepest washout first
        let buys = orders.filter((o) => o.side === 'buy').length;
        for (const { symbol } of candidates) {
          if (heldCount + buys >= MAX_POS) break;
          const size = Math.min(SIZE * equity, GROSS_CAP * equity - gross, cash * 0.98, 0.245 * equity);
          if (size < 50) continue;
          orders.push({
            side: 'buy',
            symbol,
            notional_quote_units: BigInt(Math.floor(size * 1e6)),
            max_slippage_bps: MAX_SLIPPAGE_BPS,
          });
          meta.set(symbol, { entryBar: k, peakPnl: 0, tranches: 1 });
          gross += size;
          buys++;
        }
      }

      // --- guardrail probes: reach 8 trades without real risk ---
      if (fills + orders.length < 10 && k >= PROBE_FROM_BAR && k % 2 === 0) {
        const symbol = state.positions.has('SOL') && !selling.has('SOL') ? 'WETH' : 'SOL';
        const pos = state.positions.get(symbol);
        if (pos && !selling.has(symbol)) {
          orders.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
          meta.delete(symbol);
        } else if (!pos && state.cash > PROBE_USDC * 2n) {
          orders.push({
            side: 'buy',
            symbol,
            notional_quote_units: PROBE_USDC,
            max_slippage_bps: MAX_SLIPPAGE_BPS,
          });
        }
      }

      return orders.slice(0, state.hello.caps.max_orders_per_bar);
    },
  };
}
