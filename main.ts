// Convex Runner — a selective pump.fun paper-replay bot.
//
// Idea: most launches die and fees eat churn, so this bot only buys young
// coins that already show broad, real demand (meaningful real-SOL reserve,
// many distinct buyers, no single wallet dominating, no whale whose net
// position can collapse the curve in one print, creator not dumping, price
// near its peak with buy-heavy recent flow, and never chasing a vertical
// print). Signals are taken only while fresh, one shot per coin. Sizing is
// convex: a first buy near the per-batch reserve cap, then pyramid adds only
// once the position is in profit, so a runner carries real size. Winners bank
// a 60% scale-out at about +35% and trail the remainder; losers are cut
// around -8% and mediocrity is recycled on a time stop. Small probe trades
// keep the round-trip qualification pace if selective entries run behind.
//
// Fully deterministic: decisions use only hello/batch data, in fixed order,
// with mint-string tie-breaks. No clock, no randomness, no network.

import { runBot, type Batch, type BotState, type OrderInput } from './vendor/makefun-bot.ts';

const LAM = 1_000_000_000;

// Tunable strategy knobs (kept together so variants are one-line edits).
const CFG = {
  maxReserveSol: 82, // beyond this the curve is about to complete
  maxAgeSec: 6 * 3600,
  exposureCapSol: 7.2,
  stopRatio: 0.92,
  trailArmRatio: 1.18,
  trailKeep: 0.86,
  probeBuySol: 0.04,
  probeMinReserveSol: 5,
  probeMinBuyers: 8,
  probeMinBuyShare: 0.5,
  targetRoundTrips: 24,
  paceFullSec: 3.5 * 3600, // aim to be qualified well before a 6h window ends
  buySlippageBps: 700,
  sellSlippageBps: 2500,
  // Two sleeves: late-curve runners (deep reserve, bigger size, looser trail)
  // and young proven launches (small first buy, pyramid only after +35%).
  lateMinReserveSol: 999, // late-curve sleeve disabled: dev fills showed single-print collapses dominate it
  lateMinBuyers: 40,
  lateFirstBuySol: 0.4,
  lateAddBuySol: 0.35,
  lateCoinCapSol: 1.6,
  youngMaxAgeSec: 900,
  youngMinReserveSol: 9,
  youngMaxReserveSol: 34,
  youngMinBuyers: 18,
  youngFirstBuySol: 0.3,
  youngAddBuySol: 0.55,
  youngCoinCapSol: 2.0,
};

interface FlowPrint {
  t: number;
  buy: boolean;
  sol: number;
  user: string;
}

interface Coin {
  mint: string;
  creator: string;
  bornT: number;
  lastT: number;
  reserveSol: number;
  peakReserveSol: number;
  price: number;
  peakPrice: number;
  buyers: Set<string>;
  buyByUser: Map<string, number>;
  sellByUser: Map<string, number>;
  buySol: number;
  sellSol: number;
  creatorBuySol: number;
  creatorSellSol: number;
  trades: number;
  complete: boolean;
  flow: FlowPrint[];
  hist: { t: number; p: number }[];
}

interface PosMeta {
  firstT: number;
  lastBuyT: number;
  buys: number;
  probe: boolean;
  strong: boolean;
  late: boolean;
  peakRatio: number;
  peakReserveSol: number;
  scaledOut: boolean;
  creatorSellAtEntry: number;
}

const coins = new Map<string, Coin>();
const metas = new Map<string, PosMeta>();
const boughtBig = new Set<string>(); // mints with a filled buy >= 0.01 SOL
const roundTripped = new Set<string>(); // distinct mints fully exited after such a buy
const exitCount = new Map<string, number>();
const lastExitT = new Map<string, number>();
const firstSignalT = new Map<string, number>();
let startT = 0;
let nowT = 0;

function coinFor(mint: string, t: number): Coin {
  let c = coins.get(mint);
  if (!c) {
    c = {
      mint,
      creator: '',
      bornT: t,
      lastT: t,
      reserveSol: 0,
      peakReserveSol: 0,
      price: 0,
      peakPrice: 0,
      buyers: new Set(),
      buyByUser: new Map(),
      sellByUser: new Map(),
      buySol: 0,
      sellSol: 0,
      creatorBuySol: 0,
      creatorSellSol: 0,
      trades: 0,
      complete: false,
      flow: [],
      hist: [],
    };
    coins.set(mint, c);
  }
  return c;
}

