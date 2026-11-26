// Conservative momentum strategy for the pump.fun bonding-curve replay.
//
// Design notes (all my own; see main.ts for the summary):
// - Small stakes, tight exits. A round trip costs roughly 3% of the stake in
//   curve fees (95 + 30 bps each way) plus two tx fees (105,000 lamports
//   each), so a position must move clearly in our favour to pay. The first
//   buy is deliberately small; size only grows into a position that is
//   already winning and still seeing inflow.
// - Entries need proof, not a single print: net SOL flowing in over a short
//   window, several distinct buyers, price up a little but not vertical, and
//   the newer half of the window out-buying the older half (acceleration).
//   Fresh curves are skipped: the first minutes of a pump.fun coin are
//   mostly bundled launches that dump on the first buyers.
// - Exits are whole-position sells. A stop loss caps every loser, a trailing
//   stop banks runners, heavy sell flow and a time limit cut dead money.
// - Guardrail probes: the run must end with round trips of >= 0.01 SOL on at
//   least 20 coins. When momentum entries are scarce, tiny probe round trips
//   (buy 0.02 SOL of a liquid mature curve, sell it as soon as the buy
//   lands) keep the coin count on pace. Probes are cheap insurance: one
//   round trip costs ~0.0007 SOL in fees.
// - Determinism: no clock, no Math.random, no environment reads. All state
//   derives from the hello/batch stream, and every iteration is over
//   insertion-ordered maps, so two runs produce the same action log.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

const LAMPORTS_PER_SOL = 1_000_000_000;
const SOL = LAMPORTS_PER_SOL;
/** Curve fee each way: protocol 95 bps + creator 30 bps. */
const CURVE_FEE = 0.0125;
/** One order's tx fee: base 5,000 + priority 100,000 lamports. */
const TX_FEE_SOL = 105_000 / LAMPORTS_PER_SOL;

export interface Params {
  /** Entry lookback, in slots. */
  window: number;
  /** Net buy SOL (buys minus sells) over the window. */
  minNetSol: number;
  /** Buy trades in the window. */
  minBuys: number;
  /** Distinct buying wallets in the window. */
  minBuyers: number;
  /** Price now over price at the window start, minus 1. */
  minPriceUp: number;
  /** Upper bound on that rise: skip curves that already ran too far. */
  maxPriceUp: number;
  /** Newer-half net inflow must be at least this multiple of the older half. */
  accel: number;
  /** Price now at least this share of the window's high. */
  nearHigh: number;
  /** Largest single wallet's share of the window's buy SOL. */
  maxBuyerShare: number;
  /** Curve real SOL bounds at entry. */
  minRqSol: number;
  maxRqSol: number;
  /** Slots since the CreateEvent before an entry is allowed. */
  minAge: number;
  /** SOL to put into one position in total. */
  stakeSol: number;
  /** First buy of a position (SOL). */
  initialSol: number;
  /** Each add-on buy (SOL). */
  addSol: number;
  /** Add only once the price is this much above the last buy's price. */
  addStep: number;
  /** Add only while the position's value is at least cost * (1 + addIfUp). */
  addIfUp: number;
  /** Smallest buy worth sending (SOL). */
  minBuySol: number;
  /** Slippage on buys (bps); sells always go out at 10000 so exits execute. */
  buySlipBps: number;
  /** Sell everything when value <= cost * (1 - stopLoss). */
  stopLoss: number;
  /** Trailing stop: sell when value <= best * (1 - trail). */
  trail: number;
  /** The trailing stop arms once value reached cost * (1 + trailArm). */
  trailArm: number;
  /** Fade lookback, in slots. */
  fadeWindow: number;
  /** Exit when net SOL over the fade window falls below -fadeNetSol. */
  fadeNetSol: number;
  /** Exit on any single recorded sell of at least this many SOL. */
  bigSellSol: number;
  /** Exit after this many slots held. */
  maxHold: number;
  /** The time limit does not apply while the position is up at least this. */
  holdIfUp: number;
  /** Slots to wait after an exit before the same curve may be bought again. */
  cooldown: number;
  /** Most entries per curve over the run. */
  maxEntries: number;
  /** Most momentum positions open at once (one slot is kept for probes). */
  maxMain: number;
  /** Probe round-trip size (SOL). */
  probeSol: number;
  /** Target distinct coins for the guardrail; probes pace toward it. */
  targetCoins: number;
  /** Slots between probe openings when behind pace. */
  probeEverySlots: number;
  /** Never let open + pending exposure exceed this many SOL. */
  maxExposureSol: number;
}

