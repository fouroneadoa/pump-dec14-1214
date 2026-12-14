// SURGE: selective burst-momentum on pump.fun bonding curves, paper only.
// Mechanism (own implementation from a written spec): enter only when net SOL inflow is
// accelerating with dispersed buyers and price pressing its recent high; start tiny (0.055 SOL probe-ticket, never above the harness 1%-of-real-reserve cap),
// pyramid only into strength near the peak while inflow stays positive (depth-capped),
// bank partial trims at +15%/+35%/+80% instead of riding blindly toward graduation,
// cut fast failures at -8%, trail winners, and run small pace-keeper probes so the
// >=20 distinct round-trip guardrail is met even in a quiet 6h window.
// Deterministic: no clock, no randomness, no environment reads; all state derives
// from harness batches. Max 5 open positions is enforced via committedPositionCount.

import { runBot, type OrderInput } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000;
// --- entry shape ---
const INIT_TARGET = 0.055 * SOL;      // ~2.2% of 10 SOL equity
const INIT_CAP = 0.30 * SOL;         // hard cap on the first ticket
const MIN_TICKET = 0.035 * SOL;      // below this the 1% depth cap makes it dust
const PROBE_TICKET = 0.02 * SOL;     // pace-keeper probe (>= 0.01 RT minimum)
const MIN_AGE_SLOTS = 50;            // let the first sniper churn settle
const MAX_AGE_SLOTS = 30000;         // stale curves rarely restart cleanly
const REAL_MIN = 16;                // SOL of real reserve: enough depth to exit
const REAL_MAX = 56;                 // normal entries stay clear of graduation (85)
const RIDE_REAL = 60;                // ride mode only from here, with banked trims
const BURST_NET = 4.5;               // SOL net inflow over the burst window
const BURST_BUYERS = 12;              // distinct buyers in the burst window
const NEAR_HIGH = 0.90;              // price >= 90% of recent window high
// --- position management ---
const FAST_FAIL = 0.94;              // -8% fast-failure exit for dead entries
const FAST_FAIL_SLOTS = 35;
const STOP = 0.84;                   // hard stop
const MAX_COST = 0.70 * SOL;         // total cost ceiling per coin after pyramids
const MAX_ADDS = 2;
const TIME_STOP_SLOTS = 9000;        // ~35 min: dead money leaves
const HARD_TIME_SLOTS = 17000;
const COOLDOWN_SLOTS = 900;          // no instant re-entry after an exit
const BUY_SLIP = 1200;
const SELL_SLIP = 1800;

interface Tick { slot: number; price: number; real: number; net: number }
interface BuyerTick { slot: number; user: string; buy: boolean; sol: number }
interface Coin {
  firstSlot: number; createdSlot: number | null; price: number; real: number;
  ticks: Tick[]; flow: BuyerTick[]; netCum: number; trades: number; complete: boolean;
  lastTradeSlot: number;
}
interface Pos {
  entrySlot: number; peakRatio: number; peakPrice: number; adds: number;
  trimStage: number; lastOrderSlot: number; probe: boolean; banked: boolean;
}

const coins = new Map<string, Coin>();
const pos = new Map<string, Pos>();
const exitedAt = new Map<string, number>();
const entered = new Set<string>();
let firstSlot = -1;
let orderSeq = 0;
let lastEntrySlot = -100000;

function coinOf(mint: string, slot: number): Coin {
  let c = coins.get(mint);
  if (!c) {
    c = { firstSlot: slot, createdSlot: null, price: 0, real: 0, ticks: [], flow: [],
          netCum: 0, trades: 0, complete: false, lastTradeSlot: slot };
    coins.set(mint, c);
  }
  return c;
}

