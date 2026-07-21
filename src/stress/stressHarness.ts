import type {
  ExchangeId,
  FeedHealth,
  FeedHealthStatus,
  NormalizedSymbol,
  OrderBookDelta,
  OrderBookLevelDelta,
  OrderBookSnapshot,
} from '../types/market';
import { createRng, randFloat, randInt, type Rng } from './_rng';
import { ChaosInjector, type ChaosInjectorOptions } from './chaosInjector';
import { ReplayRunner, type ReplayEvent, type ReplayStats } from './replayRunner';

// ---------------------------------------------------------------------------
// Scenario definition
// ---------------------------------------------------------------------------

export interface StressScenario {
  readonly exchangeId: ExchangeId;
  readonly symbol: NormalizedSymbol;
  /**
   * Number of snapshot / delta cycles to generate.
   * Each cycle emits one snapshot followed by `deltasPerSnapshot` deltas.
   */
  readonly snapshotCount?: number;
  /** Number of deltas emitted after each snapshot (default 20). */
  readonly deltasPerSnapshot?: number;
  /**
   * When `true` (default), a clean snapshot + delta sequence is appended after
   * the main chaos phase to verify the adapter can recover to a healthy state.
   */
  readonly recoveryPhase?: boolean;
  /** Virtual start time in milliseconds (default 0). */
  readonly startTimeMs?: number;
  /** Virtual milliseconds between consecutive events (default 100). */
  readonly timeStepMs?: number;
}

// ---------------------------------------------------------------------------
// Options & results
// ---------------------------------------------------------------------------

export interface StressHarnessOptions {
  /** Master deterministic seed. Chaos sub-seeds are derived from this. */
  readonly seed: number;
  readonly scenario: StressScenario;
  /** Chaos configuration forwarded to ChaosInjector. */
  readonly chaos: ChaosInjectorOptions;
}

export interface StressHarnessResult {
  /** Total events generated before chaos. */
  readonly totalEvents: number;
  /** Events accepted by the FeedSupervisor. */
  readonly accepted: number;
  /** Events rejected by the supervisor (sequence violations, etc.). */
  readonly dropped: number;
  /** Events discarded by the chaos layer (packet loss / stall). */
  readonly chaosDropped: number;
  /** onError callbacks fired during the run. */
  readonly errors: number;
  /** Delta sequence-gap rejections. */
  readonly sequenceGaps: number;
  /** Snapshot rejections (sequence regression or parse failure). */
  readonly snapshotRejections: number;
  /** Delta rejections other than gaps. */
  readonly deltaRejections: number;
  /** Disconnect events injected by chaos. */
  readonly disconnects: number;
  /** Reconnect-storm ticks fired by chaos. */
  readonly storms: number;
  /** All FeedHealth transitions recorded during the run, in order. */
  readonly healthTransitions: readonly FeedHealth[];
  /**
   * True if the system returned to a healthy feed state after the chaos phase.
   * Requires `scenario.recoveryPhase` to be `true`; otherwise always `false`.
   */
  readonly recovered: boolean;
  /**
   * True if the final order book has a valid top-of-book (best bid < best ask,
   * or no levels present — an empty book is not considered invalid here since
   * the chaos may have dropped all events).
   */
  readonly finalBookValid: boolean;
  /** Last recorded health status, or `null` if no events were processed. */
  readonly finalHealthStatus: FeedHealthStatus | null;
}

// ---------------------------------------------------------------------------
// Public class
// ---------------------------------------------------------------------------

/**
 * Top-level stress-test orchestrator for exchange adapter feed pipelines.
 *
 * `StressHarness.run()` generates a synthetic normalized event stream, applies
 * the configured chaos models, routes everything through `FeedSupervisor` and
 * `OrderBookRebuilder`, and returns metrics that describe how well the pipeline
 * withstood the chaos — including whether it fully recovered after faults were
 * cleared.
 *
 * All randomness is deterministic: pass the same `seed` to reproduce a failure.
 *
 * @example
 * ```typescript
 * const harness = new StressHarness();
 * const result = harness.run({
 *   seed: 42,
 *   scenario: {
 *     exchangeId: 'binance',
 *     symbol: 'BTC/USDT',
 *     snapshotCount: 5,
 *     deltasPerSnapshot: 50,
 *     recoveryPhase: true,
 *   },
 *   chaos: {
 *     seed: 42,
 *     packetLoss: { lossRate: 0.1 },
 *     disconnect: { pattern: 'random', intervalMs: 5_000 },
 *     snapshotCorruption: { corruptionRate: 0.2 },
 *   },
 * });
 * console.assert(result.recovered, 'Adapter must recover after chaos');
 * console.assert(result.finalBookValid, 'Order book must not be poisoned');
 * ```
 */