function ingest(batch: Batch): string[] {
  const touched: string[] = [];
  const seen = new Set<string>();
  for (const e of batch.events) {
    const t = e.block_time ?? Number(e.timestamp);
    if (t > nowT) nowT = t;
    if (startT === 0 && t > 0) startT = t;
    const c = coinFor(e.mint, t);
    c.lastT = Math.max(c.lastT, t);
    if (!seen.has(e.mint)) {
      seen.add(e.mint);
      touched.push(e.mint);
    }
    if (e.event === 'CreateEvent') {
      c.creator = e.creator;
      c.bornT = t;
      const vq = Number(BigInt(e.virtual_quote_reserves));
      const vt = Number(BigInt(e.virtual_token_reserves));
      if (vt > 0) {
        c.price = vq / vt;
        c.peakPrice = Math.max(c.peakPrice, c.price);
      }
    } else if (e.event === 'CompleteEvent') {
      c.complete = true;
    } else {
      if (!c.creator) c.creator = e.creator;
      const sol = Number(BigInt(e.quote_amount)) / LAM;
      const vq = Number(BigInt(e.virtual_quote_reserves));
      const vt = Number(BigInt(e.virtual_token_reserves));
      c.reserveSol = Number(BigInt(e.real_quote_reserves)) / LAM;
      c.peakReserveSol = Math.max(c.peakReserveSol, c.reserveSol);
      if (vt > 0) {
        c.price = vq / vt;
        c.peakPrice = Math.max(c.peakPrice, c.price);
        const lastHist = c.hist[c.hist.length - 1];
        if (!lastHist || t - lastHist.t >= 20) {
          c.hist.push({ t, p: c.price });
          if (c.hist.length > 240) c.hist.shift();
        }
      }
      c.trades += 1;
      c.flow.push({ t, buy: e.is_buy, sol, user: e.user });
      if (c.flow.length > 3000) c.flow = c.flow.filter((f) => f.t >= nowT - 1200);
      if (e.is_buy) {
        c.buySol += sol;
        c.buyers.add(e.user);
        c.buyByUser.set(e.user, (c.buyByUser.get(e.user) ?? 0) + sol);
        if (e.user === c.creator) c.creatorBuySol += sol;
      } else {
        c.sellSol += sol;
        c.sellByUser.set(e.user, (c.sellByUser.get(e.user) ?? 0) + sol);
        if (e.user === c.creator) c.creatorSellSol += sol;
      }
    }
  }
  return touched;
}

interface RecentFlow {
  buySol: number;
  sellSol: number;
  buyers: number;
  buyShare: number;
}

function recentFlow(c: Coin, windowSec: number): RecentFlow {
  let buySol = 0;
  let sellSol = 0;
  const buyers = new Set<string>();
  for (let i = c.flow.length - 1; i >= 0; i--) {
    const f = c.flow[i];
    if (f.t < nowT - windowSec) break;
    if (f.buy) {
      buySol += f.sol;
      buyers.add(f.user);
    } else {
      sellSol += f.sol;
    }
  }
  const total = buySol + sellSol;
  return { buySol, sellSol, buyers: buyers.size, buyShare: total > 0 ? buySol / total : 0 };
}

function momentum(c: Coin): number {
  if (c.price <= 0 || c.hist.length === 0) return 1;
  let old = c.hist[0];
  for (let i = c.hist.length - 1; i >= 0; i--) {
    if (c.hist[i].t <= nowT - 300) {
      old = c.hist[i];
      break;
    }
  }
  if (nowT - old.t < 120) return 1;
  return old.p > 0 ? c.price / old.p : 1;
}

function topBuyerShare(c: Coin): number {
  if (c.buySol <= 0) return 1;
  let top = 0;
  for (const v of c.buyByUser.values()) if (v > top) top = v;
  return top / c.buySol;
}

// Largest single wallet's net bought SOL as a share of the reserve: a proxy
// for one holder who can collapse the curve with a single sell print.
function whaleOverhang(c: Coin): number {
  if (c.reserveSol <= 0) return 1;
  let top = 0;
  for (const [user, bought] of c.buyByUser) {
    const net = bought - (c.sellByUser.get(user) ?? 0);
    if (net > top) top = net;
  }
  return top / c.reserveSol;
}

function jumpRatio(c: Coin, windowSec: number): number {
  if (c.price <= 0 || c.hist.length === 0) return 1;
  let old = c.hist[0];
  for (let i = c.hist.length - 1; i >= 0; i--) {
    if (c.hist[i].t <= nowT - windowSec) {
      old = c.hist[i];
      break;
    }
  }
  if (nowT - old.t < windowSec / 2) return 1;
  return old.p > 0 ? c.price / old.p : 1;
}

function creatorDumping(c: Coin): boolean {
  return c.creatorSellSol > Math.max(1.0, 0.35 * c.creatorBuySol);
}

