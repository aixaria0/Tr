import type { NormalizedMarketEvent, OrderBookSnapshot } from '../types/market';
import { deriveSeeds } from './_rng';
import { LatencyModel, type LatencyModelOptions } from './latencyModel';
import { PacketLossModel, type PacketLossModelOptions } from './packetLossModel';
import { OutOfOrderModel, type OutOfOrderModelOptions } from './outOfOrderModel';
import { SnapshotCorruptionModel, type SnapshotCorruptionModelOptions } from './snapshotCorruptionModel';
import { FeedDropModel, type FeedDropModelOptions } from './feedDropModel';
import { DisconnectPatternModel, type DisconnectPatternsOptions } from './disconnectPatterns';
import { StormModel, type StormModelOptions } from './stormModel';

export interface ChaosInjectorOptions {
  /** Master seed — all sub-model seeds are derived from this deterministically. */
  readonly seed: number;
  /** Latency model overrides. */
  readonly latency?: Partial<Omit<LatencyModelOptions, 'seed'>>;
  /** Packet-loss model overrides. */
  readonly packetLoss?: Partial<Omit<PacketLossModelOptions, 'seed'>>;
  /** Out-of-order model overrides. */
  readonly outOfOrder?: Partial<Omit<OutOfOrderModelOptions, 'seed'>>;
  /** Snapshot-corruption model overrides. */
  readonly snapshotCorruption?: Partial<Omit<SnapshotCorruptionModelOptions, 'seed'>>;
  /** Feed-drop model overrides. */
  readonly feedDrop?: Partial<Omit<FeedDropModelOptions, 'seed'>>;
  /** Disconnect-pattern model overrides. */
  readonly disconnect?: Partial<Omit<DisconnectPatternsOptions, 'seed'>>;
  /** Storm model overrides. */
  readonly storm?: Partial<Omit<StormModelOptions, 'seed'>>;
}

export interface ChaosResult {
  /** Events to deliver downstream (may be empty if dropped/stalled). */
  readonly events: readonly NormalizedMarketEvent[];
  /** True if the event was silently dropped (packet loss or feed stall). */
  readonly dropped: boolean;
  /** Simulated network latency in milliseconds for the events in this result. */
  readonly delayMs: number;
  /** True if a disconnect was triggered at this virtual time step. */
  readonly disconnectTriggered: boolean;
  /** True if a reconnect storm fired at this virtual time step. */
  readonly stormTriggered: boolean;
  /** True if the feed is currently in a stall period. */
  readonly stalled: boolean;
}

/**
 * Composes all chaos models into a single transformation applied to each event
 * as it passes through the simulated feed.
 *
 * Call `inject(event, nowMs)` for every incoming event.
 * Call `flush()` at end-of-stream or after a simulated reconnect to drain the
 * out-of-order reorder buffer.
 */
export class ChaosInjector {
  private readonly latency: LatencyModel;
  private readonly packetLoss: PacketLossModel;
  private readonly outOfOrder: OutOfOrderModel<NormalizedMarketEvent>;
  private readonly snapshotCorruption: SnapshotCorruptionModel;
  private readonly feedDrop: FeedDropModel;
  private readonly disconnect: DisconnectPatternModel;
  private readonly storm: StormModel;
  private delayedSnapshots: Array<{
    readonly event: NormalizedMarketEvent;
    readonly releaseAtMs: number;
    readonly ordinal: number;
  }> = [];
  private nextDelayOrdinal = 0;

  constructor(options: ChaosInjectorOptions) {
    const seeds = deriveSeeds(options.seed, 7);

    this.latency = new LatencyModel({
      profile: 'spike',
      baseMs: 5,
      jitterMs: 10,
      spikeChance: 0.01,
      spikeMs: 500,
      ...options.latency,
      seed: seeds[0]!,
    });

    this.packetLoss = new PacketLossModel({
      lossRate: 0.02,
      ...options.packetLoss,
      seed: seeds[1]!,
    });

    this.outOfOrder = new OutOfOrderModel({
      windowSize: 5,
      reorderRate: 0.05,
      ...options.outOfOrder,
      seed: seeds[2]!,
    });

    this.snapshotCorruption = new SnapshotCorruptionModel({
      corruptionRate: 0.05,
      ...options.snapshotCorruption,
      seed: seeds[3]!,
    });

    this.feedDrop = new FeedDropModel({
      dropRate: 0,
      stallChance: 0.005,
      stallDurationMs: 3_000,
      ...options.feedDrop,
      seed: seeds[4]!,
    });

    this.disconnect = new DisconnectPatternModel({
      pattern: 'none',
      ...options.disconnect,
      seed: seeds[5]!,
    });

    this.storm = new StormModel({
      stormChance: 0.0005,
      ...options.storm,
      seed: seeds[6]!,
    });
  }