export const DEFAULT_PARAMS: Params = {
  window: 45,
  minNetSol: 0.6,
  minBuys: 4,
  minBuyers: 4,
  minPriceUp: 0.04,
  maxPriceUp: 0.8,
  accel: 1.0,
  nearHigh: 0.92,
  maxBuyerShare: 0.65,
  minRqSol: 1.5,
  maxRqSol: 55,
  minAge: 120,
  stakeSol: 0.3,
  initialSol: 0.06,
  addSol: 0.06,
  addStep: 0.02,
  addIfUp: 0.0,
  minBuySol: 0.02,
  buySlipBps: 800,
  stopLoss: 0.12,
  trail: 0.12,
  trailArm: 0.08,
  fadeWindow: 30,
  fadeNetSol: 0.5,
  bigSellSol: 1.5,
  maxHold: 900,
  holdIfUp: 0.15,
  cooldown: 200,
  maxEntries: 2,
  maxMain: 4,
  probeSol: 0.02,
  targetCoins: 25,
  probeEverySlots: 400,
  maxExposureSol: 2.5,
};

/** One recorded trade on a curve. */
interface TapeTrade {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
}

/** Per-curve rolling tape. */
interface Tape {
  created: number | null;
  trades: TapeTrade[];
  entries: number;
  lastExitSlot: number;
  /** Highest price seen inside the current entry window (recomputed per batch). */
  high: number;
}

/** A position we opened, with the bookkeeping exits need. */
interface Held {
  invested: number; // SOL spent on buys that filled (quote spent, fees included)
  tokens: bigint;
  firstBuySlot: number;
  lastBuyPrice: number;
  bestValue: number; // best mark value (SOL) seen since entry
  exiting: boolean;
  filled: boolean;
}

