import type { OrderBookLevel } from '../types/market';
import type { OrderBookTop } from './orderBookStore';

export interface MicropriceResult {
  readonly microprice: number;
  readonly bidPrice: number;
  readonly askPrice: number;
  readonly bidQty: number;
  readonly askQty: number;
  readonly imbalance: number;
}

/**
 * Compute microprice from top-of-book bid and ask.
 *
 * Microprice is a quantity-weighted midprice:
 *   microprice = (bidPrice * askQty + askPrice * bidQty) / (bidQty + askQty)
 *
 * When bid quantity is high relative to ask quantity the microprice is pulled
 * toward the ask (prices are likely to rise). When ask quantity is high the
 * microprice is pulled toward the bid (prices are likely to fall).
 *
 * Returns null when either side of the book is empty or quantities sum to zero.
 */
export function computeMicroprice(top: OrderBookTop): MicropriceResult | null {
  if (top.bestBid === null || top.bestAsk === null) {
    return null;
  }

  return computeMicropriceFromLevels(top.bestBid, top.bestAsk);
}

/**
 * Compute microprice from explicit bid and ask levels.
 *
 * @param bid - best bid level
 * @param ask - best ask level
 */
export function computeMicropriceFromLevels(
  bid: OrderBookLevel,
  ask: OrderBookLevel,
): MicropriceResult | null {
  const { price: bidPrice, quantity: bidQty } = bid;
  const { price: askPrice, quantity: askQty } = ask;

  const total = bidQty + askQty;
  if (total === 0) {
    return null;
  }

  const microprice = (bidPrice * askQty + askPrice * bidQty) / total;
  const imbalance = (bidQty - askQty) / total;

  return { microprice, bidPrice, askPrice, bidQty, askQty, imbalance };
}

/** Depth-weighted bid and ask pressure from multiple book levels. */
export interface PressureResult {
  /** Depth-weighted sum of bid quantities. */
  readonly bidPressure: number;
  /** Depth-weighted sum of ask quantities. */
  readonly askPressure: number;
  /** Pressure imbalance: (bidPressure - askPressure) / (bidPressure + askPressure). */
  readonly imbalance: number;
}

/**
 * Compute depth-weighted bid and ask pressure from multiple levels.
 * Level i (0-indexed from best) is weighted by exp(-decay * i), giving
 * more influence to levels close to the best price.
 *
 * @param bids - sorted best-first bids (highest price first)
 * @param asks - sorted best-first asks (lowest price first)
 * @param depth - number of levels to include (defaults to all provided)
 * @param decay - exponential decay factor (default 0.5)
 */
export function computePressure(
  bids: readonly OrderBookLevel[],
  asks: readonly OrderBookLevel[],
  depth?: number,
  decay = 0.5,
): PressureResult | null {
  const bidLevels = depth !== undefined ? bids.slice(0, depth) : bids;
  const askLevels = depth !== undefined ? asks.slice(0, depth) : asks;

  if (bidLevels.length === 0 && askLevels.length === 0) {
    return null;
  }

  const len = Math.max(bidLevels.length, askLevels.length);
  let bidPressure = 0;
  let askPressure = 0;

  for (let i = 0; i < len; i++) {
    const w = Math.exp(-decay * i);
    if (i < bidLevels.length) bidPressure += bidLevels[i]!.quantity * w;
    if (i < askLevels.length) askPressure += askLevels[i]!.quantity * w;
  }

  const total = bidPressure + askPressure;
  if (total === 0) {
    return null;
  }

  const imbalance = (bidPressure - askPressure) / total;
  return { bidPressure, askPressure, imbalance };
}

/**
 * Compute microprice adjusted by multi-level bid and ask pressure.
 *
 * microprice = midprice + (spread / 2) × pressureImbalance
 *
 * where pressureImbalance = (bidPressure − askPressure) / (bidPressure + askPressure)
 * and pressure is a depth-weighted sum of quantities at each level.
 *
 * When bid pressure dominates, the microprice is pulled toward the ask (prices
 * are likely to rise). When ask pressure dominates, it is pulled toward the bid.
 *
 * Returns null when the book is empty on either side or quantities sum to zero.
 *
 * @param bids - sorted best-first bids (highest price first)
 * @param asks - sorted best-first asks (lowest price first)
 * @param depth - number of levels to include (defaults to all provided)
 * @param decay - exponential decay factor for level weighting (default 0.5)
 */
export function computeWeightedMicroprice(
  bids: readonly OrderBookLevel[],
  asks: readonly OrderBookLevel[],
  depth?: number,
  decay = 0.5,
): MicropriceResult | null {
  if (bids.length === 0 || asks.length === 0) {
    return null;
  }

  const bestBid = bids[0]!;
  const bestAsk = asks[0]!;

  const pressure = computePressure(bids, asks, depth, decay);
  if (pressure === null) {
    return null;
  }

  const microprice =
    bestBid.price + (bestAsk.price - bestBid.price) * (1 + pressure.imbalance) / 2;

  return {
    microprice,
    bidPrice: bestBid.price,
    askPrice: bestAsk.price,
    bidQty: pressure.bidPressure,
    askQty: pressure.askPressure,
    imbalance: pressure.imbalance,
  };
}
