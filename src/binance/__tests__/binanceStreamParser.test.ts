import { describe, it, expect } from 'vitest';
import { parseBinanceFrame } from '../binanceStreamParser';
import type { MarketTrade, OrderBookDelta } from '../../types/market';

const NOW = 1_700_000_000_000;

function aggTradeMsg(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    e: 'aggTrade',
    E: NOW,
    s: 'BTCUSDT',
    a: 123456,
    p: '40000.50',
    q: '0.01',
    T: NOW - 5,
    m: false,
    ...overrides,
  });
}

function depthUpdateMsg(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    e: 'depthUpdate',
    E: NOW,
    s: 'BTCUSDT',
    U: 100,
    u: 110,
    b: [['39990.00', '1.5'], ['39980.00', '0.75']],
    a: [['40010.00', '2.0']],
    ...overrides,
  });
}

describe('parseBinanceFrame – aggTrade', () => {
  it('parses a valid aggTrade into a MarketTrade', () => {
    const result = parseBinanceFrame(aggTradeMsg(), NOW);

    expect(result.ok).toBe(true);
    if (!result.ok) return;

    const event = result.event as MarketTrade;
    expect(event.type).toBe('trade');
    expect(event.exchangeId).toBe('binance');
    expect(event.symbol).toBe('BTC/USDT');
    expect(event.side).toBe('buy');   // m = false → taker is buyer
    expect(event.price).toBe(40000.5);
    expect(event.quantity).toBe(0.01);
    expect(event.notional).toBeCloseTo(400.005);
    expect(event.tradeId).toBe('123456');
    expect(event.receivedAt).toBe(NOW);
  });

  it('maps maker=true to side=sell', () => {
    const result = parseBinanceFrame(aggTradeMsg({ m: true }), NOW);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect((result.event as MarketTrade).side).toBe('sell');
  });

  it('normalizes ETHBTC symbol correctly', () => {
    const result = parseBinanceFrame(aggTradeMsg({ s: 'ETHBTC', p: '0.060', q: '5.0' }), NOW);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect((result.event as MarketTrade).symbol).toBe('ETH/BTC');
  });

  it('rejects zero price', () => {
    const result = parseBinanceFrame(aggTradeMsg({ p: '0' }), NOW);
    expect(result.ok).toBe(false);
  });

  it('rejects negative quantity', () => {
    const result = parseBinanceFrame(aggTradeMsg({ q: '-1' }), NOW);
    expect(result.ok).toBe(false);
  });

  it('rejects unrecognized symbol', () => {
    const result = parseBinanceFrame(aggTradeMsg({ s: 'UNKNOWNTOKENXYZ' }), NOW);
    expect(result.ok).toBe(false);
  });
});

describe('parseBinanceFrame – depthUpdate', () => {
  it('parses a valid depthUpdate into an OrderBookDelta', () => {
    const result = parseBinanceFrame(depthUpdateMsg(), NOW);

    expect(result.ok).toBe(true);
    if (!result.ok) return;

    const event = result.event as OrderBookDelta;
    expect(event.type).toBe('orderBookDelta');
    expect(event.exchangeId).toBe('binance');
    expect(event.symbol).toBe('BTC/USDT');
    expect(event.sequenceNumber).toBe(110);
    expect(event.previousSequenceNumber).toBe(99);

    const bids = event.changes.filter((c) => c.side === 'bid');
    const asks = event.changes.filter((c) => c.side === 'ask');
    expect(bids).toHaveLength(2);
    expect(asks).toHaveLength(1);
    expect(bids[0].price).toBe(39990);
    expect(asks[0].price).toBe(40010);
  });

  it('includes zero-quantity changes (deletions)', () => {
    const msg = depthUpdateMsg({ b: [['39990.00', '0']] });
    const result = parseBinanceFrame(msg, NOW);

    expect(result.ok).toBe(true);
    if (!result.ok) return;

    const event = result.event as OrderBookDelta;
    expect(event.changes[0].quantity).toBe(0);
  });

  it('rejects negative bid price', () => {
    const msg = depthUpdateMsg({ b: [['-1', '1.0']] });
    const result = parseBinanceFrame(msg, NOW);
    expect(result.ok).toBe(false);
  });
});

