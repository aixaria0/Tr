import { describe, it, expect } from 'vitest';
import { BinanceDepthReconciler } from '../binanceDepthReconciler';
import type { BinanceRestDepthSnapshot, PendingDelta } from '../binanceDepthReconciler';

const SYMBOL = 'BTC/USDT' as const;
const NOW = 1_700_000_000_000;

function makeSnapshot(lastUpdateId: number, overrides: Partial<BinanceRestDepthSnapshot> = {}): BinanceRestDepthSnapshot {
  return {
    lastUpdateId,
    bids: [['40000', '1.0'], ['39990', '2.0']],
    asks: [['40010', '1.5'], ['40020', '0.5']],
    ...overrides,
  };
}

function makeDelta(firstUpdateId: number, finalUpdateId: number, overrides: Partial<PendingDelta> = {}): PendingDelta {
  return {
    firstUpdateId,
    finalUpdateId,
    changes: [
      { side: 'bid', price: 40000, quantity: 1.5 },
      { side: 'ask', price: 40010, quantity: 0 },  // removal
    ],
    sourceTimestamp: NOW,
    receivedAt: NOW,
    ...overrides,
  };
}

describe('BinanceDepthReconciler – before snapshot', () => {
  it('buffers deltas without emitting events', () => {
    const r = new BinanceDepthReconciler(SYMBOL, { now: () => NOW });

    const result = r.enqueueDelta(makeDelta(1, 10));
    expect(result).toBeNull();

    const result2 = r.enqueueDelta(makeDelta(11, 20));
    expect(result2).toBeNull();
  });
});

describe('BinanceDepthReconciler – applySnapshot', () => {
  it('emits a snapshot event with the correct book levels', () => {
    const r = new BinanceDepthReconciler(SYMBOL, { now: () => NOW });
    const events = r.applySnapshot(makeSnapshot(100));

    expect(events).toHaveLength(1);
    expect(events[0].type).toBe('snapshot');
    if (events[0].type !== 'snapshot') return;

    const snap = events[0].event;
    expect(snap.sequenceNumber).toBe(100);
    expect(snap.bids[0].price).toBe(40000);
    expect(snap.bids[0].quantity).toBe(1.0);
    expect(snap.asks[0].price).toBe(40010);
  });

  it('discards stale buffered deltas (u <= lastUpdateId)', () => {
    const r = new BinanceDepthReconciler(SYMBOL, { now: () => NOW });

    // Enqueue a delta that is entirely behind the snapshot
    r.enqueueDelta(makeDelta(1, 50));

    const events = r.applySnapshot(makeSnapshot(100));

    // Only the snapshot event, stale delta is dropped
    expect(events).toHaveLength(1);
  });

  it('replays valid buffered deltas that span the snapshot boundary', () => {
    const r = new BinanceDepthReconciler(SYMBOL, { now: () => NOW });

    // This delta straddles: finalUpdateId=110 > lastUpdateId=100
    r.enqueueDelta(makeDelta(98, 110));

    const events = r.applySnapshot(makeSnapshot(100));

    // Snapshot + replayed delta
    expect(events).toHaveLength(2);
    expect(events[0].type).toBe('snapshot');
    expect(events[1].type).toBe('delta');
  });
});