// Estimated net SOL from selling the whole holding now, via constant product.
function exitValueSol(state: BotState, mint: string): { ratio: number; costSol: number } | null {
  const held = state.positions.get(mint);
  const curve = state.curves.get(mint);
  if (!held || !curve) return null;
  const tokens = Number(held.token_amount);
  const vq = Number(curve.virtual_quote_reserves);
  const vt = Number(curve.virtual_token_reserves);
  const costSol = Number(held.cost_lamports) / LAM;
  if (tokens <= 0 || vt <= 0 || costSol <= 0) return null;
  const grossSol = (vq * (tokens / (vt + tokens))) / LAM;
  const netSol = grossSol * 0.9875 - Number(state.txFeeLamports()) / LAM;
  return { ratio: netSol / costSol, costSol };
}

function hasPending(state: BotState, mint: string, side: 'buy' | 'sell'): boolean {
  for (const p of state.pending.values()) {
    if (p.order.mint === mint && p.order.side === side) return true;
  }
  return false;
}

function exposureSol(state: BotState): number {
  let total = 0;
  for (const h of state.positions.values()) total += Number(h.cost_lamports) / LAM;
  for (const p of state.pending.values()) {
    if (p.order.side === 'buy') total += Number(BigInt(p.order.quote_lamports)) / LAM;
  }
  return total;
}

function buyOrder(state: BotState, mint: string, wantSol: number): OrderInput | null {
  const cap = state.maxBuyLamports(mint);
  if (cap <= 0n) return null;
  let lamports = BigInt(Math.floor(wantSol * LAM));
  const capSafe = (cap * 98n) / 100n;
  if (lamports > capSafe) lamports = capSafe;
  if (lamports < BigInt(LAM / 100)) return null; // never below the 0.01 SOL round-trip floor
  if (state.freeCashLamports() < lamports + state.txFeeLamports()) return null;
  return { side: 'buy', mint, quote_lamports: lamports, max_slippage_bps: CFG.buySlippageBps };
}

interface Candidate {
  coin: Coin;
  score: number;
  strong: boolean;
  late: boolean;
}

function entryCandidate(c: Coin, probe: boolean): Candidate | null {
  if (c.complete || c.price <= 0) return null;
  const age = nowT - c.bornT;
  if (age < 45 || age > CFG.maxAgeSec) return null;
  if (c.reserveSol > CFG.maxReserveSol) return null;
  if (topBuyerShare(c) > 0.32) return null;
  if (whaleOverhang(c) > 0.35) return null;
  if (creatorDumping(c)) return null;
  if (jumpRatio(c, 120) > 1.45) return null; // do not chase a vertical print
  if (c.peakReserveSol > 0 && c.reserveSol < 0.82 * c.peakReserveSol) return null;
  const nearPeak = c.peakPrice > 0 ? c.price / c.peakPrice : 0;
  const flow = recentFlow(c, 240);
  const mom = momentum(c);
  const flowScore =
    Math.min(flow.buySol, 12) / 4 + (flow.buyShare - 0.5) * 3 + nearPeak - Math.min(Math.max(mom - 1, 0), 1);
  // Late-curve sleeve: deep reserve already proven, graduation still ahead.
  // Taken on the reserve crossing itself, without demanding buy-heavy flow
  // (that extra confirmation tends to mark a distribution top).
  if (!probe && c.reserveSol >= CFG.lateMinReserveSol && c.buyers.size >= CFG.lateMinBuyers) {
    if (nearPeak < 0.6) return null;
    return { coin: c, score: 10 + flowScore + Math.log10(c.reserveSol), strong: true, late: true };
  }
  if (nearPeak < (probe ? 0.65 : 0.82)) return null;
  if (flow.buyShare < (probe ? CFG.probeMinBuyShare : 0.58)) return null;
  // Young sleeve: proven early demand, still cheap enough to run.
  const youngOk = probe
    ? c.reserveSol >= CFG.probeMinReserveSol && c.buyers.size >= CFG.probeMinBuyers
    : age <= CFG.youngMaxAgeSec &&
      c.reserveSol >= CFG.youngMinReserveSol &&
      c.reserveSol <= CFG.youngMaxReserveSol &&
      c.buyers.size >= CFG.youngMinBuyers &&
      c.trades >= 20 &&
      flow.buySol >= 1.2 &&
      flow.buyers >= 5;
  if (!youngOk) return null;
  return { coin: c, score: flowScore + Math.min(c.buyers.size, 60) / 30, strong: false, late: false };
}

