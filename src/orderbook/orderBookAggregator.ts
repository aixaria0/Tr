import type { ExchangeId, OrderBookDelta, OrderBookLevel, OrderBookSnapshot, SymbolCode } from '../types/market';

type Side = 'bid' | 'ask';

interface BookState {
  readonly exchange: ExchangeId;
  readonly symbol: SymbolCode;
  bids: Map<number, OrderBookLevel>;
  asks: Map<number, OrderBookLevel>;
  sequenceNumber: number | undefined;
  sourceTimestamp: number | undefined;
}

export interface AggregatedBook {
  readonly exchange: ExchangeId;
  readonly symbol: SymbolCode;
  readonly sequenceNumber: number | undefined;
  readonly sourceTimestamp: number | undefined;
  readonly bids: readonly OrderBookLevel[];
  readonly asks: readonly OrderBookLevel[];
}

export type DeltaApplyResult = 'applied' | 'no_snapshot';

export class OrderBookAggregator {
  private readonly state = new Map<string, BookState>();

  applySnapshot(snapshot: OrderBookSnapshot): void {
    const { exchangeId, symbol, sequenceNumber, sourceTimestamp, bids, asks } = snapshot;
    const book = this.getOrCreate(exchangeId, symbol);

    book.bids.clear();
    book.asks.clear();

    for (const level of bids) {
      if (level.quantity > 0) {
        book.bids.set(level.price, level);
      }
    }
    for (const level of asks) {
      if (level.quantity > 0) {
        book.asks.set(level.price, level);
      }
    }

    book.sequenceNumber = sequenceNumber;
    book.sourceTimestamp = sourceTimestamp;
  }

  applyDelta(delta: OrderBookDelta): DeltaApplyResult {
    const { exchangeId, symbol, sequenceNumber, sourceTimestamp, changes } = delta;
    const book = this.state.get(bookKey(exchangeId, symbol));
    if (book === undefined) {
      return 'no_snapshot';
    }

    for (const change of changes) {
      const side = change.side === 'bid' ? book.bids : book.asks;
      if (change.quantity === 0) {
        side.delete(change.price);
      } else {
        side.set(change.price, { price: change.price, quantity: change.quantity, orders: change.orders });
      }
    }

    book.sequenceNumber = sequenceNumber;
    book.sourceTimestamp = sourceTimestamp;
    return 'applied';
  }

  getBook(exchangeId: ExchangeId, symbol: SymbolCode): AggregatedBook | null {
    const book = this.state.get(bookKey(exchangeId, symbol));
    if (book === undefined) {
      return null;
    }
    return toAggregatedBook(book);
  }

  getBids(exchangeId: ExchangeId, symbol: SymbolCode, depth?: number): readonly OrderBookLevel[] {
    const book = this.state.get(bookKey(exchangeId, symbol));
    if (book === undefined) {
      return [];
    }
    return sliceLevels(sortedLevels(book.bids, 'bid'), depth);
  }

  getAsks(exchangeId: ExchangeId, symbol: SymbolCode, depth?: number): readonly OrderBookLevel[] {
    const book = this.state.get(bookKey(exchangeId, symbol));
    if (book === undefined) {
      return [];
    }
    return sliceLevels(sortedLevels(book.asks, 'ask'), depth);
  }

  hasBook(exchangeId: ExchangeId, symbol: SymbolCode): boolean {
    return this.state.has(bookKey(exchangeId, symbol));
  }

  allBooks(): readonly AggregatedBook[] {
    return Array.from(this.state.values()).map(toAggregatedBook);
  }

  clear(exchangeId: ExchangeId, symbol: SymbolCode): void {
    this.state.delete(bookKey(exchangeId, symbol));
  }

  clearAll(): void {
    this.state.clear();
  }

  private getOrCreate(exchangeId: ExchangeId, symbol: SymbolCode): BookState {
    const key = bookKey(exchangeId, symbol);
    let book = this.state.get(key);
    if (book === undefined) {
      book = {
        exchange: exchangeId,
        symbol,
        bids: new Map(),
        asks: new Map(),
        sequenceNumber: undefined,
        sourceTimestamp: undefined,
      };
      this.state.set(key, book);
    }
    return book;
  }
}

function bookKey(exchangeId: ExchangeId, symbol: SymbolCode): string {
  return `${exchangeId}:${symbol}`;
}

function sortedLevels(map: Map<number, OrderBookLevel>, side: Side): readonly OrderBookLevel[] {
  const entries = Array.from(map.values());
  if (side === 'bid') {
    entries.sort((a, b) => b.price - a.price);
  } else {
    entries.sort((a, b) => a.price - b.price);
  }
  return entries;
}

function sliceLevels(
  levels: readonly OrderBookLevel[],
  depth: number | undefined,
): readonly OrderBookLevel[] {
  if (depth === undefined || !Number.isFinite(depth) || depth <= 0) {
    return levels;
  }
  return levels.slice(0, Math.trunc(depth));
}

function toAggregatedBook(book: BookState): AggregatedBook {
  return {
    exchange: book.exchange,
    symbol: book.symbol,
    sequenceNumber: book.sequenceNumber,
    sourceTimestamp: book.sourceTimestamp,
    bids: sortedLevels(book.bids, 'bid'),
    asks: sortedLevels(book.asks, 'ask'),
  };
}
