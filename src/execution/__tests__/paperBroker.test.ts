import { describe, it, expect, beforeEach, vi } from 'vitest';
import {
  PaperBroker,
  resetPositionCounter,
  type ClosedTrade,
  type FillEvent,
  type ExitEvent,
  type CancelEvent,
} from '../paperBroker';
import type { BrokerOrderRequest } from '../orderRouter';

// ---------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------

const SYM = 'BTC/USDT';
const NOW = 1_700_000_000_000;

/** Build a minimal market buy request. */
function marketBuy(
  clientOrderId: string,
  quantity = 1,
  overrides: Partial<BrokerOrderRequest> = {},
): BrokerOrderRequest {
  return {
    clientOrderId,
    symbol: SYM,
    side: 'buy',
    type: 'market',
    quantity,
    ...overrides,
  };
}

/** Build a minimal market sell request. */
function marketSell(
  clientOrderId: string,
  quantity = 1,
  overrides: Partial<BrokerOrderRequest> = {},
): BrokerOrderRequest {
  return { clientOrderId, symbol: SYM, side: 'sell', type: 'market', quantity, ...overrides };
}

/** Build a limit buy request. */
function limitBuy(
  clientOrderId: string,
  limitPrice: number,
  quantity = 1,
): BrokerOrderRequest {
  return { clientOrderId, symbol: SYM, side: 'buy', type: 'limit', quantity, limitPrice };
}

/** Build a limit sell request. */
function limitSell(
  clientOrderId: string,
  limitPrice: number,
  quantity = 1,
): BrokerOrderRequest {
  return { clientOrderId, symbol: SYM, side: 'sell', type: 'limit', quantity, limitPrice };
}

function makeBroker(partialFillFraction?: number) {
  let t = NOW;
  const clock = () => t++;
  const broker = new PaperBroker({ partialFillFraction }, clock);
  return { broker, clock: () => t };
}

beforeEach(() => {
  resetPositionCounter();
});

// ---------------------------------------------------------------------------
// 1. placeOrder – market orders
// ---------------------------------------------------------------------------

describe('PaperBroker – market order placement', () => {
  it('accepts a market order and returns accepted: true', async () => {
    const { broker } = makeBroker();
    const result = await broker.placeOrder(marketBuy('o1'));
    expect(result.accepted).toBe(true);
    expect(result.clientOrderId).toBe('o1');
  });

  it('stores the order with status open', async () => {
    const { broker } = makeBroker();
    await broker.placeOrder(marketBuy('o1'));
    expect(broker.getOrder('o1')?.status).toBe('open');
  });

  it('fills a market order on the next tick', async () => {
    const { broker } = makeBroker();
    await broker.placeOrder(marketBuy('o1'));
    broker.tick(50_000, undefined, NOW);
    expect(broker.getOrder('o1')?.status).toBe('filled');
    expect(broker.getOrder('o1')?.avgFillPrice).toBe(50_000);
  });

  it('fills a market sell on tick', async () => {
    const { broker } = makeBroker();
    await broker.placeOrder(marketSell('o1'));
    broker.tick(49_000, undefined, NOW);
    expect(broker.getOrder('o1')?.status).toBe('filled');
  });

  it('emits a fill event with isFinal true for full fill', async () => {
    const { broker } = makeBroker();
    const fills: FillEvent[] = [];
    broker.on('fill', (e) => fills.push(e));
    await broker.placeOrder(marketBuy('o1', 2));
    broker.tick(50_000, undefined, NOW);
    expect(fills).toHaveLength(1);
    expect(fills[0].isFinal).toBe(true);
    expect(fills[0].filledQuantity).toBe(2);
    expect(fills[0].cumFilledQuantity).toBe(2);
  });

  it('opens a position after a full fill', async () => {
    const { broker } = makeBroker();
    await broker.placeOrder(marketBuy('o1', 3));
    broker.tick(50_000, undefined, NOW);
    expect(broker.getOpenPositions()).toHaveLength(1);
    expect(broker.getOpenPositions()[0].entryPrice).toBe(50_000);
    expect(broker.getOpenPositions()[0].side).toBe('long');
  });

  it('short position side is set correctly', async () => {
    const { broker } = makeBroker();
    await broker.placeOrder(marketSell('o1'));
    broker.tick(50_000, undefined, NOW);
    expect(broker.getOpenPositions()[0].side).toBe('short');
  });
});

