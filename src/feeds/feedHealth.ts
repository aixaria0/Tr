import type {
  ExchangeId,
  FeedHealth,
  MarketDataChannel,
  NormalizedMarketEvent,
  NormalizedSymbol,
  UnixTimestampMs,
} from '../types/market';

export interface FeedReference {
  readonly exchangeId: ExchangeId;
  readonly channel: MarketDataChannel;
  readonly symbol?: NormalizedSymbol;
}

export interface FeedHealthMonitorOptions {
  readonly staleAfterMs?: Partial<Record<MarketDataChannel, number>>;
  readonly now?: () => UnixTimestampMs;
}

export interface FeedValidationResult {
  readonly accepted: boolean;
  readonly health: FeedHealth;
  readonly reason?: string;
}

interface FeedState {
  health: FeedHealth;
  staleAfterMs: number;
  lastEventAt: UnixTimestampMs;
  lastSnapshotAt?: UnixTimestampMs;
  lastSequence?: number;
  reconnectCount: number;
  invalidEvents: number;
  messageCount: number;
}

const DEFAULT_STALE_AFTER_MS: Record<MarketDataChannel, number> = {
  trades: 15_000,
  orderBook: 5_000,
};

export class FeedHealthMonitor {
  private readonly states = new Map<string, FeedState>();
  private readonly now: () => UnixTimestampMs;
  private readonly staleAfterMs: Record<MarketDataChannel, number>;

  constructor(options: FeedHealthMonitorOptions = {}) {
    this.now = options.now ?? (() => Date.now());
    this.staleAfterMs = {
      trades: options.staleAfterMs?.trades ?? DEFAULT_STALE_AFTER_MS.trades,
      orderBook: options.staleAfterMs?.orderBook ?? DEFAULT_STALE_AFTER_MS.orderBook,
    };
  }

  recordEvent(event: NormalizedMarketEvent): FeedValidationResult {
    const channel = event.type === 'trade' ? 'trades' : 'orderBook';
    const reference: FeedReference = {
      exchangeId: event.exchangeId,
      channel,
      symbol: event.symbol,
    };
    const state = this.getOrCreateState(reference);
    const observedAt = this.now();
    state.lastEventAt = observedAt;
    state.messageCount += 1;

    const validation = this.validateSequence(state, event);
    if (validation !== null) {
      state.invalidEvents += 1;
      state.health = {
        ...state.health,
        status: 'degraded',
        message: validation,
        messageCount: state.messageCount,
        errorCount: state.invalidEvents,
        reconnectCount: state.reconnectCount,
        lastMessageAt: state.lastEventAt,
        sequenceNumber: event.sequenceNumber,
        sourceTimestamp: event.sourceTimestamp,
        observedAt,
      };
      return { accepted: false, health: { ...state.health }, reason: validation };
    }

    if (event.type === 'orderBookSnapshot') {
      state.lastSnapshotAt = state.lastEventAt;
    }

    const eventSequence = event.sequenceNumber;
    if (eventSequence !== undefined) {
      state.lastSequence = eventSequence;
    }

    state.health = {
      ...state.health,
      status: 'healthy',
      message: undefined,
      messageCount: state.messageCount,
      errorCount: state.invalidEvents,
      reconnectCount: state.reconnectCount,
      lastMessageAt: state.lastEventAt,
      sequenceNumber: eventSequence,
      sourceTimestamp: event.sourceTimestamp,
      observedAt,
    };

    return { accepted: true, health: { ...state.health } };
  }

  recordReconnect(reference: FeedReference, message = 'Feed reconnecting'): FeedHealth {
    const state = this.getOrCreateState(reference);
    state.reconnectCount += 1;
    state.health = {
      ...state.health,
      status: 'recovering',
      message,
      messageCount: state.messageCount,
      errorCount: state.invalidEvents,
      reconnectCount: state.reconnectCount,
      lastMessageAt: state.lastEventAt,
      observedAt: this.now(),
    };
    return { ...state.health };
  }

