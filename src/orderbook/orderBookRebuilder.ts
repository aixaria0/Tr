import type { ExchangeId, NormalizedSymbol, OrderBookDelta, OrderBookSnapshot } from '../types/market';
import { OrderBookStore, type OrderBookStoreOptions, type OrderBookTop } from './orderBookStore';
import { SequenceValidator } from './sequenceValidator';

export type RebuilderRejectReason =
  | 'snapshot_sequence_regression'
  | 'snapshot_invalid_book'
  | 'delta_no_snapshot'
  | 'delta_sequence_gap'
  | 'delta_sequence_regression'
  | 'delta_prev_mismatch'
  | 'delta_crossed_book';

export interface RebuilderResult {
  readonly accepted: boolean;
  readonly reason?: RebuilderRejectReason;
  readonly message?: string;
  readonly top?: OrderBookTop;
}

export interface OrderBookRebuilderOptions {
  readonly storeOptions?: OrderBookStoreOptions;
}

export class OrderBookRebuilder {
  private readonly store: OrderBookStore;
  private readonly validator: SequenceValidator;

  constructor(options: OrderBookRebuilderOptions = {}) {
    this.store = new OrderBookStore(options.storeOptions);
    this.validator = new SequenceValidator();
  }

  applySnapshot(snapshot: OrderBookSnapshot): RebuilderResult {
    const { exchangeId, symbol, sequenceNumber, bids, asks, sourceTimestamp } = snapshot;
    const structureValidation = validateSnapshotStructure(snapshot);
    if (structureValidation !== null) {
      return {
        accepted: false,
        reason: 'snapshot_invalid_book',
        message: structureValidation,
      };
    }

    const validation = this.validator.validateSnapshot(exchangeId, symbol, sequenceNumber);
    if (!validation.accepted) {
      return {
        accepted: false,
        reason: 'snapshot_sequence_regression',
        message: validation.message,
      };
    }

    this.store.applySnapshot(exchangeId, symbol, bids, asks, sequenceNumber, sourceTimestamp);

    return {
      accepted: true,
      top: this.store.getTop(exchangeId, symbol),
    };
  }

  applyDelta(delta: OrderBookDelta): RebuilderResult {
    const { exchangeId, symbol, sequenceNumber, previousSequenceNumber, changes, sourceTimestamp } = delta;

    const validation = this.validator.validateDelta(
      exchangeId,
      symbol,
      sequenceNumber,
      previousSequenceNumber,
    );

    if (!validation.accepted) {
      const reason = mapDeltaReason(validation.reason);
      return { accepted: false, reason, message: validation.message };
    }

    const previous = this.store.getSnapshot(exchangeId, symbol);
    if (wouldCreateCrossedBook(previous, changes)) {
      return {
        accepted: false,
        reason: 'delta_crossed_book',
        message: 'Delta would create a crossed order book.',
      };
    }

    this.store.applyDelta(exchangeId, symbol, changes, sequenceNumber, sourceTimestamp);

    return {
      accepted: true,
      top: this.store.getTop(exchangeId, symbol),
    };
  }

  getTop(exchangeId: ExchangeId, symbol: NormalizedSymbol): OrderBookTop {
    return this.store.getTop(exchangeId, symbol);
  }

  getStore(): OrderBookStore {
    return this.store;
  }

  getValidator(): SequenceValidator {
    return this.validator;
  }

  reset(exchangeId: ExchangeId, symbol: NormalizedSymbol): void {
    this.store.clear(exchangeId, symbol);
    this.validator.reset(exchangeId, symbol);
  }

  resetAll(): void {
    this.store.clearAll();
    this.validator.resetAll();
  }
}

function mapDeltaReason(
  reason: string | undefined,
): RebuilderRejectReason {
  switch (reason) {
    case 'no_snapshot':
      return 'delta_no_snapshot';
    case 'delta_gap':
      return 'delta_sequence_gap';
    case 'delta_regression':
      return 'delta_sequence_regression';
    case 'delta_prev_mismatch':
      return 'delta_prev_mismatch';
    default:
      return 'delta_no_snapshot';
  }
}

function validateSnapshotStructure(snapshot: OrderBookSnapshot): string | null {
  if (snapshot.bids.length === 0 || snapshot.asks.length === 0) {
    return 'Snapshot must contain at least one bid and one ask.';
  }

  const bestBid = snapshot.bids.reduce<number | null>((best, level) => (
    best === null || level.price > best ? level.price : best
  ), null);
  const bestAsk = snapshot.asks.reduce<number | null>((best, level) => (
    best === null || level.price < best ? level.price : best
  ), null);

  if (isCrossed(bestBid, bestAsk)) {
    return 'Snapshot contains a crossed order book.';
  }

  return null;
}

function isCrossed(bestBid: number | null, bestAsk: number | null): boolean {
  return bestBid !== null && bestAsk !== null && bestBid >= bestAsk;
}

function wouldCreateCrossedBook(snapshot: {
  readonly bids: readonly { readonly price: number; readonly quantity: number }[];
  readonly asks: readonly { readonly price: number; readonly quantity: number }[];
}, changes: OrderBookDelta['changes']): boolean {
  const bids = new Map<number, number>(snapshot.bids.map((level) => [level.price, level.quantity]));
  const asks = new Map<number, number>(snapshot.asks.map((level) => [level.price, level.quantity]));

  for (const change of changes) {
    const side = change.side === 'bid' ? bids : asks;
    if (change.quantity === 0) {
      side.delete(change.price);
    } else {
      side.set(change.price, change.quantity);
    }
  }

  const bestBid = maxKey(bids);
  const bestAsk = minKey(asks);
  return isCrossed(bestBid, bestAsk);
}

function maxKey(levels: Map<number, number>): number | null {
  let max: number | null = null;
  for (const price of levels.keys()) {
    if (max === null || price > max) {
      max = price;
    }
  }
  return max;
}

function minKey(levels: Map<number, number>): number | null {
  let min: number | null = null;
  for (const price of levels.keys()) {
    if (min === null || price < min) {
      min = price;
    }
  }
  return min;
}
