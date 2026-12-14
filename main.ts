// Pump.fun 6H paper sprint bot: selective momentum scalping on the bonding curve.
//
// Idea: most new coins die quietly; the ones worth touching show, within their first
// minutes, repeated net buying from many distinct wallets (buy flow several times
// sell flow) while the real SOL reserve is already deep enough that a capped order
// (<=1% of real reserve) is meaningful. Chasing a coin that is already vertical, or
// holding through the inevitable dump, both lose to the ~1.25%-a-side curve fees in
// local grading, so this is a quick scalp: buy early strength that is up modestly
// but not parabolic, then leave on rules, not hope — a small take-profit, a tight
// stop, a trailing stop once green, and a short time exit so a slot in the
// 5-position book is never parked in a coin that stopped moving. Because the final
// window is only 6 hours and the guardrail wants round trips on 20+ distinct
// coins, a pacing rule adds small filler entries (looser filters, tiny size) only
// while the distinct-coin count is behind the pace that window requires.
//
// Deterministic: decisions depend only on hello/batch data. No clock, no random.

import { runBot, LAMPORTS_PER_SOL } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const SOL = Number(LAMPORTS_PER_SOL);

// ---- tunables -------------------------------------------------------------
const SIZE_SOL = 0.3; // target spend per entry (capped by 1% of real reserve)
const MIN_REAL_SOL = 8; // real reserve floor: keeps maxBuy >= ~0.08 SOL
const MAX_REAL_SOL = 40; // enter early, before the curve is crowded
const MIN_TRADES = 12; // prints seen before a coin is eligible
const MIN_BUYERS = 8; // distinct buyers in the recent window
const MOMENTUM_SLOTS = 900; // ~6 min lookback for the price move
const MIN_MOVE = 0.1; // price must be up at least this over the lookback
const MAX_MOVE = 0.4; // ...but not already vertical (chasing tops pays fees)
const FLOW_WINDOW = 600; // slots of buy/sell flow we weigh
const MIN_FLOW_RATIO = 3.0; // recent buy SOL / sell SOL
const MAX_AGE_SLOTS = 3000; // only young coins; old curves rarely re-ignite
const TAKE_PROFIT = 0.15; // exit at +15% over cost (fees already in cost)
const STOP_LOSS = -0.06; // exit at -6%
const TRAIL_ARM = 0.1; // trailing stop arms once +10% seen
const TRAIL_GIVEBACK = 0.06; // ...and exits 6 points below the peak mark
const MAX_HOLD_SLOTS = 600; // ~4 min time exit
const STALE_SLOTS = 250; // no prints for this long while held: leave
const COOLDOWN_SLOTS = 3000; // after exiting a mint, do not re-enter it soon
const BUY_SLIPPAGE_BPS = 400; // do not chase a fill that already ran away
const SELL_SLIPPAGE_BPS = 1500; // exits must get out; a rejected sell is worse

interface Coin {
  firstSlot: number;
  lastTradeSlot: number;
  trades: number;
  // ring of [slot, price] samples, thinned to one per few slots
  samples: Array<[number, number]>;
  // recent flow entries [slot, signedSol, buyer]
  flow: Array<[number, number, string]>;
  exitedAt: number; // slot of last exit, -1 if never held
}

interface Held {
  entrySlot: number;
  peakRatio: number; // best mark/cost seen
  sellPending: boolean;
}

const coins = new Map<string, Coin>();
const held = new Map<string, Held>();
const tradedMints = new Set<string>();
let firstBatchSlot = -1;

function priceOf(vQuote: bigint, vToken: bigint): number {
  if (vToken === 0n) return 0;
  // scale to keep float precision: quote lamports per 1e9 token units
  return Number((vQuote * 1_000_000_000n) / vToken) / SOL;
}

function coinFor(mint: string, slot: number): Coin {
  let c = coins.get(mint);
  if (!c) {
    c = { firstSlot: slot, lastTradeSlot: slot, trades: 0, samples: [], flow: [], exitedAt: -1 };
    coins.set(mint, c);
  }
  return c;
}

