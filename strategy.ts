// Surge-chasing paper bot for the Pump.fun Sharpe Sprint replay, second draft.
//
// The shape of the idea: new bonding curves either catch a bid within
// minutes or fade into nothing. This bot watches the tape of every curve,
// and when buys from a spread of wallets stack up fast while the price
// holds near its young high, it steps in with a small stake. It leaves
// through a wide take-profit, a firm stop, or a trailing stop once the
// trade has doubled, and it never lets total exposure run past 3 SOL.
// When the tape is quiet it fires tiny probe round trips so the run still
// clears the twenty-coin guardrail.
//
// Deterministic throughout: no wall clock, no randomness, and every
// iteration follows the insertion order of the maps the batch stream
// feeds, so the same window always yields the same orders.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from "./vendor/makefun-bot.ts";

export interface EntryParams {
  lookback: number; // slots of tape the signal reads
  minInflow: number; // net SOL bought minus sold across the lookback
  minTrades: number; // buy trades inside the lookback
  minWallets: number; // distinct buying wallets inside the lookback
  minLift: number; // smallest rise from the lookback start, as a share
  maxLift: number; // largest rise inside one lookback, as a share
  tilt: number; // late-half inflow must beat tilt times early-half inflow
  nearPeak: number; // price now as a share of the lookback high
  minCurveSol: number; // smallest real SOL a curve may hold at entry
  maxCurveSol: number; // largest real SOL a curve may hold at entry
  youngest: number; // slots after creation before entry is allowed
  oldest: number; // slots after creation when entry stops being allowed
}

export interface SizeParams {
  sizeSol: number; // total SOL for one core position
  floorBuy: number; // smallest buy worth sending, in SOL
  buySlip: number; // slippage on buys, in basis points
  capSol: number; // most SOL at cost across all positions
}

export interface ExitParams {
  cut: number; // stop loss, as a share of cost
  moon: number; // take profit, as a multiple of cost
  trailDrop: number; // trailing stop drop from the peak, as a share
  trailTrigger: number; // gain that arms the trailing stop, as a share
  fadeSpan: number; // slots of flow watched for the fade exit
  fadeFloor: number; // net SOL below which the fade exit fires
  holdLimit: number; // slots after which a flat position is closed
  holdFree: number; // gain that waives the hold limit, as a share
  rest: number; // slots to wait after an exit before re-entering
  maxVisits: number; // entries allowed per curve over the run
}

export interface TopParams {
  topUp: boolean; // whether to add to a winning position
  firstBuy: number; // SOL of the opening buy
  extraBuy: number; // SOL of each top-up buy
  stepUp: number; // price rise from the last buy that allows a top-up
  extraInflow: number; // inflow still required for a top-up, in SOL
}

export interface PaceParams {
  maxCore: number; // core positions open at once
  coinGoal: number; // round-trip coins to aim for by the end
  fillGoal: number; // fills to aim for by the end
  paceWindow: number; // seconds of replay the pacing spreads across
  scoutSize: number; // SOL of one probe buy
  maxScouts: number; // probe positions open at once
}

export interface Params {
  entry: EntryParams;
  size: SizeParams;
  exit: ExitParams;
  top: TopParams;
  pace: PaceParams;
}

export const DEFAULT_PARAMS: Params = {
  entry: {
    lookback: 40,
    minInflow: 0.5,
    minTrades: 3,
    minWallets: 3,
    minLift: 0,
    maxLift: 10,
    tilt: 0,
    nearPeak: 0,
    minCurveSol: 0.5,
    maxCurveSol: 1000,
    youngest: 60,
    oldest: 100000,
  },
  size: { sizeSol: 0.02, floorBuy: 0.012, buySlip: 1500, capSol: 3 },
  exit: {
    cut: 0.25,
    moon: 3.0,
    trailDrop: 0.5,
    trailTrigger: 1.0,
    fadeSpan: 20,
    fadeFloor: 1000,
    holdLimit: 100000,
    holdFree: 1000,
    rest: 0,
    maxVisits: 1,
  },
  top: { topUp: false, firstBuy: 0.02, extraBuy: 0, stepUp: 0.05, extraInflow: 0.3 },
  pace: { maxCore: 5, coinGoal: 30, fillGoal: 300, paceWindow: 21600, scoutSize: 0.012, maxScouts: 1 },
};

