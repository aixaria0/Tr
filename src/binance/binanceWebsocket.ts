import type { NormalizedMarketEvent, NormalizedSymbol, UnixTimestampMs } from '../types/market';
import { parseBinanceFrame, BINANCE_KNOWN_QUOTES } from './binanceStreamParser';
import {
  BinanceDepthReconciler,
  type BinanceRestDepthSnapshot,
  type PendingDelta,
} from './binanceDepthReconciler';
import type { OrderBookDelta } from '../types/market';

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

export type BinanceStreamType = 'aggTrade' | 'depth';

export interface BinanceStreamSubscription {
  readonly symbol: string;         // e.g. 'BTCUSDT'
  readonly stream: BinanceStreamType;
}

export interface BinanceWebsocketConfig {
  readonly subscriptions: readonly BinanceStreamSubscription[];

  /** Callback invoked for every normalised market event. */
  readonly onEvent: (event: NormalizedMarketEvent) => void;

  /** Optional error callback. */
  readonly onError?: (error: Error) => void;

  /** Override the depth snapshot fetcher (useful in tests). */
  readonly fetchDepthSnapshot?: (symbol: string) => Promise<BinanceRestDepthSnapshot>;

  /** Override the WebSocket constructor (useful in tests). */
  readonly createWebSocket?: (url: string) => WebSocketLike;

  /** Base WebSocket URL.  Defaults to wss://stream.binance.com:9443 */
  readonly wsBaseUrl?: string;

  /** Base REST URL for depth snapshots.  Defaults to https://api.binance.com */
  readonly restBaseUrl?: string;

  /** Initial reconnect delay in ms.  Defaults to 1 000. */
  readonly reconnectBaseDelayMs?: number;

  /** Maximum reconnect delay in ms.  Defaults to 30 000. */
  readonly reconnectMaxDelayMs?: number;

  /** Injectable clock. */
  readonly now?: () => UnixTimestampMs;
}

export type BinanceWebsocketState =
  | 'idle'
  | 'connecting'
  | 'connected'
  | 'reconnecting'
  | 'stopped';

/** Minimal WebSocket surface used internally – compatible with the browser/Node WebSocket API. */
export interface WebSocketLike {
  onopen: ((event: unknown) => void) | null;
  onmessage: ((event: { data: string }) => void) | null;
  onclose: ((event: { code: number; reason: string }) => void) | null;
  onerror: ((event: unknown) => void) | null;
  close(): void;
}

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const DEFAULT_WS_BASE_URL = 'wss://stream.binance.com:9443';
const DEFAULT_REST_BASE_URL = 'https://api.binance.com';
const DEFAULT_RECONNECT_BASE_DELAY_MS = 1_000;
const DEFAULT_RECONNECT_MAX_DELAY_MS = 30_000;
const DEPTH_STREAM_SUFFIX = '@depth';
const TRADE_STREAM_SUFFIX = '@aggTrade';

// ---------------------------------------------------------------------------
// BinanceWebsocketManager
// ---------------------------------------------------------------------------

/**
 * Manages a single Binance combined-stream WebSocket connection for a set of
 * subscriptions.  Handles:
 *  - Combined-stream URL construction
 *  - Automatic reconnection with exponential backoff
 *  - Depth reconciliation (buffer → REST snapshot → apply deltas)
 *  - Forwarding normalised market events via `onEvent`
 */
export class BinanceWebsocketManager {
  private readonly config: Required<
    Pick<
      BinanceWebsocketConfig,
      | 'onEvent'
      | 'reconnectBaseDelayMs'
      | 'reconnectMaxDelayMs'
      | 'wsBaseUrl'
      | 'restBaseUrl'
      | 'now'
    >
  > &
    Pick<BinanceWebsocketConfig, 'onError' | 'fetchDepthSnapshot' | 'createWebSocket'> & {
      readonly subscriptions: readonly BinanceStreamSubscription[];
    };

  private state: BinanceWebsocketState = 'idle';
  private ws: WebSocketLike | null = null;
  private reconnectAttempt = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private stopped = false;
  /**
   * Incremented each time a new WebSocket connection is opened.
   * Used to discard snapshot fetches that complete after a disconnect.
   */
  private connectionGeneration = 0;

  /** Per-symbol depth reconcilers */
  private readonly reconcilers = new Map<string, BinanceDepthReconciler>();

