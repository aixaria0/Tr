import type {
  ExchangeId,
  NormalizedSymbol,
  OrderBookLevel,
  OrderBookLevelDelta,
  OrderBookSide,
  SequenceNumber,
  UnixTimestampMs,
} from '../types/market';

export interface OrderBookEntry {
  readonly price: number;
  quantity: number;
  orders?: number;
}

export interface OrderBookTop {
  readonly bestBid: OrderBookLevel | null;
  readonly bestAsk: OrderBookLevel | null;
  readonly spread: number | null;
  readonly midprice: number | null;
}

export interface OrderBookStoreSnapshot {
  readonly exchangeId: ExchangeId;
  readonly symbol: NormalizedSymbol;
  readonly sequenceNumber: SequenceNumber | undefined;
  readonly sourceTimestamp: UnixTimestampMs | undefined;
  readonly bids: readonly OrderBookLevel[];
  readonly asks: readonly OrderBookLevel[];
}

export interface OrderBookStoreOptions {
  readonly maxDepth?: number;
}

interface SideStore {
  readonly levels: Map<number, OrderBookEntry>;
}

interface BookState {
  bids: SideStore;
  asks: SideStore;
  sequenceNumber: SequenceNumber | undefined;
  sourceTimestamp: UnixTimestampMs | undefined;
  updatedAt: UnixTimestampMs;
}

export class OrderBookStore {
  private readonly books = new Map<string, BookState>();
  private readonly maxDepth: number;

  constructor(options: OrderBookStoreOptions = {}) {
    const raw = options.maxDepth ?? 500;
    if (!Number.isFinite(raw) || raw <= 0) {
      throw new RangeError(`maxDepth must be a finite positive number, got ${raw}`);
    }
    this.maxDepth = Math.trunc(raw);
  }

  applySnapshot(
    exchangeId: ExchangeId,
    symbol: NormalizedSymbol,
    bids: readonly OrderBookLevel[],
    asks: readonly OrderBookLevel[],
    sequenceNumber?: SequenceNumber,
    sourceTimestamp?: UnixTimestampMs,
  ): void {
    const state = this.getOrCreate(exchangeId, symbol);

    state.bids.levels.clear();
    state.asks.levels.clear();

    for (const level of bids) {
      if (level.quantity > 0) {
        state.bids.levels.set(level.price, { price: level.price, quantity: level.quantity, orders: level.orders });
      }
    }
    for (const level of asks) {
      if (level.quantity > 0) {
        state.asks.levels.set(level.price, { price: level.price, quantity: level.quantity, orders: level.orders });
      }
    }

    state.sequenceNumber = sequenceNumber;
    state.sourceTimestamp = sourceTimestamp;
    state.updatedAt = Date.now();

    this.trimDepth(state.bids, 'bid');
    this.trimDepth(state.asks, 'ask');
  }

  applyDelta(
    exchangeId: ExchangeId,
    symbol: NormalizedSymbol,
    changes: readonly OrderBookLevelDelta[],
    sequenceNumber?: SequenceNumber,
    sourceTimestamp?: UnixTimestampMs,
  ): void {
    const state = this.getOrCreate(exchangeId, symbol);

    for (const change of changes) {
      const sideStore = change.side === 'bid' ? state.bids : state.asks;
      if (change.quantity === 0) {
        sideStore.levels.delete(change.price);
      } else {
        sideStore.levels.set(change.price, {
          price: change.price,
          quantity: change.quantity,
          orders: change.orders,
        });
      }
    }

    if (sequenceNumber !== undefined) {
      state.sequenceNumber = sequenceNumber;
    }
    if (sourceTimestamp !== undefined) {
      state.sourceTimestamp = sourceTimestamp;
    }
    state.updatedAt = Date.now();

    this.trimDepth(state.bids, 'bid');
    this.trimDepth(state.asks, 'ask');
  }

  getLevels(
    exchangeId: ExchangeId,
    symbol: NormalizedSymbol,
    side: OrderBookSide,
    depth?: number,
  ): readonly OrderBookLevel[] {
    const state = this.books.get(bookKey(exchangeId, symbol));
    if (state === undefined) {
      return [];
    }

    const sideStore = side === 'bid' ? state.bids : state.asks;
    const entries = Array.from(sideStore.levels.values());

    if (side === 'bid') {
      entries.sort((a, b) => b.price - a.price);
    } else {
      entries.sort((a, b) => a.price - b.price);
    }

    const limit = depth !== undefined && Number.isFinite(depth) ? Math.max(0, Math.trunc(depth)) : entries.length;
    return entries.slice(0, limit).map((e) => ({ price: e.price, quantity: e.quantity, orders: e.orders }));
  }

  getTop(exchangeId: ExchangeId, symbol: NormalizedSymbol): OrderBookTop {
    const bids = this.getLevels(exchangeId, symbol, 'bid', 1);
    const asks = this.getLevels(exchangeId, symbol, 'ask', 1);

    const bestBid = bids[0] ?? null;
    const bestAsk = asks[0] ?? null;

    const spread =
      bestBid !== null && bestAsk !== null ? bestAsk.price - bestBid.price : null;
    const midprice =
      bestBid !== null && bestAsk !== null ? (bestBid.price + bestAsk.price) / 2 : null;

    return { bestBid, bestAsk, spread, midprice };
  }

  getSnapshot(exchangeId: ExchangeId, symbol: NormalizedSymbol): OrderBookStoreSnapshot {
    const state = this.books.get(bookKey(exchangeId, symbol));
    if (state === undefined) {
      return { exchangeId, symbol, sequenceNumber: undefined, sourceTimestamp: undefined, bids: [], asks: [] };
    }

    return {
      exchangeId,
      symbol,
      sequenceNumber: state.sequenceNumber,
      sourceTimestamp: state.sourceTimestamp,
      bids: this.getLevels(exchangeId, symbol, 'bid'),
      asks: this.getLevels(exchangeId, symbol, 'ask'),
    };
  }

  getSequenceNumber(exchangeId: ExchangeId, symbol: NormalizedSymbol): SequenceNumber | undefined {
    return this.books.get(bookKey(exchangeId, symbol))?.sequenceNumber;
  }

  clear(exchangeId: ExchangeId, symbol: NormalizedSymbol): void {
    this.books.delete(bookKey(exchangeId, symbol));
  }

  clearAll(): void {
    this.books.clear();
  }

  private getOrCreate(exchangeId: ExchangeId, symbol: NormalizedSymbol): BookState {
    const key = bookKey(exchangeId, symbol);
    let state = this.books.get(key);
    if (state === undefined) {
      state = {
        bids: { levels: new Map() },
        asks: { levels: new Map() },
        sequenceNumber: undefined,
        sourceTimestamp: undefined,
        updatedAt: Date.now(),
      };
      this.books.set(key, state);
    }
    return state;
  }

  private trimDepth(sideStore: SideStore, side: OrderBookSide): void {
    if (sideStore.levels.size <= this.maxDepth) {
      return;
    }

    const entries = Array.from(sideStore.levels.values());
    if (side === 'bid') {
      entries.sort((a, b) => b.price - a.price);
    } else {
      entries.sort((a, b) => a.price - b.price);
    }

    for (let i = this.maxDepth; i < entries.length; i++) {
      sideStore.levels.delete(entries[i]!.price);
    }
  }
}

function bookKey(exchangeId: ExchangeId, symbol: NormalizedSymbol): string {
  return `${exchangeId}:${symbol}`;
}
