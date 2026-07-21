import { describe, it, expect } from 'vitest';
import {
  BinanceAdapterError,
  classifyBinanceError,
  classifyBinanceHttpError,
  createNetworkFailureError,
  isBinanceAdapterError,
  parseBinanceErrorBody,
} from '../binanceErrors';

describe('binanceErrors', () => {
  it('parses Binance JSON error body', () => {
    const parsed = parseBinanceErrorBody('{"code":-1022,"msg":"Signature for this request is not valid."}');
    expect(parsed.binanceCode).toBe(-1022);
    expect(parsed.message).toContain('Signature');
  });

  it('classifies timestamp drift and invalid signature from Binance code', () => {
    const drift = classifyBinanceError({ binanceCode: -1021, message: 'Timestamp for this request was 1000ms ahead.' });
    const signature = classifyBinanceError({ binanceCode: -1022, message: 'Signature for this request is not valid.' });

    expect(drift.category).toBe('timestampDrift');
    expect(drift.retryable).toBe(true);
    expect(signature.category).toBe('invalidSignature');
    expect(signature.code).toBe('BINANCE_INVALID_SIGNATURE');
  });

  it('classifies invalid API key/permissions from -2015', () => {
    const error = classifyBinanceError({
      binanceCode: -2015,
      message: 'Invalid API-key, IP, or permissions for action.',
    });

    expect(error.category).toBe('permissionDenied');
    expect(error.retryable).toBe(false);
  });

  it('classifies HTTP 418 and 429 with retry metadata', () => {
    const ban = classifyBinanceHttpError(418, '{"msg":"IP banned"}', { retryAfterMs: 10_000 });
    const rate = classifyBinanceHttpError(429, '{"code":-1003,"msg":"Too many requests."}', { retryAfterMs: 1_000 });

    expect(ban.category).toBe('banCooldown');
    expect(ban.context.retryAfterMs).toBe(10_000);
    expect(rate.category).toBe('rateLimit');
    expect(rate.context.retryAfterMs).toBe(1_000);
  });

  it('classifies insufficient balance and order rejections from -2010', () => {
    const insufficient = classifyBinanceError({
      binanceCode: -2010,
      message: 'Account has insufficient balance for requested action',
    });

    const rejected = classifyBinanceError({
      binanceCode: -2010,
      message: 'Order would trigger immediately.',
    });

    expect(insufficient.category).toBe('insufficientBalance');
    expect(rejected.category).toBe('orderRejected');
  });

  it('maps network failures and unknown order-state errors', () => {
    const network = createNetworkFailureError('network down', { endpoint: '/api/v3/order' }, new Error('ECONNRESET'));
    const serverFailure = classifyBinanceHttpError(500, '{"msg":"Internal error"}', { endpoint: '/api/v3/order' });
    const unknownState = classifyBinanceError({ binanceCode: -2013, message: 'Order does not exist.' });

    expect(network.category).toBe('networkFailure');
    expect(network.retryable).toBe(true);
    expect(serverFailure.category).toBe('networkFailure');
    expect(unknownState.category).toBe('unknownOrderState');
    expect(unknownState.retryable).toBe(false);
  });

  it('provides a type guard for adapter errors', () => {
    const error = new BinanceAdapterError('permissionDenied');
    expect(isBinanceAdapterError(error)).toBe(true);
    expect(isBinanceAdapterError(new Error('other'))).toBe(false);
  });
});