  constructor(config: BinanceWebsocketConfig) {
    this.config = {
      subscriptions: config.subscriptions,
      onEvent: config.onEvent,
      onError: config.onError,
      fetchDepthSnapshot: config.fetchDepthSnapshot,
      createWebSocket: config.createWebSocket,
      wsBaseUrl: config.wsBaseUrl ?? DEFAULT_WS_BASE_URL,
      restBaseUrl: config.restBaseUrl ?? DEFAULT_REST_BASE_URL,
      reconnectBaseDelayMs: config.reconnectBaseDelayMs ?? DEFAULT_RECONNECT_BASE_DELAY_MS,
      reconnectMaxDelayMs: config.reconnectMaxDelayMs ?? DEFAULT_RECONNECT_MAX_DELAY_MS,
      now: config.now ?? (() => Date.now()),
    };
  }

  // ---------------------------------------------------------------------------
  // Public API
  // ---------------------------------------------------------------------------

  /** Begin connecting. */
  connect(): void {
    if (this.stopped) {
      return;
    }
    this.state = 'connecting';
    this.openConnection();
  }

  /** Permanently close the connection and suppress reconnects. */
  stop(): void {
    this.stopped = true;
    this.state = 'stopped';
    this.clearReconnectTimer();
    if (this.ws) {
      // Null handlers before closing so no stale messages are processed.
      this.ws.onopen = null;
      this.ws.onmessage = null;
      this.ws.onclose = null;
      this.ws.onerror = null;
      this.ws.close();
      this.ws = null;
    }
  }

  getState(): BinanceWebsocketState {
    return this.state;
  }

  // ---------------------------------------------------------------------------
  // Connection lifecycle
  // ---------------------------------------------------------------------------

  private openConnection(): void {
    const url = this.buildStreamUrl();
    const generation = ++this.connectionGeneration;
    const ws = this.config.createWebSocket
      ? this.config.createWebSocket(url)
      : this.createNativeWebSocket(url);

    this.ws = ws;

    ws.onopen = () => {
      this.state = 'connected';
      this.reconnectAttempt = 0;
      this.initDepthReconcilers(generation);
    };

    ws.onmessage = ({ data }) => {
      this.handleMessage(data);
    };

    ws.onclose = ({ code, reason }) => {
      if (this.stopped) {
        return;
      }
      // Detach handlers from this socket before handing off to avoid processing
      // any messages the underlying transport delivers after the close event.
      ws.onmessage = null;
      ws.onerror = null;
      this.handleDisconnect(`WebSocket closed (code=${code} reason=${reason})`);
    };

    ws.onerror = (event) => {
      if (this.stopped) {
        return;
      }
      const error = event instanceof Error ? event : new Error('WebSocket error');
      this.config.onError?.(error);
    };
  }

  private handleDisconnect(reason: string): void {
    this.ws = null;
    this.state = 'reconnecting';

    // Reset all depth reconcilers so they re-sync on reconnect
    for (const reconciler of this.reconcilers.values()) {
      reconciler.reset();
    }

    const delay = this.computeReconnectDelay();
    this.reconnectTimer = setTimeout(() => {
      if (!this.stopped) {
        this.reconnectAttempt += 1;
        this.openConnection();
      }
    }, delay);

    this.config.onError?.(new Error(`Reconnecting in ${delay}ms: ${reason}`));
  }

  // ---------------------------------------------------------------------------
  // Message handling
  // ---------------------------------------------------------------------------

  private handleMessage(raw: string): void {
    const receivedAt = this.config.now();
    const result = parseBinanceFrame(raw, receivedAt);

    if (!result.ok) {
      return;
    }

    const event = result.event;

    if (event.type === 'orderBookDelta') {
      this.handleDepthUpdate(event, receivedAt, result.binancePu);
      return;
    }

    this.config.onEvent(event);
  }

  private handleDepthUpdate(delta: OrderBookDelta, receivedAt: UnixTimestampMs, binancePu?: number): void {
    const key = delta.symbol;
    const reconciler = this.reconcilers.get(key);

    if (!reconciler) {
      return;
    }

    const pending: PendingDelta = {
      // The parser sets previousSequenceNumber = raw.U - 1, so
      // previousSequenceNumber + 1 recovers raw.U (the first update ID in the
      // Binance event).  We fall back to sequenceNumber (raw.u) when the field
      // is absent, which treats the delta as a single-update event.
      firstUpdateId: delta.previousSequenceNumber !== undefined
        ? delta.previousSequenceNumber + 1
        : delta.sequenceNumber,
      finalUpdateId: delta.sequenceNumber,
      previousFinalUpdateId: binancePu,
      changes: delta.changes,
      sourceTimestamp: delta.sourceTimestamp,
      receivedAt,
    };

    const reconcilerEvent = reconciler.enqueueDelta(pending);

    if (reconcilerEvent === null) {
      return;
    }

    if (reconcilerEvent.type === 'snapshot') {
      this.config.onEvent(reconcilerEvent.event);
    } else if (reconcilerEvent.type === 'delta') {
      this.config.onEvent(reconcilerEvent.event);
    }
    // 'drop' events are discarded silently
  }