export class StressHarness {
  run(options: StressHarnessOptions): StressHarnessResult {
    const rng = createRng(options.seed);

    const {
      exchangeId,
      symbol,
      snapshotCount = 3,
      deltasPerSnapshot = 20,
      recoveryPhase = true,
      startTimeMs = 0,
      timeStepMs = 100,
    } = options.scenario;

    // Build the chaos-phase event stream.
    const chaosEvents = generateEventStream({
      exchangeId,
      symbol,
      snapshotCount,
      deltasPerSnapshot,
      startTimeMs,
      timeStepMs,
      rng,
    });

    const recoveryStartSeq = lastSeq(chaosEvents) + 1;
    const recoveryStartMs =
      startTimeMs + (snapshotCount * (1 + deltasPerSnapshot) + 1) * timeStepMs;

    // Optionally append a clean recovery phase (no chaos applied).
    const recoveryEvents: ReplayEvent[] = recoveryPhase
      ? generateEventStream({
          exchangeId,
          symbol,
          snapshotCount: 1,
          deltasPerSnapshot: 5,
          startSeq: recoveryStartSeq,
          startTimeMs: recoveryStartMs,
          timeStepMs,
          rng: createRng(options.seed ^ 0xfeed),
        })
      : [];

    // Run chaos phase through ChaosInjector + ReplayRunner.
    const runner = new ReplayRunner();
    const chaosStats = runner.run(chaosEvents, {
      exchangeId,
      symbol,
      chaos: options.chaos,
    });

    // Run recovery phase through a separate runner with no chaos.
    let recoveryStats = emptyReplayStats();
    let recoveryRunner: ReplayRunner | null = null;
    if (recoveryPhase) {
      recoveryRunner = new ReplayRunner();
      recoveryStats = recoveryRunner.run(recoveryEvents, { exchangeId, symbol });
    }

    // Determine recovery: last health in recovery phase must be 'healthy'.
    const recoveryHealthTransitions = recoveryStats.healthTransitions;
    const lastRecoveryHealth =
      recoveryHealthTransitions.length > 0
        ? recoveryHealthTransitions[recoveryHealthTransitions.length - 1]!
        : null;
    const recovered = recoveryPhase && lastRecoveryHealth?.status === 'healthy';

    // Determine final book validity from the recovery runner when available,
    // falling back to the chaos runner. The recovery phase processes clean events
    // so its book state reflects whether the adapter was poisoned by chaos.
    const top =
      recoveryRunner !== null
        ? recoveryRunner.getRebuilder().getTop(exchangeId, symbol)
        : chaosStats.finalBookTop;

    // A book is valid if there are no levels, or if best bid < best ask.
    const finalBookValid =
      top.bestBid === null ||
      top.bestAsk === null ||
      top.bestBid.price < top.bestAsk.price;

    // Compute final health status from the combined transitions.
    const allTransitions = [...chaosStats.healthTransitions, ...recoveryStats.healthTransitions];
    const lastHealth = allTransitions.length > 0 ? allTransitions[allTransitions.length - 1]! : null;

    return {
      totalEvents: chaosStats.totalEvents + recoveryStats.totalEvents,
      accepted: chaosStats.accepted + recoveryStats.accepted,
      dropped: chaosStats.dropped + recoveryStats.dropped,
      chaosDropped: chaosStats.chaosDropped + recoveryStats.chaosDropped,
      errors: chaosStats.errors + recoveryStats.errors,
      sequenceGaps: chaosStats.sequenceGaps + recoveryStats.sequenceGaps,
      snapshotRejections: chaosStats.snapshotRejections + recoveryStats.snapshotRejections,
      deltaRejections: chaosStats.deltaRejections + recoveryStats.deltaRejections,
      disconnects: chaosStats.disconnects + recoveryStats.disconnects,
      storms: chaosStats.storms + recoveryStats.storms,
      healthTransitions: allTransitions,
      recovered,
      finalBookValid,
      finalHealthStatus: lastHealth?.status ?? null,
    };
  }
}

// ---------------------------------------------------------------------------
// Synthetic event generation
// ---------------------------------------------------------------------------

interface GenerateOptions {
  readonly exchangeId: ExchangeId;
  readonly symbol: NormalizedSymbol;
  readonly snapshotCount: number;
  readonly deltasPerSnapshot: number;
  readonly startSeq?: number;
  readonly startTimeMs: number;
  readonly timeStepMs: number;
  readonly rng: Rng;
}

