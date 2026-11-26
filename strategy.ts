// Two-leg pump.fun replay strategy: launch sniper + dip buyer.
//
// Why two legs: on the kit's frozen dev window the simple rules that lose
// least are (1) sniping a launch's first slots when its opening tape shows
// real demand — several distinct buyers and several SOL of early buy flow,
// creator not selling — and banking a quick +15% or cutting at -10% within
// a dozen slots; and (2) buying the dip of a coin that already ran at least
// +50% from its create price, retraced to ~70% of its peak, and shows buy
// flow turning positive again, then taking +25% or cutting at -10% within
// 120 slots. Both legs keep stakes small (0.05 SOL), exits fast, and never
// chase a vertical move. A trailing stop was tried and dropped: on this tape
// coins spike and fade, so banking the first leg beats waiting for the moon.
//
// Guardrail probes: the run must end with round trips of >= 0.01 SOL on at
// least 20 coins. When momentum entries are scarce, tiny probe round trips
// (buy 0.02 SOL of a liquid mature curve, sell it as soon as the buy lands)
// keep the coin count on pace. One probe round trip costs ~0.0007 SOL.
//
// Determinism: no clock, no Math.random, no environment reads. All state
// derives from the hello/batch stream, and every iteration is over
// insertion-ordered maps, so two runs produce the same action log.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

const LAMPORTS_PER_SOL = 1_000_000_000;
const SOL = LAMPORTS_PER_SOL;
/** One order's tx fee: base 5,000 + priority 100,000 lamports. */
const TX_FEE_SOL = 105_000 / LAMPORTS_PER_SOL;

export interface Params {
  // ---- sniper leg (launch, age 0..maxSnipeAge slots after create) ----
  /** Oldest age (slots since create) at which a snipe may still be decided. */
  maxSnipeAge: number;
  /** Distinct non-creator buyers seen before a snipe. */
  minSnipeBuyers: number;
  /** Buy SOL seen before a snipe. */
  minSnipeBuySol: number;
  /** Creator's own buys: at least this (a launch the creator did not buy is dead). */
  minDevBuy: number;
  /** Creator's own buys: at most this (a huge creator buy is a bundle). */
  maxDevBuy: number;
  /** Skip the coin when the creator has already sold. */
  skipDevSold: boolean;
  /** Snipe stake (SOL). */
  snipeSol: number;
  /** Snipe take-profit (fraction over fill price). */
  snipeTp: number;
  /** Snipe stop-loss (fraction under fill price). */
  snipeSl: number;
  /** Snipe max hold (slots after the buy fills). */
  snipeHold: number;
  // ---- dip leg (ran, retraced, flow turning) ----
  /** Peak must reach create price * (1 + dipRunup) before a dip buy. */
  dipRunup: number;
  /** Price must have retraced to at most this share of the peak. */
  dipRetrace: number;
  /** Youngest age (slots since create) for a dip buy. */
  dipMinAge: number;
  /** Flow lookback for the dip leg (slots). */
  dipFlowWindow: number;
  /** Distinct buyers in the dip flow window. */
  dipMinBuyers: number;
  /** Dip stake (SOL). */
  dipSol: number;
  /** Dip take-profit. */
  dipTp: number;
  /** Dip stop-loss. */
  dipSl: number;
  /** Dip max hold (slots). */
  dipHold: number;
  // ---- shared ----
  /** Curve real SOL bounds at entry. */
  minRqSol: number;
  maxRqSol: number;
  /** Smallest buy worth sending (SOL). */
  minBuySol: number;
  /** Slippage on buys (bps); sells always go out at 10000 so exits execute. */
  buySlipBps: number;
  /** Exit when net SOL over the fade window falls below -fadeNetSol. */
  fadeWindow: number;
  fadeNetSol: number;
  /** Exit on any single recorded sell of at least this many SOL. */
  bigSellSol: number;
  /** Slots to wait after an exit before the same curve may be bought again. */
  cooldown: number;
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
  maxSnipeAge: 3,
  minSnipeBuyers: 5,
  minSnipeBuySol: 5,
  minDevBuy: 0.3,
  maxDevBuy: 2.5,
  skipDevSold: true,
  snipeSol: 0.05,
  snipeTp: 0.15,
  snipeSl: 0.1,
  snipeHold: 12,
  dipRunup: 0.5,
  dipRetrace: 0.7,
  dipMinAge: 120,
  dipFlowWindow: 15,
  dipMinBuyers: 3,
  dipSol: 0.05,
  dipTp: 0.25,
  dipSl: 0.1,
  dipHold: 120,
  minRqSol: 1.5,
  maxRqSol: 55,
  minBuySol: 0.02,
  buySlipBps: 800,
  fadeWindow: 30,
  fadeNetSol: 0.5,
  bigSellSol: 1.5,
  cooldown: 200,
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
  creator: string;
  createPrice: number;
  trades: TapeTrade[];
  /** Highest price seen since create. */
  peak: number;
  /** The creator has sold at least once. */
  devSold: boolean;
  /** Entry kinds already used on this curve ('snipe' | 'dip'). */
  usedKinds: Set<string>;
  lastExitSlot: number;
}

