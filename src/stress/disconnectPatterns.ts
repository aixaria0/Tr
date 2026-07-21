import { createRng, randInt, type Rng } from './_rng';

/**
 * Disconnect pattern strategies:
 * - `none`     — never disconnects.
 * - `periodic` — disconnects at a fixed interval.
 * - `random`   — disconnects with a probability that grows with elapsed time.
 * - `bursty`   — rapid-fire disconnects in clusters separated by quiet periods.
 */
export type DisconnectPattern = 'none' | 'periodic' | 'random' | 'bursty';

export interface DisconnectPatternsOptions {
  /** Deterministic seed. */
  readonly seed: number;
  /** Disconnect strategy (default `'none'`). */
  readonly pattern?: DisconnectPattern;
  /**
   * Target interval between disconnects in milliseconds (default 30 000).
   * For `random` this is the mean interval; for `periodic` it is exact.
   */
  readonly intervalMs?: number;
  /**
   * Base reconnect delay in milliseconds (default 1 000).
   * `reconnectDelay()` samples uniformly in [intervalMs / 2, intervalMs * 2].
   */
  readonly reconnectDelayMs?: number;
  /** Number of rapid disconnects per burst for the `bursty` pattern (default 5). */
  readonly burstCount?: number;
  /** Time between disconnects within a burst in milliseconds (default 500). */
  readonly burstIntervalMs?: number;
}

/**
 * Models when a connection should be severed and how long to wait before
 * attempting to reconnect.  Callers should invoke `shouldDisconnect(nowMs)` on
 * every virtual-time tick and handle `true` returns as disconnect events.
 */
export class DisconnectPatternModel {
  private readonly pattern: DisconnectPattern;
  private readonly intervalMs: number;
  private readonly reconnectDelayMs: number;
  private readonly burstCount: number;
  private readonly burstIntervalMs: number;
  private readonly rng: Rng;

  private lastDisconnectAt = -Infinity;
  private burstRemaining = 0;
  private nextBurstAt = 0;

  constructor(options: DisconnectPatternsOptions) {
    this.pattern = options.pattern ?? 'none';
    this.intervalMs = Math.max(1, options.intervalMs ?? 30_000);
    this.reconnectDelayMs = Math.max(0, options.reconnectDelayMs ?? 1_000);
    this.burstCount = Math.max(1, options.burstCount ?? 5);
    this.burstIntervalMs = Math.max(1, options.burstIntervalMs ?? 500);
    this.rng = createRng(options.seed);
  }

  /**
   * Returns `true` if a disconnect should be triggered at virtual time `nowMs`.
   * Each call advances internal state; must be called once per time step.
   */
  shouldDisconnect(nowMs: number): boolean {
    switch (this.pattern) {
      case 'none':
        return false;

      case 'periodic': {
        if (nowMs - this.lastDisconnectAt >= this.intervalMs) {
          this.lastDisconnectAt = nowMs;
          return true;
        }
        return false;
      }

      case 'random': {
        const elapsed = nowMs - this.lastDisconnectAt;
        if (elapsed < this.reconnectDelayMs) {
          return false;
        }
        // Per-tick Poisson-like probability derived from elapsed / interval.
        const prob = Math.min(0.1, elapsed / this.intervalMs * 0.05);
        if (this.rng() < prob) {
          this.lastDisconnectAt = nowMs;
          return true;
        }
        return false;
      }

      case 'bursty': {
        // Inside a burst: fire at burstIntervalMs cadence.
        if (this.burstRemaining > 0) {
          if (nowMs - this.lastDisconnectAt >= this.burstIntervalMs) {
            this.lastDisconnectAt = nowMs;
            this.burstRemaining -= 1;
            return true;
          }
          return false;
        }

        // Outside a burst: start a new burst when nextBurstAt is reached.
        if (nowMs >= this.nextBurstAt) {
          this.burstRemaining = this.burstCount - 1;
          this.nextBurstAt =
            nowMs + randInt(this.rng, Math.floor(this.intervalMs / 2), this.intervalMs * 2);
          this.lastDisconnectAt = nowMs;
          return true;
        }

        return false;
      }
    }
  }

  /**
   * Returns a sampled reconnect delay in milliseconds.
   * Uniform in [reconnectDelayMs / 2, reconnectDelayMs * 2].
   */
  reconnectDelay(): number {
    const half = Math.floor(this.reconnectDelayMs / 2);
    return randInt(this.rng, half, this.reconnectDelayMs * 2);
  }
}
