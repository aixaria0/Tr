import type {
  ExchangeId,
  FeedHealth,
  NormalizedMarketEvent,
  NormalizedSymbol,
  OrderBookDelta,
  OrderBookSnapshot,
} from '../types/market';
import { FeedSupervisor } from '../feeds/feedSupervisor';
import { OrderBookRebuilder } from '../orderbook/orderBookRebuilder';
import type { OrderBookTop } from '../orderbook/orderBookStore';
import { ChaosInjector, type ChaosInjectorOptions } from './chaosInjector';

export interface ReplayEvent {
  /** The normalized event to replay. */
  readonly event: NormalizedMarketEvent;
  /** Virtual clock value in milliseconds (used by chaos models). */
  readonly virtualTimeMs: number;
}

export interface ReplayRunnerOptions {
  readonly exchangeId: ExchangeId;
  readonly symbol: NormalizedSymbol;
  /** When present, wraps the event stream with chaos transformations. */
  readonly chaos?: ChaosInjectorOptions;
}

export interface ReplayStats {
  /** Total replay events supplied (before chaos). */
  readonly totalEvents: number;
  /** Events accepted by the FeedSupervisor. */
  readonly accepted: number;
  /** Events rejected by the FeedSupervisor (sequence violations, parse errors, etc.). */
  readonly dropped: number;
  /** Events silently discarded by the chaos layer (packet loss / stall) before reaching the supervisor. */
  readonly chaosDropped: number;
  /** Number of onError callbacks fired by the FeedSupervisor. */
  readonly errors: number;
  /** Rejections specifically attributed to sequence gaps in deltas. */
  readonly sequenceGaps: number;
  /** Rejections attributed to snapshot sequence regression or invalid snapshot. */
  readonly snapshotRejections: number;
  /** Rejections attributed to delta validation failures other than gaps. */
  readonly deltaRejections: number;
  /** Number of disconnect events triggered by the chaos layer. */
  readonly disconnects: number;
  /** Number of reconnect-storm ticks triggered by the chaos layer. */
  readonly storms: number;
  /** All health state transitions emitted by the FeedSupervisor, in order. */
  readonly healthTransitions: readonly FeedHealth[];
  /** Order book top-of-book after all events have been processed. */
  readonly finalBookTop: OrderBookTop;
}

/**
 * Replays a sequence of `ReplayEvent` objects through the full processing
 * pipeline — optionally injecting chaos — and collects detailed metrics.
 *
 * The FeedSupervisor and OrderBookRebuilder instances are created fresh on
 * each `run()` call so state does not bleed between runs.
 *
 * After `run()` returns, the last-used instances are accessible via
 * `getSupervisor()` and `getRebuilder()` for white-box assertions.
 */
export class ReplayRunner {
  private supervisor: FeedSupervisor = new FeedSupervisor();
  private rebuilder: OrderBookRebuilder = new OrderBookRebuilder();

  run(events: readonly ReplayEvent[], options: ReplayRunnerOptions): ReplayStats {
    this.supervisor = new FeedSupervisor();
    this.rebuilder = new OrderBookRebuilder();
    const chaos = options.chaos !== undefined ? new ChaosInjector(options.chaos) : null;

    const healthTransitions: FeedHealth[] = [];
    let accepted = 0;
    let dropped = 0;
    let chaosDropped = 0;
    let errors = 0;
    let sequenceGaps = 0;
    let snapshotRejections = 0;
    let deltaRejections = 0;
    let disconnects = 0;
    let storms = 0;

    this.supervisor.setCallbacks({
      onHealth: (health) => { healthTransitions.push({ ...health }); },
      onError: () => { errors += 1; },
    });

    const processEvent = (event: NormalizedMarketEvent): void => {
      const result = this.supervisor.ingest({
        exchangeId: options.exchangeId,
        message: event as unknown as Record<string, unknown>,
      });

      if (result.accepted) {
        if (event.type === 'orderBookSnapshot') {
          const rebuildResult = this.rebuilder.applySnapshot(event as OrderBookSnapshot);
          if (!rebuildResult.accepted) {
            dropped += 1;
            snapshotRejections += 1;
            errors += 1;
            return;
          }
        } else if (event.type === 'orderBookDelta') {
          const rebuildResult = this.rebuilder.applyDelta(event as OrderBookDelta);
          if (!rebuildResult.accepted) {
            dropped += 1;
            errors += 1;
            if (rebuildResult.reason === 'delta_sequence_gap') {
              sequenceGaps += 1;
            } else {
              deltaRejections += 1;
            }
            return;
          }
        }
        accepted += 1;
      } else {
        dropped += 1;
        const reason = result.reason ?? '';
        if (reason.includes('gap')) {
          sequenceGaps += 1;
        } else if (event.type === 'orderBookSnapshot') {
          snapshotRejections += 1;
        } else if (event.type === 'orderBookDelta') {
          deltaRejections += 1;
        }
      }
    };

    for (const { event, virtualTimeMs } of events) {
      if (chaos === null) {
        processEvent(event);
        continue;
      }

      const result = chaos.inject(event, virtualTimeMs);

      if (result.disconnectTriggered) {
        disconnects += 1;
      }

      if (result.stormTriggered) {
        storms += 1;
      }

      if (result.disconnectTriggered || result.stormTriggered) {
        const disconnectMessage = result.stormTriggered
          ? 'Reconnect storm cycle'
          : 'Simulated disconnect';
        this.supervisor.markDisconnected({
          exchangeId: options.exchangeId,
          channel: 'orderBook',
          symbol: options.symbol,
        }, disconnectMessage);
        this.supervisor.recordReconnect({
          exchangeId: options.exchangeId,
          channel: 'orderBook',
          symbol: options.symbol,
        }, 'Simulated reconnect');
        this.rebuilder.reset(options.exchangeId, options.symbol);
      }

      if (result.dropped || result.stalled) {
        chaosDropped += 1;
        continue;
      }

      for (const chaosEvent of result.events) {
        processEvent(chaosEvent);
      }
    }

    // Drain the out-of-order buffer at end-of-stream.
    if (chaos !== null) {
      for (const flushedEvent of chaos.flush()) {
        processEvent(flushedEvent);
      }
    }

    return {
      totalEvents: events.length,
      accepted,
      dropped,
      chaosDropped,
      errors,
      sequenceGaps,
      snapshotRejections,
      deltaRejections,
      disconnects,
      storms,
      healthTransitions,
      finalBookTop: this.rebuilder.getTop(options.exchangeId, options.symbol),
    };
  }

  /** Returns the FeedSupervisor used in the most recent `run()` call. */
  getSupervisor(): FeedSupervisor {
    return this.supervisor;
  }

  /** Returns the OrderBookRebuilder used in the most recent `run()` call. */
  getRebuilder(): OrderBookRebuilder {
    return this.rebuilder;
  }
}
