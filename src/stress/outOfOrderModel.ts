import { createRng, randInt, type Rng } from './_rng';

export interface OutOfOrderModelOptions {
  /** Deterministic seed. */
  readonly seed: number;
  /**
   * Maximum number of events to hold in the reorder buffer before releasing one.
   * Default 5. Must be ≥ 1.
   */
  readonly windowSize?: number;
  /**
   * Probability [0, 1] that each arriving event is inserted at a random position
   * within the buffer instead of at the tail (default 0.1).
   */
  readonly reorderRate?: number;
}

/**
 * Simulates out-of-order event delivery by buffering events and releasing them
 * in a shuffled order.
 *
 * Usage:
 * ```
 * const model = new OutOfOrderModel({ seed: 42, windowSize: 4, reorderRate: 0.2 });
 * for (const event of incomingEvents) {
 *   for (const released of model.push(event)) {
 *     process(released);
 *   }
 * }
 * // drain remaining buffer at end of stream
 * for (const released of model.flush()) {
 *   process(released);
 * }
 * ```
 */
export class OutOfOrderModel<T> {
  private readonly windowSize: number;
  private readonly reorderRate: number;
  private readonly rng: Rng;
  private readonly buffer: T[] = [];

  constructor(options: OutOfOrderModelOptions) {
    this.windowSize = Math.max(1, options.windowSize ?? 5);
    this.reorderRate = Math.min(1, Math.max(0, options.reorderRate ?? 0.1));
    this.rng = createRng(options.seed);
  }

  /**
   * Accepts an event into the reorder buffer.
   * Returns zero or more events that are ready to be delivered downstream.
   * When the buffer reaches `windowSize`, one event is released per call.
   */
  push(event: T): readonly T[] {
    if (this.buffer.length > 0 && this.rng() < this.reorderRate) {
      const pos = randInt(this.rng, 0, this.buffer.length - 1);
      this.buffer.splice(pos, 0, event);
    } else {
      this.buffer.push(event);
    }

    if (this.buffer.length >= this.windowSize) {
      const released = this.buffer.shift();
      return released !== undefined ? [released] : [];
    }

    return [];
  }

  /**
   * Releases all remaining buffered events in their current (possibly reordered)
   * order. Should be called at end-of-stream or after a simulated reconnect.
   */
  flush(): readonly T[] {
    const released = this.buffer.splice(0);
    return released;
  }

  /** Number of events currently held in the reorder buffer. */
  get bufferLength(): number {
    return this.buffer.length;
  }
}