// ---------------------------------------------------------------------------
// 2. Limit orders
// ---------------------------------------------------------------------------

describe('PaperBroker – limit orders', () => {
  it('does not fill a buy limit when price is above the limit', async () => {
    const { broker } = makeBroker();
    await broker.placeOrder(limitBuy('o1', 49_000));
    broker.tick(50_000, undefined, NOW);
    expect(broker.getOrder('o1')?.status).toBe('open');
  });

  it('fills a buy limit when price equals the limit', async () => {
    const { broker } = makeBroker();
    await broker.placeOrder(limitBuy('o1', 49_000));
    broker.tick(49_000, undefined, NOW);
    expect(broker.getOrder('o1')?.status).toBe('filled');
  });

  it('fills a buy limit when price drops below the limit', async () => {
    const { broker } = makeBroker();
    await broker.placeOrder(limitBuy('o1', 49_000));
    broker.tick(48_500, undefined, NOW);
    expect(broker.getOrder('o1')?.status).toBe('filled');
  });

  it('fills a sell limit when price rises to or above the limit', async () => {
    const { broker } = makeBroker();
    await broker.placeOrder(limitSell('o1', 51_000));
    broker.tick(51_000, undefined, NOW);
    expect(broker.getOrder('o1')?.status).toBe('filled');
  });

  it('does not fill a sell limit when price is below the limit', async () => {
    const { broker } = makeBroker();
    await broker.placeOrder(limitSell('o1', 51_000));
    broker.tick(50_000, undefined, NOW);
    expect(broker.getOrder('o1')?.status).toBe('open');
  });

  it('limit orders fill at the limit price, not the tick price', async () => {
    const { broker } = makeBroker();
    await broker.placeOrder(limitBuy('o1', 49_000));
    broker.tick(48_000, undefined, NOW); // below limit
    expect(broker.getOrder('o1')?.avgFillPrice).toBe(49_000);
  });
});

// ---------------------------------------------------------------------------
// 3. Partial fills
// ---------------------------------------------------------------------------

describe('PaperBroker – partial fills', () => {
  it('partially fills an order when fillFraction < 1', async () => {
    const { broker } = makeBroker(0.5);
    await broker.placeOrder(marketBuy('o1', 10));
    broker.tick(50_000, undefined, NOW);
    expect(broker.getOrder('o1')?.status).toBe('partiallyFilled');
    expect(broker.getOrder('o1')?.filledQuantity).toBeCloseTo(5);
  });

  it('emits a fill with isFinal false on partial fill', async () => {
    const { broker } = makeBroker(0.5);
    const fills: FillEvent[] = [];
    broker.on('fill', (e) => fills.push(e));
    await broker.placeOrder(marketBuy('o1', 10));
    broker.tick(50_000, undefined, NOW);
    expect(fills[0].isFinal).toBe(false);
  });

  it('completes the fill across two ticks', async () => {
    const { broker } = makeBroker(0.5);
    await broker.placeOrder(marketBuy('o1', 10));
    broker.tick(50_000, undefined, NOW);
    broker.tick(50_000, undefined, NOW + 1);
    expect(broker.getOrder('o1')?.status).toBe('filled');
    expect(broker.getOrder('o1')?.filledQuantity).toBeCloseTo(10);
  });

  it('opens a position only after the order is fully filled', async () => {
    const { broker } = makeBroker(0.5);
    await broker.placeOrder(marketBuy('o1', 10));
    broker.tick(50_000, undefined, NOW);
    expect(broker.getOpenPositions()).toHaveLength(0);
    broker.tick(50_000, undefined, NOW + 1);
    expect(broker.getOpenPositions()).toHaveLength(1);
  });

  it('computes weighted-average fill price across partial fills', async () => {
    const { broker } = makeBroker(0.5);
    await broker.placeOrder(marketBuy('o1', 10));
    broker.tick(50_000, undefined, NOW);      // fills 5 @ 50_000
    broker.tick(51_000, undefined, NOW + 1);  // fills 5 @ 51_000
    // avg = (50_000 × 5 + 51_000 × 5) / 10 = 50_500
    expect(broker.getOrder('o1')?.avgFillPrice).toBeCloseTo(50_500);
  });

  it('rejects a partialFillFraction ≤ 0', () => {
    expect(() => new PaperBroker({ partialFillFraction: 0 })).toThrow();
  });

  it('rejects a partialFillFraction > 1', () => {
    expect(() => new PaperBroker({ partialFillFraction: 1.1 })).toThrow();
  });
});

