import type {
  NormalizedSymbol,
  OrderBookLevel,
  OrderBookSnapshot,
  OrderBookDelta,
  OrderBookLevelDelta,
  UnixTimestampMs,
  SequenceNumber,
} from '../types/market';

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

export type ReconcilerEvent =
  | { readonly type: 'snapshot'; readonly event: OrderBookSnapshot }
  | { readonly type: 'delta'; readonly event: OrderBookDelta }
  | { readonly type: 'drop'; readonly reason: string };

export interface DepthReconcilerOptions {
  /**
   * Maximum depth (number of price levels) to keep per side after each
   * snapshot or delta application.  Defaults to unlimited.
   */
  readonly maxDepth?: number;

  /** Injectable clock for receivedAt timestamps. */
  readonly now?: () => UnixTimestampMs;
}

// REST snapshot shape returned by /api/v3/depth
export interface BinanceRestDepthSnapshot {
  readonly lastUpdateId: number;
  readonly bids: readonly [string, string][];
  readonly asks: readonly [string, string][];
}

// Internal delta as produced by the stream parser (u / U fields)
export interface PendingDelta {
  readonly firstUpdateId: SequenceNumber; // U
  readonly finalUpdateId: SequenceNumber; // u
  /** pu – final update ID of the previous stream event (futures streams only). */
  readonly previousFinalUpdateId?: SequenceNumber;
  readonly changes: readonly OrderBookLevelDelta[];
  readonly sourceTimestamp: UnixTimestampMs;
  readonly receivedAt: UnixTimestampMs;
}

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

function parseLevels(raw: readonly [string, string][]): OrderBookLevel[] {
  const levels: OrderBookLevel[] = [];
  for (const [priceStr, qtyStr] of raw) {
    const price = Number(priceStr);
    const quantity = Number(qtyStr);
    if (Number.isFinite(price) && price > 0 && Number.isFinite(quantity) && quantity >= 0) {
      levels.push({ price, quantity });
    }
  }
  return levels;
}

function applyDeltaToSide(
  levels: Map<number, number>,
  changes: readonly OrderBookLevelDelta[],
  side: 'bid' | 'ask',
): void {
  for (const change of changes) {
    if (change.side !== side) {
      continue;
    }
    if (change.quantity === 0) {
      levels.delete(change.price);
    } else {
      levels.set(change.price, change.quantity);
    }
  }
}

function mapToSortedLevels(
  levels: Map<number, number>,
  descending: boolean,
  maxDepth?: number,
): OrderBookLevel[] {
  const entries = Array.from(levels.entries()).map(([price, quantity]) => ({
    price,
    quantity,
  }));

  entries.sort((a, b) => (descending ? b.price - a.price : a.price - b.price));

  return maxDepth !== undefined ? entries.slice(0, maxDepth) : entries;
}

// ---------------------------------------------------------------------------
// BinanceDepthReconciler
// ---------------------------------------------------------------------------

/**
 * Reconciles Binance depth-update WebSocket events with a REST depth snapshot.
 *
 * Usage:
 *  1. Start the depth-update stream.
 *  2. Pass incoming depth-update deltas to `enqueueDelta()`.
 *  3. Fetch the REST snapshot and pass it to `applySnapshot()`.
 *  4. From that point on, `enqueueDelta()` returns ReconcilerEvents.
 *
 * The reconciler follows Binance's documented algorithm:
 *  - Drop any buffered delta whose `u` < `lastUpdateId + 1`.
 *  - The first valid delta must satisfy `U <= lastUpdateId + 1 <= u`.
 *  - Subsequent deltas are valid when `U == prevFinalUpdateId + 1`.
 */
export class BinanceDepthReconciler {
  private readonly symbol: NormalizedSymbol;
  private readonly maxDepth?: number;
  private readonly now: () => UnixTimestampMs;

  private bids = new Map<number, number>();
  private asks = new Map<number, number>();

  private snapshotApplied = false;
  private firstDeltaApplied = false;
  private lastUpdateId: SequenceNumber = 0;
  private pendingDeltas: PendingDelta[] = [];

  constructor(symbol: NormalizedSymbol, options: DepthReconcilerOptions = {}) {
    this.symbol = symbol;
    this.maxDepth = options.maxDepth;
    this.now = options.now ?? (() => Date.now());
  }

  /**
   * Buffer a depth-update delta received from the WebSocket stream.
   *
   * Before a snapshot is applied this just enqueues the delta.
   * After a snapshot is applied this validates and applies the delta,
   * returning a ReconcilerEvent.
   */
  enqueueDelta(delta: PendingDelta): ReconcilerEvent | null {
    if (!this.snapshotApplied) {
      this.pendingDeltas.push(delta);
      return null;
    }

    return this.applyDelta(delta);
  }

