// Sharpest-6h sprint bot: ride only coins that already proved demand.
//
// Idea in one breath: most fresh pump.fun curves die quietly, so this bot
// never snipes the create. It watches each newborn coin's tape for its
// first hundred-odd slots and only pays up for a coin that has already
// multiplied against its opening curve price while real buyers (several
// distinct wallets, net SOL flowing in, sellers still a minority) did the
// lifting. The creator must look harmless too: a modest initial buy and
// no sell print. Entries are small tickets, capped by the harness size
// rule, and every position leaves on a hard rule -- triple, crater,
// time-out, or a tape that went silent -- because a six-hour sprint has
// no room for hoping a dead coin wakes back up.
//
// Guardrails this shapes itself around: 10 SOL paper capital, at most
// five open positions, one order capped at 1% of a coin's real reserve,
// and a qualifying bar of round trips on at least twenty distinct mints
// with drawdown held under half the bankroll. If the strict entry bar
// has not produced twenty coins deep into the window, the bar lowers a
// notch so the breadth requirement is met with the best coins available
// rather than missed outright.

import {
  LAMPORTS_PER_SOL,
  runBot,
  type OrderInput,
} from './vendor/makefun-bot.ts';

// ------------------------------------------------------------------ knobs

const KNOBS = {
  // Entry window, in slots since the coin's CreateEvent. Too early and
  // the tape is noise; too late and the easy multiple is already gone.
  youngestEntryAge: 100,
  oldestEntryAge: 200,
  // Proof-of-demand floors before a ticket is allowed.
  minPrints: 10,
  minDistinctBuyers: 5,
  minNetInflowLamports: LAMPORTS_PER_SOL / 2n, // 0.5 SOL net bought
  maxSellerShareBps: 5_000, // sellers at most half of gross flow
  // Price versus the opening curve price, as a multiple.
  strictRunup: 2.2,
  relaxedRunup: 1.8,
  relaxAfterSlots: 40_000,
  breadthTarget: 20,
  // Creator hygiene: at most 1 SOL of creator buying, never sold.
  maxCreatorBuyLamports: LAMPORTS_PER_SOL,
  // Do not chase coins whose real reserve already ballooned; the cheap
  // part of the curve is behind them and our ticket is capped anyway.
  maxRealReserveLamports: 100n * LAMPORTS_PER_SOL,
  // Ticket sizing. The harness caps one order at 1% of real reserve, so
  // the effective ticket is whichever of the two is smaller.
  ticketLamports: (LAMPORTS_PER_SOL * 3n) / 10n, // 0.3 SOL
  minTicketLamports: LAMPORTS_PER_SOL / 20n, // 0.05 SOL, else skip
  // Exit rules, measured on the mark value of the holding over its cost.
  takeProfitMultiple: 3.0, // +200%
  stopLossMultiple: 0.4, // -60%
  // Once a holding has nearly doubled, a deep fade from its peak is the
  // crowd leaving; bank the remainder instead of riding it to the stop.
  trailArmMultiple: 1.8,
  trailFadeShare: 0.6, // swept 0.5/0.7 on dev; 0.6 banked the most
  maxHoldSlots: 450,
  silentSlots: 120,
  // Slippage tolerance: generous on the way in (two slots of latency on
  // a fast curve), wide open on the way out (leaving beats haggling).
  buySlippageBps: 4_000,
  sellSlippageBps: 10_000,
  // Stop opening new risk if the marked bankroll ever halves; the
  // drawdown guardrail matters more than one more ticket.
  equityFloorLamports: 11n * (LAMPORTS_PER_SOL / 2n), // 5.5 SOL
} as const;

// ------------------------------------------------------------------ state

/** Everything remembered about one coin's early tape. */
interface Tape {
  bornSlot: number;
  openQuoteReserve: bigint;
  openTokenReserve: bigint;
  maker: string;
  makerBoughtLamports: bigint;
  makerSold: boolean;
  prints: number;
  buyers: Set<string>;
  boughtLamports: bigint;
  soldLamports: bigint;
  freshestPrintSlot: number;
  finished: boolean;
}

