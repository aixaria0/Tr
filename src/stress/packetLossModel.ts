import { createRng, type Rng } from './_rng';

export interface PacketLossModelOptions {
  /** Deterministic seed. */
  readonly seed: number;
  /** Baseline probability [0, 1] that any individual packet is dropped. */
  readonly lossRate: number;
  /**
   * Loss rate applied during a burst period.
   * Defaults to `min(1, lossRate * 5)`.
   */
  readonly burstLossRate?: number;
  /**
   * Per-call probability of entering a burst period (default 0.02).
   * A burst represents a short interval of elevated loss (e.g. a congested switch).
   */
  readonly burstChance?: number;
  /** Number of consecutive packets affected during a burst (default 10). */
  readonly burstLength?: number;
}

/**
 * Simulates packet loss at the network layer, including occasional loss bursts.
 *
 * Call `shouldDrop()` once per packet. The method is stateful; call order matters
 * and must be consistent with the event stream order to remain deterministic.
 */
export class PacketLossModel {
  private readonly lossRate: number;
  private readonly burstLossRate: number;
  private readonly burstChance: number;
  private readonly burstLength: number;
  private readonly rng: Rng;
  private burstRemaining = 0;

  constructor(options: PacketLossModelOptions) {
    this.lossRate = Math.min(1, Math.max(0, options.lossRate));
    this.burstLossRate = Math.min(1, options.burstLossRate ?? Math.min(1, this.lossRate * 5));
    this.burstChance = Math.min(1, Math.max(0, options.burstChance ?? 0.02));
    this.burstLength = Math.max(1, options.burstLength ?? 10);
    this.rng = createRng(options.seed);
  }

  /**
   * Returns `true` if the next packet should be dropped.
   * Enters burst mode probabilistically and drains the burst counter each call.
   */
  shouldDrop(): boolean {
    if (this.burstRemaining <= 0 && this.rng() < this.burstChance) {
      this.burstRemaining = this.burstLength;
    }

    const effectiveRate = this.burstRemaining > 0 ? this.burstLossRate : this.lossRate;
    if (this.burstRemaining > 0) {
      this.burstRemaining -= 1;
    }

    return this.rng() < effectiveRate;
  }

  /** Whether the model is currently inside a burst period. */
  get inBurst(): boolean {
    return this.burstRemaining > 0;
  }
}
