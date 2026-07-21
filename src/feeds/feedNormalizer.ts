import type {
  ExchangeId,
  MarketTrade,
  NormalizedMarketEvent,
  NormalizedSymbol,
  OrderBookDelta,
  OrderBookLevel,
  OrderBookLevelDelta,
  OrderBookSnapshot,
  TradeSide,
  UnixTimestampMs,
} from '../types/market';

export type SymbolResolver = (exchangeId: ExchangeId, venueSymbol: string) => NormalizedSymbol | null;

export interface FeedNormalizerInput {
  readonly exchangeId: ExchangeId;
  readonly message: unknown;
  readonly receivedAt?: UnixTimestampMs;
  readonly resolveSymbol?: SymbolResolver;
}

export type FeedNormalizerResult =
  | { readonly ok: true; readonly event: NormalizedMarketEvent }
  | { readonly ok: false; readonly error: Error };

const MAX_SOURCE_AGE_MS = 120_000;
const MAX_FUTURE_SKEW_MS = 5_000;

export function feedNormalizer(input: FeedNormalizerInput): FeedNormalizerResult {
  const { exchangeId, message, receivedAt = Date.now(), resolveSymbol } = input;

  if (!isRecord(message)) {
    return failure('Feed message must be an object.');
  }

  const normalizedType = parseEventType(
    readString(message, 'type') ??
      readString(message, 'eventType') ??
      readString(message, 'e') ??
      readString(message, 'channel'),
  );
  if (normalizedType === null) {
    return failure('Unsupported feed event type.');
  }

  switch (normalizedType) {
    case 'trade':
      return normalizeTrade(message, exchangeId, receivedAt, resolveSymbol);
    case 'orderBookSnapshot':
      return normalizeSnapshot(message, exchangeId, receivedAt, resolveSymbol);
    case 'orderBookDelta':
      return normalizeDelta(message, exchangeId, receivedAt, resolveSymbol);
    default:
      return failure(`Unsupported event type: ${String(normalizedType)}`);
  }
}

function normalizeTrade(
  message: Record<string, unknown>,
  exchangeId: ExchangeId,
  receivedAt: UnixTimestampMs,
  resolveSymbol?: SymbolResolver,
): FeedNormalizerResult {
  const symbol = resolveNormalizedSymbol(message, exchangeId, resolveSymbol);
  if (symbol === null) {
    return failure('Trade message has no valid symbol.');
  }

  const side = parseTradeSideFromMessage(message);
  if (side === null) {
    return failure('Trade message has invalid side.');
  }

  const price = parseNumber(readUnknown(message, 'price', 'p'));
  const quantity = parseNumber(readUnknown(message, 'quantity', 'qty', 'q', 'size', 'amount'));
  const sourceTimestamp = parseTimestamp(readUnknown(message, 'sourceTimestamp', 'ts', 'timestamp', 'time', 'T', 'E'));
  if (price === null || quantity === null || sourceTimestamp === null) {
    return failure('Trade message is missing numeric fields.');
  }
  if (price <= 0 || quantity <= 0) {
    return failure('Trade message must have positive price and quantity.');
  }
  if (!isTimestampWithinTolerance(sourceTimestamp, receivedAt)) {
    return failure('Trade message has stale or invalid source timestamp.');
  }

  const sequenceNumber = parseInteger(readUnknown(message, 'sequenceNumber', 'sequence', 'seq'));
  const tradeId = readIdentifier(message, 'tradeId', 'id', 'tid', 't');

  const event: MarketTrade = {
    type: 'trade',
    exchangeId,
    symbol,
    tradeId: tradeId ?? undefined,
    side,
    price,
    quantity,
    sequenceNumber: sequenceNumber ?? undefined,
    sourceTimestamp,
    receivedAt,
  };

  return { ok: true, event };
}