function ingest(batch: Batch): void {
  for (const e of batch.events) {
    if (e.event === 'CreateEvent') {
      coinFor(e.mint, e.slot);
    } else if (e.event === 'TradeEvent') {
      const c = coinFor(e.mint, e.slot);
      c.trades += 1;
      c.lastTradeSlot = e.slot;
      const p = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
      const last = c.samples[c.samples.length - 1];
      if (!last || e.slot - last[0] >= 25) c.samples.push([e.slot, p]);
      else last[1] = p;
      const solAmt = Number(BigInt(e.quote_amount)) / SOL;
      c.flow.push([e.slot, e.is_buy ? solAmt : -solAmt, e.is_buy ? e.user : '']);
    }
  }
  // prune flow/samples older than the windows we read, and forget dead coins
  for (const [mint, c] of coins) {
    if (held.has(mint)) continue;
    if (batch.slot - c.lastTradeSlot > 12000 && batch.slot - c.firstSlot > 12000) {
      coins.delete(mint);
      continue;
    }
    while (c.flow.length && batch.slot - c.flow[0][0] > FLOW_WINDOW) c.flow.shift();
    while (c.samples.length > 2 && batch.slot - c.samples[0][0] > MOMENTUM_SLOTS + 400) c.samples.shift();
  }
}

function moveOver(c: Coin, slot: number, priceNow: number): number | null {
  // earliest sample at or before slot-MOMENTUM_SLOTS/2 gives a baseline
  let base: number | null = null;
  for (const [s, p] of c.samples) {
    if (s <= slot - MOMENTUM_SLOTS / 2) base = p;
    else break;
  }
  if (base === null || base <= 0) return null;
  return priceNow / base - 1;
}

function flowStats(c: Coin): { ratio: number; buyers: number; buySol: number } {
  let buy = 0;
  let sell = 0;
  const buyers = new Set<string>();
  for (const [, amt, user] of c.flow) {
    if (amt > 0) {
      buy += amt;
      if (user) buyers.add(user);
    } else sell -= amt;
  }
  return { ratio: buy / Math.max(sell, 0.02), buyers: buyers.size, buySol: buy };
}

// mark-to-market ratio of a held position vs its cost, net of an estimated sell fee
function markRatio(state: BotState, mint: string): number | null {
  const pos = state.positions.get(mint);
  const curve = state.curves.get(mint);
  if (!pos || !curve || pos.cost_lamports === 0n) return null;
  const t = pos.token_amount;
  // constant-product proceeds of selling all tokens into the virtual curve
  const gross = (curve.virtual_quote_reserves * t) / (curve.virtual_token_reserves + t);
  const net = Number(gross) * 0.9875; // ~1.25% curve fees on the way out
  return net / Number(pos.cost_lamports) - 1;
}