  markDisconnected(reference: FeedReference, message = 'Feed disconnected'): FeedHealth {
    const state = this.getOrCreateState(reference);
    state.health = {
      ...state.health,
      status: 'disconnected',
      message,
      messageCount: state.messageCount,
      errorCount: state.invalidEvents,
      reconnectCount: state.reconnectCount,
      lastMessageAt: state.lastEventAt,
      observedAt: this.now(),
    };
    return { ...state.health };
  }

  markDegraded(reference: FeedReference, message: string, observedAt?: UnixTimestampMs): FeedHealth {
    const state = this.getOrCreateState(reference);
    const effectiveObservedAt = observedAt ?? this.now();
    const lastEventAt = effectiveObservedAt > state.lastEventAt ? effectiveObservedAt : state.lastEventAt;
    state.lastEventAt = lastEventAt;
    state.messageCount += 1;
    state.invalidEvents += 1;
    state.health = {
      ...state.health,
      status: 'degraded',
      message,
      messageCount: state.messageCount,
      errorCount: state.invalidEvents,
      reconnectCount: state.reconnectCount,
      lastMessageAt: lastEventAt,
      observedAt: lastEventAt,
    };
    return { ...state.health };
  }

  evaluateStaleness(now = this.now()): readonly FeedHealth[] {
    const stale: FeedHealth[] = [];
    for (const state of this.states.values()) {
      if (state.health.status === 'disconnected') {
        continue;
      }

      if (now - state.lastEventAt > state.staleAfterMs) {
        state.health = {
          ...state.health,
          status: 'stale',
          message: 'Feed appears stale.',
          messageCount: state.messageCount,
          errorCount: state.invalidEvents,
          reconnectCount: state.reconnectCount,
          lastMessageAt: state.lastEventAt,
          observedAt: now,
        };
        stale.push({ ...state.health });
      }
    }
    return stale;
  }

  getHealth(reference: FeedReference): FeedHealth | null {
    const state = this.states.get(feedKey(reference));
    return state === undefined ? null : { ...state.health };
  }

  getAllHealth(): readonly FeedHealth[] {
    return Array.from(this.states.values(), (state) => ({ ...state.health }));
  }

  private getOrCreateState(reference: FeedReference): FeedState {
    const key = feedKey(reference);
    const existing = this.states.get(key);
    if (existing !== undefined) {
      return existing;
    }

    const now = this.now();
    const created: FeedState = {
      health: {
        exchangeId: reference.exchangeId,
        channel: reference.channel,
        symbol: reference.symbol,
        status: 'disconnected',
        messageCount: 0,
        errorCount: 0,
        reconnectCount: 0,
        lastMessageAt: now,
        observedAt: now,
        staleAfterMs: this.staleAfterMs[reference.channel],
      },
      staleAfterMs: this.staleAfterMs[reference.channel],
      lastEventAt: now,
      reconnectCount: 0,
      invalidEvents: 0,
      messageCount: 0,
    };
    this.states.set(key, created);
    return created;
  }

  private validateSequence(state: FeedState, event: NormalizedMarketEvent): string | null {
    if (event.type === 'trade') {
      if (event.sequenceNumber !== undefined && state.lastSequence !== undefined && event.sequenceNumber <= state.lastSequence) {
        return 'Trade sequence regression detected.';
      }
      return null;
    }

    if (event.type === 'orderBookSnapshot') {
      if (state.lastSequence !== undefined && event.sequenceNumber <= state.lastSequence) {
        return 'Order book snapshot sequence regression detected.';
      }
      return null;
    }

    if (state.lastSnapshotAt === undefined) {
      return 'Order book delta received before snapshot.';
    }

    if (state.lastSequence === undefined) {
      return null;
    }

    if (event.previousSequenceNumber !== undefined && event.previousSequenceNumber !== state.lastSequence) {
      return 'Order book delta previous sequence mismatch.';
    }

    if (event.sequenceNumber !== state.lastSequence + 1) {
      return 'Order book delta sequence gap detected.';
    }

    return null;
  }
}

function feedKey(reference: FeedReference): string {
  return `${reference.exchangeId}:${reference.channel}:${reference.symbol ?? '*'}`;
}
