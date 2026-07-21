import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { BinanceAdapterError } from '../binanceErrors';
import { BinanceClient } from '../binanceClient';

describe('BinanceClient', () => {
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    vi.restoreAllMocks();
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it('performs public market-data requests', async () => {
    let calledUrl: RequestInfo | URL | undefined;
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      calledUrl = input;
      return new Response(JSON.stringify({ price: '40000.00' }), { status: 200 });
    });
    globalThis.fetch = fetchMock as typeof fetch;

    const client = new BinanceClient({ mode: 'readonly' });
    const data = await client.publicRequest<{ price: string }>('/api/v3/ticker/price', {
      symbol: 'BTCUSDT',
    });

    expect(data.price).toBe('40000.00');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(String(calledUrl)).toContain('/api/v3/ticker/price?symbol=BTCUSDT');
  });

  it('syncs local time offset with Binance server time', async () => {
    const now = vi.fn(() => 1_000_000);
    globalThis.fetch = vi.fn(async () =>
      new Response(JSON.stringify({ serverTime: 1_000_500 }), { status: 200 }),
    ) as typeof fetch;

    const client = new BinanceClient({ mode: 'readonly', now });
    const offset = await client.syncServerTime();

    expect(offset).toBe(500);
    expect(client.getTimeOffsetMs()).toBe(500);
  });

  it('supports idempotent paper-mode order lifecycle primitives', async () => {
    const client = new BinanceClient({ mode: 'paper' });
    const result = await client.submitOrder({
      symbol: 'BTCUSDT',
      side: 'BUY',
      type: 'MARKET',
      quantity: '0.01',
      clientOrderId: 'ARIA-TEST-1',
    });

    const status = await client.getOrderStatus({
      symbol: 'BTCUSDT',
      clientOrderId: 'ARIA-TEST-1',
    });
    const openOrders = await client.getOpenOrders();

    expect(result.mode).toBe('paper');
    expect(status.clientOrderId).toBe('ARIA-TEST-1');
    expect(openOrders.some((order) => order.clientOrderId === 'ARIA-TEST-1')).toBe(true);
  });

  it('blocks order submission in readonly mode', async () => {
    const client = new BinanceClient({ mode: 'readonly' });

    await expect(
      client.submitOrder({
        symbol: 'BTCUSDT',
        side: 'BUY',
        type: 'MARKET',
        quantity: '0.01',
      }),
    ).rejects.toBeInstanceOf(BinanceAdapterError);
  });

  it('retries on rate-limit failures and succeeds', async () => {
    const responses = [
      new Response(JSON.stringify({ code: -1003, msg: 'Too many requests' }), {
        status: 429,
        headers: { 'retry-after': '0' },
      }),
      new Response(JSON.stringify({ serverTime: 2_000 }), { status: 200 }),
    ];

    const fetchMock = vi.fn(async () => responses.shift()!);
    globalThis.fetch = fetchMock as typeof fetch;

    const client = new BinanceClient({ mode: 'readonly', maxRetries: 2, retryBaseDelayMs: 0 });
    const result = await client.publicRequest<{ serverTime: number }>('/api/v3/time');

    expect(result.serverTime).toBe(2_000);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('submits signed live orders with API key header and signature query', async () => {
    let calledUrl: RequestInfo | URL | undefined;
    let calledInit: RequestInit | undefined;
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      calledUrl = input;
      calledInit = init;
      return new Response(
        JSON.stringify({
          symbol: 'BTCUSDT',
          orderId: 42,
          clientOrderId: 'ARIA-CUSTOM',
          transactTime: 1_234_567,
          status: 'NEW',
        }),
        { status: 200 },
      );
    });
    globalThis.fetch = fetchMock as typeof fetch;

    const client = new BinanceClient({
      mode: 'live',
      credentials: {
        apiKey: 'key',
        apiSecret: 'secret',
      },
      now: () => 1_000,
    });

    const ack = await client.submitOrder({
      symbol: 'BTCUSDT',
      side: 'BUY',
      type: 'MARKET',
      quantity: '0.01',
      clientOrderId: 'ARIA-CUSTOM',
    });

    const requestInit = calledInit;
    const url = String(calledUrl);

    expect(requestInit).toBeDefined();
    expect(requestInit!.headers).toBeInstanceOf(Headers);
    expect((requestInit!.headers as Headers).get('X-MBX-APIKEY')).toBe('key');
    expect(url).toContain('signature=');
    expect(url).toContain('newClientOrderId=ARIA-CUSTOM');
    expect(url).not.toContain('secret');
    expect(ack.clientOrderId).toBe('ARIA-CUSTOM');
  });
});
