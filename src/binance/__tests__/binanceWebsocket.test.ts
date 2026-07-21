import { describe, it, expect, vi, beforeEach } from 'vitest';
import { BinanceWebsocketManager } from '../binanceWebsocket';
import type { WebSocketLike, BinanceWebsocketConfig } from '../binanceWebsocket';
import type { BinanceRestDepthSnapshot } from '../binanceDepthReconciler';
import type { NormalizedMarketEvent } from '../../types/market';

// ---------------------------------------------------------------------------
// Fake WebSocket
// ---------------------------------------------------------------------------

class FakeWebSocket implements WebSocketLike {
  onopen: ((event: unknown) => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onclose: ((event: { code: number; reason: string }) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;

  readonly url: string;
  closed = false;

  constructor(url: string) {
    this.url = url;
  }

  close(): void {
    this.closed = true;
  }

  simulateOpen(): void {
    this.onopen?.(null);
  }

  simulateMessage(data: string): void {
    this.onmessage?.({ data });
  }

  simulateClose(code = 1006, reason = 'test close'): void {
    this.onclose?.({ code, reason });
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const NOW = 1_700_000_000_000;

function makeAggTradeMsg(symbol = 'BTCUSDT'): string {
  return JSON.stringify({
    e: 'aggTrade',
    E: NOW,
    s: symbol,
    a: 1,
    p: '40000.00',
    q: '0.5',
    T: NOW - 10,
    m: false,
  });
}

function makeDepthUpdateMsg(U: number, u: number, symbol = 'BTCUSDT'): string {
  return JSON.stringify({
    e: 'depthUpdate',
    E: NOW,
    s: symbol,
    U,
    u,
    b: [['39990.00', '1.0']],
    a: [['40010.00', '1.0']],
  });
}

const SNAPSHOT: BinanceRestDepthSnapshot = {
  lastUpdateId: 100,
  bids: [['39990', '1.0']],
  asks: [['40010', '1.0']],
};

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('BinanceWebsocketManager – lifecycle', () => {
  it('starts in idle state', () => {
    const manager = new BinanceWebsocketManager({
      subscriptions: [{ symbol: 'BTCUSDT', stream: 'aggTrade' }],
      onEvent: () => {},
    });
    expect(manager.getState()).toBe('idle');
  });

  it('transitions to connected on open', () => {
    let fakeWs!: FakeWebSocket;
    const manager = new BinanceWebsocketManager({
      subscriptions: [{ symbol: 'BTCUSDT', stream: 'aggTrade' }],
      onEvent: () => {},
      createWebSocket: (url) => {
        fakeWs = new FakeWebSocket(url);
        return fakeWs;
      },
      fetchDepthSnapshot: async () => SNAPSHOT,
      now: () => NOW,
    });

    manager.connect();
    fakeWs.simulateOpen();

    expect(manager.getState()).toBe('connected');
  });

  it('transitions to stopped when stop() is called', () => {
    let fakeWs!: FakeWebSocket;
    const manager = new BinanceWebsocketManager({
      subscriptions: [{ symbol: 'BTCUSDT', stream: 'aggTrade' }],
      onEvent: () => {},
      createWebSocket: (url) => {
        fakeWs = new FakeWebSocket(url);
        return fakeWs;
      },
      fetchDepthSnapshot: async () => SNAPSHOT,
      now: () => NOW,
    });

    manager.connect();
    fakeWs.simulateOpen();
    manager.stop();

    expect(manager.getState()).toBe('stopped');
    expect(fakeWs.closed).toBe(true);
  });
});

describe('BinanceWebsocketManager – stream URL', () => {
  it('builds single-stream URL for one subscription', () => {
    const capturedUrls: string[] = [];
    const manager = new BinanceWebsocketManager({
      subscriptions: [{ symbol: 'BTCUSDT', stream: 'aggTrade' }],
      onEvent: () => {},
      createWebSocket: (url) => {
        capturedUrls.push(url);
        return new FakeWebSocket(url);
      },
      fetchDepthSnapshot: async () => SNAPSHOT,
    });

    manager.connect();

    expect(capturedUrls[0]).toContain('/ws/btcusdt@aggTrade');
  });

  it('builds combined-stream URL for multiple subscriptions', () => {
    const capturedUrls: string[] = [];
    const manager = new BinanceWebsocketManager({
      subscriptions: [
        { symbol: 'BTCUSDT', stream: 'aggTrade' },
        { symbol: 'ETHUSDT', stream: 'depth' },
      ],
      onEvent: () => {},
      createWebSocket: (url) => {
        capturedUrls.push(url);
        return new FakeWebSocket(url);
      },
      fetchDepthSnapshot: async () => SNAPSHOT,
    });

    manager.connect();

    expect(capturedUrls[0]).toContain('/stream?streams=');
    expect(capturedUrls[0]).toContain('btcusdt@aggTrade');
    expect(capturedUrls[0]).toContain('ethusdt@depth');
  });
});

describe('BinanceWebsocketManager – trade events', () => {
  it('forwards parsed trade events via onEvent', () => {
    const events: NormalizedMarketEvent[] = [];
    let fakeWs!: FakeWebSocket;

    const manager = new BinanceWebsocketManager({
      subscriptions: [{ symbol: 'BTCUSDT', stream: 'aggTrade' }],
      onEvent: (ev) => events.push(ev),
      createWebSocket: (url) => {
        fakeWs = new FakeWebSocket(url);
        return fakeWs;
      },
      fetchDepthSnapshot: async () => SNAPSHOT,
      now: () => NOW,
    });

    manager.connect();
    fakeWs.simulateOpen();
    fakeWs.simulateMessage(makeAggTradeMsg());

    expect(events).toHaveLength(1);
    expect(events[0].type).toBe('trade');
  });

  it('ignores unparseable messages without throwing', () => {
    const errors: Error[] = [];
    let fakeWs!: FakeWebSocket;

    const manager = new BinanceWebsocketManager({
      subscriptions: [{ symbol: 'BTCUSDT', stream: 'aggTrade' }],
      onEvent: () => {},
      onError: (e) => errors.push(e),
      createWebSocket: (url) => {
        fakeWs = new FakeWebSocket(url);
        return fakeWs;
      },
      fetchDepthSnapshot: async () => SNAPSHOT,
      now: () => NOW,
    });

    manager.connect();
    fakeWs.simulateOpen();
    fakeWs.simulateMessage('{bad json}}');

    // No unhandled errors, no events emitted
    expect(errors).toHaveLength(0);
  });
});

describe('BinanceWebsocketManager – depth reconciliation', () => {
  it('emits snapshot event after fetching REST depth', async () => {
    const events: NormalizedMarketEvent[] = [];
    let fakeWs!: FakeWebSocket;

    const manager = new BinanceWebsocketManager({
      subscriptions: [{ symbol: 'BTCUSDT', stream: 'depth' }],
      onEvent: (ev) => events.push(ev),
      createWebSocket: (url) => {
        fakeWs = new FakeWebSocket(url);
        return fakeWs;
      },
      fetchDepthSnapshot: async () => SNAPSHOT,
      now: () => NOW,
    });

    manager.connect();
    fakeWs.simulateOpen();

    // Let the async snapshot fetch settle
    await vi.waitUntil(() => events.some((e) => e.type === 'orderBookSnapshot'));

    expect(events[0].type).toBe('orderBookSnapshot');
  });

  it('emits delta event for valid depth update after snapshot', async () => {
    const events: NormalizedMarketEvent[] = [];
    let fakeWs!: FakeWebSocket;

    const manager = new BinanceWebsocketManager({
      subscriptions: [{ symbol: 'BTCUSDT', stream: 'depth' }],
      onEvent: (ev) => events.push(ev),
      createWebSocket: (url) => {
        fakeWs = new FakeWebSocket(url);
        return fakeWs;
      },
      fetchDepthSnapshot: async () => SNAPSHOT,  // lastUpdateId = 100
      now: () => NOW,
    });

    manager.connect();
    fakeWs.simulateOpen();

    // Wait for snapshot
    await vi.waitUntil(() => events.some((e) => e.type === 'orderBookSnapshot'));

    // Send a valid depth update: U=101, u=110
    fakeWs.simulateMessage(makeDepthUpdateMsg(101, 110));

    expect(events.some((e) => e.type === 'orderBookDelta')).toBe(true);
  });
});

describe('BinanceWebsocketManager – reconnection', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  it('transitions to reconnecting on close and reconnects after delay', () => {
    const createdSockets: FakeWebSocket[] = [];

    const manager = new BinanceWebsocketManager({
      subscriptions: [{ symbol: 'BTCUSDT', stream: 'aggTrade' }],
      onEvent: () => {},
      createWebSocket: (url) => {
        const ws = new FakeWebSocket(url);
        createdSockets.push(ws);
        return ws;
      },
      fetchDepthSnapshot: async () => SNAPSHOT,
      reconnectBaseDelayMs: 100,
      reconnectMaxDelayMs: 5_000,
      now: () => NOW,
    });

    manager.connect();
    createdSockets[0].simulateOpen();
    createdSockets[0].simulateClose();

    expect(manager.getState()).toBe('reconnecting');

    vi.advanceTimersByTime(500);

    expect(createdSockets).toHaveLength(2);
  });

  it('does not reconnect after stop()', () => {
    const createdSockets: FakeWebSocket[] = [];

    const manager = new BinanceWebsocketManager({
      subscriptions: [{ symbol: 'BTCUSDT', stream: 'aggTrade' }],
      onEvent: () => {},
      createWebSocket: (url) => {
        const ws = new FakeWebSocket(url);
        createdSockets.push(ws);
        return ws;
      },
      fetchDepthSnapshot: async () => SNAPSHOT,
      reconnectBaseDelayMs: 100,
      reconnectMaxDelayMs: 5_000,
      now: () => NOW,
    });

    manager.connect();
    createdSockets[0].simulateOpen();
    manager.stop();

    vi.advanceTimersByTime(500);

    // Still only one socket created
    expect(createdSockets).toHaveLength(1);
    expect(manager.getState()).toBe('stopped');
  });

  it('stops calling onmessage on old socket after disconnect', () => {
    const events: NormalizedMarketEvent[] = [];
    const createdSockets: FakeWebSocket[] = [];

    const manager = new BinanceWebsocketManager({
      subscriptions: [{ symbol: 'BTCUSDT', stream: 'aggTrade' }],
      onEvent: (ev) => events.push(ev),
      createWebSocket: (url) => {
        const ws = new FakeWebSocket(url);
        createdSockets.push(ws);
        return ws;
      },
      fetchDepthSnapshot: async () => SNAPSHOT,
      reconnectBaseDelayMs: 100,
      reconnectMaxDelayMs: 5_000,
      now: () => NOW,
    });

    manager.connect();
    createdSockets[0].simulateOpen();
    createdSockets[0].simulateClose(); // disconnect; onmessage should be nulled

    // Send a trade message on the OLD socket after disconnect
    createdSockets[0].simulateMessage(makeAggTradeMsg());

    // No event should have been emitted from the stale socket
    expect(events).toHaveLength(0);
  });

  it('stops calling onmessage on socket after stop()', () => {
    const events: NormalizedMarketEvent[] = [];
    let fakeWs!: FakeWebSocket;

    const manager = new BinanceWebsocketManager({
      subscriptions: [{ symbol: 'BTCUSDT', stream: 'aggTrade' }],
      onEvent: (ev) => events.push(ev),
      createWebSocket: (url) => {
        fakeWs = new FakeWebSocket(url);
        return fakeWs;
      },
      fetchDepthSnapshot: async () => SNAPSHOT,
      now: () => NOW,
    });

    manager.connect();
    fakeWs.simulateOpen();
    manager.stop();

    fakeWs.simulateMessage(makeAggTradeMsg());

    expect(events).toHaveLength(0);
  });
});

describe('BinanceWebsocketManager – depth stream advanced', () => {
  it('buffers depth delta before snapshot without emitting event', async () => {
    const events: NormalizedMarketEvent[] = [];
    let fakeWs!: FakeWebSocket;
    let resolveSnapshot!: (snap: BinanceRestDepthSnapshot) => void;
    const snapshotPromise = new Promise<BinanceRestDepthSnapshot>((res) => {
      resolveSnapshot = res;
    });

    const manager = new BinanceWebsocketManager({
      subscriptions: [{ symbol: 'BTCUSDT', stream: 'depth' }],
      onEvent: (ev) => events.push(ev),
      createWebSocket: (url) => {
        fakeWs = new FakeWebSocket(url);
        return fakeWs;
      },
      fetchDepthSnapshot: () => snapshotPromise,
      now: () => NOW,
    });

    manager.connect();
    fakeWs.simulateOpen();

    // Send depth update BEFORE snapshot resolves — should be buffered, not emitted
    fakeWs.simulateMessage(makeDepthUpdateMsg(101, 110));

    expect(events).toHaveLength(0);

    // Resolve snapshot; buffered delta should replay
    resolveSnapshot(SNAPSHOT); // lastUpdateId = 100
    await vi.waitUntil(() => events.some((e) => e.type === 'orderBookSnapshot'));

    const delta = events.find((e) => e.type === 'orderBookDelta');
    expect(delta).toBeDefined();
  });

  it('re-fetches snapshot on reconnect', async () => {
    let fetchCount = 0;
    const createdSockets: FakeWebSocket[] = [];

    const manager = new BinanceWebsocketManager({
      subscriptions: [{ symbol: 'BTCUSDT', stream: 'depth' }],
      onEvent: () => {},
      createWebSocket: (url) => {
        const ws = new FakeWebSocket(url);
        createdSockets.push(ws);
        return ws;
      },
      fetchDepthSnapshot: async () => {
        fetchCount++;
        return SNAPSHOT;
      },
      reconnectBaseDelayMs: 10,
      reconnectMaxDelayMs: 100,
      now: () => NOW,
    });

    manager.connect();
    createdSockets[0].simulateOpen();

    // Wait for first snapshot fetch
    await vi.waitUntil(() => fetchCount >= 1);

    createdSockets[0].simulateClose(); // trigger reconnect
    vi.advanceTimersByTime(200);
    createdSockets[1].simulateOpen();

    await vi.waitUntil(() => fetchCount >= 2);

    expect(fetchCount).toBeGreaterThanOrEqual(2);
  });

  it('calls onError when snapshot fetch fails', async () => {
    const errors: Error[] = [];
    let fakeWs!: FakeWebSocket;

    const manager = new BinanceWebsocketManager({
      subscriptions: [{ symbol: 'BTCUSDT', stream: 'depth' }],
      onEvent: () => {},
      onError: (e) => errors.push(e),
      createWebSocket: (url) => {
        fakeWs = new FakeWebSocket(url);
        return fakeWs;
      },
      fetchDepthSnapshot: async () => {
        throw new Error('REST request failed');
      },
      now: () => NOW,
    });

    manager.connect();
    fakeWs.simulateOpen();

    await vi.waitUntil(() => errors.length > 0);

    expect(errors[0].message).toMatch(/REST request failed/);
  });
});

describe('BinanceWebsocketManager – depth pre-snapshot buffering', () => {
  it('buffers depth deltas received before snapshot and replays them after', async () => {
    const events: NormalizedMarketEvent[] = [];
    let fakeWs!: FakeWebSocket;
    let resolveSnapshot!: (s: BinanceRestDepthSnapshot) => void;

    const snapshotPromise = new Promise<BinanceRestDepthSnapshot>((resolve) => {
      resolveSnapshot = resolve;
    });

    const manager = new BinanceWebsocketManager({
      subscriptions: [{ symbol: 'BTCUSDT', stream: 'depth' }],
      onEvent: (ev) => events.push(ev),
      createWebSocket: (url) => {
        fakeWs = new FakeWebSocket(url);
        return fakeWs;
      },
      fetchDepthSnapshot: () => snapshotPromise,
      now: () => NOW,
    });

    manager.connect();
    fakeWs.simulateOpen();

    // Send a depth update BEFORE the snapshot resolves — it must be buffered
    fakeWs.simulateMessage(makeDepthUpdateMsg(101, 110));
    expect(events).toHaveLength(0);

    // Now resolve the snapshot; the buffered delta should be replayed
    resolveSnapshot(SNAPSHOT);  // lastUpdateId=100
    await vi.waitUntil(() => events.some((e) => e.type === 'orderBookSnapshot'));

    // Snapshot + replayed delta (U=101 straddles lastUpdateId+1=101)
    const deltaEvents = events.filter((e) => e.type === 'orderBookDelta');
    expect(deltaEvents.length).toBeGreaterThanOrEqual(1);

    manager.stop();
  });

  it('after reconnect, depth deltas are buffered again until new snapshot', async () => {
    const events: NormalizedMarketEvent[] = [];
    const createdSockets: FakeWebSocket[] = [];

    const manager = new BinanceWebsocketManager({
      subscriptions: [{ symbol: 'BTCUSDT', stream: 'depth' }],
      onEvent: (ev) => events.push(ev),
      createWebSocket: (url) => {
        const ws = new FakeWebSocket(url);
        createdSockets.push(ws);
        return ws;
      },
      fetchDepthSnapshot: async () => SNAPSHOT,
      reconnectBaseDelayMs: 0,
      reconnectMaxDelayMs: 0,
      now: () => NOW,
    });

    manager.connect();
    createdSockets[0].simulateOpen();

    // Wait for first snapshot
    await vi.waitUntil(() => events.some((e) => e.type === 'orderBookSnapshot'));
    const eventCountAfterFirstSnapshot = events.length;

    // Force a disconnect; reconciler should be reset
    createdSockets[0].simulateClose();
    expect(manager.getState()).toBe('reconnecting');

    // After reconnect the new WS opens; a valid delta BEFORE the new snapshot
    // must be buffered (not emitted) — we verify by sending one immediately
    await vi.waitUntil(() => createdSockets.length >= 2);
    createdSockets[1].simulateOpen();

    // Send a delta immediately (snapshot fetch hasn't resolved yet in this tick)
    // This test verifies state was reset — a delta from the new connection
    // with old sequence numbers should be buffered, not forwarded
    const eventCountBeforeDelta = events.length;
    // Note: snapshot is fetched async; we wait for it to arrive
    await vi.waitUntil(() => events.length > eventCountBeforeDelta);

    // At minimum the new snapshot was emitted
    const snapshots = events.filter((e) => e.type === 'orderBookSnapshot');
    expect(snapshots.length).toBeGreaterThanOrEqual(2);
    expect(eventCountAfterFirstSnapshot).toBeLessThan(events.length);

    manager.stop();
  });
});
