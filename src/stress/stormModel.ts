import { createRng, type Rng } from './_rng';

export interface StormModelOptions {
  /** Deterministic seed. */
  readonly seed: number;
  /**
   * Per-second probability of spontaneously triggering a reconnect storm
   * (default 0.001, i.e. roughly once per 1 000 virtual seconds).
   */
  readonly stormChance?: number;
  /** How long a storm lasts in milliseconds (default 10 000). */
  readonly stormDurationMs?: number;
  /** Maximum number of reconnects fired within a single storm (default 20). */
  readonly reconnectsPerStorm?: number;
  /** Time between consecutive reconnects inside a storm in milliseconds (default 300). */
  readonly reconnectIntervalMs?: number;
  /**
   * Minimum quiet period between storms in milliseconds (default 60 000).
   * A new spontaneous storm cannot start until this period has elapsed.
   */
  readonly interStormCooldownMs?: number;
}

export interface StormState {
  readonly active: boolean;
  readonly reconnectsRemaining: number;
  readonly stormStartedAt: number;
  readonly stormEndsAt: number;
}

/**
 * Simulates reconnect storms — bursts of rapid connect/disconnect cycles that
 * stress-test adapter recovery logic.
 *
 * Call `tick(nowMs)` on every virtual-time tick. It returns `true` whenever a
 * reconnect should be performed. Call `triggerStorm(nowMs)` to force a storm
 * immediately (e.g. as part of a scripted test scenario).
 */
export class StormModel {
  private readonly stormChance: number;
  private readonly stormDurationMs: number;
  private readonly reconnectsPerStorm: number;
  private readonly reconnectIntervalMs: number;
  private readonly interStormCooldownMs: number;
  private readonly rng: Rng;

  private stormStartedAt = 0;
  private stormEndsAt = 0;
  private reconnectsRemaining = 0;
  private nextReconnectAt = 0;
  private lastStormEndedAt = -Infinity;
  private lastTickAt = 0;

  constructor(options: StormModelOptions) {
    this.stormChance = Math.min(1, Math.max(0, options.stormChance ?? 0.001));
    this.stormDurationMs = Math.max(1, options.stormDurationMs ?? 10_000);
    this.reconnectsPerStorm = Math.max(1, options.reconnectsPerStorm ?? 20);
    this.reconnectIntervalMs = Math.max(1, options.reconnectIntervalMs ?? 300);
    this.interStormCooldownMs = Math.max(0, options.interStormCooldownMs ?? 60_000);
    this.rng = createRng(options.seed);
  }

  /** Returns `true` if a reconnect should be fired at virtual time `nowMs`. */
  tick(nowMs: number): boolean {
    const elapsedMs = nowMs - this.lastTickAt;
    this.lastTickAt = nowMs;

    if (this.isActive(nowMs)) {
      if (nowMs >= this.nextReconnectAt && this.reconnectsRemaining > 0) {
        this.nextReconnectAt = nowMs + this.reconnectIntervalMs;
        this.reconnectsRemaining -= 1;
        if (this.reconnectsRemaining === 0) {
          this.lastStormEndedAt = nowMs;
        }
        return true;
      }
      return false;
    }

    // Spontaneous storm trigger (scaled by elapsed time so tick rate doesn't matter)
    const elapsedSec = Math.max(0, elapsedMs) / 1_000;
    const cooldownOk = nowMs - this.lastStormEndedAt >= this.interStormCooldownMs;
    if (cooldownOk && this.rng() < this.stormChance * elapsedSec) {
      this.triggerStorm(nowMs);
      return true;
    }

    return false;
  }

  /** Force-start a reconnect storm at `nowMs`. */
  triggerStorm(nowMs: number): void {
    this.stormStartedAt = nowMs;
    this.stormEndsAt = nowMs + this.stormDurationMs;
    this.reconnectsRemaining = this.reconnectsPerStorm;
    this.nextReconnectAt = nowMs;
  }

  /** Whether a storm is currently active at `nowMs`. */
  isActive(nowMs: number): boolean {
    return this.reconnectsRemaining > 0 && nowMs <= this.stormEndsAt;
  }

  /** Snapshot of current storm state for observability / assertions. */
  getState(nowMs: number): StormState {
    return {
      active: this.isActive(nowMs),
      reconnectsRemaining: this.reconnectsRemaining,
      stormStartedAt: this.stormStartedAt,
      stormEndsAt: this.stormEndsAt,
    };
  }
}
