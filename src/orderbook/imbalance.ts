import type { OrderBookLevel } from '../types/market';
import type { OrderBookTop } from './orderBookStore';

/**
 * Map an imbalance value in [-1, 1] to a score in [0, 100].
 * 50 = neutral, 100 = full bid pressure, 0 = full ask pressure.
 */
export function normalizeImbalance(imbalance: number): number {
  return ((imbalance + 1) / 2) * 100;
}

export interface ImbalanceResult {
  readonly bidQty: number;
  readonly askQty: number;
  readonly imbalance: number;
  readonly direction: 'bid' | 'ask' | 'neutral';
}

/**
 * Compute top-of-book bid/ask quantity imbalance.
 *
 * imbalance = (bidQty - askQty) / (bidQty + askQty)
 *
 * Result is in the range [-1, 1]:
 *   +1 means all quantity is on the bid (strong buy pressure)
 *   -1 means all quantity is on the ask (strong sell pressure)
 *    0 means perfectly balanced
 */
export function computeTopOfBookImbalance(top: OrderBookTop): ImbalanceResult | null {
  if (top.bestBid === null || top.bestAsk === null) {
    return null;
  }

  return computeImbalance(top.bestBid, top.bestAsk);
}

/**
 * Compute imbalance across N levels by aggregating total bid and ask quantity.
 *
 * @param bids - sorted best-first bids (highest price first)
 * @param asks - sorted best-first asks (lowest price first)
 * @param depth - number of levels to include (defaults to all provided)
 */
export function computeLevelImbalance(
  bids: readonly OrderBookLevel[],
  asks: readonly OrderBookLevel[],
  depth?: number,
): ImbalanceResult | null {
  const bidLevels = depth !== undefined ? bids.slice(0, depth) : bids;
  const askLevels = depth !== undefined ? asks.slice(0, depth) : asks;

  if (bidLevels.length === 0 && askLevels.length === 0) {
    return null;
  }

  const bidQty = bidLevels.reduce((sum, l) => sum + l.quantity, 0);
  const askQty = askLevels.reduce((sum, l) => sum + l.quantity, 0);
  const total = bidQty + askQty;

  if (total === 0) {
    return null;
  }

  const imbalance = (bidQty - askQty) / total;
  return { bidQty, askQty, imbalance, direction: classifyDirection(imbalance) };
}

function computeImbalance(bid: OrderBookLevel, ask: OrderBookLevel): ImbalanceResult {
  const bidQty = bid.quantity;
  const askQty = ask.quantity;
  const total = bidQty + askQty;

  if (total === 0) {
    return { bidQty, askQty, imbalance: 0, direction: 'neutral' };
  }

  const imbalance = (bidQty - askQty) / total;
  return { bidQty, askQty, imbalance, direction: classifyDirection(imbalance) };
}

/**
 * Compute depth-weighted imbalance using exponentially decaying weights.
 * Level i (0-indexed from best) is weighted by exp(-decay * i), giving
 * more influence to levels close to the best price.
 *
 * @param bids - sorted best-first bids (highest price first)
 * @param asks - sorted best-first asks (lowest price first)
 * @param depth - number of levels to include (defaults to all provided)
 * @param decay - exponential decay factor (default 0.5)
 */
export function computeDepthWeightedImbalance(
  bids: readonly OrderBookLevel[],
  asks: readonly OrderBookLevel[],
  depth?: number,
  decay = 0.5,
): ImbalanceResult | null {
  const bidLevels = depth !== undefined ? bids.slice(0, depth) : bids;
  const askLevels = depth !== undefined ? asks.slice(0, depth) : asks;

  if (bidLevels.length === 0 && askLevels.length === 0) {
    return null;
  }

  const len = Math.max(bidLevels.length, askLevels.length);
  let bidWeighted = 0;
  let askWeighted = 0;

  for (let i = 0; i < len; i++) {
    const w = Math.exp(-decay * i);
    if (i < bidLevels.length) bidWeighted += bidLevels[i]!.quantity * w;
    if (i < askLevels.length) askWeighted += askLevels[i]!.quantity * w;
  }

  const total = bidWeighted + askWeighted;
  if (total === 0) {
    return null;
  }

  const imbalance = (bidWeighted - askWeighted) / total;
  return { bidQty: bidWeighted, askQty: askWeighted, imbalance, direction: classifyDirection(imbalance) };
}