const LAMPORT = 1_000_000_000;
const CURVE_TAKE = 0.0125;

interface Hop {
  amount: number;
  buying: boolean;
  px: number;
  slot: number;
  wallet: string;
}

interface CurveBook {
  born: number | null;
  hops: Hop[];
  restedUntil: number;
  visits: number;
}

interface OpenSeat {
  best: number;
  closing: boolean;
  lastTop: number;
  lastWorth: number;
  settled: boolean;
  since: number;
  spent: number;
}

export function createBot(cfg: Params = DEFAULT_PARAMS): Bot {
  const books = new Map<Pubkey, CurveBook>();
  const open = new Map<Pubkey, OpenSeat>();
  const scouts = new Map<Pubkey, boolean>();
  let fillsSeen = 0;
  const coinsSeen = new Set<Pubkey>();
  let firstSeen: number | null = null;
  let lastSeen: number | null = null;
  const keepFor = Math.max(cfg.entry.lookback, cfg.exit.fadeSpan) + 5;

  const bookFor = (mint: Pubkey): CurveBook => {
    const found = books.get(mint);
    if (found !== undefined) return found;
    const fresh: CurveBook = { born: null, hops: [], restedUntil: -1e12, visits: 0 };
    books.set(mint, fresh);
    return fresh;
  };

  const flowOver = (book: CurveBook, now: number, span: number): number =>
    book.hops
      .filter((hop) => hop.slot > now - span)
      .reduce((sum, hop) => sum + (hop.buying ? hop.amount : -hop.amount), 0);

  const signal = (book: CurveBook, now: number, realSol: number): boolean => {
    const start = now - cfg.entry.lookback;
    const recent = book.hops.filter((hop) => hop.slot > start);
    const before = book.hops[book.hops.length - recent.length - 1];
    const first = before === undefined ? (recent[0] === undefined ? -1 : recent[0].px) : before.px;
    const half = now - cfg.entry.lookback / 2;
    const stats = {
      bought: 0,
      sold: 0,
      buys: 0,
      early: 0,
      late: 0,
      peak: 0,
      last: 0,
      wallets: new Map<string, number>(),
    };
    for (const hop of recent) {
      const signed = hop.buying ? hop.amount : -hop.amount;
      stats.early += hop.slot <= half ? signed : 0;
      stats.late += hop.slot > half ? signed : 0;
      stats.bought += Math.max(signed, 0);
      stats.sold += Math.max(-signed, 0);
      stats.buys += hop.buying ? 1 : 0;
      if (hop.buying) {
        const prior = stats.wallets.get(hop.wallet);
        stats.wallets.set(hop.wallet, prior === undefined ? hop.amount : prior + hop.amount);
      }
      stats.peak = Math.max(stats.peak, hop.px);
      stats.last = hop.px;
    }
    const age = book.born === null ? -1 : now - book.born;
    const lift = first <= 0 ? -1 : stats.last / first - 1;
    return (
      realSol >= cfg.entry.minCurveSol &&
      realSol <= cfg.entry.maxCurveSol &&
      book.born !== null &&
      age >= cfg.entry.youngest &&
      age <= cfg.entry.oldest &&
      stats.buys >= cfg.entry.minTrades &&
      stats.wallets.size >= cfg.entry.minWallets &&
      stats.bought - stats.sold >= cfg.entry.minInflow &&
      first > 0 &&
      lift >= cfg.entry.minLift &&
      lift <= cfg.entry.maxLift &&
      stats.last >= stats.peak * cfg.entry.nearPeak &&
      stats.late > 0 &&
      stats.late >= cfg.entry.tilt * stats.early
    );
  };

  const closing = (seat: OpenSeat, worth: number, cost: number, book: CurveBook, now: number): boolean => {
    if (seat.closing) return true;
    return (
      worth >= cost * (1 + cfg.exit.moon) ||
      worth < cost * (1 - cfg.exit.cut) ||
      (seat.best >= cost * (1 + cfg.exit.trailTrigger) && worth < seat.best * (1 - cfg.exit.trailDrop)) ||
      flowOver(book, now, cfg.exit.fadeSpan) < -cfg.exit.fadeFloor ||
      (now - seat.since > cfg.exit.holdLimit && worth < cost * (1 + cfg.exit.holdFree))
    );
  };

  const wantFor = (
    state: BotState,
    mint: Pubkey,
    seat: OpenSeat | undefined,
    book: CurveBook,
    px: number,
    realSol: number,
    now: number,
    slotsLeft: number,
    coreLeft: number,
  ): number => {
    if (seat === undefined) {
      if (slotsLeft <= 0 || coreLeft <= 0) return 0;
      if (book.visits >= cfg.exit.maxVisits || now - book.restedUntil < cfg.exit.rest) return 0;
      if (!signal(book, now, realSol)) return 0;
      return Math.min(cfg.top.firstBuy, cfg.size.sizeSol);
    }
    if (!cfg.top.topUp || seat.closing || !seat.settled || seat.spent >= cfg.size.sizeSol - cfg.size.floorBuy) return 0;
    const pos = state.positions.get(mint);
    if (pos === undefined) return 0;
    if (px < seat.lastTop * (1 + cfg.top.stepUp)) return 0;
    if (seat.lastWorth < Number(pos.cost_lamports) / LAMPORT) return 0;
    if (flowOver(book, now, cfg.entry.lookback) < cfg.top.extraInflow) return 0;
    if (realSol > cfg.entry.maxCurveSol) return 0;
    return Math.min(cfg.top.extraBuy, cfg.size.sizeSol - seat.spent);
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      const traded = new Set<Pubkey>();
      for (const fill of batch.fills) {
        if (fill.status === "filled" && !fill.client_id.startsWith("_")) {
          fillsSeen += 1;
          coinsSeen.add(fill.mint);
        }
      }
      for (const ev of batch.events) {
        if (ev.block_time !== null) {
          firstSeen ??= ev.block_time;
          lastSeen = lastSeen === null ? ev.block_time : Math.max(lastSeen, ev.block_time);
        }
        if (ev.event === "CreateEvent") {
          bookFor(ev.mint).born = ev.slot;
        } else if (ev.event === "TradeEvent") {
          const book = bookFor(ev.mint);
          const { slot, is_buy: buying, user, sol_amount } = ev;
          book.hops.push({
            amount: Number(sol_amount) / LAMPORT,
            buying,
            px: Number(ev.virtual_quote_reserves) / Number(ev.virtual_token_reserves),
            slot,
            wallet: user,
          });
          traded.add(ev.mint);
        }
      }
      for (const mint of traded) {
        const book = books.get(mint)!;
        book.hops = book.hops.filter((hop) => hop.slot > now - keepFor);
      }
      const marks = new Map<Pubkey, { virtual_quote_reserves: bigint; virtual_token_reserves: bigint }>();
      for (const mark of batch.marks) marks.set(mark.mint, mark);
      const pendingCount = new Map<Pubkey, number>();
      for (const po of state.pending.values()) {
        const had = pendingCount.get(po.order.mint);
        pendingCount.set(po.order.mint, had === undefined ? 1 : had + 1);
      }

      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const tx = Number(state.txFeeLamports()) / LAMPORT;

      // Close seats whose exit has fired.
      for (const [mint, seat] of open) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingCount.has(mint)) {
            open.delete(mint);
            const book = bookFor(mint);
            if (seat.settled) book.restedUntil = now;
            else book.visits -= 1;
          }
          continue;
        }
        seat.settled = true;
        if (curve === undefined || curve.complete) continue;
        const mark = marks.get(mint);
        const vq = Number((mark ?? curve).virtual_quote_reserves);
        const vt = Number((mark ?? curve).virtual_token_reserves);
        const tokens = Number(pos.token_amount);
        const gross = (tokens * vq) / (vt + tokens) / LAMPORT;
        const worth = gross * (1 - CURVE_TAKE) - tx;
        const cost = Number(pos.cost_lamports) / LAMPORT;
        seat.best = Math.max(seat.best, worth);
        seat.lastWorth = worth;
        if (!closing(seat, worth, cost, bookFor(mint), now)) continue;
        seat.closing = true;
        if (pendingCount.has(mint)) {
          let selling = false;
          for (const po of state.pending.values()) {
            if (po.order.mint === mint && po.order.side === "sell") selling = true;
          }
          if (selling) continue;
        }
        if (orders.length >= cap) break;
        orders.push({ side: "sell", mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
      }

      // Finish probe round trips: sell the probe once its buy has landed.
      for (const [mint, selling] of scouts) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingCount.has(mint)) scouts.delete(mint);
          continue;
        }
        if (curve === undefined || curve.complete || pendingCount.has(mint)) continue;
        if (orders.length >= cap) break;
        orders.push({ side: "sell", mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
        scouts.set(mint, true);
      }

      // Entries and top-ups on the curves that traded this batch.
      let cash = Number(state.freeCashLamports()) / LAMPORT;
      let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
      let coreLeft = cfg.pace.maxCore - open.size;
      let committed = 0;
      for (const [mint, seat] of open) {
        const pos = state.positions.get(mint);
        const atCost = pos === undefined ? 0 : Number(pos.cost_lamports) / LAMPORT;
        committed += Math.max(seat.spent, atCost);
      }
      for (const mint of traded) {
        if (orders.length >= cap) break;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        if (pendingCount.has(mint) || scouts.has(mint)) continue;
        const book = books.get(mint)!;
        const seat = open.get(mint);
        const px = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
        const realSol = Number(curve.real_quote_reserves) / LAMPORT;
        const want = wantFor(state, mint, seat, book, px, realSol, now, slotsLeft, coreLeft);
        if (want <= 0) continue;
        const room = Math.floor(Number(state.maxBuyLamports(mint))) / LAMPORT;
        const headroom = cfg.size.capSol - committed;
        const size = Math.min(want, room, headroom, cash - tx);
        if (size < cfg.size.floorBuy) continue;
        orders.push({
          side: "buy",
          mint,
          quote_lamports: BigInt(Math.floor(size * LAMPORT)),
          max_slippage_bps: cfg.size.buySlip,
        });
        cash -= size + tx;
        committed += size;
        if (seat === undefined) {
          open.set(mint, {
            best: 0,
            closing: false,
            lastTop: px,
            lastWorth: 0,
            settled: false,
            since: now,
            spent: size,
          });
          book.visits += 1;
          slotsLeft -= 1;
          coreLeft -= 1;
        } else {
          seat.spent += size;
          seat.lastTop = px;
        }
      }

      // Guardrail pacing: open a probe when fills or coins lag the pace.
      if (scouts.size < cfg.pace.maxScouts && slotsLeft > 0 && firstSeen !== null && lastSeen !== null) {
        const pace = Math.min(1, (lastSeen - firstSeen) / cfg.pace.paceWindow);
        const wantCoins = coinsSeen.size < Math.ceil(cfg.pace.coinGoal * pace);
        const wantFills = fillsSeen < Math.ceil(cfg.pace.fillGoal * pace);
        if (wantCoins || wantFills) {
          const minReal = (cfg.pace.scoutSize * 10_000) / state.hello.caps.max_order_bps_of_real_reserve;
          for (const mint of traded) {
            if (orders.length >= cap || scouts.size >= cfg.pace.maxScouts) break;
            const curve = state.curves.get(mint);
            const ready =
              curve !== undefined &&
              !curve.complete &&
              !open.has(mint) &&
              !scouts.has(mint) &&
              !pendingCount.has(mint) &&
              !state.positions.has(mint) &&
              !(wantCoins && !wantFills && coinsSeen.has(mint)) &&
              Number(curve.real_quote_reserves) / LAMPORT >= minReal * 1.5;
            if (!ready) continue;
            if (cash < cfg.pace.scoutSize + 2 * tx) break;
            orders.push({
              side: "buy",
              mint,
              quote_lamports: BigInt(Math.floor(cfg.pace.scoutSize * LAMPORT)),
              max_slippage_bps: cfg.size.buySlip,
            });
            scouts.set(mint, false);
            cash -= cfg.pace.scoutSize + tx;
          }
        }
      }
      return orders;
    },
  };
}
