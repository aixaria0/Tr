import { describe, expect, it, vi } from 'vitest';
import { BinanceAdapterError } from '../binanceErrors';
import { BinanceTimeSync } from '../binanceTimeSync';

describe('binanceTimeSync', () => {
  it('applies server time offset correction', async () => {
    const sync = new BinanceTimeSync({ now: () => 1_000 });
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ serverTime: 1_450 }), { status: 200 }));

    const offset = await sync.sync(fetchImpl as typeof fetch, 'https://api.binance.com');

    expect(offset).toBe(450);
    expect(sync.getOffsetMs()).toBe(450);
    expect(sync.getTimestampMs()).toBe(1_450);
  });

  it('maps HTTP errors into typed Binance errors', async () => {
    const sync = new BinanceTimeSync();
    const fetchImpl = vi.fn(async () => new Response('{"code":-1021,"msg":"Timestamp drift"}', { status: 400 }));

    await expect(sync.sync(fetchImpl as typeof fetch, 'https://api.binance.com')).rejects.toBeInstanceOf(BinanceAdapterError);
  });
});