function onBatch(state: BotState, batch: Batch): OrderInput[] {
  const touched = ingest(batch);
  const orders: OrderInput[] = [];
  const maxOrders = state.hello.caps.max_orders_per_batch;
  const maxOpen = state.hello.caps.max_open_positions;

  // Book-keeping from fills: which distinct coins completed a round trip.
  for (const f of batch.fills) {
    if (f.status !== 'filled') continue;
    if (f.side === 'buy' && BigInt(f.quote_lamports) >= BigInt(LAM / 100)) boughtBig.add(f.mint);
    if (f.side === 'sell' && boughtBig.has(f.mint) && !state.positions.has(f.mint)) {
      roundTripped.add(f.mint);
      exitCount.set(f.mint, (exitCount.get(f.mint) ?? 0) + 1);
      lastExitT.set(f.mint, nowT);
      metas.delete(f.mint);
    }
  }

  // --- Exits first: stops, trailing, scale-out, time recycle, flow collapse.
  for (const mint of [...state.positions.keys()].sort()) {
    if (orders.length >= maxOrders) break;
    const c = coins.get(mint);
    const meta = metas.get(mint);
    if (!c || c.complete || hasPending(state, mint, 'sell')) continue;
    const held = state.positions.get(mint);
    const val = exitValueSol(state, mint);
    if (!held || !val) continue;
    const ratio = val.ratio;
    if (meta) {
      meta.peakRatio = Math.max(meta.peakRatio, ratio);
      meta.peakReserveSol = Math.max(meta.peakReserveSol, c.reserveSol);
    }
    const peak = meta ? meta.peakRatio : ratio;
    const ageHeld = meta ? nowT - meta.firstT : 0;
    const creatorDumped = meta ? c.creatorSellSol - meta.creatorSellAtEntry > 0.8 : false;
    const reserveCollapsed = meta ? c.reserveSol < 0.6 * meta.peakReserveSol : false;
    const late = meta?.late ?? false;
    const stop = late ? 0.9 : CFG.stopRatio;
    const trailArm = late ? 1.5 : 1.25;
    const trailKeep = late ? 0.75 : 0.84;
    let sellAll = false;
    if (ratio <= stop) sellAll = true;
    else if (creatorDumped && ratio < 1.5) sellAll = true;
    else if (reserveCollapsed && ratio < 1.3) sellAll = true;
    else if (!late && ratio >= 1.35 && meta?.scaledOut) sellAll = true; // remainder banked at the scale-out level
    else if (peak >= trailArm && ratio <= peak * trailKeep) sellAll = true;
    else if (!late && peak >= CFG.trailArmRatio && ratio <= peak * CFG.trailKeep) sellAll = true;
    else if (meta?.probe && ageHeld > 600 && ratio < 1.03) sellAll = true;
    else if (late && ageHeld > 2700 && ratio < 1.1) sellAll = true;
    else if (!late && ageHeld > 1500 && ratio < 1.25) sellAll = true;
    else if (!late && ageHeld > 720 && ratio < 1.05) sellAll = true;
    else if (!late && ageHeld > 420 && ratio < 0.98) sellAll = true;
    else if (nowT - c.lastT > 900 && ratio < 1.25) sellAll = true;
    if (sellAll) {
      orders.push({
        side: 'sell',
        mint,
        token_amount: held.token_amount,
        max_slippage_bps: CFG.sellSlippageBps,
      });
      continue;
    }
    const scaleAt = late ? 1.9 : 1.35;
    if (meta && !meta.scaledOut && ratio >= scaleAt) {
      const frac = late ? 0.4 : 0.6;
      const part = (held.token_amount * BigInt(Math.floor(frac * 100))) / 100n;
      if (part > 0n) {
        meta.scaledOut = true;
        orders.push({ side: 'sell', mint, token_amount: part, max_slippage_bps: CFG.sellSlippageBps });
      }
    }
  }

  // --- Pyramid / build adds into positions whose signal is intact.
  for (const mint of [...state.positions.keys()].sort()) {
    if (orders.length >= maxOrders) break;
    const c = coins.get(mint);
    const meta = metas.get(mint);
    if (!c || !meta || c.complete || meta.probe) continue;
    if (hasPending(state, mint, 'buy') || hasPending(state, mint, 'sell')) continue;
    if (meta.buys >= 6 || nowT - meta.lastBuyT < 25) continue;
    const val = exitValueSol(state, mint);
    if (!val) continue;
    const coinCap = meta.late ? CFG.lateCoinCapSol : CFG.youngCoinCapSol;
    if (val.costSol >= coinCap) continue;
    if (exposureSol(state) >= CFG.exposureCapSol) continue;
    // Young coins earn size only after a real move; late-curve coins may
    // build a second tranche while the graduation flow is intact.
    const building = meta.late && meta.buys < 2 && nowT - meta.firstT < 240 && val.ratio >= 1.05;
    const confirmed = val.ratio >= (meta.late ? 1.25 : 1.28);
    if (!building && !confirmed) continue;
    if (c.price < 0.88 * c.peakPrice) continue;
    if (creatorDumping(c)) continue;
    if (recentFlow(c, 240).buyShare < 0.52) continue;
    const addWant = meta.late ? CFG.lateAddBuySol : CFG.youngAddBuySol;
    const want = Math.min(addWant, coinCap - val.costSol);
    const order = buyOrder(state, mint, want);
    if (order) {
      orders.push(order);
      meta.buys += 1;
      meta.lastBuyT = nowT;
    }
  }

  // --- Fresh selective entries, best score first.
  const openCount = state.committedPositionCount();
  let slots = maxOpen - openCount;
  if (slots > 0 && orders.length < maxOrders) {
    const candidates: Candidate[] = [];
    for (const mint of touched) {
      if (state.positions.has(mint) || hasPending(state, mint, 'buy')) continue;
      if ((exitCount.get(mint) ?? 0) >= 1) continue; // one shot per coin
      const cand = entryCandidate(coins.get(mint)!, false);
      if (!cand) continue;
      // Only take a signal while it is fresh; a coin that qualified long
      // ago and merely still passes is usually a top being distributed.
      if (!firstSignalT.has(mint)) firstSignalT.set(mint, nowT);
      if (nowT - firstSignalT.get(mint)! > 240) continue;
      candidates.push(cand);
    }
    candidates.sort((a, b) => b.score - a.score || (a.coin.mint < b.coin.mint ? -1 : 1));
    let opened = 0;
    for (const cand of candidates) {
      if (slots <= 0 || opened >= 3 || orders.length >= maxOrders) break;
      if (exposureSol(state) >= CFG.exposureCapSol) break;
      const want = cand.late ? CFG.lateFirstBuySol : CFG.youngFirstBuySol;
      const order = buyOrder(state, cand.coin.mint, want);
      if (!order) continue;
      orders.push(order);
      metas.set(cand.coin.mint, {
        firstT: nowT,
        lastBuyT: nowT,
        buys: 1,
        probe: false,
        strong: cand.strong,
        late: cand.late,
        peakRatio: 1,
        peakReserveSol: cand.coin.reserveSol,
        scaledOut: false,
        creatorSellAtEntry: cand.coin.creatorSellSol,
      });
      slots -= 1;
      opened += 1;
    }
  }

  // --- Qualification pacing: small probes if round trips lag the clock.
  const elapsed = startT > 0 ? nowT - startT : 0;
  const projected = roundTripped.size + state.positions.size;
  const paceTarget = Math.min(
    CFG.targetRoundTrips,
    Math.floor((elapsed / CFG.paceFullSec) * CFG.targetRoundTrips),
  );
  if (
    elapsed > 900 &&
    projected < paceTarget + 3 &&
    slots > 0 &&
    orders.length < maxOrders &&
    state.positions.size < maxOpen - 1
  ) {
    const probes: Candidate[] = [];
    for (const mint of touched) {
      if (state.positions.has(mint) || hasPending(state, mint, 'buy')) continue;
      if (roundTripped.has(mint)) continue;
      const cand = entryCandidate(coins.get(mint)!, true);
      if (cand) probes.push(cand);
    }
    probes.sort((a, b) => b.score - a.score || (a.coin.mint < b.coin.mint ? -1 : 1));
    let probed = 0;
    for (const best of probes) {
      if (probed >= 2 || slots <= 0 || orders.length >= maxOrders) break;
      const order = buyOrder(state, best.coin.mint, CFG.probeBuySol);
      if (!order) continue;
      orders.push(order);
      metas.set(best.coin.mint, {
        firstT: nowT,
        lastBuyT: nowT,
        buys: 1,
        probe: true,
        strong: false,
        late: false,
        peakRatio: 1,
        peakReserveSol: best.coin.reserveSol,
        scaledOut: false,
        creatorSellAtEntry: best.coin.creatorSellSol,
      });
      probed += 1;
      slots -= 1;
    }
  }

  // Bound memory on long windows: forget stale coins we do not hold.
  if (coins.size > 4000) {
    for (const [mint, c] of coins) {
      if (!state.positions.has(mint) && nowT - c.lastT > 7200) coins.delete(mint);
    }
  }

  return orders;
}

await runBot({ onBatch });
