// Proven-tape pyramid paper trader for pump.fun bonding curves.
//
// Most launches die quickly. This bot waits for proof instead of sniping
// birth: a coin must already hold meaningful real SOL reserve, show many
// distinct recent buyers, no single dominant wallet, a buy-led tape in both
// a slow and a fast window, a real run from its first price, and no creator
// selling into strength. It then probes small, adds only while the position
// is winning and buyers keep arriving, and exits mechanically on a hard
// stop, a trailing stop after a genuine gain, a graduation harvest near
// curve completion, a tape flip, creator selling, or a time stop. Small
// breadth trades on calmer proven coins pace the distinct-mint round-trip
// guardrail without letting breadth dominate risk. Deterministic: no clock,
// no randomness, candidates sorted by score then mint.

import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000;
const WINDOW_SLOTS = 54_000; // six hours at roughly 2.5 slots per second

interface Trade {
  slot: number;
  buy: boolean;
  amount: number;
  user: string;
}

interface Tape {
  born: number;
  creator: string;
  creatorSold: boolean;
  firstPrice: number;
  peakPrice: number;
  trades: Trade[];
  prices: Array<[number, number]>;
  lastReserve: number;
}

interface Held {
  since: number;
  adds: number;
  lastAdd: number;
  peakMultiple: number;
  harvested: boolean;
  graduated: boolean;
  breadth: boolean;
}

const tapes = new Map<string, Tape>();
const held = new Map<string, Held>();
const cooldownUntil = new Map<string, number>();
const entriesPerMint = new Map<string, number>();
const boughtEnough = new Set<string>();
const roundTripped = new Set<string>();
let firstSlot = -1;

function priceOf(vQuote: bigint, vToken: bigint): number {
  if (vToken <= 0n) return 0;
  return Number(vQuote) / Number(vToken);
}

function tapeFor(mint: string, slot: number): Tape {
  let tape = tapes.get(mint);
  if (!tape) {
    tape = {
      born: slot,
      creator: '',
      creatorSold: false,
      firstPrice: 0,
      peakPrice: 0,
      trades: [],
      prices: [],
      lastReserve: 0,
    };
    tapes.set(mint, tape);
  }
  return tape;
}

function flowStats(tape: Tape, slot: number, span: number) {
  let buyVol = 0;
  let sellVol = 0;
  let biggestBuy = 0;
  const buyers = new Set<string>();
  const sellers = new Set<string>();
  for (const t of tape.trades) {
    if (slot - t.slot > span) continue;
    if (t.buy) {
      buyVol += t.amount;
      buyers.add(t.user);
      if (t.amount > biggestBuy) biggestBuy = t.amount;
    } else {
      sellVol += t.amount;
      sellers.add(t.user);
    }
  }
  const total = buyVol + sellVol;
  return {
    buyVol,
    sellVol,
    buyers: buyers.size,
    sellers: sellers.size,
    buyShare: total > 0 ? buyVol / total : 0,
    dominance: buyVol > 0 ? biggestBuy / buyVol : 1,
  };
}

function priceAgo(tape: Tape, slot: number, span: number): number {
  let found = 0;
  for (const [s, p] of tape.prices) {
    if (s <= slot - span) found = p;
    else break;
  }
  return found;
}

function realizableValue(state: BotState, mint: string): number {
  const pos = state.positions.get(mint);
  const curve = state.curves.get(mint);
  if (!pos || !curve || curve.virtual_token_reserves <= 0n) return 0;
  const tokens = Number(pos.token_amount);
  const vT = Number(curve.virtual_token_reserves);
  const vQ = Number(curve.virtual_quote_reserves);
  return (vQ * tokens) / (vT + tokens);
}

