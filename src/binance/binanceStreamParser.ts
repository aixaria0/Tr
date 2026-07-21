import type {
  NormalizedMarketEvent,
  NormalizedSymbol,
  OrderBookDelta,
  OrderBookLevelDelta,
  MarketTrade,
  UnixTimestampMs,
} from '../types/market';

// ---------------------------------------------------------------------------
// Raw Binance WebSocket frame shapes
// ---------------------------------------------------------------------------

export interface RawBinanceAggTrade {
  readonly e: 'aggTrade';
  readonly E: number;   // event time
  readonly s: string;   // symbol
  readonly a: number;   // aggregate trade id
  readonly p: string;   // price
  readonly q: string;   // quantity
  readonly T: number;   // trade time
  readonly m: boolean;  // was the buyer the maker?
}

export interface RawBinanceDepthUpdate {
  readonly e: 'depthUpdate';
  readonly E: number;   // event time
  readonly s: string;   // symbol
  readonly U: number;   // first update id in event
  readonly u: number;   // final update id in event
  readonly pu?: number; // final update id in last stream (futures streams only)
  readonly b: readonly [string, string][];  // bids: [price, qty]
  readonly a: readonly [string, string][];  // asks: [price, qty]
}

export interface RawBinanceCombinedStream {
  readonly stream: string;
  readonly data: RawBinanceAggTrade | RawBinanceDepthUpdate;
}

export type RawBinanceFrame =
  | RawBinanceAggTrade
  | RawBinanceDepthUpdate
  | RawBinanceCombinedStream;

// ---------------------------------------------------------------------------
// Parser result
// ---------------------------------------------------------------------------

export type ParseResult =
  | { readonly ok: true; readonly event: NormalizedMarketEvent; readonly binancePu?: number }
  | { readonly ok: false; readonly reason: string };

// ---------------------------------------------------------------------------
// Symbol normalisation helper
// ---------------------------------------------------------------------------

// Common quote assets ordered by length descending to avoid ambiguous splits
// (e.g. ETHBTC must match 'BTC' before 'BNB').  Exported so the WebSocket
// manager can reuse the same list without duplication.
export const BINANCE_KNOWN_QUOTES = ['USDT', 'BUSD', 'USDC', 'TUSD', 'BTC', 'ETH', 'BNB'] as const;

const SYMBOL_CACHE = new Map<string, NormalizedSymbol | null>();

function toNormalizedSymbol(venueSymbol: string): NormalizedSymbol | null {
  const cached = SYMBOL_CACHE.get(venueSymbol);
  if (cached !== undefined) {
    return cached;
  }

  // Binance symbols are BTCUSDT, ETHBTC, etc. — we infer the split point by
  // trying common quote assets ordered by length descending to avoid ambiguity.
  const KNOWN_QUOTES = BINANCE_KNOWN_QUOTES;
  const upper = venueSymbol.toUpperCase();

  for (const quote of KNOWN_QUOTES) {
    if (upper.endsWith(quote)) {
      const base = upper.slice(0, upper.length - quote.length);
      if (base.length > 0) {
        const normalized = `${base}/${quote}` as NormalizedSymbol;
        SYMBOL_CACHE.set(venueSymbol, normalized);
        return normalized;
      }
    }
  }

  SYMBOL_CACHE.set(venueSymbol, null);
  return null;
}

// ---------------------------------------------------------------------------
// Individual frame parsers
// ---------------------------------------------------------------------------

function parseAggTrade(raw: RawBinanceAggTrade, receivedAt: UnixTimestampMs): ParseResult {
  const symbol = toNormalizedSymbol(raw.s);
  if (symbol === null) {
    return { ok: false, reason: `Cannot normalize symbol: ${raw.s}` };
  }

  const price = Number(raw.p);
  const quantity = Number(raw.q);

  if (!Number.isFinite(price) || price <= 0) {
    return { ok: false, reason: `Invalid price in aggTrade: ${raw.p}` };
  }
  if (!Number.isFinite(quantity) || quantity <= 0) {
    return { ok: false, reason: `Invalid quantity in aggTrade: ${raw.q}` };
  }

  const event: MarketTrade = {
    type: 'trade',
    exchangeId: 'binance',
    symbol,
    tradeId: String(raw.a),
    side: raw.m ? 'sell' : 'buy',
    price,
    quantity,
    notional: price * quantity,
    sourceTimestamp: raw.T as UnixTimestampMs,
    receivedAt,
  };

  return { ok: true, event };
}

