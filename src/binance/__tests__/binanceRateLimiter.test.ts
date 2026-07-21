import { describe, expect, it, vi } from 'vitest';
import { BinanceRateLimiter } from '../binanceRateLimiter';

describe('binanceRateLimiter', () => {
  it('uses retry-after when provided', () => {
    const limiter = new BinanceRateLimiter({ now: () => 1_000, random: () => 0, baseDelayMs: 100 });
    const delay = limiter.registerThrottle({ kind: 'rateLimit', attempt: 1, retryAfterMs: 3_000 });

    expect(delay).toBe(3_000);
    expect(limiter.getRemainingCooldownMs()).toBe(3_000);
  });

  it('applies exponential backoff with stronger ban cooldown', () => {
    const limiter = new BinanceRateLimiter({ now: () => 0, random: () => 0, baseDelayMs: 200, jitterMs: 0 });

    const rateDelay = limiter.computeBackoffMs({ kind: 'rateLimit', attempt: 2 });
    const banDelay = limiter.computeBackoffMs({ kind: 'banCooldown', attempt: 2 });

    expect(rateDelay).toBe(400);
    expect(banDelay).toBe(800);
  });

  it('waits until cooldown expires', async () => {
    let nowMs = 5_000;
    const limiter = new BinanceRateLimiter({ now: () => nowMs, random: () => 0, baseDelayMs: 100, jitterMs: 0 });
    limiter.setCooldown(1_500);

    const sleep = vi.fn(async (ms: number) => {
      nowMs += ms;
    });

    await limiter.waitForCooldown(sleep);

    expect(sleep).toHaveBeenCalledWith(1_500);
    expect(limiter.getRemainingCooldownMs()).toBe(0);
  });
});
