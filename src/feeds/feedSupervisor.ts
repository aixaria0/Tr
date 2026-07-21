import type {
  ExchangeId,
  FeedHealth,
  MarketDataChannel,
  NormalizedMarketEvent,
  NormalizedSymbol,
  UnixTimestampMs,
} from '../types/market';
import { feedNormalizer, type FeedNormalizerInput } from './feedNormalizer';
import { FeedHealthMonitor, type FeedHealthMonitorOptions, type FeedReference } from './feedHealth';

export interface FeedSupervisorInput {
  readonly exchangeId: ExchangeId;
  readonly message: unknown;
  readonly receivedAt?: UnixTimestampMs;
}

export interface FeedSupervisorResult {
  readonly accepted: boolean;
  readonly event?: NormalizedMarketEvent;
  readonly health: FeedHealth;
  readonly error?: Error;
  readonly reason?: string;
}

export interface FeedSupervisorCallbacks {
  onEvent?: (event: NormalizedMarketEvent) => void;
  onHealth?: (health: FeedHealth) => void;
  onError?: (error: Error) => void;
  onDrop?: (result: FeedSupervisorResult) => void;
}

export interface FeedSupervisorOptions {
  readonly healthMonitorOptions?: FeedHealthMonitorOptions;
  readonly resolveSymbol?: FeedNormalizerInput['resolveSymbol'];
}

export class FeedSupervisor {
  private callbacks: FeedSupervisorCallbacks = {};
  private readonly healthMonitor: FeedHealthMonitor;
  private readonly resolveSymbol?: FeedNormalizerInput['resolveSymbol'];

  constructor(options: FeedSupervisorOptions = {}) {
    this.healthMonitor = new FeedHealthMonitor(options.healthMonitorOptions);
    this.resolveSymbol = options.resolveSymbol;
  }

  setCallbacks(callbacks: FeedSupervisorCallbacks): void {
    this.callbacks = { ...callbacks };
  }

  clearCallbacks(): void {
    this.callbacks = {};
  }

  ingest(input: FeedSupervisorInput): FeedSupervisorResult {
    const normalized = feedNormalizer({
      exchangeId: input.exchangeId,
      message: input.message,
      receivedAt: input.receivedAt,
      resolveSymbol: this.resolveSymbol,
    });

    if (!normalized.ok) {
      const reference = inferReference(input.exchangeId, input.message);
      const degradedHealth = this.healthMonitor.markDegraded(reference, normalized.error.message, input.receivedAt);
      const rejected: FeedSupervisorResult = {
        accepted: false,
        health: degradedHealth,
        error: normalized.error,
        reason: normalized.error.message,
      };
      this.emitRejected(rejected);
      return rejected;
    }

    const validation = this.healthMonitor.recordEvent(normalized.event);
    if (!validation.accepted) {
      const error = new Error(validation.reason ?? 'Feed event rejected.');
      const rejected: FeedSupervisorResult = {
        accepted: false,
        health: validation.health,
        event: normalized.event,
        error,
        reason: validation.reason,
      };
      this.emitRejected(rejected);
      return rejected;
    }

    const accepted: FeedSupervisorResult = {
      accepted: true,
      event: normalized.event,
      health: validation.health,
    };
    this.callbacks.onHealth?.(validation.health);
    this.callbacks.onEvent?.(normalized.event);
    return accepted;
  }

  recordReconnect(reference: FeedReference, message?: string): FeedHealth {
    const health = this.healthMonitor.recordReconnect(reference, message);
    this.callbacks.onHealth?.(health);
    return health;
  }

  markDisconnected(reference: FeedReference, message?: string): FeedHealth {
    const health = this.healthMonitor.markDisconnected(reference, message);
    this.callbacks.onHealth?.(health);
    return health;
  }

  checkStaleness(now?: UnixTimestampMs): readonly FeedHealth[] {
    const healthUpdates = this.healthMonitor.evaluateStaleness(now);
    for (const health of healthUpdates) {
      this.callbacks.onHealth?.(health);
    }
    return healthUpdates;
  }

  getAllHealth(): readonly FeedHealth[] {
    return this.healthMonitor.getAllHealth();
  }

  private emitRejected(result: FeedSupervisorResult): void {
    if (result.error !== undefined) {
      this.callbacks.onError?.(result.error);
    }
    this.callbacks.onHealth?.(result.health);
    this.callbacks.onDrop?.(result);
  }
}

function inferReference(exchangeId: ExchangeId, message: unknown): FeedReference {
  if (!isRecord(message)) {
    return { exchangeId, channel: 'orderBook' };
  }

  const rawType =
    readString(message, 'type') ??
    readString(message, 'eventType') ??
    readString(message, 'e') ??
    readString(message, 'channel') ??
    '';
  const normalizedType = rawType.toLowerCase();
  const channel: MarketDataChannel =
    normalizedType === 'trade' || normalizedType === 'match' || normalizedType === 'last_match' ? 'trades' : 'orderBook';

  const symbol = readString(message, 'symbol');
  return {
    exchangeId,
    channel,
    symbol: isNormalizedSymbol(symbol) ? symbol : undefined,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function readString(record: Record<string, unknown>, key: string): string | null {
  const value = record[key];
  return typeof value === 'string' ? value : null;
}

function isNormalizedSymbol(value: string | null): value is NormalizedSymbol {
  if (value === null) {
    return false;
  }
  return /^[A-Z0-9]+\/[A-Z0-9]+$/.test(value);
}

export type { FeedReference };