/**
 * Compute queue imbalance using the number of queued orders per level.
 * Falls back to quantity when the `orders` field is absent.
 *
 * @param bids - sorted best-first bids
 * @param asks - sorted best-first asks
 * @param depth - number of levels to include (defaults to all provided)
 */
export function computeQueueImbalance(
  bids: readonly OrderBookLevel[],
  asks: readonly OrderBookLevel[],
  depth?: number,
): ImbalanceResult | null {
  const bidLevels = depth !== undefined ? bids.slice(0, depth) : bids;
  const askLevels = depth !== undefined ? asks.slice(0, depth) : asks;

  if (bidLevels.length === 0 && askLevels.length === 0) {
    return null;
  }

  const bidOrders = bidLevels.reduce((sum, l) => sum + (l.orders ?? l.quantity), 0);
  const askOrders = askLevels.reduce((sum, l) => sum + (l.orders ?? l.quantity), 0);
  const total = bidOrders + askOrders;

  if (total === 0) {
    return null;
  }

  const imbalance = (bidOrders - askOrders) / total;
  return { bidQty: bidOrders, askQty: askOrders, imbalance, direction: classifyDirection(imbalance) };
}

/** Input for order-flow imbalance calculation. */
export interface OrderFlowInput {
  readonly prevBestBid: OrderBookLevel | null;
  readonly prevBestAsk: OrderBookLevel | null;
  readonly currBestBid: OrderBookLevel | null;
  readonly currBestAsk: OrderBookLevel | null;
}

/**
 * Compute order-flow imbalance (OFI) at the top of book.
 *
 * Based on the Cont-Kukanov-Stoikov (2014) model:
 *   ΔBid = +currBid.qty  when bid price rises  (new aggressive limit bid)
 *          -prevBid.qty  when bid price falls   (best bid was consumed/cancelled)
 *           curr − prev  when price unchanged
 *   ΔAsk = +currAsk.qty  when ask price falls   (new aggressive limit ask)
 *          -prevAsk.qty  when ask price rises    (best ask was consumed/cancelled)
 *           curr − prev  when price unchanged
 *   OFI  = ΔBid − ΔAsk, normalized to [−1, 1] by the mean total book size.
 *
 * Returns null when not enough data is available to compute a meaningful delta.
 */
export function computeOrderFlowImbalance(input: OrderFlowInput): number | null {
  const { prevBestBid, prevBestAsk, currBestBid, currBestAsk } = input;

  if (prevBestBid === null && currBestBid === null) return null;
  if (prevBestAsk === null && currBestAsk === null) return null;

  const deltaBid = computeSideOFI(prevBestBid, currBestBid, 'bid');
  const deltaAsk = computeSideOFI(prevBestAsk, currBestAsk, 'ask');
  const raw = deltaBid - deltaAsk;

  const normFactor =
    (prevBestBid?.quantity ?? 0) +
    (prevBestAsk?.quantity ?? 0) +
    (currBestBid?.quantity ?? 0) +
    (currBestAsk?.quantity ?? 0);

  if (normFactor === 0) return null;

  // Normalize by the average total book size (sum / 2) so the result is bounded to [-1, 1].
  const avgBookSize = normFactor / 2;
  return Math.max(-1, Math.min(1, raw / avgBookSize));
}

/** Breakdown of all imbalance components and the composite score. */
export interface CompositeImbalanceResult {
  /** Composite score in [0, 100]. 50 = neutral, >50 = bid pressure, <50 = ask pressure. */
  readonly score: number;
  /** Normalized top-of-book imbalance [0, 100], or null if book is empty. */
  readonly topOfBook: number | null;
  /** Normalized depth-weighted imbalance [0, 100], or null if book is empty. */
  readonly depthWeighted: number | null;
  /** Normalized queue imbalance [0, 100], or null if book is empty. */
  readonly queue: number | null;
  /** Normalized order-flow imbalance [0, 100], or null if no prior snapshot is available. */
  readonly orderFlow: number | null;
}

