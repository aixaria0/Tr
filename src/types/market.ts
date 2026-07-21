export type ExchangeId = 'binance' | 'coinbase' | 'kraken';

export type FeedHealthStatus =
  | 'healthy'
  | 'degraded'
  | 'stale'
  | 'disconnected'
  | 'recovering';

export type AdapterConnectionState =
  | 'idle'
  | 'connecting'
  | 'connected'
  | 'reconnecting'
  | 'disconnected'
  | 'failed';

export type MarketDataChannel = 'trades' | 'orderBook';

export type MarketEventType = 'trade' | 'orderBookSnapshot' | 'orderBookDelta';

export type TradeSide = 'buy' | 'sell';

export type OrderBookSide = 'bid' | 'ask';

export type UnixTimestampMs = number;

export type SequenceNumber = number;

export type Checksum = number | string;

export type NormalizedSymbol = `${Uppercase<string>}/${Uppercase<string>}`;

export type SymbolCode = NormalizedSymbol;

export interface SymbolMapping {
  readonly exchangeId: ExchangeId;
  readonly normalized: NormalizedSymbol;
  readonly venueSymbol: string;
  readonly baseAsset: Uppercase<string>;
  readonly quoteAsset: Uppercase<string>;
}

export interface FeedHealth {
  readonly exchangeId: ExchangeId;
  readonly channel: MarketDataChannel;
  readonly symbol?: NormalizedSymbol;
  readonly status: FeedHealthStatus;
  readonly message?: string;
  readonly messageCount?: number;
  readonly errorCount?: number;
  readonly reconnectCount?: number;
  readonly lastMessageAt?: UnixTimestampMs;
  readonly sequenceNumber?: SequenceNumber;
  readonly sourceTimestamp?: UnixTimestampMs;
  readonly observedAt: UnixTimestampMs;
  readonly staleAfterMs?: number;
}

export interface MarketTrade {
  readonly type: 'trade';
  readonly exchangeId: ExchangeId;
  readonly symbol: NormalizedSymbol;
  readonly tradeId?: string;
  readonly side: TradeSide;
  readonly price: number;
  readonly quantity: number;
  readonly notional?: number;
  readonly sequenceNumber?: SequenceNumber;
  readonly sourceTimestamp: UnixTimestampMs;
  readonly receivedAt: UnixTimestampMs;
}

export interface OrderBookLevel {
  readonly price: number;
  readonly quantity: number;
  readonly orders?: number;
}

export interface OrderBookSnapshot {
  readonly type: 'orderBookSnapshot';
  readonly exchangeId: ExchangeId;
  readonly symbol: NormalizedSymbol;
  readonly sequenceNumber: SequenceNumber;
  readonly previousSequenceNumber?: SequenceNumber;
  readonly sourceTimestamp: UnixTimestampMs;
  readonly receivedAt: UnixTimestampMs;
  readonly checksum?: Checksum;
  readonly bids: readonly OrderBookLevel[];
  readonly asks: readonly OrderBookLevel[];
}

export interface OrderBookLevelDelta {
  readonly side: OrderBookSide;
  readonly price: number;
  readonly quantity: number;
  readonly orders?: number;
}

export interface OrderBookDelta {
  readonly type: 'orderBookDelta';
  readonly exchangeId: ExchangeId;
  readonly symbol: NormalizedSymbol;
  readonly sequenceNumber: SequenceNumber;
  readonly previousSequenceNumber?: SequenceNumber;
  readonly sourceTimestamp: UnixTimestampMs;
  readonly receivedAt: UnixTimestampMs;
  readonly checksum?: Checksum;
  readonly isSnapshotBoundary?: boolean;
  readonly changes: readonly OrderBookLevelDelta[];
}

export type NormalizedMarketEvent =
  | MarketTrade
  | OrderBookSnapshot
  | OrderBookDelta;