describe('BinanceDepthReconciler – live deltas', () => {
  it('applies a sequential delta and updates the book', () => {
    const r = new BinanceDepthReconciler(SYMBOL, { now: () => NOW });
    r.applySnapshot(makeSnapshot(100));

    const result = r.enqueueDelta(makeDelta(101, 110));

    expect(result).not.toBeNull();
    expect(result?.type).toBe('delta');

    // Bid 40000 quantity updated to 1.5
    const bids = r.getBids();
    const updatedBid = bids.find((b) => b.price === 40000);
    expect(updatedBid?.quantity).toBe(1.5);

    // Ask 40010 removed (quantity 0)
    const asks = r.getAsks();
    expect(asks.find((a) => a.price === 40010)).toBeUndefined();
  });

  it('drops a stale delta (finalUpdateId already seen)', () => {
    const r = new BinanceDepthReconciler(SYMBOL, { now: () => NOW });
    r.applySnapshot(makeSnapshot(100));

    const result = r.enqueueDelta(makeDelta(50, 99));

    expect(result?.type).toBe('drop');
  });

  it('drops a delta with a sequence gap', () => {
    const r = new BinanceDepthReconciler(SYMBOL, { now: () => NOW });
    r.applySnapshot(makeSnapshot(100));

    // After snapshot lastUpdateId=100, next expected U=101; we skip to U=200
    const result = r.enqueueDelta(makeDelta(200, 210));

    expect(result?.type).toBe('drop');
  });

  it('advances lastUpdateId across successive deltas', () => {
    const r = new BinanceDepthReconciler(SYMBOL, { now: () => NOW });
    r.applySnapshot(makeSnapshot(100));

    r.enqueueDelta(makeDelta(101, 110));
    const result = r.enqueueDelta(makeDelta(111, 120));

    expect(result?.type).toBe('delta');
    if (result?.type !== 'delta') return;
    expect(result.event.sequenceNumber).toBe(120);
  });
});

describe('BinanceDepthReconciler – maxDepth', () => {
  it('respects maxDepth when returning bids/asks', () => {
    const r = new BinanceDepthReconciler(SYMBOL, { maxDepth: 1, now: () => NOW });
    r.applySnapshot(makeSnapshot(100));

    expect(r.getBids()).toHaveLength(1);
    expect(r.getAsks()).toHaveLength(1);
  });
});

describe('BinanceDepthReconciler – reset', () => {
  it('clears state after reset', () => {
    const r = new BinanceDepthReconciler(SYMBOL, { now: () => NOW });
    r.applySnapshot(makeSnapshot(100));

    r.reset();

    // Enqueue a delta — should buffer again (no snapshot applied)
    const result = r.enqueueDelta(makeDelta(101, 110));
    expect(result).toBeNull();

    expect(r.getBids()).toHaveLength(0);
    expect(r.getAsks()).toHaveLength(0);
  });
});

describe('BinanceDepthReconciler – first delta boundary', () => {
  it('accepts first delta exactly at boundary (U == lastUpdateId+1)', () => {
    const r = new BinanceDepthReconciler(SYMBOL, { now: () => NOW });
    r.applySnapshot(makeSnapshot(100));

    // U=101 = lastUpdateId+1, u=101: exact single-step boundary delta
    const result = r.enqueueDelta(makeDelta(101, 101));
    expect(result?.type).toBe('delta');
  });

  it('drops first delta when u == lastUpdateId (cannot satisfy U <= lastUpdateId+1 <= u)', () => {
    const r = new BinanceDepthReconciler(SYMBOL, { now: () => NOW });
    r.applySnapshot(makeSnapshot(100));

    // u=100 = lastUpdateId, so lastUpdateId+1=101 > u — stale
    const result = r.enqueueDelta(makeDelta(99, 100));
    expect(result?.type).toBe('drop');
  });

  it('drops first delta when U > lastUpdateId+1 (gap before any update is applied)', () => {
    const r = new BinanceDepthReconciler(SYMBOL, { now: () => NOW });
    r.applySnapshot(makeSnapshot(100));

    // U=103 > lastUpdateId+1=101: gap on the very first delta
    const result = r.enqueueDelta(makeDelta(103, 110));
    expect(result?.type).toBe('drop');
    if (result?.type !== 'drop') return;
    expect(result.reason).toContain('first delta');
  });
});

