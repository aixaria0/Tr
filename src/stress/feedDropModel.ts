import { createRng, randInt, type Rng } from './_rng';

export interface FeedDropModelOptions {
  /** Deterministic seed. */
  readonly seed: number;
  /**
   * Per-event probability [0, 1] of silently dropping a single event regardless
   * of stall state (default 0).
   */
  readonly dropRate?: number;
  /**
   * Per-call probability [0, 1] of entering a stall period (default 0.01).
   * A stall simulates a period of complete feed silence (e.g. a stale upstream).
   */
  readonly stallChance?: number;
  /**
   * Nominal stall duration in milliseconds (default 5 000).
   * Actual duration is sampled uniformly in [stallDurationMs / 2, stallDurationMs * 2].
   */
  readonly stallDurationMs?: number;
}

/**
 * Simulates a feed going stale — either by dropping individual events at random
 * or by entering a timed stall period during which all events are suppressed.
 *
 * Stall detection uses virtual time (`nowMs`) so tests remain deterministic
 * without requiring real wall-clock sleeps.
 */
export class FeedDropModel {
  private readonly dropRate: number;
  private readonly stallChance: number;
  private readonly stallDurationMs: number;
  private readonly rng: Rng;
  private stallUntilMs = 0;

  constructor(options: FeedDropModelOptions) {
    this.dropRate = Math.min(1, Math.max(0, options.dropRate ?? 0));
    this.stallChance = Math.min(1, Math.max(0, options.stallChance ?? 0.01));
    this.stallDurationMs = Math.max(1, options.stallDurationMs ?? 5_000);
    this.rng = createRng(options.seed);
  }

  /**
   * Returns `true` if the feed should be considered stalled at `nowMs`.
   * May probabilistically begin a new stall period when not already stalled.
   */
  shouldStall(nowMs: number): boolean {
    if (nowMs < this.stallUntilMs) {
      return true;
    }

    if (this.rng() < this.stallChance) {
      const half = Math.floor(this.stallDurationMs / 2);
      const duration = randInt(this.rng, half, this.stallDurationMs * 2);
      this.stallUntilMs = nowMs + duration;
      return true;
    }

    return false;
  }

  /**
   * Returns `true` if an individual event should be silently dropped,
   * independent of any stall state.
   */
  shouldDropEvent(): boolean {
    return this.rng() < this.dropRate;
  }

  /** Milliseconds remaining in the current stall period, or 0 if not stalled. */
  stallRemainingMs(nowMs: number): number {
    return Math.max(0, this.stallUntilMs - nowMs);
  }
}
