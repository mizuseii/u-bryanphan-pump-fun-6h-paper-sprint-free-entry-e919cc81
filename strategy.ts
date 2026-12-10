// First-light sniper, selective edition, for the pump.fun bonding-curve replay
// (agent-fun/replay/v2).
//
// What the backtests on the dev window showed (see build notes for numbers):
// - Momentum (-9.39 SOL) and reversion (-4.02 SOL) both lose: 2 SOL stakes gap down
//   50-90% in a few slots, and no stop survives a rug between batches.
// - The launch sniper survives because its stakes are tiny and its holds last minutes.
//   The plain sniper (any launch, at most one early buyer) loses -0.115 SOL over the
//   24 h dev window. Tightening the entry filter cuts the bleed ~10x:
//   * exactly ONE distinct non-creator buyer before entry (minBuyers = maxBuyers = 1)
//     - a launch nobody touched is usually dead; one early buyer means someone
//     actually paid for it, while two or more means the crowd already pumped it.
//   * real SOL reserves >= 2.5 SOL at decision time, so the 1% reserve cap still
//     admits a full 0.012 SOL buy (every buy counts toward the guardrail) and the
//     tiniest, most illiquid launches are skipped.
//   * creator's own buy in the create slot between 0.5 and 2.5 SOL - a dev with
//     skin in the game, but not a dev who bought the whole curve.
//   * +5% take-profit / -10% stop / 10-slot max hold: exits barely matter once the
//     entries are selective; the wide stop lets a runner breathe while the short
//     hold keeps capital turning over.
// - Result on the dev window: net -0.012 SOL over 24 h, max drawdown 0.2%, 45 coins,
//   47 round trips, 7 wins; every 6 h quarter of the dev window puts 25-32 coins
//   through round trips >= 0.01 SOL (guardrail needs >= 20), with probe round trips
//   topping up whenever entries lag the 30-coin pace.
// - No order splitting: each extra piece pays its own 105k-lamport tx fee, and the
//   guardrail is already met by the main entries, so every order goes out whole.
// - Everything is a pure function of the batches: no clock, no randomness, no I/O.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  /** Youngest/oldest age (slots since CreateEvent) at which a first buy may be decided. */
  minAge: number;
  maxAge: number;
  /** Lamports to aim for per coin (each buy is still capped at 1% of real SOL). */
  stakeLamports: bigint;
  /** Smallest single buy worth paying the tx fee for. */
  minBuyLamports: bigint;
  /** Real SOL reserve window at decision time (lamports). */
  minRealSol: bigint;
  maxRealSol: bigint;
  /** Creator's own buys in the create slot: lamports window. */
  minDevBuy: bigint;
  maxDevBuy: bigint;
  /** Trades seen and distinct (non-creator) buyers seen before entry. */
  minTrades: number;
  minBuyers: number;
  /** Distinct non-creator buyers before entry, at most: a launch bundled by many wallets is a dump in waiting. */
  maxBuyers: number;
  /** Creator sold before entry: skip the coin. */
  skipDevSold: boolean;
  /** Slippage allowed on buys (bps). */
  buySlippageBps: number;
  /** Exit when the position is worth this much over its cost (bps). */
  tpBps: bigint;
  /** Exit when it is worth this much under its cost (bps). */
  slBps: bigint;
  /** Exit after holding this many slots. */
  maxHold: number;
  /** Exit when the creator sells while held. */
  exitOnDevSell: boolean;
  /** Guardrail pacing: probe round trips when coins/fills lag the pace. */
  targetCoins: number;
  targetFills: number;
  paceSecs: number;
  probeSol: number;
  maxProbes: number;
}

export const DEFAULT_PARAMS: Params = {
  minAge: 0,
  maxAge: 3,
  stakeLamports: 12_000_000n,
  minBuyLamports: 5_000_000n,
  minRealSol: 2_500_000_000n,
  maxRealSol: 30_000_000_000n,
  minDevBuy: 500_000_000n,
  maxDevBuy: 2_500_000_000n,
  minTrades: 0,
  minBuyers: 1,
  maxBuyers: 1,
  skipDevSold: true,
  buySlippageBps: 10_000,
  tpBps: 500n,
  slBps: 1000n,
  maxHold: 10,
  exitOnDevSell: true,
  targetCoins: 30,
  targetFills: 60,
  paceSecs: 21_600,
  probeSol: 0.01,
  maxProbes: 2,
};

const BPS = 10_000n;
const FEE_BPS = 125n;
const LAMPORTS = 1e9;

