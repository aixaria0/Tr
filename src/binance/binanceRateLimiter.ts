export interface BinanceRateLimiterConfig {
  readonly baseDelayMs?: number;
  readonly maxDelayMs?: number;
  readonly jitterMs?: number;
  readonly now?: () => number;
  readonly random?: () => number;
}

export type BinanceThrottleKind = 'rateLimit' | 'banCooldown';

export interface BinanceBackoffInput {
  readonly kind: BinanceThrottleKind;
  readonly attempt: number;
  readonly retryAfterMs?: number;
}

const DEFAULT_BASE_DELAY_MS = 250;
const DEFAULT_MAX_DELAY_MS = 30_000;
const BAN_COOLDOWN_MULTIPLIER = 2;

export class BinanceRateLimiter {
  private readonly baseDelayMs: number;
  private readonly maxDelayMs: number;
  private readonly jitterMs: number;
  private readonly now: () => number;
  private readonly random: () => number;
  private cooldownUntilMs = 0;

  constructor(config: BinanceRateLimiterConfig = {}) {
    this.baseDelayMs = config.baseDelayMs ?? DEFAULT_BASE_DELAY_MS;
    this.maxDelayMs = config.maxDelayMs ?? DEFAULT_MAX_DELAY_MS;
    this.jitterMs = config.jitterMs ?? this.baseDelayMs;
    this.now = config.now ?? Date.now;
    this.random = config.random ?? Math.random;
  }

  getRemainingCooldownMs(): number {
    return Math.max(0, this.cooldownUntilMs - this.now());
  }

  async waitForCooldown(sleep: (ms: number) => Promise<void>): Promise<void> {
    const remaining = this.getRemainingCooldownMs();
    if (remaining > 0) {
      await sleep(remaining);
    }
  }

  computeBackoffMs(input: BinanceBackoffInput): number {
    if (input.retryAfterMs !== undefined) {
      return Math.max(0, input.retryAfterMs);
    }

    const multiplier = input.kind === 'banCooldown' ? BAN_COOLDOWN_MULTIPLIER : 1;
    const exponential = this.baseDelayMs * multiplier * 2 ** Math.max(0, input.attempt - 1);
    const jitter = Math.floor(this.random() * this.jitterMs);
    return Math.min(this.maxDelayMs, exponential + jitter);
  }

  setCooldown(ms: number): void {
    const until = this.now() + Math.max(0, ms);
    if (until > this.cooldownUntilMs) {
      this.cooldownUntilMs = until;
    }
  }

  registerThrottle(input: BinanceBackoffInput): number {
    const delayMs = this.computeBackoffMs(input);
    this.setCooldown(delayMs);
    return delayMs;
  }
}
