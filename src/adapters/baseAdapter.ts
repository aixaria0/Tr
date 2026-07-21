import type {
  AdapterConnectionState as AdapterConnectionStatusValue,
  FeedHealth,
  MarketDataChannel,
  MarketTrade,
  NormalizedSymbol,
  OrderBookDelta,
  OrderBookSnapshot,
} from '../types/market';

export interface AdapterCallbacks {
  onTrade?: (trade: MarketTrade) => void;
  onSnapshot?: (snapshot: OrderBookSnapshot) => void;
  onDelta?: (delta: OrderBookDelta) => void;
  onHealth?: (health: FeedHealth) => void;
  onError?: (error: Error) => void;
}

export interface AdapterConnectionState {
  readonly status: AdapterConnectionStatusValue;
  readonly healthy: boolean;
  readonly lastUpdatedAt: number;
  readonly lastConnectedAt?: number;
  readonly lastDisconnectedAt?: number;
  readonly lastError?: Error;
}

export interface ExchangeAdapter {
  connect(): Promise<void>;
  disconnect(): Promise<void>;
  subscribe(channel: MarketDataChannel, symbol: NormalizedSymbol): Promise<void>;
  unsubscribe(channel: MarketDataChannel, symbol: NormalizedSymbol): Promise<void>;
  getConnectionState(): AdapterConnectionState;
  getHealth(): FeedHealth | null;
  setCallbacks(callbacks: AdapterCallbacks): void;
  clearCallbacks(): void;
}

export abstract class BaseExchangeAdapter implements ExchangeAdapter {
  private callbacks: AdapterCallbacks = {};
  private readonly subscriptions = new Set<string>();
  private connectionState: AdapterConnectionState = {
    status: 'idle',
    healthy: false,
    lastUpdatedAt: Date.now(),
  };
  private health: FeedHealth | null = null;

  async connect(): Promise<void> {
    const { status } = this.connectionState;
    if (status === 'connected' || status === 'connecting') {
      return;
    }

    this.updateConnectionState({ status: 'connecting' });

    try {
      await this.doConnect();
      this.updateConnectionState({
        status: 'connected',
        healthy: true,
        lastConnectedAt: Date.now(),
        lastError: undefined,
      });
    } catch (error) {
      const normalizedError = this.toError(error);
      this.updateConnectionState({
        status: 'failed',
        healthy: false,
        lastError: normalizedError,
      });
      this.emitError(normalizedError);
      throw normalizedError;
    }
  }

  async disconnect(): Promise<void> {
    const { status } = this.connectionState;
    if (status === 'idle' || status === 'failed' || status === 'disconnected') {
      return;
    }

    try {
      await this.doDisconnect();
    } finally {
      this.subscriptions.clear();
      this.updateConnectionState({
        status: 'disconnected',
        healthy: false,
        lastDisconnectedAt: Date.now(),
      });
    }
  }

  async subscribe(channel: MarketDataChannel, symbol: NormalizedSymbol): Promise<void> {
    this.assertConnected('subscribe');

    const key = this.subscriptionKey(channel, symbol);
    if (this.subscriptions.has(key)) {
      return;
    }

    try {
      await this.doSubscribe(channel, symbol);
      this.subscriptions.add(key);
    } catch (error) {
      const normalizedError = this.toError(error);
      this.emitError(normalizedError);
      throw normalizedError;
    }
  }

  async unsubscribe(channel: MarketDataChannel, symbol: NormalizedSymbol): Promise<void> {
    this.assertConnected('unsubscribe');

    const key = this.subscriptionKey(channel, symbol);
    if (!this.subscriptions.has(key)) {
      return;
    }

    try {
      await this.doUnsubscribe(channel, symbol);
      this.subscriptions.delete(key);
    } catch (error) {
      const normalizedError = this.toError(error);
      this.emitError(normalizedError);
      throw normalizedError;
    }
  }

  getConnectionState(): AdapterConnectionState {
    return { ...this.connectionState };
  }

  getHealth(): FeedHealth | null {
    return this.health ? { ...this.health } : null;
  }

  setCallbacks(callbacks: AdapterCallbacks): void {
    this.callbacks = { ...callbacks };
  }

  clearCallbacks(): void {
    this.callbacks = {};
  }

  protected abstract doConnect(): Promise<void>;
  protected abstract doDisconnect(): Promise<void>;
  protected abstract doSubscribe(channel: MarketDataChannel, symbol: NormalizedSymbol): Promise<void>;
  protected abstract doUnsubscribe(channel: MarketDataChannel, symbol: NormalizedSymbol): Promise<void>;

  protected emitTrade(trade: MarketTrade): void {
    this.callbacks.onTrade?.(trade);
  }

  protected emitSnapshot(snapshot: OrderBookSnapshot): void {
    this.callbacks.onSnapshot?.(snapshot);
  }

  protected emitDelta(delta: OrderBookDelta): void {
    this.callbacks.onDelta?.(delta);
  }

  protected emitHealth(health: FeedHealth): void {
    this.health = health;
    this.callbacks.onHealth?.(health);
  }

  protected emitError(error: Error): void {
    this.callbacks.onError?.(error);
  }

  protected hasSubscription(channel: MarketDataChannel, symbol: NormalizedSymbol): boolean {
    return this.subscriptions.has(this.subscriptionKey(channel, symbol));
  }

  protected listSubscriptions(): readonly string[] {
    return Array.from(this.subscriptions);
  }

  protected updateConnectionState(next: Partial<AdapterConnectionState>): void {
    this.connectionState = {
      ...this.connectionState,
      ...next,
      lastUpdatedAt: Date.now(),
    };
  }

  private subscriptionKey(channel: MarketDataChannel, symbol: NormalizedSymbol): string {
    return `${channel}:${symbol}`;
  }

  private assertConnected(action: 'subscribe' | 'unsubscribe'): void {
    if (this.connectionState.status !== 'connected') {
      const error = new Error(`Cannot ${action} while adapter is in ${this.connectionState.status} state.`);
      this.emitError(error);
      throw error;
    }
  }

  private toError(error: unknown): Error {
    if (error instanceof Error) {
      return error;
    }

    return new Error(String(error));
  }
}