  /**
   * Applies chaos transformations to `event` at virtual time `nowMs`.
   *
   * Processing order:
   * 1. Feed stall check (FeedDropModel.shouldStall) — drops all events during a stall.
   * 2. Packet loss (PacketLossModel + FeedDropModel.shouldDropEvent).
   * 3. Snapshot corruption (SnapshotCorruptionModel.corrupt).
   * 4. Out-of-order buffering (OutOfOrderModel.push) — may delay or reorder events.
   * 5. Latency sampling (LatencyModel.sample) — records the delay for this batch.
   * 6. Disconnect and storm ticks.
   */
  inject(event: NormalizedMarketEvent, nowMs: number): ChaosResult {
    const stalled = this.feedDrop.shouldStall(nowMs);
    if (stalled) {
      const disconnectTriggered = this.disconnect.shouldDisconnect(nowMs);
      const stormTriggered = this.storm.tick(nowMs);
      return {
        events: [],
        dropped: true,
        delayMs: 0,
        disconnectTriggered,
        stormTriggered,
        stalled: true,
      };
    }

    const dropped = this.packetLoss.shouldDrop() || this.feedDrop.shouldDropEvent();
    if (dropped) {
      const disconnectTriggered = this.disconnect.shouldDisconnect(nowMs);
      const stormTriggered = this.storm.tick(nowMs);
      return {
        events: [],
        dropped: true,
        delayMs: 0,
        disconnectTriggered,
        stormTriggered,
        stalled: false,
      };
    }

    let transformed: NormalizedMarketEvent = event;
    if (event.type === 'orderBookSnapshot') {
      transformed = this.snapshotCorruption.corrupt(event as OrderBookSnapshot);
    }

    const delayMs = this.latency.sample();
    const released = this.releaseDueSnapshots(nowMs);
    const reordered = this.emitWithSnapshotDelay(transformed, nowMs, delayMs, released);

    const disconnectTriggered = this.disconnect.shouldDisconnect(nowMs);
    const stormTriggered = this.storm.tick(nowMs);

    return {
      events: reordered,
      dropped: false,
      delayMs,
      disconnectTriggered,
      stormTriggered,
      stalled: false,
    };
  }

  /**
   * Drains the out-of-order reorder buffer. Call after a simulated reconnect
   * or at end-of-stream to release any buffered events.
   */
  flush(): readonly NormalizedMarketEvent[] {
    const delayedReleased = this.delayedSnapshots
      .sort((a, b) => (
        a.releaseAtMs === b.releaseAtMs
          ? a.ordinal - b.ordinal
          : a.releaseAtMs - b.releaseAtMs
      ))
      .flatMap((entry) => this.outOfOrder.push(entry.event));

    this.delayedSnapshots = [];

    return [...delayedReleased, ...this.outOfOrder.flush()];
  }

  private releaseDueSnapshots(nowMs: number): readonly NormalizedMarketEvent[] {
    if (this.delayedSnapshots.length === 0) {
      return [];
    }

    const due = this.delayedSnapshots
      .filter((entry) => entry.releaseAtMs <= nowMs)
      .sort((a, b) => (
        a.releaseAtMs === b.releaseAtMs
          ? a.ordinal - b.ordinal
          : a.releaseAtMs - b.releaseAtMs
      ));

    if (due.length === 0) {
      return [];
    }

    const dueOrdinals = new Set(due.map((entry) => entry.ordinal));
    const retained = this.delayedSnapshots.filter((entry) => !dueOrdinals.has(entry.ordinal));
    this.delayedSnapshots = retained;

    return due.flatMap((entry) => this.outOfOrder.push(entry.event));
  }

  private emitWithSnapshotDelay(
    event: NormalizedMarketEvent,
    nowMs: number,
    delayMs: number,
    alreadyReleased: readonly NormalizedMarketEvent[],
  ): readonly NormalizedMarketEvent[] {
    if (event.type !== 'orderBookSnapshot' || delayMs <= 0) {
      return [...alreadyReleased, ...this.outOfOrder.push(event)];
    }

    this.delayedSnapshots.push({
      event,
      releaseAtMs: nowMs + delayMs,
      ordinal: this.nextDelayOrdinal++,
    });
    return alreadyReleased;
  }
}