// Net inflow (SOL) and distinct buyers over the last `win` slots ending at `slot`.
function flowStats(c: Coin, slot: number, win: number): { net: number; buyers: number; buys: number; sells: number } {
  let net = 0, buys = 0, sells = 0;
  const seen = new Set<string>();
  for (let i = c.flow.length - 1; i >= 0; i--) {
    const f = c.flow[i];
    if (f.slot <= slot - win) break;
    if (f.buy) { net += f.sol; buys++; seen.add(f.user); } else { net -= f.sol; sells++; }
  }
  return { net, buyers: seen.size, buys, sells };
}

function windowHigh(c: Coin, slot: number, win: number): number {
  let hi = 0;
  for (let i = c.ticks.length - 1; i >= 0; i--) {
    const t = c.ticks[i];
    if (t.slot <= slot - win) break;
    if (t.price > hi) hi = t.price;
  }
  return hi;
}

function priceAgo(c: Coin, slot: number, win: number): number {
  let p = 0;
  for (let i = c.ticks.length - 1; i >= 0; i--) {
    if (c.ticks[i].slot <= slot - win) { p = c.ticks[i].price; break; }
    p = c.ticks[i].price;
  }
  return p;
}

function prune(c: Coin, slot: number): void {
  while (c.ticks.length > 0 && c.ticks[0].slot <= slot - 1400) c.ticks.shift();
  while (c.flow.length > 0 && c.flow[0].slot <= slot - 1400) c.flow.shift();
}