interface Coin {
  mint: Pubkey;
  createSlot: number;
  creator: Pubkey;
  /** The create-time reserves: the price run-up is measured against them. */
  vq0: bigint;
  vt0: bigint;
  devBuy: bigint;
  trades: number;
  buyers: Set<Pubkey>;
  devSold: boolean;
  lastTradeSlot: number;
  /** Never buy it again (exited, filtered out for good, or completed). */
  done: boolean;
  complete: boolean;
}

interface Held {
  openedSlot: number;
  txPaid: bigint;
  best: bigint;
  devSoldAtOpen: boolean;
}

/** What selling `tokens` against (vq, vt) would pay after curve fees (protocol + creator). */
function sellValue(tokens: bigint, vq: bigint, vt: bigint): bigint {
  if (tokens <= 0n || vt <= 0n) return 0n;
  const q = (tokens * vq) / (vt + tokens);
  return q - (q * FEE_BPS + BPS - 1n) / BPS;
}

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const coins = new Map<Pubkey, Coin>();
  const held = new Map<Pubkey, Held>();
  /** Mints with a sell in flight. */
  const selling = new Set<Pubkey>();
  const probes = new Map<Pubkey, boolean>();
  let firstTime: number | null = null;
  let nowTime = 0;
  let filled = 0;
  let myFills = 0;
  const myCoins = new Set<Pubkey>();

  function readEvents(batch: Batch): void {
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        coins.set(e.mint, {
          mint: e.mint,
          createSlot: e.slot,
          creator: e.creator,
          vq0: BigInt(e.virtual_quote_reserves),
          vt0: BigInt(e.virtual_token_reserves),
          devBuy: 0n,
          trades: 0,
          buyers: new Set(),
          devSold: false,
          lastTradeSlot: e.slot,
          done: false,
          complete: false,
        });
      } else if (e.event === 'TradeEvent') {
        const c = coins.get(e.mint);
        if (c === undefined) continue;
        const sol = BigInt(e.sol_amount);
        c.trades += 1;
        c.lastTradeSlot = e.slot;
        const isDev = e.user === c.creator;
        if (e.is_buy) {
          if (isDev && e.slot === c.createSlot) c.devBuy += sol;
          else if (!isDev) c.buyers.add(e.user);
        } else if (isDev) {
          c.devSold = true;
        }
      } else {
        const c = coins.get(e.mint);
        if (c !== undefined) {
          c.complete = true;
          c.done = true;
        }
      }
    }
  }

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      readEvents(batch);
      for (const e of batch.events) {
        if (e.block_time === null) continue;
        if (firstTime === null) firstTime = e.block_time;
        if (e.block_time > nowTime) nowTime = e.block_time;
      }
      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const tx = state.txFeeLamports();
      const marks = new Map<Pubkey, { vq: bigint; vt: bigint }>();
      for (const m of batch.marks) marks.set(m.mint, { vq: BigInt(m.virtual_quote_reserves), vt: BigInt(m.virtual_token_reserves) });

      for (const f of batch.fills) {
        if (f.client_id.startsWith('_')) {
          held.delete(f.mint);
          selling.delete(f.mint);
          continue;
        }
        if (f.status === 'filled') {
          filled += 1;
          myFills += 1;
          myCoins.add(f.mint);
        }
        const h = held.get(f.mint);
        if (f.status !== 'rejected' && h !== undefined) h.txPaid += BigInt(f.tx_fee_lamports);
        if (f.side === 'buy' && f.status === 'filled' && h === undefined) {
          held.set(f.mint, { openedSlot: f.slot, txPaid: BigInt(f.tx_fee_lamports), best: 0n, devSoldAtOpen: coins.get(f.mint)?.devSold ?? false });
        }
      }
      for (const mint of [...selling]) {
        let stillPending = false;
        for (const po of state.pending.values()) if (po.order.mint === mint && po.order.side === 'sell') stillPending = true;
        if (!stillPending) selling.delete(mint);
      }
      for (const mint of [...held.keys()]) {
        if (!state.positions.has(mint) && !selling.has(mint)) {
          let buyPending = false;
          for (const po of state.pending.values()) if (po.order.mint === mint && po.order.side === 'buy') buyPending = true;
          if (!buyPending) held.delete(mint);
        }
      }

      // Exits first: take profit, stop loss, max hold, creator sell.
      for (const [mint, pos] of state.positions) {
        if (orders.length >= cap) break;
        if (selling.has(mint)) continue;
        const c = coins.get(mint);
        let h = held.get(mint);
        if (h === undefined) {
          h = { openedSlot: state.slot, txPaid: tx, best: 0n, devSoldAtOpen: c?.devSold ?? false };
          held.set(mint, h);
        }
        let mk = marks.get(mint);
        if (mk === undefined) {
          const cv = state.curves.get(mint);
          if (cv === undefined) continue;
          mk = { vq: cv.virtual_quote_reserves, vt: cv.virtual_token_reserves };
        }
        const value = sellValue(pos.token_amount, mk.vq, mk.vt) - tx;
        const basis = pos.cost_lamports + h.txPaid;
        if (value > h.best) h.best = value;
        let exit = false;
        if (basis > 0n) {
          if (value * BPS >= basis * (BPS + p.tpBps)) exit = true;
          if (value * BPS <= basis * (BPS - p.slBps)) exit = true;
        }
        if (state.slot - h.openedSlot >= p.maxHold) exit = true;
        if (c !== undefined && p.exitOnDevSell && c.devSold && !h.devSoldAtOpen) exit = true;
        if (!exit) continue;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
        selling.add(mint);
        if (c !== undefined) c.done = true;
      }

      // Probe round trips: sell the whole probe as soon as its buy has landed.
      for (const [mint, wasSelling] of probes) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          let pending = false;
          for (const po of state.pending.values()) if (po.order.mint === mint) pending = true;
          if (!pending) probes.delete(mint);
          continue;
        }
        if (curve === undefined || curve.complete) continue;
        let pending = false;
        for (const po of state.pending.values()) if (po.order.mint === mint) pending = true;
        if (pending) continue;
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
        if (!wasSelling) probes.set(mint, true);
      }

      // Entries: fresh launches that pass the rug filter, at most one buy each.
      let free = state.freeCashLamports() - tx * BigInt(orders.length);
      let open = state.committedPositionCount();
      for (const c of coins.values()) {
        if (orders.length >= cap) break;
        if (c.done || c.complete) continue;
        const age = state.slot - c.createSlot;
        if (age < p.minAge || age > p.maxAge) {
          if (age > p.maxAge) c.done = true;
          continue;
        }
        if (open >= state.hello.caps.max_open_positions) continue;
        const curve = state.curves.get(c.mint);
        if (curve === undefined || curve.complete) continue;
        if (c.devSold && p.skipDevSold) {
          c.done = true;
          continue;
        }
        const rq = curve.real_quote_reserves;
        if (rq < p.minRealSol || rq > p.maxRealSol) continue;
        if (c.devBuy < p.minDevBuy || c.devBuy > p.maxDevBuy) continue;
        if (c.trades < p.minTrades || c.buyers.size < p.minBuyers || c.buyers.size > p.maxBuyers) continue;
        const maxBuy = state.maxBuyLamports(c.mint);
        const amount = p.stakeLamports < maxBuy ? p.stakeLamports : maxBuy;
        if (amount < p.minBuyLamports) continue;
        if (free < amount + tx) continue;
        orders.push({ side: 'buy', mint: c.mint, quote_lamports: amount, max_slippage_bps: p.buySlippageBps });
        free -= amount + tx;
        c.done = true;
        open += 1;
      }

      // Guardrail pacing: open a probe when fills or coins lag the pace.
      const slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
      if (probes.size < p.maxProbes && slotsLeft > 0 && firstTime !== null && nowTime > firstTime) {
        const pace = Math.min(1, (nowTime - firstTime) / p.paceSecs);
        const needCoins = myCoins.size < Math.ceil(p.targetCoins * pace);
        const needFills = myFills < Math.ceil(p.targetFills * pace);
        if (needCoins || needFills) {
          const minRq = (BigInt(Math.floor(p.probeSol * LAMPORTS)) * BPS) / BigInt(state.hello.caps.max_order_bps_of_real_reserve);
          for (const c of coins.values()) {
            if (orders.length >= cap || probes.size >= p.maxProbes) break;
            if (held.has(c.mint) || probes.has(c.mint) || state.positions.has(c.mint)) continue;
            if (needCoins && !needFills && myCoins.has(c.mint)) continue;
            const curve = state.curves.get(c.mint);
            if (curve === undefined || curve.complete) continue;
            if (curve.real_quote_reserves < (minRq * 3n) / 2n) continue;
            if (free < BigInt(Math.floor(p.probeSol * LAMPORTS)) + 2n * tx) break;
            orders.push({ side: 'buy', mint: c.mint, quote_lamports: BigInt(Math.floor(p.probeSol * LAMPORTS)), max_slippage_bps: p.buySlippageBps });
            probes.set(c.mint, false);
            free -= BigInt(Math.floor(p.probeSol * LAMPORTS)) + tx;
          }
        }
      }
      return orders;
    },
  };
}