/**
 * Fixed weights used when combining sub-scores into the composite.
 * Top-of-book and depth-weighted imbalance together carry 70 % because they
 * are the most reliable signals at any point in time. Queue imbalance and OFI
 * each carry 15 % as supporting signals that improve accuracy when available.
 */
const COMPOSITE_WEIGHTS = {
  topOfBook: 0.35,
  depthWeighted: 0.35,
  queue: 0.15,
  orderFlow: 0.15,
} as const;

/**
 * Compute a composite imbalance score from all available sub-scores.
 *
 * Missing sub-scores (null) are excluded from the weighted average; their
 * weight is redistributed proportionally to the components that are present.
 * When no sub-score is available the composite defaults to 50 (neutral).
 *
 * @param bids - sorted best-first bids (highest price first)
 * @param asks - sorted best-first asks (lowest price first)
 * @param depth - number of levels used for depth-based metrics (default 10)
 * @param orderFlowInput - previous and current top-of-book state for OFI (optional)
 */
export function computeCompositeImbalance(
  bids: readonly OrderBookLevel[],
  asks: readonly OrderBookLevel[],
  depth = 10,
  orderFlowInput?: OrderFlowInput,
): CompositeImbalanceResult {
  const tobRes = computeLevelImbalance(bids, asks, 1);
  const topOfBook = tobRes !== null ? normalizeImbalance(tobRes.imbalance) : null;

  const dwRes = computeDepthWeightedImbalance(bids, asks, depth);
  const depthWeighted = dwRes !== null ? normalizeImbalance(dwRes.imbalance) : null;

  const qRes = computeQueueImbalance(bids, asks, depth);
  const queue = qRes !== null ? normalizeImbalance(qRes.imbalance) : null;

  const ofi = orderFlowInput !== undefined ? computeOrderFlowImbalance(orderFlowInput) : null;
  const orderFlow = ofi !== null ? normalizeImbalance(ofi) : null;

  let weightedSum = 0;
  let totalWeight = 0;

  if (topOfBook !== null) {
    weightedSum += topOfBook * COMPOSITE_WEIGHTS.topOfBook;
    totalWeight += COMPOSITE_WEIGHTS.topOfBook;
  }
  if (depthWeighted !== null) {
    weightedSum += depthWeighted * COMPOSITE_WEIGHTS.depthWeighted;
    totalWeight += COMPOSITE_WEIGHTS.depthWeighted;
  }
  if (queue !== null) {
    weightedSum += queue * COMPOSITE_WEIGHTS.queue;
    totalWeight += COMPOSITE_WEIGHTS.queue;
  }
  if (orderFlow !== null) {
    weightedSum += orderFlow * COMPOSITE_WEIGHTS.orderFlow;
    totalWeight += COMPOSITE_WEIGHTS.orderFlow;
  }

  const score = totalWeight > 0 ? weightedSum / totalWeight : 50;

  return { score, topOfBook, depthWeighted, queue, orderFlow };
}

function classifyDirection(imbalance: number): 'bid' | 'ask' | 'neutral' {
  if (imbalance > 0) {
    return 'bid';
  }
  if (imbalance < 0) {
    return 'ask';
  }
  return 'neutral';
}

function computeSideOFI(
  prev: OrderBookLevel | null,
  curr: OrderBookLevel | null,
  side: 'bid' | 'ask',
): number {
  if (prev === null && curr === null) return 0;
  if (prev === null) return curr!.quantity;
  if (curr === null) return -prev.quantity;

  if (side === 'bid') {
    if (curr.price > prev.price) return curr.quantity;
    if (curr.price < prev.price) return -prev.quantity;
    return curr.quantity - prev.quantity;
  } else {
    if (curr.price < prev.price) return curr.quantity;
    if (curr.price > prev.price) return -prev.quantity;
    return curr.quantity - prev.quantity;
  }
}