describe('BinanceDepthReconciler – pu continuity (futures streams)', () => {
  it('accepts second delta when pu matches previous finalUpdateId', () => {
    const r = new BinanceDepthReconciler(SYMBOL, { now: () => NOW });
    r.applySnapshot(makeSnapshot(100));

    r.enqueueDelta(makeDelta(101, 110));  // first delta, lastUpdateId becomes 110

    // Second delta with pu=110 (matches prev u)
    const result = r.enqueueDelta({
      ...makeDelta(111, 120),
      previousFinalUpdateId: 110,
    });
    expect(result?.type).toBe('delta');
  });

  it('drops second delta when pu does not match previous finalUpdateId', () => {
    const r = new BinanceDepthReconciler(SYMBOL, { now: () => NOW });
    r.applySnapshot(makeSnapshot(100));

    r.enqueueDelta(makeDelta(101, 110));  // lastUpdateId becomes 110

    // pu=109 ≠ 110: continuity violation
    const result = r.enqueueDelta({
      ...makeDelta(111, 120),
      previousFinalUpdateId: 109,
    });
    expect(result?.type).toBe('drop');
    if (result?.type !== 'drop') return;
    expect(result.reason).toContain('pu');
  });

  it('falls back to U check when pu is absent (spot stream)', () => {
    const r = new BinanceDepthReconciler(SYMBOL, { now: () => NOW });
    r.applySnapshot(makeSnapshot(100));

    r.enqueueDelta(makeDelta(101, 110));  // lastUpdateId becomes 110

    // No pu field — uses U continuity check; U=112 ≠ 111 → gap
    const result = r.enqueueDelta(makeDelta(112, 120));
    expect(result?.type).toBe('drop');
    if (result?.type !== 'drop') return;
    expect(result.reason).toContain('Sequence gap');
  });
});

// ---------------------------------------------------------------------------
// Extended tests for Binance local order book rules
// ---------------------------------------------------------------------------

describe('BinanceDepthReconciler – snapshot buffering', () => {
  it('buffers multiple deltas before snapshot and replays valid ones', () => {
    const r = new BinanceDepthReconciler(SYMBOL, { now: () => NOW });

    // Buffer deltas before snapshot arrives
    r.enqueueDelta(makeDelta(1, 50));    // stale (u=50 <= lastUpdateId=100 after snapshot)
    r.enqueueDelta(makeDelta(51, 100)); // stale (u=100 <= 100)
    r.enqueueDelta(makeDelta(98, 110)); // straddles → first valid delta
    r.enqueueDelta(makeDelta(111, 120)); // sequential after first

    const events = r.applySnapshot(makeSnapshot(100));

    // snapshot + two valid replayed deltas
    expect(events).toHaveLength(3);
    expect(events[0].type).toBe('snapshot');
    expect(events[1].type).toBe('delta');
    expect(events[2].type).toBe('delta');
    if (events[2].type !== 'delta') return;
    expect(events[2].event.sequenceNumber).toBe(120);
  });

  it('drops buffered delta with u exactly equal to lastUpdateId (stale boundary)', () => {
    const r = new BinanceDepthReconciler(SYMBOL, { now: () => NOW });

    r.enqueueDelta(makeDelta(90, 100)); // u=100 === lastUpdateId → stale

    const events = r.applySnapshot(makeSnapshot(100));

    expect(events).toHaveLength(1); // snapshot only
    expect(events[0].type).toBe('snapshot');
  });

  it('replays first valid buffered delta when u === lastUpdateId + 1 (lower boundary)', () => {
    const r = new BinanceDepthReconciler(SYMBOL, { now: () => NOW });

    r.enqueueDelta(makeDelta(101, 101)); // U=101, u=101; first valid point

    const events = r.applySnapshot(makeSnapshot(100));

    expect(events).toHaveLength(2);
    expect(events[1].type).toBe('delta');
  });

  it('detects a gap in buffered deltas during replay', () => {
    const r = new BinanceDepthReconciler(SYMBOL, { now: () => NOW });

    r.enqueueDelta(makeDelta(98, 102));  // straddles → first delta applied
    r.enqueueDelta(makeDelta(105, 110)); // gap: U=105, expected 103

    const events = r.applySnapshot(makeSnapshot(100));

    // snapshot + first delta applied; second is a gap → emitted as 'drop'
    expect(events).toHaveLength(3);
    expect(events[0].type).toBe('snapshot');
    expect(events[1].type).toBe('delta');
    expect(events[2].type).toBe('drop');
    if (events[2].type !== 'drop') return;
    expect(events[2].reason).toMatch(/gap/i);
  });

  it('drops all buffered deltas when none span the snapshot boundary', () => {
    const r = new BinanceDepthReconciler(SYMBOL, { now: () => NOW });

    // All deltas have U > lastUpdateId + 1 — gap right after snapshot
    r.enqueueDelta(makeDelta(103, 110));
    r.enqueueDelta(makeDelta(111, 120));

    const events = r.applySnapshot(makeSnapshot(100));

    // snapshot + two gap-drops
    expect(events).toHaveLength(3);
    expect(events[0].type).toBe('snapshot');
    expect(events[1].type).toBe('drop');
    expect(events[2].type).toBe('drop');
  });
});