await runBot({
  onBatch(state, batch) {
    const slot = batch.slot;
    if (firstSlot < 0) firstSlot = slot;
    const orders: OrderInput[] = [];
    const touched = new Set<string>();

    // --- ingest events into per-coin flow/price history ---
    for (const e of batch.events) {
      const c = coinOf(e.mint, slot);
      if (e.event === 'CreateEvent') {
        c.createdSlot = e.slot;
        const vq = Number(e.virtual_quote_reserves), vt = Number(e.virtual_token_reserves);
        if (vt > 0) c.price = vq / vt;
      } else if (e.event === 'TradeEvent') {
        const vq = Number(e.virtual_quote_reserves), vt = Number(e.virtual_token_reserves);
        if (vt > 0) c.price = vq / vt;
        c.real = Number(e.real_quote_reserves) / SOL;
        c.trades++; c.lastTradeSlot = slot;
        const sol = Number(e.quote_amount) / SOL;
        c.netCum += e.is_buy ? sol : -sol;
        c.flow.push({ slot, user: e.user, buy: e.is_buy, sol });
        c.ticks.push({ slot, price: c.price, real: c.real, net: c.netCum });
        prune(c, slot);
        touched.add(e.mint);
      } else {
        c.complete = true;
      }
    }
    // refresh held-coin prices from marks too (exit checks between their trades)
    for (const m of batch.marks) {
      const c = coins.get(m.mint);
      if (!c) continue;
      const vq = Number(m.virtual_quote_reserves), vt = Number(m.virtual_token_reserves);
      if (vt > 0) c.price = vq / vt;
      c.real = Number(m.real_quote_reserves) / SOL;
    }

    const pendingMints = new Set<string>();
    for (const p of state.pending.values()) pendingMints.add(p.order.mint);
    let free = Number(state.freeCashLamports());
    const tx = Number(state.txFeeLamports());
    let slotsFree = state.hello.caps.max_open_positions - state.committedPositionCount();
    const maxOrders = state.hello.caps.max_orders_per_batch;

    const pushBuy = (mint: string, amount: number): boolean => {
      amount = Math.floor(amount);
      if (amount < 10_000_000 || orders.length >= maxOrders) return false;
      if (free < amount + tx) return false;
      orders.push({ side: 'buy', mint, quote_lamports: BigInt(amount), max_slippage_bps: BUY_SLIP, client_id: `b${++orderSeq}` });
      free -= amount + tx;
      pendingMints.add(mint);
      return true;
    };
    const pushSell = (mint: string, tokens: bigint, frac: number): boolean => {
      if (orders.length >= maxOrders || tokens <= 0n) return false;
      let amt = frac >= 1 ? tokens : (tokens * BigInt(Math.round(frac * 1000))) / 1000n;
      if (amt <= 0n) amt = tokens;
      orders.push({ side: 'sell', mint, token_amount: amt, max_slippage_bps: SELL_SLIP, client_id: `s${++orderSeq}` });
      pendingMints.add(mint);
      return true;
    };

    // --- manage open positions first: trims, stops, trails, pyramids ---
    for (const [mint, hold] of state.positions) {
      const c = coins.get(mint);
      if (!c || c.price <= 0) continue;
      let p = pos.get(mint);
      if (!p) { p = { entrySlot: slot, peakRatio: 1, peakPrice: c.price, adds: 0, trimStage: 0, lastOrderSlot: -999, probe: false, banked: false }; pos.set(mint, p); }
      const value = Number(hold.token_amount) * c.price; // lamports, pre-fee mark
      const ratio = hold.cost_lamports > 0n ? value / Number(hold.cost_lamports) : 1;
      if (ratio > p.peakRatio) p.peakRatio = ratio;
      if (c.price > p.peakPrice) p.peakPrice = c.price;
      const held = slot - p.entrySlot;
      if (pendingMints.has(mint) || slot - p.lastOrderSlot < 6) continue;
      if (c.complete) continue; // harness closes it

      const recent = flowStats(c, slot, 90);
      let acted = false;
      const sellAll = (why: string) => { if (pushSell(mint, hold.token_amount, 1)) { p!.lastOrderSlot = slot; exitedAt.set(mint, slot); acted = true; void why; } };

      // pre-graduation banking: never ride a full bag into completion blind
      if (c.real >= 76 && ratio > 1.05) sellAll('pre-grad');
      else if (c.real >= 68 && ratio > 1.25 && !p.banked) {
        if (pushSell(mint, hold.token_amount, 0.6)) { p.banked = true; p.lastOrderSlot = slot; acted = true; }
      }
      // hard stop / fast failure / time stops
      if (!acted && ratio <= STOP) sellAll('stop');
      if (!acted && held >= FAST_FAIL_SLOTS && ratio <= FAST_FAIL && p.peakRatio < 1.04) sellAll('fast-fail');
      if (!acted && held >= HARD_TIME_SLOTS) sellAll('hard-time');
      if (!acted && held >= TIME_STOP_SLOTS && ratio < 1.06) sellAll('time');
      if (!acted && held >= 700 && ratio < 0.94 && recent.net < -1.4) sellAll('flow-out');
      // trailing stop once meaningfully green (tighter as the peak grows)
      if (!acted && p.peakRatio >= 1.18) {
        const trail = p.peakRatio >= 2.2 ? 0.70 : p.peakRatio >= 1.6 ? 0.74 : p.peakRatio >= 1.35 ? 0.78 : 0.82;
        if (ratio <= p.peakRatio * trail) sellAll('trail');
      }
      // partial trims: bank spikes in steps
      if (!acted) {
        const trims: Array<[number, number]> = [[1.15, 0.30], [1.35, 0.40], [1.80, 0.50], [2.60, 0.60]];
        while (p.trimStage < trims.length && ratio >= trims[p.trimStage][0]) {
          if (pushSell(mint, hold.token_amount, trims[p.trimStage][1])) { p.lastOrderSlot = slot; acted = true; }
          p.trimStage++;
          break; // one trim per decision point; next stage re-evaluates fresh
        }
      }
      // pyramid into strength: near peak price, inflow still positive, depth-capped
      if (!acted && p.adds < MAX_ADDS && ratio >= (p.adds === 0 ? 1.18 : 1.40) && c.price >= 0.90 * p.peakPrice
          && recent.net > 0.8 && c.real >= REAL_MIN && c.real < 72
          && Number(hold.cost_lamports) < MAX_COST && held >= 20) {
        const cap = Number(state.maxBuyLamports(mint));
        const want = Math.min(p.adds === 0 ? 0.17 * SOL : 0.26 * SOL, MAX_COST - Number(hold.cost_lamports));
        const amount = Math.min(want, cap * 0.72); // depth-cap: stay well inside 1% reserve
        if (amount >= 0.03 * SOL && pushBuy(mint, amount)) { p.adds++; p.lastOrderSlot = slot; }
      }
    }
    // forget positions that are gone (and not pending a re-buy)
    for (const mint of [...pos.keys()]) {
      if (!state.positions.has(mint) && !pendingMints.has(mint)) pos.delete(mint);
    }

    // --- new entries from this batch's touched coins, best burst first ---
    if (slotsFree > 0 && orders.length < maxOrders && slot - lastEntrySlot >= 100) {
      const elapsed = Math.max(1, slot - firstSlot);
      // pace projection over a 6h window (~54k slots): probes if round-trips lag
      const projected = entered.size * (54000 / Math.max(elapsed, 1));
      const paceLagging = elapsed > 2500 && projected < 26 && entered.size < 30;
      interface Cand { mint: string; score: number; probe: boolean }
      const cands: Cand[] = [];
      for (const mint of touched) {
        if (state.positions.has(mint) || pendingMints.has(mint) || entered.has(mint)) continue;
        const c = coins.get(mint)!;
        if (c.complete || c.price <= 0) continue;
        const age = slot - (c.createdSlot ?? c.firstSlot);
        if (age < MIN_AGE_SLOTS || age > MAX_AGE_SLOTS) continue;
        const cool = exitedAt.get(mint);
        if (cool !== undefined && slot - cool < COOLDOWN_SLOTS) continue;
        if (c.real > REAL_MAX) continue;
        if (c.real < REAL_MIN && !paceLagging) continue; // probes may use thinner curves
        const burst = flowStats(c, slot, 60);
        const prior = flowStats(c, slot - 60, 180);
        const hi = windowHigh(c, slot, 420);
        const ago = priceAgo(c, slot, 240);
        const rise = ago > 0 ? c.price / ago : 1;
        const nearHigh = hi > 0 && c.price >= NEAR_HIGH * hi;
        const accelerating = burst.net >= BURST_NET && burst.net >= 0.55 * Math.max(prior.net, 0);
        const dispersed = burst.buyers >= BURST_BUYERS && burst.buys >= burst.sells;
        if (accelerating && dispersed && nearHigh && rise >= 1.10 && rise <= 2.4) {
          const score = burst.net * Math.min(burst.buyers, 20) * Math.min(rise, 1.8);
          cands.push({ mint, score, probe: false });
        } else if (paceLagging && burst.net > 0.25 && burst.buyers >= 3 && nearHigh && c.real >= 2.2) {
          cands.push({ mint, score: burst.net * 0.1, probe: true });
        }
      }
      cands.sort((a, b) => b.score - a.score);
      for (const cand of cands) {
        if (slotsFree <= 0 || orders.length >= maxOrders) break;
        const cap = Number(state.maxBuyLamports(cand.mint));
        const want = cand.probe ? PROBE_TICKET : Math.min(INIT_TARGET, INIT_CAP);
        const amount = Math.min(want, cap * 0.95);
        if (!cand.probe && amount < MIN_TICKET) continue;
        if (cand.probe && amount < 0.012 * SOL) continue;
        if (pushBuy(cand.mint, amount)) {
          slotsFree--; lastEntrySlot = slot;
          entered.add(cand.mint);
          const c = coins.get(cand.mint)!;
          pos.set(cand.mint, { entrySlot: slot, peakRatio: 1, peakPrice: c.price, adds: 0, trimStage: 0, lastOrderSlot: slot, probe: cand.probe, banked: false });
        }
      }
    }

    // occasional memory hygiene: drop dead coins we neither hold nor just exited
    if (slot % 4000 === 0 && coins.size > 4000) {
      for (const [mint, c] of coins) {
        if (!state.positions.has(mint) && slot - c.lastTradeSlot > 6000) coins.delete(mint);
      }
    }
    return orders;
  },
});