function normalizeSnapshot(
  message: Record<string, unknown>,
  exchangeId: ExchangeId,
  receivedAt: UnixTimestampMs,
  resolveSymbol?: SymbolResolver,
): FeedNormalizerResult {
  const symbol = resolveNormalizedSymbol(message, exchangeId, resolveSymbol);
  if (symbol === null) {
    return failure('Snapshot message has no valid symbol.');
  }

  const sequenceNumber = parseInteger(readUnknown(message, 'sequenceNumber', 'sequence', 'seq', 'u', 'lastUpdateId'));
  const sourceTimestamp = parseTimestamp(readUnknown(message, 'sourceTimestamp', 'ts', 'timestamp', 'time', 'T', 'E'));
  if (sequenceNumber === null || sourceTimestamp === null) {
    return failure('Snapshot message is missing required sequence or timestamp.');
  }
  if (!isTimestampWithinTolerance(sourceTimestamp, receivedAt)) {
    return failure('Snapshot message has stale or invalid source timestamp.');
  }

  const bids = parseOrderBookLevels(readUnknown(message, 'bids'));
  const asks = parseOrderBookLevels(readUnknown(message, 'asks'));
  if (bids === null || asks === null) {
    return failure('Snapshot message has invalid bids/asks.');
  }
  if (bids.length === 0 || asks.length === 0) {
    return failure('Snapshot message has an empty order book.');
  }
  if (isCrossedBook(bids, asks)) {
    return failure('Snapshot message has a crossed order book.');
  }

  const previousSequenceNumber = parseInteger(readUnknown(message, 'previousSequenceNumber', 'prevSequence', 'pu'));
  const checksum = readUnknown(message, 'checksum', 'cs');

  const event: OrderBookSnapshot = {
    type: 'orderBookSnapshot',
    exchangeId,
    symbol,
    sequenceNumber,
    previousSequenceNumber: previousSequenceNumber ?? undefined,
    sourceTimestamp,
    receivedAt,
    checksum: isNumber(checksum) || typeof checksum === 'string' ? checksum : undefined,
    bids,
    asks,
  };

  return { ok: true, event };
}

function normalizeDelta(
  message: Record<string, unknown>,
  exchangeId: ExchangeId,
  receivedAt: UnixTimestampMs,
  resolveSymbol?: SymbolResolver,
): FeedNormalizerResult {
  const symbol = resolveNormalizedSymbol(message, exchangeId, resolveSymbol);
  if (symbol === null) {
    return failure('Delta message has no valid symbol.');
  }

  const sequenceNumber = parseInteger(readUnknown(message, 'sequenceNumber', 'sequence', 'seq', 'u', 'lastUpdateId'));
  const sourceTimestamp = parseTimestamp(readUnknown(message, 'sourceTimestamp', 'ts', 'timestamp', 'time', 'T', 'E'));
  if (sequenceNumber === null || sourceTimestamp === null) {
    return failure('Delta message is missing required sequence or timestamp.');
  }
  if (!isTimestampWithinTolerance(sourceTimestamp, receivedAt)) {
    return failure('Delta message has stale or invalid source timestamp.');
  }

  const changes = parseLevelDeltas(readUnknown(message, 'changes')) ?? parseLevelDeltasFromSides(message);
  if (changes === null || changes.length === 0) {
    return failure('Delta message has no valid order book changes.');
  }

  const previousSequenceNumber = parseInteger(readUnknown(message, 'previousSequenceNumber', 'prevSequence', 'pu', 'U'));
  const checksum = readUnknown(message, 'checksum', 'cs');
  const isSnapshotBoundary = parseBoolean(
    readUnknown(message, 'isSnapshotBoundary', 'snapshotBoundary', 'is_snapshot_boundary'),
  );

  const event: OrderBookDelta = {
    type: 'orderBookDelta',
    exchangeId,
    symbol,
    sequenceNumber,
    previousSequenceNumber: previousSequenceNumber ?? undefined,
    sourceTimestamp,
    receivedAt,
    checksum: isNumber(checksum) || typeof checksum === 'string' ? checksum : undefined,
    isSnapshotBoundary: isSnapshotBoundary ?? undefined,
    changes,
  };

  return { ok: true, event };
}

function isTimestampWithinTolerance(
  sourceTimestamp: number,
  receivedAt: UnixTimestampMs,
  maxAgeMs = MAX_SOURCE_AGE_MS,
  maxFutureSkewMs = MAX_FUTURE_SKEW_MS,
): boolean {
  if (sourceTimestamp > receivedAt + maxFutureSkewMs) {
    return false;
  }
  return receivedAt - sourceTimestamp <= maxAgeMs;
}

function isCrossedBook(
  bids: readonly OrderBookLevel[],
  asks: readonly OrderBookLevel[],
): boolean {
  const bestBid = findBestBidPrice(bids);
  const bestAsk = findBestAskPrice(asks);

  return bestBid !== null && bestAsk !== null && bestBid >= bestAsk;
}

function findBestBidPrice(levels: readonly OrderBookLevel[]): number | null {
  if (levels.length === 0) {
    return null;
  }

  let best = levels[0]!.price;
  for (let i = 1; i < levels.length; i++) {
    if (levels[i]!.price > best) {
      best = levels[i]!.price;
    }
  }
  return best;
}

