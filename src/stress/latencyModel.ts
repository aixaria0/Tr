import { createRng, randFloat, type Rng } from './_rng';

export type LatencyProfile = 'constant' | 'uniform' | 'normal' | 'spike';

export interface LatencyModelOptions {
  /** Sampling strategy. */
  readonly profile: LatencyProfile;
  /** Deterministic seed. */
  readonly seed: number;
  /** Baseline latency in milliseconds (default 5). */
  readonly baseMs?: number;
  /**
   * Maximum jitter in milliseconds added on top of `baseMs`.
   * Used as the std-dev multiplier for `normal` and the upper bound for `uniform` / `spike`.
   * Default 10.
   */
  readonly jitterMs?: number;
  /** Probability [0, 1] that a given sample is a latency spike (default 0.01). */
  readonly spikeChance?: number;
  /** Additional milliseconds added when a spike fires (default 500). */
  readonly spikeMs?: number;
}

/**
 * Models network latency for injecting into a simulated feed.
 *
 * Profiles:
 * - `constant`  — always returns `baseMs`.
 * - `uniform`   — uniform random in `[baseMs, baseMs + jitterMs]`.
 * - `normal`    — approximates N(baseMs, (jitterMs/3)²) via Box-Muller; clamped ≥ 0.
 * - `spike`     — uniform base with occasional large spikes.
 */
export class LatencyModel {
  private readonly profile: LatencyProfile;
  private readonly baseMs: number;
  private readonly jitterMs: number;
  private readonly spikeChance: number;
  private readonly spikeMs: number;
  private readonly rng: Rng;

  constructor(options: LatencyModelOptions) {
    this.profile = options.profile;
    this.baseMs = options.baseMs ?? 5;
    this.jitterMs = options.jitterMs ?? 10;
    this.spikeChance = Math.min(1, Math.max(0, options.spikeChance ?? 0.01));
    this.spikeMs = options.spikeMs ?? 500;
    this.rng = createRng(options.seed);
  }

  /** Returns a latency sample in milliseconds. Always ≥ 0. */
  sample(): number {
    switch (this.profile) {
      case 'constant':
        return this.baseMs;

      case 'uniform':
        return randFloat(this.rng, this.baseMs, this.baseMs + this.jitterMs);

      case 'normal': {
        // Box-Muller transform → standard normal Z, scaled to N(base, sigma²)
        const u1 = Math.max(1e-10, this.rng());
        const u2 = this.rng();
        const z = Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
        const sigma = this.jitterMs / 3;
        return Math.max(0, this.baseMs + z * sigma);
      }

      case 'spike': {
        const base = randFloat(this.rng, this.baseMs, this.baseMs + this.jitterMs);
        return this.rng() < this.spikeChance ? base + this.spikeMs : base;
      }
    }
  }
}