/** Bookkeeping for a position this bot opened (or is opening). */
interface HoldingMemo {
  decidedSlot: number;
  peakMultiple: number;
  exitSent: boolean;
}

const tapes = new Map<string, Tape>();
const memos = new Map<string, HoldingMemo>();
const everEntered = new Set<string>();
const filledMints = new Set<string>();
let firstSlotSeen: number | null = null;
let lastPruneSlot = 0;

// ---------------------------------------------------------------- helpers

/** Price now over price at birth, from virtual reserves. 1 = unchanged. */
function runupMultiple(tape: Tape, virtualQuote: bigint, virtualTokens: bigint): number {
  if (tape.openQuoteReserve === 0n || tape.openTokenReserve === 0n) return 0;
  if (virtualQuote === 0n || virtualTokens === 0n) return 0;
  // (vq/vt) / (openVq/openVt), scaled by 10_000 to stay in bigint land.
  const scaled =
    (virtualQuote * tape.openTokenReserve * 10_000n) /
    (virtualTokens * tape.openQuoteReserve);
  return Number(scaled) / 10_000;
}

/** Marked SOL value of a token pile at the curve's current reserves. */
function markedValue(tokens: bigint, virtualQuote: bigint, virtualTokens: bigint): bigint {
  if (tokens === 0n || virtualTokens === 0n) return 0n;
  return (tokens * virtualQuote) / virtualTokens;
}

/** Value-over-cost multiple for a holding, or null when unknowable. */
function holdingMultiple(
  tokens: bigint,
  costLamports: bigint,
  virtualQuote: bigint,
  virtualTokens: bigint,
): number | null {
  if (costLamports === 0n) return null;
  const value = markedValue(tokens, virtualQuote, virtualTokens);
  return Number((value * 10_000n) / costLamports) / 10_000;
}

function sellerShareBps(tape: Tape): number {
  const gross = tape.boughtLamports + tape.soldLamports;
  if (gross === 0n) return 0;
  return Number((tape.soldLamports * 10_000n) / gross);
}

function netInflowLamports(tape: Tape): bigint {
  return tape.boughtLamports - tape.soldLamports;
}

/** Drop tapes far past any use so a long window cannot bloat memory. */
function pruneTapes(nowSlot: number, heldMints: Set<string>): void {
  if (nowSlot - lastPruneSlot < 2_000) return;
  lastPruneSlot = nowSlot;
  for (const [mint, tape] of tapes) {
    const ancient = nowSlot - tape.bornSlot > 1_200;
    if (ancient && !heldMints.has(mint) && !memos.has(mint)) {
      tapes.delete(mint);
    }
  }
}

// ------------------------------------------------------------- tape intake

function noteCreate(
  mint: string,
  slot: number,
  maker: string,
  virtualQuote: bigint,
  virtualTokens: bigint,
): void {
  if (tapes.has(mint)) return;
  tapes.set(mint, {
    bornSlot: slot,
    openQuoteReserve: virtualQuote,
    openTokenReserve: virtualTokens,
    maker,
    makerBoughtLamports: 0n,
    makerSold: false,
    prints: 0,
    buyers: new Set<string>(),
    boughtLamports: 0n,
    soldLamports: 0n,
    freshestPrintSlot: slot,
    finished: false,
  });
}

function noteTrade(
  mint: string,
  slot: number,
  user: string,
  isBuy: boolean,
  solLamports: bigint,
): void {
  const tape = tapes.get(mint);
  if (tape === undefined) return; // born before our window: not our game
  tape.prints += 1;
  tape.freshestPrintSlot = slot;
  if (isBuy) {
    tape.buyers.add(user);
    tape.boughtLamports += solLamports;
    if (user === tape.maker) tape.makerBoughtLamports += solLamports;
  } else {
    tape.soldLamports += solLamports;
    if (user === tape.maker) tape.makerSold = true;
  }
}