function decide(state: BotState, batch: Batch): OrderInput[] {
  const orders: OrderInput[] = [];
  const slot = batch.slot;
  if (firstBatchSlot < 0) firstBatchSlot = slot;

  // sync held bookkeeping with reality (fills, completions, flatten)
  for (const mint of [...held.keys()]) {
    if (!state.positions.has(mint)) {
      held.delete(mint);
      const c = coins.get(mint);
      if (c) c.exitedAt = slot;
    }
  }
  for (const mint of state.positions.keys()) {
    if (!held.has(mint)) held.set(mint, { entrySlot: slot, peakRatio: -1, sellPending: false });
    tradedMints.add(mint);
  }
  for (const p of state.pending.values()) {
    const h = held.get(p.order.mint);
    if (h && p.order.side === 'sell') h.sellPending = true;
  }

  // ---- exits first: freeing a book slot beats opening a new one ----
  for (const [mint, h] of held) {
    if (h.sellPending) continue;
    const pos = state.positions.get(mint);
    const curve = state.curves.get(mint);
    if (!pos || !curve || curve.complete) continue;
    const ratio = markRatio(state, mint);
    if (ratio === null) continue;
    if (ratio > h.peakRatio) h.peakRatio = ratio;
    const c = coins.get(mint);
    const stale = c ? slot - c.lastTradeSlot > STALE_SLOTS : false;
    const aged = slot - h.entrySlot > MAX_HOLD_SLOTS;
    const trailHit = h.peakRatio >= TRAIL_ARM && ratio <= h.peakRatio - TRAIL_GIVEBACK;
    if (ratio >= TAKE_PROFIT || ratio <= STOP_LOSS || trailHit || aged || stale) {
      orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: SELL_SLIPPAGE_BPS });
      h.sellPending = true;
    }
  }

  // ---- entries ----
  // Pacing for the 20-distinct-mints guardrail: the final window is 6h (~54k
  // slots), so aim to have ~24 distinct coins traded by then. When behind that
  // pace, small filler entries with looser filters keep the count moving; the
  // main-size entries always keep the strict filters.
  const elapsed = slot - firstBatchSlot;
  const desired = Math.min(26, 4 + (elapsed / 54000) * 22);
  const behind = tradedMints.size < desired;

  let open = state.committedPositionCount();
  const maxOpen = state.hello.caps.max_open_positions;
  if (open >= maxOpen) return orders.slice(0, state.hello.caps.max_orders_per_batch);

  interface Cand { mint: string; score: number; size: bigint }
  const cands: Cand[] = [];
  for (const [mint, c] of coins) {
    if (held.has(mint)) continue;
    if (slot - c.firstSlot > MAX_AGE_SLOTS) continue;
    if (c.exitedAt >= 0 && slot - c.exitedAt < COOLDOWN_SLOTS) continue;
    if (slot - c.lastTradeSlot > 120) continue; // must be printing right now
    const curve = state.curves.get(mint);
    if (!curve || curve.complete) continue;
    const realSol = Number(curve.real_quote_reserves) / SOL;
    const priceNow = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
    const move = moveOver(c, slot, priceNow);
    if (move === null) continue;
    const f = flowStats(c);
    const strict =
      c.trades >= MIN_TRADES && realSol >= MIN_REAL_SOL && realSol <= MAX_REAL_SOL &&
      move >= MIN_MOVE && move <= MAX_MOVE &&
      f.ratio >= MIN_FLOW_RATIO && f.buyers >= MIN_BUYERS && f.buySol >= 1.2;
    // filler tier: only while behind pace, only on coins not yet traded
    const filler =
      behind && !tradedMints.has(mint) && c.trades >= 6 &&
      realSol >= 3 && realSol <= MAX_REAL_SOL &&
      move >= -0.05 && move <= 0.6 && f.ratio >= 1.3 && f.buyers >= 4;
    if (!strict && !filler) continue;
    const cap = state.maxBuyLamports(mint);
    const want = BigInt(Math.floor((strict ? SIZE_SOL : 0.035) * SOL));
    const size = cap < want ? (cap * 92n) / 100n : want;
    if (size < 20_000_000n) continue; // keep round trips comfortably over 0.01 SOL
    // prefer strong flow + healthy-but-not-vertical move + deeper reserve;
    // strict candidates always outrank fillers
    const score = (strict ? 100 : 0) + f.ratio * 2 + Math.min(move, 0.8) * 3 + Math.min(realSol, 40) / 40 + f.buyers / 25;
    cands.push({ mint, score, size });
  }
  cands.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));

  let free = state.freeCashLamports();
  for (const cand of cands) {
    if (open >= maxOpen) break;
    // fillers (score < 100) must not crowd out strict entries, unless the
    // window is nearly over and the distinct-mint count is still short
    if (cand.score < 100 && open >= maxOpen - 2 && elapsed < 42000) continue;
    if (free < cand.size + state.txFeeLamports() * 4n) break;
    orders.push({ side: 'buy', mint: cand.mint, quote_lamports: cand.size, max_slippage_bps: BUY_SLIPPAGE_BPS });
    free -= cand.size + state.txFeeLamports();
    open += 1;
  }
  return orders.slice(0, state.hello.caps.max_orders_per_batch);
}

await runBot({
  onBatch(state, batch) {
    try {
      ingest(batch);
      return decide(state, batch);
    } catch (err) {
      console.error('batch error', err);
      return [];
    }
  },
});