describe('BinanceDepthReconciler – gap detection (live stream)', () => {
  it('drops first live delta when U > lastUpdateId + 1 (gap after snapshot)', () => {
    const r = new BinanceDepthReconciler(SYMBOL, { now: () => NOW });
    r.applySnapshot(makeSnapshot(100));

    // Gap: expected U=101, got U=103
    const result = r.enqueueDelta(makeDelta(103, 110));

    expect(result?.type).toBe('drop');
    if (result?.type !== 'drop') return;
    expect(result.reason).toMatch(/sequence gap.*first delta/i);
  });

  it('drops live delta with u === lastUpdateId (stale boundary)', () => {
    const r = new BinanceDepthReconciler(SYMBOL, { now: () => NOW });
    r.applySnapshot(makeSnapshot(100));

    // u=100 === lastUpdateId=100 → stale
    const result = r.enqueueDelta(makeDelta(95, 100));

    expect(result?.type).toBe('drop');
    if (result?.type !== 'drop') return;
    expect(result.reason).toMatch(/stale/i);
  });

  it('enforces strict continuity after first delta is applied', () => {
    const r = new BinanceDepthReconciler(SYMBOL, { now: () => NOW });
    r.applySnapshot(makeSnapshot(100));

    r.enqueueDelta(makeDelta(101, 110)); // first delta applied

    // Now U must be 111
    const gap = r.enqueueDelta(makeDelta(115, 120));
    expect(gap?.type).toBe('drop');
    if (gap?.type !== 'drop') return;
    expect(gap.reason).toMatch(/sequence gap/i);
  });

  it('accepts the next delta with U == prev_u + 1 (strict continuity)', () => {
    const r = new BinanceDepthReconciler(SYMBOL, { now: () => NOW });
    r.applySnapshot(makeSnapshot(100));

    r.enqueueDelta(makeDelta(101, 110));

    const result = r.enqueueDelta(makeDelta(111, 120));
    expect(result?.type).toBe('delta');
  });
});

describe('BinanceDepthReconciler – reconnect reset cycle', () => {
  it('full reset + re-snapshot cycle works correctly', () => {
    const r = new BinanceDepthReconciler(SYMBOL, { now: () => NOW });

    // First cycle
    r.enqueueDelta(makeDelta(101, 110));
    r.applySnapshot(makeSnapshot(100));
    r.enqueueDelta(makeDelta(111, 120));

    // Simulate reconnect
    r.reset();

    // After reset: everything should be blank
    expect(r.getBids()).toHaveLength(0);
    expect(r.getAsks()).toHaveLength(0);

    // Buffer new deltas
    expect(r.enqueueDelta(makeDelta(501, 510))).toBeNull();

    // Apply new snapshot and replay
    const events = r.applySnapshot(makeSnapshot(500));
    expect(events).toHaveLength(2); // snapshot + replayed delta
    expect(events[0].type).toBe('snapshot');
    expect(events[1].type).toBe('delta');

    // Continue with live deltas
    const live = r.enqueueDelta(makeDelta(511, 520));
    expect(live?.type).toBe('delta');
  });
});