function findBestAskPrice(levels: readonly OrderBookLevel[]): number | null {
  if (levels.length === 0) {
    return null;
  }

  let best = levels[0]!.price;
  for (let i = 1; i < levels.length; i++) {
    if (levels[i]!.price < best) {
      best = levels[i]!.price;
    }
  }
  return best;
}

function resolveNormalizedSymbol(
  message: Record<string, unknown>,
  exchangeId: ExchangeId,
  resolveSymbol?: SymbolResolver,
): NormalizedSymbol | null {
  const existing = readString(message, 'symbol');
  if (isNormalizedSymbol(existing)) {
    return existing;
  }

  const venueSymbol =
    readString(message, 'venueSymbol') ??
    readString(message, 's') ??
    readString(message, 'product_id') ??
    readString(message, 'pair') ??
    readString(message, 'instrument') ??
    readString(message, 'instId');
  if (venueSymbol === null || resolveSymbol === undefined) {
    return null;
  }

  return resolveSymbol(exchangeId, venueSymbol);
}

function parseEventType(value: string | null): NormalizedMarketEvent['type'] | null {
  if (value === null) {
    return null;
  }

  const normalized = value.toLowerCase();
  if (normalized === 'trade') {
    return 'trade';
  }
  if (normalized === 'match' || normalized === 'last_match') {
    return 'trade';
  }
  if (
    normalized === 'orderbooksnapshot' ||
    normalized === 'snapshot' ||
    normalized === 'book_snapshot' ||
    normalized === 'depthsnapshot' ||
    normalized === 'partial_book_depth'
  ) {
    return 'orderBookSnapshot';
  }
  if (
    normalized === 'orderbookdelta' ||
    normalized === 'delta' ||
    normalized === 'book_delta' ||
    normalized === 'depthupdate' ||
    normalized === 'l2update' ||
    normalized === 'book'
  ) {
    return 'orderBookDelta';
  }

  return null;
}

function parseTradeSide(value: string | null): TradeSide | null {
  if (value === null) {
    return null;
  }

  const normalized = value.toLowerCase();
  if (normalized === 'buy') {
    return 'buy';
  }
  if (normalized === 'b') {
    return 'buy';
  }
  if (normalized === 'sell') {
    return 'sell';
  }
  if (normalized === 's') {
    return 'sell';
  }

  return null;
}

function parseTradeSideFromMessage(message: Record<string, unknown>): TradeSide | null {
  const direct = parseTradeSide(
    readString(message, 'side') ?? readString(message, 'takerSide') ?? readString(message, 'aggressorSide'),
  );
  if (direct !== null) {
    return direct;
  }

  const isBuyerMaker = parseBoolean(readUnknown(message, 'm', 'isBuyerMaker'));
  if (isBuyerMaker !== null) {
    return isBuyerMaker ? 'sell' : 'buy';
  }

  return null;
}

function parseOrderBookLevels(value: unknown): readonly OrderBookLevel[] | null {
  if (!Array.isArray(value)) {
    return null;
  }

  const levels: OrderBookLevel[] = [];
  for (const item of value) {
    const parsed = parseOrderBookLevel(item);
    if (parsed === null) {
      return null;
    }
    levels.push(parsed);
  }

  return levels;
}

function parseOrderBookLevel(value: unknown): OrderBookLevel | null {
  if (Array.isArray(value)) {
    const price = parseNumber(value[0]);
    const quantity = parseNumber(value[1]);
    if (price === null || quantity === null || price <= 0 || quantity < 0) {
      return null;
    }
    return { price, quantity };
  }

  if (!isRecord(value)) {
    return null;
  }

  const price = parseNumber(readUnknown(value, 'price', 'p'));
  const quantity = parseNumber(readUnknown(value, 'quantity', 'qty', 'q', 'size'));
  const orders = parseInteger(readUnknown(value, 'orders'));
  if (price === null || quantity === null || price <= 0 || quantity < 0) {
    return null;
  }

  return { price, quantity, orders: orders ?? undefined };
}

function parseLevelDeltas(value: unknown): readonly OrderBookLevelDelta[] | null {
  if (!Array.isArray(value)) {
    return null;
  }

  const deltas: OrderBookLevelDelta[] = [];
  for (const item of value) {
    const parsed = parseLevelDelta(item);
    if (parsed === null) {
      return null;
    }
    deltas.push(parsed);
  }

  return deltas;
}