// ---------------------------------------------------------------------------
// 4. Cancellation
// ---------------------------------------------------------------------------

describe('PaperBroker – cancellation', () => {
  it('cancels an open order', async () => {
    const { broker } = makeBroker();
    await broker.placeOrder(limitBuy('o1', 49_000));
    await broker.cancelOrder('o1');
    expect(broker.getOrder('o1')?.status).toBe('cancelled');
  });

  it('emits a cancel event', async () => {
    const { broker } = makeBroker();
    const cancels: CancelEvent[] = [];
    broker.on('cancel', (e) => cancels.push(e));
    await broker.placeOrder(limitBuy('o1', 49_000));
    await broker.cancelOrder('o1');
    expect(cancels).toHaveLength(1);
    expect(cancels[0].clientOrderId).toBe('o1');
  });

  it('does not fill a cancelled order on tick', async () => {
    const { broker } = makeBroker();
    await broker.placeOrder(limitBuy('o1', 49_000));
    await broker.cancelOrder('o1');
    broker.tick(48_000, undefined, NOW);
    expect(broker.getOrder('o1')?.status).toBe('cancelled');
    expect(broker.getOpenPositions()).toHaveLength(0);
  });

  it('silently ignores cancellation of an already-filled order', async () => {
    const { broker } = makeBroker();
    await broker.placeOrder(marketBuy('o1'));
    broker.tick(50_000, undefined, NOW);
    await expect(broker.cancelOrder('o1')).resolves.toBeUndefined();
    expect(broker.getOrder('o1')?.status).toBe('filled');
  });

  it('silently ignores cancellation of an unknown order', async () => {
    const { broker } = makeBroker();
    await expect(broker.cancelOrder('unknown')).resolves.toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// 5. Stop-loss exit
// ---------------------------------------------------------------------------

describe('PaperBroker – stop-loss exit', () => {
  it('closes a long position when price falls to the stop', async () => {
    const { broker } = makeBroker();
    const exits: ExitEvent[] = [];
    broker.on('exit', (e) => exits.push(e));
    await broker.placeOrder(marketBuy('o1', 1, { stopLossPrice: 48_000 }));
    broker.tick(50_000, undefined, NOW);     // fill at 50_000
    broker.tick(48_000, undefined, NOW + 1); // stop hit
    expect(exits).toHaveLength(1);
    expect(exits[0].reason).toBe('stopLoss');
    expect(exits[0].exitPrice).toBe(48_000);
  });

  it('PnL is negative when stop-loss fires below entry', async () => {
    const { broker } = makeBroker();
    const exits: ExitEvent[] = [];
    broker.on('exit', (e) => exits.push(e));
    await broker.placeOrder(marketBuy('o1', 1, { stopLossPrice: 48_000 }));
    broker.tick(50_000, undefined, NOW);
    broker.tick(48_000, undefined, NOW + 1);
    expect(exits[0].pnl).toBeCloseTo(-2_000);
  });

  it('closes a short position when price rises to the stop', async () => {
    const { broker } = makeBroker();
    const exits: ExitEvent[] = [];
    broker.on('exit', (e) => exits.push(e));
    await broker.placeOrder(marketSell('o1', 1, { stopLossPrice: 52_000 }));
    broker.tick(50_000, undefined, NOW);
    broker.tick(52_000, undefined, NOW + 1);
    expect(exits[0].reason).toBe('stopLoss');
    expect(exits[0].pnl).toBeCloseTo(-2_000);
  });

  it('removes the position from open positions after stop exit', async () => {
    const { broker } = makeBroker();
    await broker.placeOrder(marketBuy('o1', 1, { stopLossPrice: 48_000 }));
    broker.tick(50_000, undefined, NOW);
    broker.tick(48_000, undefined, NOW + 1);
    expect(broker.getOpenPositions()).toHaveLength(0);
  });

  it('adds the trade to history after stop exit', async () => {
    const { broker } = makeBroker();
    await broker.placeOrder(marketBuy('o1', 1, { stopLossPrice: 48_000 }));
    broker.tick(50_000, undefined, NOW);
    broker.tick(48_000, undefined, NOW + 1);
    expect(broker.getTradeHistory()).toHaveLength(1);
    expect(broker.getTradeHistory()[0].reason).toBe('stopLoss');
  });
});

// ---------------------------------------------------------------------------
// 6. Take-profit exit
// ---------------------------------------------------------------------------

describe('PaperBroker – take-profit exit', () => {
  it('closes a long position when price reaches take-profit', async () => {
    const { broker } = makeBroker();
    const exits: ExitEvent[] = [];
    broker.on('exit', (e) => exits.push(e));
    await broker.placeOrder(marketBuy('o1', 1, { takeProfitPrice: 55_000 }));
    broker.tick(50_000, undefined, NOW);
    broker.tick(55_000, undefined, NOW + 1);
    expect(exits[0].reason).toBe('takeProfit');
    expect(exits[0].pnl).toBeCloseTo(5_000);
  });

  it('closes a short position at take-profit below entry', async () => {
    const { broker } = makeBroker();
    const exits: ExitEvent[] = [];
    broker.on('exit', (e) => exits.push(e));
    await broker.placeOrder(marketSell('o1', 1, { takeProfitPrice: 45_000 }));
    broker.tick(50_000, undefined, NOW);
    broker.tick(45_000, undefined, NOW + 1);
    expect(exits[0].reason).toBe('takeProfit');
    expect(exits[0].pnl).toBeCloseTo(5_000);
  });

  it('take-profit exit fills at the configured price', async () => {
    const { broker } = makeBroker();
    const exits: ExitEvent[] = [];
    broker.on('exit', (e) => exits.push(e));
    await broker.placeOrder(marketBuy('o1', 1, { takeProfitPrice: 55_000 }));
    broker.tick(50_000, undefined, NOW);
    broker.tick(56_000, undefined, NOW + 1); // price overshoots
    expect(exits[0].exitPrice).toBe(55_000);
  });
});

// ---------------------------------------------------------------------------
// 7. Trailing stop exit
// ---------------------------------------------------------------------------

describe('PaperBroker – trailing stop exit', () => {
  it('activates and fires a fixedPercent trailing stop on a long', async () => {
    const { broker } = makeBroker();
    const exits: ExitEvent[] = [];
    broker.on('exit', (e) => exits.push(e));

    await broker.placeOrder(
      marketBuy('o1', 1, {
        trailingStop: {
          method: 'fixedPercent',
          activationThresholdPercent: 1, // activates after 1 % gain
          trailPercent: 2,               // trails 2 % below peak
          breakEvenMigration: false,
        },
      }),
    );
    broker.tick(50_000, undefined, NOW);       // entry at 50_000
    broker.tick(51_000, undefined, NOW + 1);   // +2 % → activates, peak=51_000, stop=49_980
    broker.tick(49_980, undefined, NOW + 2);   // stop hit (51_000 × 0.98 = 49_980)
    expect(exits).toHaveLength(1);
    expect(exits[0].reason).toBe('trailingStop');
  });

  it('trailing stop does not fire while price is above the stop', async () => {
    const { broker } = makeBroker();
    const exits: ExitEvent[] = [];
    broker.on('exit', (e) => exits.push(e));

    await broker.placeOrder(
      marketBuy('o1', 1, {
        trailingStop: {
          method: 'fixedPercent',
          activationThresholdPercent: 1,
          trailPercent: 2,
          breakEvenMigration: false,
        },
      }),
    );
    broker.tick(50_000, undefined, NOW);
    broker.tick(51_000, undefined, NOW + 1);
    broker.tick(50_500, undefined, NOW + 2); // above stop, no exit
    expect(exits).toHaveLength(0);
  });

  it('trailing stop tightens as price rises', async () => {
    const { broker } = makeBroker();
    await broker.placeOrder(
      marketBuy('o1', 1, {
        trailingStop: {
          method: 'fixedPercent',
          activationThresholdPercent: 0.5,
          trailPercent: 1,
          breakEvenMigration: false,
        },
      }),
    );
    broker.tick(50_000, undefined, NOW);     // entry
    broker.tick(50_300, undefined, NOW + 1); // activates; stop ≈ 49_797
    broker.tick(52_000, undefined, NOW + 2); // peak moves up; stop ≈ 51_480
    // stop should be at 52_000 × 0.99 = 51_480 — fire below that
    const exits: ExitEvent[] = [];
    broker.on('exit', (e) => exits.push(e));
    broker.tick(51_480, undefined, NOW + 3);
    expect(exits).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// 8. Multiple positions
// ---------------------------------------------------------------------------

describe('PaperBroker – multiple concurrent positions', () => {
  it('tracks two independent positions', async () => {
    const { broker } = makeBroker();
    await broker.placeOrder({ ...marketBuy('o1'), symbol: 'BTC/USDT' });
    await broker.placeOrder({ ...marketBuy('o2'), symbol: 'ETH/USDT' });
    broker.tick(50_000, undefined, NOW);
    expect(broker.getOpenPositions()).toHaveLength(2);
  });

  it('stops only affect their own position', async () => {
    const { broker } = makeBroker();
    const exits: ExitEvent[] = [];
    broker.on('exit', (e) => exits.push(e));

    await broker.placeOrder(
      marketBuy('o1', 1, { symbol: 'BTC/USDT', stopLossPrice: 48_000 }),
    );
    await broker.placeOrder(
      marketBuy('o2', 1, { symbol: 'ETH/USDT', stopLossPrice: 1_500 }),
    );
    broker.tick(50_000, undefined, NOW);      // fills both
    broker.tick(48_000, undefined, NOW + 1);  // only BTC stop hit
    expect(exits).toHaveLength(1);
    expect(exits[0].symbol).toBe('BTC/USDT');
  });
});

// ---------------------------------------------------------------------------
// 9. BrokerAdapter interface (onOrderUpdate / offOrderUpdate)
// ---------------------------------------------------------------------------

describe('PaperBroker – BrokerAdapter update callbacks', () => {
  it('calls onOrderUpdate listeners on fill', async () => {
    const { broker } = makeBroker();
    const updates = vi.fn();
    broker.onOrderUpdate(updates);
    await broker.placeOrder(marketBuy('o1'));
    broker.tick(50_000, undefined, NOW);
    expect(updates).toHaveBeenCalledWith(
      expect.objectContaining({ clientOrderId: 'o1', status: 'filled' }),
    );
  });

  it('stops calling removed listeners', async () => {
    const { broker } = makeBroker();
    const updates = vi.fn();
    broker.onOrderUpdate(updates);
    broker.offOrderUpdate(updates);
    await broker.placeOrder(marketBuy('o1'));
    broker.tick(50_000, undefined, NOW);
    expect(updates).not.toHaveBeenCalled();
  });

  it('calls onOrderUpdate with cancelled status on cancel', async () => {
    const { broker } = makeBroker();
    const updates = vi.fn();
    broker.onOrderUpdate(updates);
    await broker.placeOrder(limitBuy('o1', 49_000));
    await broker.cancelOrder('o1');
    expect(updates).toHaveBeenCalledWith(
      expect.objectContaining({ clientOrderId: 'o1', status: 'cancelled' }),
    );
  });
});

// ---------------------------------------------------------------------------
// 10. Trade history
// ---------------------------------------------------------------------------

describe('PaperBroker – trade history', () => {
  it('returns an empty history initially', () => {
    const { broker } = makeBroker();
    expect(broker.getTradeHistory()).toHaveLength(0);
  });

  it('records a trade after any exit', async () => {
    const { broker } = makeBroker();
    await broker.placeOrder(marketBuy('o1', 1, { takeProfitPrice: 55_000 }));
    broker.tick(50_000, undefined, NOW);
    broker.tick(55_000, undefined, NOW + 1);
    const history = broker.getTradeHistory();
    expect(history).toHaveLength(1);
    expect(history[0].pnl).toBeCloseTo(5_000);
  });

  it('getTradeHistory returns a copy (mutation does not affect internal state)', async () => {
    const { broker } = makeBroker();
    await broker.placeOrder(marketBuy('o1', 1, { takeProfitPrice: 55_000 }));
    broker.tick(50_000, undefined, NOW);
    broker.tick(55_000, undefined, NOW + 1);
    const h1 = broker.getTradeHistory() as ClosedTrade[];
    h1.push({} as ClosedTrade);
    expect(broker.getTradeHistory()).toHaveLength(1);
  });
});