  // ---------------------------------------------------------------------------
  // Depth reconciliation bootstrap
  // ---------------------------------------------------------------------------

  private initDepthReconcilers(generation: number): void {
    const depthSymbols = this.config.subscriptions
      .filter((s) => s.stream === 'depth')
      .map((s) => s.symbol);

    for (const venueSymbol of depthSymbols) {
      const normalizedSymbol = this.venueToNormalized(venueSymbol);
      if (normalizedSymbol === null) {
        continue;
      }

      if (!this.reconcilers.has(normalizedSymbol)) {
        this.reconcilers.set(normalizedSymbol, new BinanceDepthReconciler(normalizedSymbol, { now: this.config.now }));
      }

      this.fetchAndApplySnapshot(venueSymbol, normalizedSymbol, generation).catch((error: unknown) => {
        const err = error instanceof Error ? error : new Error('Depth snapshot fetch failed');
        this.config.onError?.(err);
      });
    }
  }

  private async fetchAndApplySnapshot(venueSymbol: string, normalizedSymbol: string, generation: number): Promise<void> {
    const snapshot = await this.fetchDepthSnapshot(venueSymbol);
    const reconciler = this.reconcilers.get(normalizedSymbol);

    // Bail if the manager was stopped or the connection was replaced before the
    // snapshot arrived — applying a stale snapshot would corrupt the new session.
    if (!reconciler || this.stopped || this.connectionGeneration !== generation) {
      return;
    }

    const events = reconciler.applySnapshot(snapshot);
    for (const ev of events) {
      if (ev.type === 'snapshot') {
        this.config.onEvent(ev.event);
      } else if (ev.type === 'delta') {
        this.config.onEvent(ev.event);
      }
    }
  }

  private async fetchDepthSnapshot(symbol: string): Promise<BinanceRestDepthSnapshot> {
    if (this.config.fetchDepthSnapshot) {
      return this.config.fetchDepthSnapshot(symbol);
    }

    const url = `${this.config.restBaseUrl}/api/v3/depth?symbol=${symbol}&limit=1000`;
    const response = await fetch(url);
    if (!response.ok) {
      throw new Error(`Depth snapshot request failed: HTTP ${response.status}`);
    }

    return response.json() as Promise<BinanceRestDepthSnapshot>;
  }

  // ---------------------------------------------------------------------------
  // Utilities
  // ---------------------------------------------------------------------------

  private buildStreamUrl(): string {
    const streams = this.config.subscriptions.map((sub) => {
      const lower = sub.symbol.toLowerCase();
      return sub.stream === 'aggTrade'
        ? `${lower}${TRADE_STREAM_SUFFIX}`
        : `${lower}${DEPTH_STREAM_SUFFIX}`;
    });

    if (streams.length === 1) {
      return `${this.config.wsBaseUrl}/ws/${streams[0]}`;
    }

    return `${this.config.wsBaseUrl}/stream?streams=${streams.join('/')}`;
  }

  private computeReconnectDelay(): number {
    const base = this.config.reconnectBaseDelayMs;
    const max = this.config.reconnectMaxDelayMs;
    const jitter = Math.random() * base;
    return Math.min(base * 2 ** this.reconnectAttempt + jitter, max);
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private createNativeWebSocket(url: string): WebSocketLike {
    // Node 22+ has a global WebSocket; fall back to require for older versions.
    // In production this runs server-side so we expect a global WebSocket to exist.
    if (typeof WebSocket !== 'undefined') {
      return new WebSocket(url) as unknown as WebSocketLike;
    }

    throw new Error(
      'No WebSocket implementation found. Provide `createWebSocket` in BinanceWebsocketConfig.',
    );
  }

  private venueToNormalized(venueSymbol: string): NormalizedSymbol | null {
    const upper = venueSymbol.toUpperCase();

    for (const quote of BINANCE_KNOWN_QUOTES) {
      if (upper.endsWith(quote)) {
        const base = upper.slice(0, upper.length - quote.length);
        if (base.length > 0) {
          return `${base}/${quote}` as NormalizedSymbol;
        }
      }
    }

    return null;
  }
}
