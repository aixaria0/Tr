import { describe, expect, it } from 'vitest';
import { createApiKeyHeaders, createSignedQueryString } from '../binanceAuth';

describe('binanceAuth', () => {
  it('adds API key only in X-MBX-APIKEY header', () => {
    const headers = createApiKeyHeaders('key-123');
    expect(headers.get('X-MBX-APIKEY')).toBe('key-123');
    expect(headers.get('apiSecret')).toBeNull();
  });

  it('creates deterministic HMAC SHA-256 signed query payload', () => {
    const query = createSignedQueryString(
      {
        symbol: 'BTCUSDT',
        side: 'BUY',
      },
      {
        timestampMs: 1_700_000_000_000,
        recvWindowMs: 5000,
        apiSecret: 'secret',
      },
    );

    expect(query).toContain('symbol=BTCUSDT');
    expect(query).toContain('recvWindow=5000');
    expect(query).toContain('timestamp=1700000000000');
    expect(query).toContain('signature=');
    expect(query).not.toContain('secret');
  });
});