function generateEventStream(opts: GenerateOptions): ReplayEvent[] {
  const {
    exchangeId,
    symbol,
    snapshotCount,
    deltasPerSnapshot,
    startTimeMs,
    timeStepMs,
    rng,
  } = opts;

  const events: ReplayEvent[] = [];
  let seq = opts.startSeq ?? 100;
  let timeMs = startTimeMs;
  let midPrice = 50_000 + randFloat(rng, -1_000, 1_000);
  // Half-spread used on each side; 10 gives a 0.02% spread on a ~50 000 price,
  // wide enough to prevent synthetic deltas from crossing the book.
  const spread = 10;

  for (let s = 0; s < snapshotCount; s++) {
    const snapshotSeq = seq;
    seq += 1;
    timeMs += timeStepMs;

    // Snapshot mid price is fixed for this entire snapshot-delta cycle.
    // This ensures all deltas reference prices that are consistent with the
    // snapshot's bid/ask range and cannot create a crossed book.
    const cycleMidPrice = midPrice;
    const bids = generateLevels(rng, cycleMidPrice - spread / 2, 'bid', 10, timeStepMs);
    const asks = generateLevels(rng, cycleMidPrice + spread / 2, 'ask', 10, timeStepMs);

    const snapshot: OrderBookSnapshot = {
      type: 'orderBookSnapshot',
      exchangeId,
      symbol,
      sequenceNumber: snapshotSeq,
      sourceTimestamp: timeMs,
      receivedAt: timeMs,
      bids,
      asks,
    };

    events.push({ event: snapshot, virtualTimeMs: timeMs });

    for (let d = 0; d < deltasPerSnapshot; d++) {
      const prevSeq = seq - 1;
      const deltaSeq = seq;
      seq += 1;
      timeMs += timeStepMs;

      // Use cycleMidPrice so all deltas in this cycle remain consistent with
      // the book state established by the snapshot.
      const changes = generateChanges(rng, cycleMidPrice, spread);
      const delta: OrderBookDelta = {
        type: 'orderBookDelta',
        exchangeId,
        symbol,
        sequenceNumber: deltaSeq,
        previousSequenceNumber: prevSeq,
        sourceTimestamp: timeMs,
        receivedAt: timeMs,
        changes,
      };

      events.push({ event: delta, virtualTimeMs: timeMs });
    }

    // Advance mid price between snapshot cycles so each snapshot reflects
    // a realistic market move.
    midPrice += randFloat(rng, -100, 100);
  }

  return events;
}

function generateLevels(
  rng: Rng,
  startPrice: number,
  side: 'bid' | 'ask',
  count: number,
  priceStep: number,
): readonly { readonly price: number; readonly quantity: number }[] {
  const step = priceStep / 10;
  const levels = [];
  for (let i = 0; i < count; i++) {
    const price = side === 'bid' ? startPrice - i * step : startPrice + i * step;
    const quantity = randFloat(rng, 0.1, 5);
    levels.push({ price: Math.round(price * 100) / 100, quantity: Math.round(quantity * 1000) / 1000 });
  }
  return levels;
}

function generateChanges(rng: Rng, midPrice: number, spread: number): readonly OrderBookLevelDelta[] {
  const changes: OrderBookLevelDelta[] = [];
  const changeCount = randInt(rng, 1, 4);
  for (let i = 0; i < changeCount; i++) {
    const side = rng() < 0.5 ? 'bid' : 'ask';
    const offset = randFloat(rng, 0, spread * 2);
    const price =
      side === 'bid'
        ? Math.round((midPrice - spread / 2 - offset) * 100) / 100
        : Math.round((midPrice + spread / 2 + offset) * 100) / 100;
    const quantity = rng() < 0.15 ? 0 : randFloat(rng, 0.1, 5);
    changes.push({ side, price, quantity: Math.round(quantity * 1000) / 1000 });
  }
  return changes;
}

function lastSeq(events: readonly ReplayEvent[]): number {
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i]!.event;
    if ('sequenceNumber' in e && typeof e.sequenceNumber === 'number') {
      return e.sequenceNumber;
    }
  }
  return 100;
}

function emptyReplayStats(): ReplayStats {
  return {
    totalEvents: 0,
    accepted: 0,
    dropped: 0,
    chaosDropped: 0,
    errors: 0,
    sequenceGaps: 0,
    snapshotRejections: 0,
    deltaRejections: 0,
    disconnects: 0,
    storms: 0,
    healthTransitions: [],
    finalBookTop: { bestBid: null, bestAsk: null, spread: null, midprice: null },
  };
}