function parseLevelDelta(value: unknown): OrderBookLevelDelta | null {
  if (Array.isArray(value)) {
    const side = parseOrderBookSide(value[0]);
    const price = parseNumber(value[1]);
    const quantity = parseNumber(value[2]);
    if (side === null || price === null || quantity === null || price <= 0 || quantity < 0) {
      return null;
    }
    return { side, price, quantity };
  }

  if (!isRecord(value)) {
    return null;
  }

  const side = parseOrderBookSide(readString(value, 'side'));
  if (side === null) {
    return null;
  }

  const price = parseNumber(readUnknown(value, 'price', 'p'));
  const quantity = parseNumber(readUnknown(value, 'quantity', 'qty', 'q', 'size'));
  const orders = parseInteger(readUnknown(value, 'orders'));
  if (price === null || quantity === null || price <= 0 || quantity < 0) {
    return null;
  }

  return { side, price, quantity, orders: orders ?? undefined };
}

function parseLevelDeltasFromSides(message: Record<string, unknown>): readonly OrderBookLevelDelta[] | null {
  const bids = parseSideDeltas(readUnknown(message, 'bids'), 'bid');
  const asks = parseSideDeltas(readUnknown(message, 'asks'), 'ask');
  if (bids === null || asks === null) {
    return null;
  }

  return [...bids, ...asks];
}

function parseSideDeltas(value: unknown, side: 'bid' | 'ask'): readonly OrderBookLevelDelta[] | null {
  if (value === undefined) {
    return [];
  }
  if (!Array.isArray(value)) {
    return null;
  }

  const deltas: OrderBookLevelDelta[] = [];
  for (const item of value) {
    if (Array.isArray(item)) {
      const price = parseNumber(item[0]);
      const quantity = parseNumber(item[1]);
      if (price === null || quantity === null || price <= 0 || quantity < 0) {
        return null;
      }
      deltas.push({ side, price, quantity });
      continue;
    }

    if (!isRecord(item)) {
      return null;
    }

    const price = parseNumber(readUnknown(item, 'price', 'p'));
    const quantity = parseNumber(readUnknown(item, 'quantity', 'qty', 'q', 'size'));
    const orders = parseInteger(readUnknown(item, 'orders'));
    if (price === null || quantity === null || price <= 0 || quantity < 0) {
      return null;
    }
    deltas.push({ side, price, quantity, orders: orders ?? undefined });
  }

  return deltas;
}

function parseBoolean(value: unknown): boolean | null {
  if (typeof value === 'boolean') {
    return value;
  }
  if (typeof value === 'string') {
    if (value.toLowerCase() === 'true') {
      return true;
    }
    if (value.toLowerCase() === 'false') {
      return false;
    }
  }
  return null;
}

function parseOrderBookSide(value: unknown): 'bid' | 'ask' | null {
  if (typeof value !== 'string') {
    return null;
  }

  const normalized = value.toLowerCase();
  if (normalized === 'bid' || normalized === 'b' || normalized === 'buy') {
    return 'bid';
  }
  if (normalized === 'ask' || normalized === 'a' || normalized === 'sell') {
    return 'ask';
  }
  return null;
}

function parseNumber(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value;
  }
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) {
      return parsed;
    }
  }
  return null;
}

function parseTimestamp(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value;
  }
  if (typeof value === 'string') {
    if (value.trim() === '') {
      return null;
    }
    const parsedNumber = Number(value);
    if (Number.isFinite(parsedNumber)) {
      return parsedNumber;
    }
    const parsedDate = Date.parse(value);
    if (Number.isFinite(parsedDate)) {
      return parsedDate;
    }
  }
  return null;
}

function parseInteger(value: unknown): number | null {
  const parsed = parseNumber(value);
  if (parsed === null || !Number.isInteger(parsed)) {
    return null;
  }
  return parsed;
}

function readUnknown(record: Record<string, unknown>, ...keys: readonly string[]): unknown {
  for (const key of keys) {
    if (key in record) {
      return record[key];
    }
  }
  return undefined;
}

function readString(record: Record<string, unknown>, key: string): string | null {
  const value = record[key];
  return typeof value === 'string' ? value : null;
}

function readIdentifier(record: Record<string, unknown>, ...keys: readonly string[]): string | null {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === 'string') {
      return value;
    }
    if (typeof value === 'number' && Number.isFinite(value)) {
      return String(value);
    }
  }
  return null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function isNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function isNormalizedSymbol(value: string | null): value is NormalizedSymbol {
  if (value === null) {
    return false;
  }
  return /^[A-Z0-9]+\/[A-Z0-9]+$/.test(value);
}

function failure(message: string): FeedNormalizerResult {
  return { ok: false, error: new Error(message) };
}