describe('parseBinanceFrame – combined stream wrapper', () => {
  it('unwraps combined stream and parses inner aggTrade', () => {
    const combined = JSON.stringify({
      stream: 'btcusdt@aggTrade',
      data: JSON.parse(aggTradeMsg()),
    });

    const result = parseBinanceFrame(combined, NOW);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.event.type).toBe('trade');
  });

  it('unwraps combined stream and parses inner depthUpdate', () => {
    const combined = JSON.stringify({
      stream: 'btcusdt@depth',
      data: JSON.parse(depthUpdateMsg()),
    });

    const result = parseBinanceFrame(combined, NOW);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.event.type).toBe('orderBookDelta');
  });
});

describe('parseBinanceFrame – malformed input', () => {
  it('returns failure for invalid JSON', () => {
    const result = parseBinanceFrame('{not valid json}', NOW);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe('JSON parse error');
  });

  it('returns failure for unknown event type', () => {
    const result = parseBinanceFrame(JSON.stringify({ e: 'kline', s: 'BTCUSDT' }), NOW);
    expect(result.ok).toBe(false);
  });
});

describe('parseBinanceFrame – depthUpdate pu field', () => {
  it('extracts binancePu when pu is present (futures stream)', () => {
    const msg = depthUpdateMsg({ pu: 99 });
    const result = parseBinanceFrame(msg, NOW);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.binancePu).toBe(99);
  });

  it('binancePu is undefined when pu is absent (spot stream)', () => {
    const result = parseBinanceFrame(depthUpdateMsg(), NOW);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.binancePu).toBeUndefined();
  });

  it('previousSequenceNumber equals U - 1', () => {
    const msg = depthUpdateMsg({ U: 100, u: 110 });
    const result = parseBinanceFrame(msg, NOW);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const event = result.event as import('../../types/market').OrderBookDelta;
    expect(event.previousSequenceNumber).toBe(99);  // U - 1
    expect(event.sequenceNumber).toBe(110);          // u
  });
});

// ---------------------------------------------------------------------------
// Extended parser-correctness tests
// ---------------------------------------------------------------------------

describe('parseBinanceFrame – aggTrade field correctness', () => {
  it('rejects zero quantity', () => {
    const result = parseBinanceFrame(aggTradeMsg({ q: '0' }), NOW);
    expect(result.ok).toBe(false);
  });

  it('maps tradeId from aggregate trade id field (a)', () => {
    const result = parseBinanceFrame(aggTradeMsg({ a: 999 }), NOW);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect((result.event as MarketTrade).tradeId).toBe('999');
  });

  it('sets sourceTimestamp from trade time (T), not event time (E)', () => {
    const tradeTime = NOW - 500;
    const result = parseBinanceFrame(aggTradeMsg({ T: tradeTime, E: NOW }), NOW);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect((result.event as MarketTrade).sourceTimestamp).toBe(tradeTime);
  });
});

describe('parseBinanceFrame – depthUpdate field correctness', () => {
  it('maps U to previousSequenceNumber as U-1 and u to sequenceNumber', () => {
    const result = parseBinanceFrame(depthUpdateMsg({ U: 200, u: 250 }), NOW);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const event = result.event as OrderBookDelta;
    expect(event.sequenceNumber).toBe(250);          // u
    expect(event.previousSequenceNumber).toBe(199);  // U - 1
  });

  it('accepts empty bids array', () => {
    const result = parseBinanceFrame(depthUpdateMsg({ b: [] }), NOW);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const event = result.event as OrderBookDelta;
    const bids = event.changes.filter((c) => c.side === 'bid');
    expect(bids).toHaveLength(0);
  });

  it('accepts empty asks array', () => {
    const result = parseBinanceFrame(depthUpdateMsg({ a: [] }), NOW);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const event = result.event as OrderBookDelta;
    const asks = event.changes.filter((c) => c.side === 'ask');
    expect(asks).toHaveLength(0);
  });

  it('rejects negative ask price', () => {
    const result = parseBinanceFrame(depthUpdateMsg({ a: [['-1', '2.0']] }), NOW);
    expect(result.ok).toBe(false);
  });

  it('rejects negative ask quantity', () => {
    const result = parseBinanceFrame(depthUpdateMsg({ a: [['40010', '-1']] }), NOW);
    expect(result.ok).toBe(false);
  });

  it('rejects negative bid quantity', () => {
    const result = parseBinanceFrame(depthUpdateMsg({ b: [['39990', '-0.5']] }), NOW);
    expect(result.ok).toBe(false);
  });

  it('sets sourceTimestamp from event time (E)', () => {
    const result = parseBinanceFrame(depthUpdateMsg({ E: NOW + 100 }), NOW);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const event = result.event as OrderBookDelta;
    expect(event.sourceTimestamp).toBe(NOW + 100);
  });
});