// ------------------------------------------------------------------- bot

await runBot({
  onBatch(state, batch) {
    const nowSlot = batch.slot;
    if (firstSlotSeen === null) firstSlotSeen = nowSlot;
    const orders: OrderInput[] = [];
    const orderBudget = state.hello.caps.max_orders_per_batch;

    // Learn from fills first: a rejected buy frees the coin for a retry
    // while it is still inside the entry window, a filled buy counts
    // toward the twenty-mint breadth bar.
    for (const fill of batch.fills) {
      if (fill.side === 'buy' && fill.status === 'filled') {
        filledMints.add(fill.mint);
      }
      if (fill.side === 'buy' && fill.status !== 'filled') {
        everEntered.delete(fill.mint);
        if (!state.positions.has(fill.mint)) memos.delete(fill.mint);
      }
      if (fill.side === 'sell' && fill.status !== 'filled') {
        const memo = memos.get(fill.mint);
        if (memo !== undefined) memo.exitSent = false;
      }
    }

    // Fold this batch's events into the tapes and remember which coins
    // actually traded: only those can newly qualify for entry.
    const tradedThisBatch = new Set<string>();
    for (const event of batch.events) {
      if (event.event === 'CreateEvent') {
        noteCreate(
          event.mint,
          event.slot,
          event.creator,
          BigInt(event.virtual_quote_reserves),
          BigInt(event.virtual_token_reserves),
        );
      } else if (event.event === 'TradeEvent') {
        noteTrade(
          event.mint,
          event.slot,
          event.user,
          event.is_buy,
          BigInt(event.sol_amount),
        );
        tradedThisBatch.add(event.mint);
      } else {
        const tape = tapes.get(event.mint);
        if (tape !== undefined) tape.finished = true;
      }
    }

    pruneTapes(nowSlot, new Set(state.positions.keys()));

    // ---------------------------------------------------------- exits
    // Leaving is checked before entering so a freed slot and freed cash
    // are visible to the entry scan in the same reply.
    const pendingSellMints = new Set<string>();
    for (const pending of state.pending.values()) {
      if (pending.order.side === 'sell') pendingSellMints.add(pending.order.mint);
    }

    for (const [mint, holding] of state.positions) {
      if (orders.length >= orderBudget) break;
      if (pendingSellMints.has(mint)) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      const memo = memos.get(mint);
      if (memo !== undefined && memo.exitSent) continue;

      const multiple = holdingMultiple(
        holding.token_amount,
        holding.cost_lamports,
        curve.virtual_quote_reserves,
        curve.virtual_token_reserves,
      );
      if (memo !== undefined && multiple !== null && multiple > memo.peakMultiple) {
        memo.peakMultiple = multiple;
      }

      const heldSlots = memo === undefined ? 0 : nowSlot - memo.decidedSlot;
      const tape = tapes.get(mint);
      const silentFor = tape === undefined ? 0 : nowSlot - tape.freshestPrintSlot;

      const hitTarget = multiple !== null && multiple >= KNOBS.takeProfitMultiple;
      const hitStop = multiple !== null && multiple <= KNOBS.stopLossMultiple;
      const fadedFromPeak =
        multiple !== null &&
        memo !== undefined &&
        memo.peakMultiple >= KNOBS.trailArmMultiple &&
        multiple <= memo.peakMultiple * KNOBS.trailFadeShare &&
        multiple > 1.05;
      const heldTooLong = heldSlots >= KNOBS.maxHoldSlots;
      const goneQuiet = silentFor >= KNOBS.silentSlots;

      if (hitTarget || hitStop || fadedFromPeak || heldTooLong || goneQuiet) {
        orders.push({
          side: 'sell',
          mint,
          token_amount: holding.token_amount,
          max_slippage_bps: KNOBS.sellSlippageBps,
        });
        if (memo !== undefined) memo.exitSent = true;
        pendingSellMints.add(mint);
      }
    }

    // -------------------------------------------------------- entries
    const elapsedSlots = nowSlot - firstSlotSeen;
    const breadthSoFar = filledMints.size;
    const runupBar =
      breadthSoFar < KNOBS.breadthTarget && elapsedSlots > KNOBS.relaxAfterSlots
        ? KNOBS.relaxedRunup
        : KNOBS.strictRunup;

    // Marked bankroll, for the drawdown circuit breaker.
    let markedBankroll = state.cash;
    for (const [mint, holding] of state.positions) {
      const curve = state.curves.get(mint);
      if (curve !== undefined) {
        markedBankroll += markedValue(
          holding.token_amount,
          curve.virtual_quote_reserves,
          curve.virtual_token_reserves,
        );
      }
    }
    const bankrollHealthy = markedBankroll >= KNOBS.equityFloorLamports;

    let freeSlots =
      state.hello.caps.max_open_positions - state.committedPositionCount();
    // Sells queued above will free their slots once filled, but they do
    // not free them for this reply's position cap, so freeSlots stands.
    let spendable = state.freeCashLamports();
    const txFee = state.txFeeLamports();

    interface Candidate {
      mint: string;
      score: number;
      ticket: bigint;
    }
    const candidates: Candidate[] = [];

    if (bankrollHealthy && freeSlots > 0) {
      for (const mint of tradedThisBatch) {
        if (everEntered.has(mint)) continue;
        if (state.positions.has(mint)) continue;
        const tape = tapes.get(mint);
        if (tape === undefined || tape.finished) continue;

        const ageSlots = nowSlot - tape.bornSlot;
        if (ageSlots < KNOBS.youngestEntryAge) continue;
        if (ageSlots > KNOBS.oldestEntryAge) continue;
        if (tape.prints < KNOBS.minPrints) continue;
        if (tape.buyers.size < KNOBS.minDistinctBuyers) continue;
        if (netInflowLamports(tape) < KNOBS.minNetInflowLamports) continue;
        if (sellerShareBps(tape) > KNOBS.maxSellerShareBps) continue;
        if (tape.makerSold) continue;
        if (tape.makerBoughtLamports > KNOBS.maxCreatorBuyLamports) continue;

        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        if (curve.real_quote_reserves > KNOBS.maxRealReserveLamports) continue;
        if (curve.real_quote_reserves === 0n) continue;

        const runup = runupMultiple(
          tape,
          curve.virtual_quote_reserves,
          curve.virtual_token_reserves,
        );
        if (runup < runupBar) continue;

        const sizeCap = state.maxBuyLamports(mint);
        const ticket = sizeCap < KNOBS.ticketLamports ? sizeCap : KNOBS.ticketLamports;
        if (ticket < KNOBS.minTicketLamports) continue;

        // Rank by strength of proof: runup first, then inflow and crowd.
        const inflowSol = Number(netInflowLamports(tape)) / Number(LAMPORTS_PER_SOL);
        const score = runup + inflowSol * 0.1 + tape.buyers.size * 0.01;
        candidates.push({ mint, score, ticket });
      }
    }

    candidates.sort((a, b) => b.score - a.score);

    for (const candidate of candidates) {
      if (orders.length >= orderBudget) break;
      if (freeSlots <= 0) break;
      let ticket = candidate.ticket;
      if (spendable < ticket + txFee) {
        ticket = spendable - txFee;
        if (ticket < KNOBS.minTicketLamports) continue;
      }
      orders.push({
        side: 'buy',
        mint: candidate.mint,
        quote_lamports: ticket,
        max_slippage_bps: KNOBS.buySlippageBps,
      });
      everEntered.add(candidate.mint);
      memos.set(candidate.mint, {
        decidedSlot: nowSlot,
        peakMultiple: 1,
        exitSent: false,
      });
      spendable -= ticket + txFee;
      freeSlots -= 1;
    }

    return orders;
  },
});