function parseDepthUpdate(raw: RawBinanceDepthUpdate, receivedAt: UnixTimestampMs): ParseResult {
  const symbol = toNormalizedSymbol(raw.s);
  if (symbol === null) {
    return { ok: false, reason: `Cannot normalize symbol: ${raw.s}` };
  }

  const changes: OrderBookLevelDelta[] = [];

  for (const [priceStr, qtyStr] of raw.b) {
    const price = Number(priceStr);
    const quantity = Number(qtyStr);
    if (!Number.isFinite(price) || price < 0) {
      return { ok: false, reason: `Invalid bid price in depthUpdate: ${priceStr}` };
    }
    if (!Number.isFinite(quantity) || quantity < 0) {
      return { ok: false, reason: `Invalid bid quantity in depthUpdate: ${qtyStr}` };
    }
    changes.push({ side: 'bid', price, quantity });
  }

  for (const [priceStr, qtyStr] of raw.a) {
    const price = Number(priceStr);
    const quantity = Number(qtyStr);
    if (!Number.isFinite(price) || price < 0) {
      return { ok: false, reason: `Invalid ask price in depthUpdate: ${priceStr}` };
    }
    if (!Number.isFinite(quantity) || quantity < 0) {
      return { ok: false, reason: `Invalid ask quantity in depthUpdate: ${qtyStr}` };
    }
    changes.push({ side: 'ask', price, quantity });
  }

  const event: OrderBookDelta = {
    type: 'orderBookDelta',
    exchangeId: 'binance',
    symbol,
    sequenceNumber: raw.u,
    previousSequenceNumber: raw.U - 1,
    sourceTimestamp: raw.E as UnixTimestampMs,
    receivedAt,
    changes,
  };

  return { ok: true, event, binancePu: raw.pu };
}

// ---------------------------------------------------------------------------
// Public parser
// ---------------------------------------------------------------------------

function isAggTrade(frame: unknown): frame is RawBinanceAggTrade {
  return (
    typeof frame === 'object' &&
    frame !== null &&
    (frame as Record<string, unknown>).e === 'aggTrade'
  );
}

function isDepthUpdate(frame: unknown): frame is RawBinanceDepthUpdate {
  return (
    typeof frame === 'object' &&
    frame !== null &&
    (frame as Record<string, unknown>).e === 'depthUpdate'
  );
}

function isCombinedStream(frame: unknown): frame is RawBinanceCombinedStream {
  return (
    typeof frame === 'object' &&
    frame !== null &&
    'stream' in (frame as Record<string, unknown>) &&
    'data' in (frame as Record<string, unknown>)
  );
}

/**
 * Parse a raw Binance WebSocket message string into a NormalizedMarketEvent.
 *
 * Supports:
 *  - Single-stream frames: aggTrade, depthUpdate
 *  - Combined-stream wrapper: `{ stream, data }`
 */
export function parseBinanceFrame(raw: string, receivedAt: UnixTimestampMs = Date.now()): ParseResult {
  let parsed: unknown;

  try {
    parsed = JSON.parse(raw);
  } catch {
    return { ok: false, reason: 'JSON parse error' };
  }

  const frame = isCombinedStream(parsed) ? parsed.data : parsed;

  if (isAggTrade(frame)) {
    return parseAggTrade(frame, receivedAt);
  }

  if (isDepthUpdate(frame)) {
    return parseDepthUpdate(frame, receivedAt);
  }

  const eventType =
    typeof frame === 'object' && frame !== null
      ? String((frame as Record<string, unknown>).e ?? 'unknown')
      : 'unknown';

  return { ok: false, reason: `Unsupported event type: ${eventType}` };
}
