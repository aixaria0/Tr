import type { OrderBookSnapshot } from '../types/market';
import { createRng, randInt, type Rng } from './_rng';

/**
 * The class of fault injected into a snapshot.
 *
 * - `checksum`            — flips the checksum field so checksum validation will fail.
 * - `sequence_regression` — lowers the sequence number below the last-seen value.
 * - `crossed_book`        — moves the best bid above the best ask, creating a crossed market.
 * - `empty_book`          — removes all bid and ask levels.
 * - `stale_timestamp`     — backdates the source timestamp by 10 minutes.
 */
export type CorruptionType =
  | 'checksum'
  | 'sequence_regression'
  | 'crossed_book'
  | 'empty_book'
  | 'stale_timestamp';

export interface SnapshotCorruptionModelOptions {
  /** Deterministic seed. */
  readonly seed: number;
  /** Probability [0, 1] that any given snapshot is corrupted (default 0). */
  readonly corruptionRate: number;
  /** Subset of corruption types to apply (defaults to all five). */
  readonly corruptionTypes?: readonly CorruptionType[];
}

const ALL_TYPES: readonly CorruptionType[] = [
  'checksum',
  'sequence_regression',
  'crossed_book',
  'empty_book',
  'stale_timestamp',
];

/**
 * Randomly injects corruption into `OrderBookSnapshot` objects.
 *
 * Adapters and rebuilders under test must detect and reject all corruption
 * forms (checksum mismatch, sequence regression) or avoid applying them to
 * downstream state (crossed book, empty book, stale timestamp).
 */
export class SnapshotCorruptionModel {
  private readonly corruptionRate: number;
  private readonly types: readonly CorruptionType[];
  private readonly rng: Rng;

  constructor(options: SnapshotCorruptionModelOptions) {
    this.corruptionRate = Math.min(1, Math.max(0, options.corruptionRate));
    this.types = options.corruptionTypes ?? ALL_TYPES;
    this.rng = createRng(options.seed);
  }

  /**
   * Returns either the original snapshot unchanged, or a corrupted copy.
   * The original object is never mutated.
   */
  corrupt(snapshot: OrderBookSnapshot): OrderBookSnapshot {
    if (this.rng() >= this.corruptionRate || this.types.length === 0) {
      return snapshot;
    }

    const type = this.types[randInt(this.rng, 0, this.types.length - 1)]!;
    return this.applyCorruption(snapshot, type);
  }

  /** Returns the corruption type that was most recently applied, for inspection. */
  private applyCorruption(snapshot: OrderBookSnapshot, type: CorruptionType): OrderBookSnapshot {
    switch (type) {
      case 'checksum': {
        // Flip all bits on a numeric checksum, or substitute a recognisable
        // sentinel value when no checksum is present.
        const CORRUPTED_CHECKSUM_SENTINEL = 0xdeadbeef;
        const flipped = typeof snapshot.checksum === 'number' ? snapshot.checksum ^ 0xffffffff : CORRUPTED_CHECKSUM_SENTINEL;
        return { ...snapshot, checksum: flipped };
      }

      case 'sequence_regression': {
        const regressed = Math.max(0, snapshot.sequenceNumber - randInt(this.rng, 1, 100));
        return { ...snapshot, sequenceNumber: regressed };
      }

      case 'crossed_book': {
        // Move the best bid above the best ask, creating an invalid crossed market.
        const bids = snapshot.bids;
        const asks = snapshot.asks;
        if (bids.length === 0 || asks.length === 0) {
          return snapshot;
        }
        const crossedPrice = asks[0]!.price + 1;
        return {
          ...snapshot,
          bids: [{ price: crossedPrice, quantity: bids[0]!.quantity }, ...bids.slice(1)],
        };
      }

      case 'empty_book':
        return { ...snapshot, bids: [], asks: [] };

      case 'stale_timestamp':
        return { ...snapshot, sourceTimestamp: snapshot.sourceTimestamp - 600_000 };
    }
  }
}