export function onBatch(state: BotState, batch: Batch): OrderInput[] {
  const slot = batch.slot;
  if (firstSlot < 0) firstSlot = slot;
  const elapsed = slot - firstSlot;
  const orders: OrderInput[] = [];
  const changed = new Set<string>();

  for (const fill of batch.fills) {
    if (fill.status !== 'filled') continue;
    if (fill.side === 'buy' && Number(fill.quote_lamports) >= 0.01 * SOL) {
      boughtEnough.add(fill.mint);
    }
    if (fill.side === 'sell' && boughtEnough.has(fill.mint) && !state.positions.has(fill.mint)) {
      roundTripped.add(fill.mint);
      held.delete(fill.mint);
      cooldownUntil.set(fill.mint, slot + 2500);
    }
  }

  for (const e of batch.events) {
    if (e.event === 'CreateEvent') {
      const tape = tapeFor(e.mint, e.slot);
      tape.born = e.slot;
      tape.creator = e.creator;
      tape.firstPrice = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
      tape.peakPrice = tape.firstPrice;
    } else if (e.event === 'TradeEvent') {
      const reserve = Number(e.real_quote_reserves) / SOL;
      const interesting = reserve >= 2 || state.positions.has(e.mint) || held.has(e.mint);
      if (!interesting && !tapes.has(e.mint)) continue;
      const tape = tapeFor(e.mint, e.slot);
      if (!tape.creator) tape.creator = e.creator;
      const price = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
      if (tape.firstPrice === 0) tape.firstPrice = price;
      if (price > tape.peakPrice) tape.peakPrice = price;
      tape.lastReserve = reserve;
      if (!e.is_buy && e.user === tape.creator && reserve > 3) tape.creatorSold = true;
      tape.trades.push({
        slot: e.slot,
        buy: e.is_buy,
        amount: Number(e.quote_amount) / SOL,
        user: e.user,
      });
      tape.prices.push([e.slot, price]);
      changed.add(e.mint);
    }
  }

  if (batch.seq % 400 === 0) {
    for (const [mint, tape] of tapes) {
      tape.trades = tape.trades.filter((t) => slot - t.slot <= 1600);
      tape.prices = tape.prices.filter(([s]) => slot - s <= 6000);
      if (!held.has(mint) && tape.lastReserve < 2 && slot - tape.born > 4000) {
        tapes.delete(mint);
      }
    }
  }

  const txFee = Number(state.txFeeLamports());
  let free = Number(state.freeCashLamports());
  const maxOrders = state.hello.caps.max_orders_per_batch;

  const sell = (mint: string, fraction: number): boolean => {
    const pos = state.positions.get(mint);
    if (!pos || orders.length >= maxOrders) return false;
    const tokens = (pos.token_amount * BigInt(Math.round(fraction * 1000))) / 1000n;
    if (tokens <= 0n) return false;
    orders.push({ side: 'sell', mint, token_amount: tokens, max_slippage_bps: 1500 });
    free -= txFee;
    if (fraction >= 0.999) {
      held.delete(mint);
      cooldownUntil.set(mint, slot + 2500);
    }
    return true;
  };

  // Exits and adds on held positions.
  const heldMints = [...state.positions.keys()].sort();
  for (const mint of heldMints) {
    const pos = state.positions.get(mint);
    const curve = state.curves.get(mint);
    const tape = tapes.get(mint);
    if (!pos || !curve || curve.complete) continue;
    let meta = held.get(mint);
    if (!meta) {
      meta = {
        since: slot, adds: 0, lastAdd: slot, peakMultiple: 1,
        harvested: false, graduated: false, breadth: false,
      };
      held.set(mint, meta);
    }
    const cost = Number(pos.cost_lamports);
    const value = realizableValue(state, mint);
    const multiple = cost > 0 ? value / cost : 1;
    if (multiple > meta.peakMultiple) meta.peakMultiple = multiple;
    const reserve = Number(curve.real_quote_reserves) / SOL;
    const age = slot - meta.since;
    const flow = tape ? flowStats(tape, slot, 300) : null;

    if (elapsed > WINDOW_SLOTS - 2500) { sell(mint, 1); continue; }
    if (meta.breadth) {
      if (multiple >= 1.04 || multiple <= 0.94 || age > 700) sell(mint, 1);
      continue;
    }
    if (multiple <= 0.87) { sell(mint, 1); continue; }
    if (reserve >= 79 && !meta.graduated) {
      meta.graduated = true;
      sell(mint, 0.8);
      continue;
    }
    if (multiple >= 2.0 && !meta.harvested) {
      meta.harvested = true;
      sell(mint, 0.5);
      continue;
    }
    if (meta.peakMultiple >= 1.25 && multiple <= meta.peakMultiple * 0.76) {
      sell(mint, 1);
      continue;
    }
    if (tape?.creatorSold && multiple < 1.35) { sell(mint, 1); continue; }
    if (flow && flow.buyShare <= 0.34 && flow.sellers >= 5 && flow.sellVol > 0.5 && multiple < 1.2) {
      sell(mint, 1);
      continue;
    }
    if (age > 7000) { sell(mint, 1); continue; }
    if (age > 2600 && multiple > 0.93 && multiple < 1.08) { sell(mint, 1); continue; }

    // Pyramid add: only into proven strength, tape still buy-led, capped
    // total cost per coin so one rug cannot dominate the book.
    const cap = Number(state.maxBuyLamports(mint));
    const budgetLeft = 3.2 * SOL - cost;
    if (
      meta.adds < 8 && slot - meta.lastAdd >= 70 && budgetLeft > 0.05 * SOL &&
      multiple >= 1.05 && flow && flow.buyShare >= 0.58 && flow.buyers >= 5 &&
      reserve >= 12 && reserve < 82 && orders.length < maxOrders
    ) {
      const amount = Math.min(cap, 0.5 * SOL, budgetLeft, free - 0.4 * SOL);
      if (amount >= 0.05 * SOL) {
        orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(amount)), max_slippage_bps: 800 });
        free -= amount + txFee;
        meta.adds += 1;
        meta.lastAdd = slot;
      }
    }
  }

  // New entries.
  const slotsFree = state.hello.caps.max_open_positions - state.committedPositionCount();
  if (slotsFree <= 0 || elapsed > WINDOW_SLOTS - 6000) return orders;

  const guardrailNeed = 20 - roundTripped.size - state.positions.size;
  const expectedByNow = (24 * elapsed) / (WINDOW_SLOTS - 6000);
  const breadthMode = elapsed > 3500 && roundTripped.size + state.positions.size < expectedByNow + 1;

  interface Candidate { mint: string; score: number; amount: number; breadth: boolean }
  const candidates: Candidate[] = [];

  for (const mint of changed) {
    if (state.positions.has(mint) || held.has(mint)) continue;
    if ((cooldownUntil.get(mint) ?? 0) > slot) continue;
    if ((entriesPerMint.get(mint) ?? 0) >= 2) continue;
    const curve = state.curves.get(mint);
    const tape = tapes.get(mint);
    if (!curve || curve.complete || !tape) continue;
    const reserve = Number(curve.real_quote_reserves) / SOL;
    const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
    if (price <= 0 || tape.peakPrice <= 0) continue;
    const flow = flowStats(tape, slot, 450);
    const flowFast = flowStats(tape, slot, 140);
    const age = slot - tape.born;
    const fromPeak = price / tape.peakPrice;
    const runMultiple = tape.firstPrice > 0 ? price / tape.firstPrice : 1;
    const past = priceAgo(tape, slot, 300);
    const momentum = past > 0 ? price / past - 1 : 0;

    if (breadthMode && guardrailNeed > 0) {
      if (
        reserve >= 5 && reserve <= 60 && flow.buyShare >= 0.6 && flow.buyers >= 5 &&
        !tape.creatorSold && fromPeak >= 0.75
      ) {
        candidates.push({ mint, score: flow.buyShare + flow.buyers / 40, amount: 0.025 * SOL, breadth: true });
      }
      continue;
    }

    // Main probe: proven reserve, broad buyers, rising but not vertical,
    // second wave rather than first spike, creator not dumping.
    if (reserve < 14 || reserve > 70) continue;
    if (age < 220 || age > 30000) continue;
    if (tape.creatorSold) continue;
    if (flow.buyers < 9 || flow.buyShare < 0.66 || flow.dominance > 0.36) continue;
    if (flowFast.buyVol < 0.2 || flowFast.buyShare < 0.52) continue;
    if (runMultiple < 2.0) continue;
    if (fromPeak < 0.78 || fromPeak > 1.0) continue;
    if (momentum < -0.02 || momentum > 0.5) continue;

    const score =
      Math.min(reserve, 55) / 55 +
      flow.buyShare +
      Math.min(flow.buyers, 24) / 24 +
      Math.min(runMultiple, 6) / 6 +
      Math.max(0, 0.35 - Math.abs(momentum - 0.16));
    const amount = Math.min(0.22 * SOL, (0.1 + score * 0.035) * SOL);
    candidates.push({ mint, score, amount, breadth: false });
  }

  candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
  let opened = 0;
  for (const c of candidates) {
    if (opened >= slotsFree || orders.length >= maxOrders) break;
    const cap = Number(state.maxBuyLamports(c.mint));
    const amount = Math.min(cap, c.amount, free - 0.4 * SOL);
    if (amount < 0.02 * SOL) continue;
    orders.push({
      side: 'buy', mint: c.mint,
      quote_lamports: BigInt(Math.floor(amount)), max_slippage_bps: 800,
    });
    free -= amount + txFee;
    opened += 1;
    entriesPerMint.set(c.mint, (entriesPerMint.get(c.mint) ?? 0) + 1);
    held.set(c.mint, {
      since: slot, adds: 0, lastAdd: slot, peakMultiple: 1,
      harvested: false, graduated: false, breadth: c.breadth,
    });
  }
  return orders;
}