  /**
   * Apply a REST snapshot.  Flushes the pending delta queue and returns all
   * resulting events: first the snapshot event, then any valid buffered deltas.
   */
  applySnapshot(raw: BinanceRestDepthSnapshot): ReconcilerEvent[] {
    this.lastUpdateId = raw.lastUpdateId;
    this.snapshotApplied = true;
    this.firstDeltaApplied = false;

    // Rebuild the book from the snapshot
    this.bids = new Map<number, number>();
    this.asks = new Map<number, number>();

    for (const level of parseLevels(raw.bids)) {
      if (level.quantity > 0) {
        this.bids.set(level.price, level.quantity);
      }
    }
    for (const level of parseLevels(raw.asks)) {
      if (level.quantity > 0) {
        this.asks.set(level.price, level.quantity);
      }
    }

    const receivedAt = this.now();
    const snapshotEvent: OrderBookSnapshot = {
      type: 'orderBookSnapshot',
      exchangeId: 'binance',
      symbol: this.symbol,
      sequenceNumber: this.lastUpdateId,
      sourceTimestamp: receivedAt,
      receivedAt,
      bids: mapToSortedLevels(this.bids, true, this.maxDepth),
      asks: mapToSortedLevels(this.asks, false, this.maxDepth),
    };

    const events: ReconcilerEvent[] = [{ type: 'snapshot', event: snapshotEvent }];

    // Replay buffered deltas — discard stale ones
    const pending = this.pendingDeltas;
    this.pendingDeltas = [];

    for (const delta of pending) {
      // Rule 4: Drop any event where u is <= lastUpdateId in the snapshot.
      if (delta.finalUpdateId <= this.lastUpdateId) {
        continue;
      }

      const result = this.applyDelta(delta);
      events.push(result);
    }

    return events;
  }

  /** Reset state (e.g. after a reconnection). */
  reset(): void {
    this.snapshotApplied = false;
    this.firstDeltaApplied = false;
    this.lastUpdateId = 0;
    this.bids = new Map<number, number>();
    this.asks = new Map<number, number>();
    this.pendingDeltas = [];
  }

  /** Current snapshot of bids, sorted best-first. */
  getBids(maxDepth?: number): OrderBookLevel[] {
    return mapToSortedLevels(this.bids, true, maxDepth ?? this.maxDepth);
  }

  /** Current snapshot of asks, sorted best-first. */
  getAsks(maxDepth?: number): OrderBookLevel[] {
    return mapToSortedLevels(this.asks, false, maxDepth ?? this.maxDepth);
  }

  // ---------------------------------------------------------------------------

  private applyDelta(delta: PendingDelta): ReconcilerEvent {
    const expectedNext = this.lastUpdateId + 1;

    if (!this.firstDeltaApplied) {
      // First delta after snapshot uses the relaxed Binance rule:
      //   U <= lastUpdateId + 1 <= u
      if (delta.finalUpdateId < expectedNext) {
        return {
          type: 'drop',
          reason: `Stale delta: u=${delta.finalUpdateId} < expected=${expectedNext}`,
        };
      }
      if (delta.firstUpdateId > expectedNext) {
        return {
          type: 'drop',
          reason: `Sequence gap: first delta U=${delta.firstUpdateId} > lastUpdateId+1=${expectedNext}`,
        };
      }
      this.firstDeltaApplied = true;
    } else {
      // Subsequent deltas require strict continuity.
      // Prefer the `pu` field (futures streams) which must equal the previous
      // final update ID.  Fall back to U == lastUpdateId+1 for spot streams.
      if (delta.previousFinalUpdateId !== undefined) {
        if (delta.previousFinalUpdateId !== this.lastUpdateId) {
          return {
            type: 'drop',
            reason: `Sequence gap (pu): expected pu=${this.lastUpdateId} but got pu=${delta.previousFinalUpdateId}`,
          };
        }
      } else if (delta.firstUpdateId !== expectedNext) {
        return {
          type: 'drop',
          reason: `Sequence gap: expected U=${expectedNext} but got U=${delta.firstUpdateId}`,
        };
      }
    }

    applyDeltaToSide(this.bids, delta.changes, 'bid');
    applyDeltaToSide(this.asks, delta.changes, 'ask');

    this.firstDeltaApplied = true;
    this.lastUpdateId = delta.finalUpdateId;

    const event: OrderBookDelta = {
      type: 'orderBookDelta',
      exchangeId: 'binance',
      symbol: this.symbol,
      sequenceNumber: delta.finalUpdateId,
      previousSequenceNumber: delta.firstUpdateId - 1,
      sourceTimestamp: delta.sourceTimestamp,
      receivedAt: delta.receivedAt,
      changes: delta.changes,
    };

    return { type: 'delta', event };
  }
}