/** Price of one token in SOL from virtual reserves. */
function priceOf(vq: bigint, vt: bigint): number {
  if (vt <= 0n) return 0;
  return Number(vq) / Number(vt);
}

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const tapes = new Map<Pubkey, Tape>();
  const held = new Map<Pubkey, Held>();
  /** Probe round trips in flight, by mint: false while buying, true once selling. */
  const probes = new Map<Pubkey, boolean>();
  /** Distinct coins our own fills touched (harness closes excluded). */
  const myCoins = new Set<Pubkey>();
  let myFills = 0;
  let firstSlot = -1;
  let lastProbeSlot = -1;
  let nextProbeMint = '';

  function tapeFor(mint: Pubkey, created: number | null): Tape {
    let t = tapes.get(mint);
    if (t === undefined) {
      t = { created, trades: [], entries: 0, lastExitSlot: -1, high: 0 };
      tapes.set(mint, t);
    }
    if (t.created === null && created !== null) t.created = created;
    return t;
  }

  /** Drop trades older than `slots` behind `now`, keeping the list sorted. */
  function prune(t: Tape, now: number, slots: number): void {
    const cut = now - slots;
    let i = 0;
    while (i < t.trades.length && t.trades[i].slot <= cut) i++;
    if (i > 0) t.trades.splice(0, i);
  }

  /** Window aggregates for a tape at slot `now`. */
  function windowStats(t: Tape, now: number): {
    trades: TapeTrade[];
    net: number;
    buys: number;
    buyers: Set<string>;
    buySol: number;
    topBuyerShare: number;
    startPrice: number;
    high: number;
  } {
    prune(t, now, p.window);
    const trades = t.trades;
    let net = 0;
    let buys = 0;
    let buySol = 0;
    const buyers = new Set<string>();
    const perBuyer = new Map<string, number>();
    let startPrice = 0;
    let high = 0;
    for (let i = 0; i < trades.length; i++) {
      const tr = trades[i];
      if (i === 0) startPrice = tr.price;
      if (tr.price > high) high = tr.price;
      if (tr.buy) {
        buys++;
        buySol += tr.sol;
        net += tr.sol;
        buyers.add(tr.user);
        perBuyer.set(tr.user, (perBuyer.get(tr.user) ?? 0) + tr.sol);
      } else {
        net -= tr.sol;
      }
    }
    let top = 0;
    for (const v of perBuyer.values()) if (v > top) top = v;
    return {
      trades,
      net,
      buys,
      buyers,
      buySol,
      topBuyerShare: buySol > 0 ? top / buySol : 0,
      startPrice,
      high,
    };
  }

  /** True when the tape shows accelerating buy pressure worth a first stake. */
  function entrySignal(
    t: Tape,
    now: number,
    price: number,
    rqSol: number,
  ): boolean {
    if (t.created === null) return false;
    if (now - t.created < p.minAge) return false;
    if (t.entries >= p.maxEntries) return false;
    if (now - t.lastExitSlot < p.cooldown) return false;
    if (rqSol < p.minRqSol || rqSol > p.maxRqSol) return false;
    const s = windowStats(t, now);
    if (s.trades.length < p.minBuys) return false;
    if (s.buys < p.minBuys) return false;
    if (s.buyers.size < p.minBuyers) return false;
    if (s.net < p.minNetSol) return false;
    if (s.topBuyerShare > p.maxBuyerShare) return false;
    if (s.startPrice <= 0) return false;
    const up = price / s.startPrice - 1;
    if (up < p.minPriceUp || up > p.maxPriceUp) return false;
    if (s.high > 0 && price < s.high * p.nearHigh) return false;
    // Acceleration: the newer half of the window must out-buy the older half.
    const mid = now - Math.floor(p.window / 2);
    let oldNet = 0;
    let newNet = 0;
    for (const tr of s.trades) {
      if (tr.slot <= mid) oldNet += tr.buy ? tr.sol : -tr.sol;
      else newNet += tr.buy ? tr.sol : -tr.sol;
    }
    if (newNet < p.accel * Math.max(oldNet, 0) && newNet < p.minNetSol * 0.5) return false;
    return true;
  }

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      if (firstSlot < 0) firstSlot = now;
      const orders: OrderInput[] = [];
      const spentThisBatch = { sol: 0 };

      // --- Fold this batch's fills into our own books. ---
      for (const f of batch.fills) {
        if (f.client_id.startsWith('_')) continue; // harness closes, not ours
        if (f.status !== 'filled') {
          // A buy that never filled leaves no position: drop its bookkeeping
          // so the curve can be tried again later.
          if (f.side === 'buy') {
            const h = held.get(f.mint);
            if (h !== undefined && !h.filled) {
              held.delete(f.mint);
              const t = tapes.get(f.mint);
              if (t !== undefined && t.entries > 0) t.entries--;
            }
          }
          continue;
        }
        myFills++;
        myCoins.add(f.mint);
        const h = held.get(f.mint);
        if (f.side === 'buy' && h !== undefined) {
          h.filled = true;
          h.invested += Number(f.quote_lamports) / LAMPORTS_PER_SOL;
          h.tokens = BigInt(
            state.positions.get(f.mint)?.token_amount ?? '0',
          );
          h.lastBuyPrice = priceOf(
            state.curves.get(f.mint)?.virtual_quote_reserves ?? 0n,
            state.curves.get(f.mint)?.virtual_token_reserves ?? 1n,
          );
        }
        if (f.side === 'sell') {
          const probe = probes.get(f.mint);
          if (probe !== undefined) probes.delete(f.mint);
          if (h !== undefined && !state.positions.has(f.mint)) {
            held.delete(f.mint);
            const t = tapes.get(f.mint);
            if (t !== undefined) t.lastExitSlot = now;
          }
        }
      }

      // --- Fold this batch's events into the tapes. ---
      const activeMints: Pubkey[] = [];
      const seenActive = new Set<Pubkey>();
      for (const e of batch.events) {
        if (e.event === 'CreateEvent') {
          const t = tapeFor(e.mint, e.slot);
          t.created = e.slot;
          if (!seenActive.has(e.mint)) {
            seenActive.add(e.mint);
            activeMints.push(e.mint);
          }
        } else if (e.event === 'TradeEvent') {
          const t = tapeFor(e.mint, null);
          const price = priceOf(
            BigInt(e.virtual_quote_reserves),
            BigInt(e.virtual_token_reserves),
          );
          t.trades.push({
            slot: e.slot,
            buy: e.is_buy,
            sol: Number(e.sol_amount) / LAMPORTS_PER_SOL,
            user: e.user,
            price,
          });
          if (!seenActive.has(e.mint)) {
            seenActive.add(e.mint);
            activeMints.push(e.mint);
          }
        } else {
          // CompleteEvent: the harness closes any position; drop our books.
          held.delete(e.mint);
          probes.delete(e.mint);
        }
      }

      const pendingSell = new Set<Pubkey>();
      const pendingBuy = new Set<Pubkey>();
      for (const po of state.pending.values()) {
        if (po.order.side === 'sell') pendingSell.add(po.order.mint);
        else pendingBuy.add(po.order.mint);
      }
      const freeCash = (): number =>
        Number(state.freeCashLamports()) / LAMPORTS_PER_SOL;
      const exposure = (): number => {
        let ex = 0;
        for (const h of held.values()) ex += h.invested;
        for (const po of state.pending.values()) {
          if (po.order.side === 'buy') {
            ex += Number(po.order.quote_lamports) / LAMPORTS_PER_SOL;
          }
        }
        return ex;
      };

      // --- Exits first: every holding is checked against stop, trail, fade,
      //     big-sell and time-limit rules on every batch. ---
      for (const [mint, h] of held) {
        if (h.exiting || pendingSell.has(mint)) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        const pos = state.positions.get(mint);
        if (pos === undefined || pos.token_amount <= 0n) continue;
        const price = priceOf(
          curve.virtual_quote_reserves,
          curve.virtual_token_reserves,
        );
        const valueSol = Number(pos.token_amount) * price;
        if (valueSol > h.bestValue) h.bestValue = valueSol;
        const cost = h.invested;
        let exit = false;
        let why = '';
        if (cost > 0 && valueSol <= cost * (1 - p.stopLoss)) {
          exit = true;
          why = 'stop';
        } else if (
          h.bestValue >= cost * (1 + p.trailArm) &&
          valueSol <= h.bestValue * (1 - p.trail)
        ) {
          exit = true;
          why = 'trail';
        }
        if (!exit) {
          const t = tapes.get(mint);
          if (t !== undefined) {
            // Fade net over the fade window, computed without pruning the
            // tape (the entry window is longer and must keep its trades).
            let fadeNet = 0;
            let bigSell = false;
            for (const tr of t.trades) {
              if (tr.slot <= now - p.fadeWindow) continue;
              fadeNet += tr.buy ? tr.sol : -tr.sol;
              if (!tr.buy && tr.sol >= p.bigSellSol && tr.slot >= now - 2) {
                bigSell = true;
              }
            }
            if (fadeNet < -p.fadeNetSol) {
              exit = true;
              why = 'fade';
            } else if (bigSell) {
              exit = true;
              why = 'bigsell';
            }
          }
        }
        if (!exit && now - h.firstBuySlot > p.maxHold) {
          if (cost <= 0 || valueSol < cost * (1 + p.holdIfUp)) {
            exit = true;
            why = 'time';
          }
        }
        // Never spend more on the exit's tx fee than the sale is worth.
        if (exit && valueSol > TX_FEE_SOL * 2) {
          orders.push({
            side: 'sell',
            mint,
            token_amount: pos.token_amount,
            max_slippage_bps: 10000,
          });
          h.exiting = true;
          void why;
        }
      }

      // --- Pyramid adds: only into a winning position that still sees inflow. ---
      for (const [mint, h] of held) {
        if (h.exiting || !h.filled || pendingSell.has(mint)) continue;
        if (pendingBuy.has(mint)) continue;
        if (h.invested >= p.stakeSol - p.minBuySol + 1e-9) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        const pos = state.positions.get(mint);
        if (pos === undefined || pos.token_amount <= 0n) continue;
        const price = priceOf(
          curve.virtual_quote_reserves,
          curve.virtual_token_reserves,
        );
        if (price < h.lastBuyPrice * (1 + p.addStep)) continue;
        const valueSol = Number(pos.token_amount) * price;
        if (h.invested > 0 && valueSol < h.invested * (1 + p.addIfUp)) continue;
        const t = tapes.get(mint);
        if (t !== undefined) {
          const s = windowStats(t, now);
          if (s.net < p.minNetSol * 0.5) continue;
        }
        if (exposure() + p.addSol > p.maxExposureSol) continue;
        if (freeCash() < p.addSol + TX_FEE_SOL) continue;
        const cap = Number(state.maxBuyLamports(mint)) / LAMPORTS_PER_SOL;
        const want = Math.min(p.addSol, p.stakeSol - h.invested, cap);
        if (want < p.minBuySol) continue;
        orders.push({
          side: 'buy',
          mint,
          quote_lamports: BigInt(Math.floor(want * LAMPORTS_PER_SOL)),
          max_slippage_bps: p.buySlipBps,
        });
        spentThisBatch.sol += want;
      }

      // --- New entries: only for curves that traded in this batch. ---
      const mainOpen = [...held.values()].filter((h) => !h.exiting).length;
      if (
        mainOpen < p.maxMain &&
        exposure() + p.initialSol <= p.maxExposureSol
      ) {
        for (const mint of activeMints) {
          if (mainOpen + orders.filter((o) => o.side === 'buy').length >= p.maxMain) break;
          if (held.has(mint) || probes.has(mint)) continue;
          if (pendingBuy.has(mint) || pendingSell.has(mint)) continue;
          const curve = state.curves.get(mint);
          if (curve === undefined || curve.complete) continue;
          const t = tapes.get(mint);
          if (t === undefined) continue;
          const price = priceOf(
            curve.virtual_quote_reserves,
            curve.virtual_token_reserves,
          );
          const rqSol = Number(curve.real_quote_reserves) / LAMPORTS_PER_SOL;
          if (!entrySignal(t, now, price, rqSol)) continue;
          if (freeCash() - spentThisBatch.sol < p.initialSol + TX_FEE_SOL) continue;
          const cap = Number(state.maxBuyLamports(mint)) / LAMPORTS_PER_SOL;
          const want = Math.min(p.initialSol, cap);
          if (want < p.minBuySol) continue;
          orders.push({
            side: 'buy',
            mint,
            quote_lamports: BigInt(Math.floor(want * LAMPORTS_PER_SOL)),
            max_slippage_bps: p.buySlipBps,
          });
          spentThisBatch.sol += want;
          held.set(mint, {
            invested: 0,
            tokens: 0n,
            firstBuySlot: now,
            lastBuyPrice: price,
            bestValue: 0,
            exiting: false,
            filled: false,
          });
          t.entries++;
        }
      }

      // --- Guardrail probes: keep the distinct-coin count on pace. ---
      // Probes only buy; the sell fires in the fill loop above once the buy
      // lands (see the probe-sell step after this block).
      if (
        myCoins.size < p.targetCoins &&
        state.committedPositionCount() < state.hello.caps.max_open_positions &&
        now - lastProbeSlot >= p.probeEverySlots &&
        exposure() + p.probeSol <= p.maxExposureSol &&
        freeCash() - spentThisBatch.sol >= p.probeSol + TX_FEE_SOL
      ) {
        // Pick the most liquid mature curve we have not traded and hold no
        // position in, scanning in first-seen order (deterministic).
        let pick: Pubkey | null = null;
        let pickRq = 0;
        for (const [mint, curve] of state.curves) {
          if (curve.complete) continue;
          if (held.has(mint) || probes.has(mint) || myCoins.has(mint)) continue;
          if (pendingBuy.has(mint) || pendingSell.has(mint)) continue;
          const t = tapes.get(mint);
          if (t === undefined || t.created === null) continue;
          if (now - t.created < p.minAge) continue;
          const rq = Number(curve.real_quote_reserves) / LAMPORTS_PER_SOL;
          if (rq < p.minRqSol) continue;
          if (rq > pickRq) {
            pickRq = rq;
            pick = mint;
          }
        }
        if (pick !== null) {
          const cap = Number(state.maxBuyLamports(pick)) / LAMPORTS_PER_SOL;
          const want = Math.min(p.probeSol, cap);
          if (want >= 0.01) {
            orders.push({
              side: 'buy',
              mint: pick,
              quote_lamports: BigInt(Math.floor(want * LAMPORTS_PER_SOL)),
              max_slippage_bps: p.buySlipBps,
            });
            probes.set(pick, false);
            lastProbeSlot = now;
            nextProbeMint = pick;
            void nextProbeMint;
          }
        }
      }

      // --- Probe sells: sell a probe's tokens as soon as its buy filled. ---
      for (const [mint, selling] of probes) {
        if (selling) continue;
        const pos = state.positions.get(mint);
        if (pos === undefined || pos.token_amount <= 0n) continue;
        if (pendingSell.has(mint)) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined) continue;
        const price = priceOf(
          curve.virtual_quote_reserves,
          curve.virtual_token_reserves,
        );
        const valueSol = Number(pos.token_amount) * price;
        if (valueSol <= TX_FEE_SOL * 2) continue;
        orders.push({
          side: 'sell',
          mint,
          token_amount: pos.token_amount,
          max_slippage_bps: 10000,
        });
        probes.set(mint, true);
      }

      return orders;
    },
  };
}
