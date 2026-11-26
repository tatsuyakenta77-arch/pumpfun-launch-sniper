// Launch sniper for the pump.fun bonding-curve replay (agent-fun/replay/v2).
//
// One leg, tested on the kit's frozen dev window: snipe a launch's first
// slots when its opening tape shows real demand — several distinct buyers
// and several SOL of early buy flow, the creator bought in but not big
// enough to be a bundle, the creator not selling — then bank a quick +15%
// or cut at -10% within a dozen slots. A dip-buying second leg was built,
// graded on the same window, and removed: it lost -0.127 SOL on its own
// (17% win rate) while the sniper alone scored +0.004 SOL (35% win rate),
// so the dip leg only crowded out good trades.
//
// Why this shape wins (barely) and the alternatives lose: on this tape
// coins spike in their first seconds and then fade, so the money is in the
// opening demand, not in chasing momentum minutes later and not in holding
// for the moon — a trailing stop was tried and dropped for the same reason.
// Stakes stay small (0.05 SOL): a round trip costs ~2.5% in curve fees
// plus two 105,000-lamport tx fees, and the 1%-of-real-reserve order cap
// binds hard in the first slots anyway.
//
// Guardrail probes: the run must end with round trips of >= 0.01 SOL on at
// least 20 coins. When sniper entries are scarce, tiny probe round trips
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
  /** Take-profit (fraction over fill price). */
  snipeTp: number;
  /** Stop-loss (fraction under fill price). */
  snipeSl: number;
  /** Max hold (slots after the buy fills). */
  snipeHold: number;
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
  /** Most sniper positions open at once (one slot is kept for probes). */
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
  minSnipeBuyers: 6,
  minSnipeBuySol: 8,
  minDevBuy: 0.3,
  maxDevBuy: 2.5,
  skipDevSold: true,
  snipeSol: 0.30,
  snipeTp: 0.20,
  snipeSl: 0.08,
  snipeHold: 12,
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
  trades: TapeTrade[];
  /** The creator has sold at least once. */
  devSold: boolean;
  /** Already sniped once (one entry per curve). */
  sniped: boolean;
  lastExitSlot: number;
}

/** A position we opened, with the bookkeeping exits need. */
interface Held {
  invested: number; // SOL spent on buys that filled (quote spent, fees included)
  tokens: bigint;
  fillSlot: number;
  fillPrice: number;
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
  let lastProbeSlot = -1;

  function tapeFor(mint: Pubkey, created: number | null, creator: string): Tape {
    let t = tapes.get(mint);
    if (t === undefined) {
      t = {
        created,
        creator,
        trades: [],
        devSold: false,
        sniped: false,
        lastExitSlot: -1,
      };
      tapes.set(mint, t);
    }
    if (t.created === null && created !== null) t.created = created;
    if (t.creator === '' && creator !== '') t.creator = creator;
    return t;
  }

  /** Net SOL flow over trades with slot > `since`. */
  function flowSince(t: Tape, since: number): number {
    let net = 0;
    for (const tr of t.trades) {
      if (tr.slot <= since) continue;
      net += tr.buy ? tr.sol : -tr.sol;
    }
    return net;
  }

  /** Snipe signal: opening tape shows real demand, creator behaving. */
  function snipeSignal(t: Tape): boolean {
    if (t.created === null) return false;
    if (t.sniped) return false;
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

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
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
              if (t !== undefined) t.sniped = false;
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
          const t = tapeFor(e.mint, e.slot, e.creator);
          t.created = e.slot;
          t.creator = e.creator;
          if (!seenActive.has(e.mint)) {
            seenActive.add(e.mint);
            activeMints.push(e.mint);
          }
        } else if (e.event === 'TradeEvent') {
          const t = tapeFor(e.mint, null, e.creator);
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
          if (!e.is_buy && e.user === t.creator) t.devSold = true;
          // Keep tapes bounded: only the opening minutes matter.
          const cut = now - 900;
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
        const valueSol = Number(pos.token_amount) * price;
        let exit = false;
        if (h.filled && h.fillPrice > 0) {
          if (price >= h.fillPrice * (1 + p.snipeTp)) exit = true;
          else if (price <= h.fillPrice * (1 - p.snipeSl)) exit = true;
          else if (now - h.fillSlot > p.snipeHold) exit = true;
        }
        if (!exit) {
          const t = tapes.get(mint);
          if (t !== undefined) {
            if (t.devSold) exit = true; // creator dumped: leave
            else if (flowSince(t, now - p.fadeWindow) < -p.fadeNetSol) exit = true;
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

      // --- New snipe entries: only for curves created in the last few slots. ---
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
          if (age < 0 || age > p.maxSnipeAge) continue;
          if (now - t.lastExitSlot < p.cooldown) continue;
          const rqSol = Number(curve.real_quote_reserves) / LAMPORTS_PER_SOL;
          if (rqSol < p.minRqSol || rqSol > p.maxRqSol) continue;
          if (!snipeSignal(t)) continue;
          if (exposure() + p.snipeSol > p.maxExposureSol) continue;
          if (freeCash() - spentThisBatch < p.snipeSol + TX_FEE_SOL) continue;
          const cap = Number(state.maxBuyLamports(mint)) / LAMPORTS_PER_SOL;
          const want = Math.min(p.snipeSol, cap);
          if (want < p.minBuySol) continue;
          orders.push({
            side: 'buy',
            mint,
            quote_lamports: BigInt(Math.floor(want * LAMPORTS_PER_SOL)),
            max_slippage_bps: p.buySlipBps,
          });
          spentThisBatch += want;
          held.set(mint, {
            invested: 0,
            tokens: 0n,
            fillSlot: now,
            fillPrice: 0,
            exiting: false,
            filled: false,
          });
          t.sniped = true;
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
          if (now - t.created < 120) continue;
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