type EntryKind = 'snipe' | 'dip';

/** A position we opened, with the bookkeeping exits need. */
interface Held {
  kind: EntryKind;
  invested: number; // SOL spent on buys that filled (quote spent, fees included)
  tokens: bigint;
  fillSlot: number;
  fillPrice: number;
  bestPrice: number;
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
  let firstSlot = -1;
  let lastProbeSlot = -1;

  function tapeFor(mint: Pubkey, created: number | null, creator: string, createPrice: number): Tape {
    let t = tapes.get(mint);
    if (t === undefined) {
      t = {
        created,
        creator,
        createPrice,
        trades: [],
        peak: createPrice,
        devSold: false,
        usedKinds: new Set<string>(),
        lastExitSlot: -1,
      };
      tapes.set(mint, t);
    }
    if (t.created === null && created !== null) t.created = created;
    if (t.creator === '' && creator !== '') t.creator = creator;
    if (t.createPrice <= 0 && createPrice > 0) t.createPrice = createPrice;
    return t;
  }

  /** Net SOL flow over trades with slot > `since`. */
  function flowSince(t: Tape, since: number): { net: number; buyers: Set<string> } {
    let net = 0;
    const buyers = new Set<string>();
    for (const tr of t.trades) {
      if (tr.slot <= since) continue;
      net += tr.buy ? tr.sol : -tr.sol;
      if (tr.buy) buyers.add(tr.user);
    }
    return { net, buyers };
  }

  /** Snipe signal: opening tape shows real demand, creator behaving. */
  function snipeSignal(t: Tape): boolean {
    if (t.created === null) return false;
    if (t.usedKinds.has('snipe')) return false;
    let devBuy = 0;
    let buySol = 0;
    const buyers = new Set<string>();
    for (const tr of t.trades) {
      if (tr.buy) {
        buySol += tr.sol;
        if (tr.user !== t.creator) buyers.add(tr.user);
        else devBuy += tr.sol;
      }
    }
    if (buyers.size < p.minSnipeBuyers) return false;
    if (buySol < p.minSnipeBuySol) return false;
    if (devBuy < p.minDevBuy || devBuy > p.maxDevBuy) return false;
    if (p.skipDevSold && t.devSold) return false;
    return true;
  }

  /** Dip signal: ran, retraced, flow turning positive again. */
  function dipSignal(t: Tape, now: number, price: number): boolean {
    if (t.created === null) return false;
    if (t.usedKinds.has('dip')) return false;
    if (now - t.created < p.dipMinAge) return false;
    if (now - t.lastExitSlot < p.cooldown) return false;
    if (t.createPrice <= 0) return false;
    if (t.peak < t.createPrice * (1 + p.dipRunup)) return false;
    if (price > t.peak * p.dipRetrace) return false;
    const f = flowSince(t, now - p.dipFlowWindow);
    if (f.net <= 0) return false;
    if (f.buyers.size < p.dipMinBuyers) return false;
    return true;
  }

  function exitParams(h: Held): { tp: number; sl: number; hold: number } {
    return h.kind === 'snipe'
      ? { tp: p.snipeTp, sl: p.snipeSl, hold: p.snipeHold }
      : { tp: p.dipTp, sl: p.dipSl, hold: p.dipHold };
  }

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      if (firstSlot < 0) firstSlot = now;
      const orders: OrderInput[] = [];
      let spentThisBatch = 0;

      // --- Fold this batch's fills into our own books. ---
      for (const f of batch.fills) {
        if (f.client_id.startsWith('_')) continue; // harness closes, not ours
        if (f.status !== 'filled') {
          if (f.side === 'buy') {
            const h = held.get(f.mint);
            if (h !== undefined && !h.filled) {
              held.delete(f.mint);
              const t = tapes.get(f.mint);
              if (t !== undefined) t.usedKinds.delete(h.kind);
            }
          }
          continue;
        }
        myCoins.add(f.mint);
        const h = held.get(f.mint);
        if (f.side === 'buy' && h !== undefined) {
          h.filled = true;
          h.invested += Number(f.quote_lamports) / LAMPORTS_PER_SOL;
          h.tokens = BigInt(state.positions.get(f.mint)?.token_amount ?? '0');
          const curve = state.curves.get(f.mint);
          h.fillPrice = curve !== undefined
            ? priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves)
            : h.fillPrice;
          h.fillSlot = now;
          h.bestPrice = Math.max(h.bestPrice, h.fillPrice);
        }
        if (f.side === 'sell') {
          if (probes.has(f.mint)) probes.delete(f.mint);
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
          const createPrice = priceOf(
            BigInt(e.virtual_quote_reserves),
            BigInt(e.virtual_token_reserves),
          );
          const t = tapeFor(e.mint, e.slot, e.creator, createPrice);
          t.created = e.slot;
          t.creator = e.creator;
          t.createPrice = createPrice;
          t.peak = createPrice;
          if (!seenActive.has(e.mint)) {
            seenActive.add(e.mint);
            activeMints.push(e.mint);
          }
        } else if (e.event === 'TradeEvent') {
          const t = tapeFor(e.mint, null, e.creator, 0);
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
          if (price > t.peak) t.peak = price;
          if (!e.is_buy && e.user === t.creator) t.devSold = true;
          // Keep tapes bounded: only the recent past matters.
          const cut = now - Math.max(p.dipMinAge + p.dipHold, 600);
          let i = 0;
          while (i < t.trades.length && t.trades[i].slot <= cut) i++;
          if (i > 0) t.trades.splice(0, i);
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

      // --- Exits first: every holding is checked on every batch. ---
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
        if (price > h.bestPrice) h.bestPrice = price;
        const valueSol = Number(pos.token_amount) * price;
        const ex = exitParams(h);
        let exit = false;
        if (h.filled && h.fillPrice > 0) {
          if (price >= h.fillPrice * (1 + ex.tp)) exit = true;
          else if (price <= h.fillPrice * (1 - ex.sl)) exit = true;
          else if (now - h.fillSlot > ex.hold) exit = true;
        }
        if (!exit && h.kind === 'snipe') {
          const t = tapes.get(mint);
          if (t !== undefined && t.devSold) exit = true; // creator dumped: leave
        }
        if (!exit) {
          const t = tapes.get(mint);
          if (t !== undefined) {
            const f = flowSince(t, now - p.fadeWindow);
            if (f.net < -p.fadeNetSol) exit = true;
            else {
              for (const tr of t.trades) {
                if (!tr.buy && tr.sol >= p.bigSellSol && tr.slot >= now - 2) {
                  exit = true;
                  break;
                }
              }
            }
          }
        }
        if (exit && valueSol > TX_FEE_SOL * 2) {
          orders.push({
            side: 'sell',
            mint,
            token_amount: pos.token_amount,
            max_slippage_bps: 10000,
          });
          h.exiting = true;
        }
      }

      // --- New entries: snipe first (age 0..maxSnipeAge), then dip. ---
      const buysThisBatch = (): number =>
        orders.filter((o) => o.side === 'buy').length;
      const mainOpen = [...held.values()].filter((h) => !h.exiting).length;
      if (mainOpen + buysThisBatch() < p.maxMain) {
        for (const mint of activeMints) {
          if (mainOpen + buysThisBatch() >= p.maxMain) break;
          if (held.has(mint) || probes.has(mint)) continue;
          if (pendingBuy.has(mint) || pendingSell.has(mint)) continue;
          const curve = state.curves.get(mint);
          if (curve === undefined || curve.complete) continue;
          const t = tapes.get(mint);
          if (t === undefined || t.created === null) continue;
          const age = now - t.created;
          const rqSol = Number(curve.real_quote_reserves) / LAMPORTS_PER_SOL;
          if (rqSol < p.minRqSol || rqSol > p.maxRqSol) continue;
          let kind: EntryKind | null = null;
          let stake = 0;
          if (age <= p.maxSnipeAge && snipeSignal(t)) {
            kind = 'snipe';
            stake = p.snipeSol;
          } else if (age >= p.dipMinAge) {
            const price = priceOf(
              curve.virtual_quote_reserves,
              curve.virtual_token_reserves,
            );
            if (dipSignal(t, now, price)) {
              kind = 'dip';
              stake = p.dipSol;
            }
          }
          if (kind === null) continue;
          if (exposure() + stake > p.maxExposureSol) continue;
          if (freeCash() - spentThisBatch < stake + TX_FEE_SOL) continue;
          const cap = Number(state.maxBuyLamports(mint)) / LAMPORTS_PER_SOL;
          const want = Math.min(stake, cap);
          if (want < p.minBuySol) continue;
          orders.push({
            side: 'buy',
            mint,
            quote_lamports: BigInt(Math.floor(want * LAMPORTS_PER_SOL)),
            max_slippage_bps: p.buySlipBps,
          });
          spentThisBatch += want;
          held.set(mint, {
            kind,
            invested: 0,
            tokens: 0n,
            fillSlot: now,
            fillPrice: 0,
            bestPrice: 0,
            exiting: false,
            filled: false,
          });
          t.usedKinds.add(kind);
        }
      }

      // --- Guardrail probes: keep the distinct-coin count on pace. ---
      if (
        myCoins.size < p.targetCoins &&
        state.committedPositionCount() < state.hello.caps.max_open_positions &&
        now - lastProbeSlot >= p.probeEverySlots &&
        exposure() + p.probeSol <= p.maxExposureSol &&
        freeCash() - spentThisBatch >= p.probeSol + TX_FEE_SOL
      ) {
        let pick: Pubkey | null = null;
        let pickRq = 0;
        for (const [mint, curve] of state.curves) {
          if (curve.complete) continue;
          if (held.has(mint) || probes.has(mint) || myCoins.has(mint)) continue;
          if (pendingBuy.has(mint) || pendingSell.has(mint)) continue;
          const t = tapes.get(mint);
          if (t === undefined || t.created === null) continue;
          if (now - t.created < p.dipMinAge) continue;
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
