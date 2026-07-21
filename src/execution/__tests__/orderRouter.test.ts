import { describe, it, expect, beforeEach, vi } from 'vitest';
import { OrderRouter, type RouterOrderRequest } from '../orderRouter';
import { PaperBroker, resetPositionCounter } from '../paperBroker';
import type { RiskConfig, RiskSessionState } from '../riskManager';

// ---------------------------------------------------------------------------
// Shared fixtures
// ---------------------------------------------------------------------------

const SYM = 'BTC/USDT';
const NOW = 1_700_000_000_000;

const riskConfig: RiskConfig = {
  mode: 'paper',
  maxRiskPerTradeFraction: 0.02,
  dailyLossLimitFraction: 0.05,
  accountEquity: 10_000,
  maxConcurrentPositions: 5,
  cooldownAfterLossMs: 0,
  minConvictionScore: 60,
};

const cleanState: RiskSessionState = {
  openPositionCount: 0,
  dailyRealizedLoss: 0,
  lastLossAt: null,
};

const goodRiskInput: RouterOrderRequest['riskInput'] = {
  side: 'long',
  notional: 100,
  convictionScore: 75,
  feedHealthy: true,
};

const goodRequest: RouterOrderRequest = {
  symbol: SYM,
  side: 'buy',
  type: 'market',
  quantity: 0.002,
  riskInput: goodRiskInput,
};

function makeRouter(stateOverride?: Partial<RiskSessionState>) {
  let t = NOW;
  const clock = () => t++;
  const broker = new PaperBroker({}, clock);
  const state = { ...cleanState, ...stateOverride };
  const router = new OrderRouter(
    'paper',
    riskConfig,
    () => state,
    broker,
    clock,
  );
  return { broker, router, clock };
}

beforeEach(() => {
  resetPositionCounter();
});

// ---------------------------------------------------------------------------
// 1. Risk denial
// ---------------------------------------------------------------------------

describe('OrderRouter – risk denial', () => {
  it('returns riskDenied when feed is unhealthy', async () => {
    const { router } = makeRouter();
    const record = await router.route({
      ...goodRequest,
      riskInput: { ...goodRiskInput, feedHealthy: false },
    });
    expect(record.state).toBe('riskDenied');
    expect(record.riskDecision.allowed).toBe(false);
    expect(record.riskDecision.rule).toBe('feedDegraded');
  });

  it('does not forward the order to the broker on denial', async () => {
    const { router, broker } = makeRouter();
    const spy = vi.spyOn(broker, 'placeOrder');
    await router.route({
      ...goodRequest,
      riskInput: { ...goodRiskInput, feedHealthy: false },
    });
    expect(spy).not.toHaveBeenCalled();
  });

  it('denied record has null brokerRequest and brokerResult', async () => {
    const { router } = makeRouter();
    const record = await router.route({
      ...goodRequest,
      riskInput: { ...goodRiskInput, convictionScore: 0 },
    });
    expect(record.brokerRequest).toBeNull();
    expect(record.brokerResult).toBeNull();
  });

  it('denied record has a non-null clientOrderId', async () => {
    const { router } = makeRouter();
    const record = await router.route({
      ...goodRequest,
      riskInput: { ...goodRiskInput, feedHealthy: false },
    });
    expect(typeof record.clientOrderId).toBe('string');
    expect(record.clientOrderId.length).toBeGreaterThan(0);
  });
});

// ---------------------------------------------------------------------------
// 2. Successful submission
// ---------------------------------------------------------------------------

describe('OrderRouter – successful submission', () => {
  it('returns state submitted after broker accepts the order', async () => {
    const { router } = makeRouter();
    const record = await router.route(goodRequest);
    expect(record.state).toBe('submitted');
  });

  it('attaches a clientOrderId to the broker request', async () => {
    const { router } = makeRouter();
    const record = await router.route(goodRequest);
    expect(record.brokerRequest?.clientOrderId).toBe(record.clientOrderId);
  });

  it('brokerResult.accepted is true on success', async () => {
    const { router } = makeRouter();
    const record = await router.route(goodRequest);
    expect(record.brokerResult?.accepted).toBe(true);
  });

  it('forwards symbol, side, type, quantity to broker', async () => {
    const { router } = makeRouter();
    const record = await router.route(goodRequest);
    expect(record.brokerRequest).toMatchObject({
      symbol: SYM,
      side: 'buy',
      type: 'market',
      quantity: 0.002,
    });
  });

  it('riskDecision is present and allowed', async () => {
    const { router } = makeRouter();
    const record = await router.route(goodRequest);
    expect(record.riskDecision.allowed).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// 3. Client order ID uniqueness
// ---------------------------------------------------------------------------

describe('OrderRouter – client order ID', () => {
  it('generates unique IDs for successive orders within the same router', async () => {
    const { router } = makeRouter();
    const r1 = await router.route(goodRequest);
    const r2 = await router.route(goodRequest);
    expect(r1.clientOrderId).not.toBe(r2.clientOrderId);
  });

  it('each router instance starts its own counter from 1', async () => {
    // Two fresh router instances both produce sequence number 1 for their
    // first order (counters are instance-local, not global).
    const clock = () => NOW;
    const b1 = new PaperBroker({}, clock);
    const b2 = new PaperBroker({}, clock);
    const r1 = new OrderRouter('paper', riskConfig, () => cleanState, b1, clock);
    const r2 = new OrderRouter('paper', riskConfig, () => cleanState, b2, clock);
    const rec1 = await r1.route(goodRequest);
    const rec2 = await r2.route(goodRequest);
    expect(rec1.clientOrderId).toBe(rec2.clientOrderId);
    r1.dispose();
    r2.dispose();
  });

  it('client order ID starts with ARIA-', async () => {
    const { router } = makeRouter();
    const record = await router.route(goodRequest);
    expect(record.clientOrderId).toMatch(/^ARIA-/);
  });
});

// ---------------------------------------------------------------------------
// 4. Order state machine – fill transitions
// ---------------------------------------------------------------------------

describe('OrderRouter – state machine: fill', () => {
  it('transitions to filled when broker fires a fill update', async () => {
    const { router, broker } = makeRouter();
    const record = await router.route(goodRequest);
    broker.tick(50_000, undefined, NOW + 100); // fills the market order
    const updated = router.getOrder(record.clientOrderId);
    expect(updated?.state).toBe('filled');
  });

  it('records filled quantity and avg fill price after fill', async () => {
    const { router, broker } = makeRouter();
    const record = await router.route({ ...goodRequest, quantity: 0.01 });
    broker.tick(50_000, undefined, NOW + 100);
    const updated = router.getOrder(record.clientOrderId);
    expect(updated?.filledQuantity).toBeCloseTo(0.01);
    expect(updated?.avgFillPrice).toBe(50_000);
  });

  it('transitions through partiallyFilled to filled', async () => {
    const states: string[] = [];
    const clock = (() => { let t = NOW; return () => t++; })();
    const broker = new PaperBroker({ partialFillFraction: 0.5 }, clock);
    const state = cleanState;
    const router = new OrderRouter('paper', riskConfig, () => state, broker, clock);

    const record = await router.route(goodRequest);
    broker.tick(50_000, undefined, NOW + 50);
    states.push(router.getOrder(record.clientOrderId)!.state);
    broker.tick(50_000, undefined, NOW + 100);
    states.push(router.getOrder(record.clientOrderId)!.state);

    expect(states).toEqual(['partiallyFilled', 'filled']);
  });
});

// ---------------------------------------------------------------------------
// 5. Cancellation
// ---------------------------------------------------------------------------

describe('OrderRouter – cancellation', () => {
  it('transitions to cancelled after cancel() and broker update', async () => {
    const clock = (() => { let t = NOW; return () => t++; })();
    const broker = new PaperBroker({}, clock);
    const router = new OrderRouter('paper', riskConfig, () => cleanState, broker, clock);

    const record = await router.route({
      ...goodRequest,
      type: 'limit',
      limitPrice: 49_000,
    });
    await router.cancel(record.clientOrderId);
    expect(router.getOrder(record.clientOrderId)?.state).toBe('cancelled');
  });

  it('throws when cancelling an unknown order', async () => {
    const { router } = makeRouter();
    await expect(router.cancel('nonexistent')).rejects.toThrow();
  });

  it('throws when cancelling a filled order', async () => {
    const { router, broker } = makeRouter();
    const record = await router.route(goodRequest);
    broker.tick(50_000, undefined, NOW + 100);
    await expect(router.cancel(record.clientOrderId)).rejects.toThrow();
  });

  it('throws when cancelling a riskDenied order', async () => {
    const { router } = makeRouter();
    const record = await router.route({
      ...goodRequest,
      riskInput: { ...goodRiskInput, feedHealthy: false },
    });
    await expect(router.cancel(record.clientOrderId)).rejects.toThrow();
  });
});

// ---------------------------------------------------------------------------
// 6. getAllOrders / getOrder
// ---------------------------------------------------------------------------

describe('OrderRouter – order ledger', () => {
  it('getOrder returns undefined for unknown IDs', async () => {
    const { router } = makeRouter();
    expect(router.getOrder('no-such-id')).toBeUndefined();
  });

  it('getAllOrders returns all submitted orders', async () => {
    const { router } = makeRouter();
    await router.route(goodRequest);
    await router.route(goodRequest);
    expect(router.getAllOrders()).toHaveLength(2);
  });

  it('getAllOrders includes denied orders', async () => {
    const { router } = makeRouter();
    await router.route(goodRequest);
    await router.route({
      ...goodRequest,
      riskInput: { ...goodRiskInput, feedHealthy: false },
    });
    expect(router.getAllOrders()).toHaveLength(2);
  });
});

// ---------------------------------------------------------------------------
// 7. Paper vs live mode in risk details
// ---------------------------------------------------------------------------

describe('OrderRouter – execution mode in risk details', () => {
  it('surfaces paper mode in the risk decision details', async () => {
    const clock = (() => { let t = NOW; return () => t++; })();
    const broker = new PaperBroker({}, clock);
    const router = new OrderRouter('paper', riskConfig, () => cleanState, broker, clock);
    const record = await router.route(goodRequest);
    expect(record.riskDecision.details.mode).toBe('paper');
  });

  it('surfaces live mode in the risk decision details', async () => {
    const clock = (() => { let t = NOW; return () => t++; })();
    const broker = new PaperBroker({}, clock);
    const router = new OrderRouter(
      'live',
      { ...riskConfig, mode: 'live' },
      () => cleanState,
      broker,
      clock,
    );
    const record = await router.route({ ...goodRequest, riskInput: { ...goodRiskInput } });
    expect(record.riskDecision.details.mode).toBe('live');
  });
});

// ---------------------------------------------------------------------------
// 8. dispose – detaches the update listener
// ---------------------------------------------------------------------------

describe('OrderRouter – dispose', () => {
  it('stops updating order records after dispose', async () => {
    const { router, broker } = makeRouter();
    const record = await router.route(goodRequest);
    router.dispose();
    broker.tick(50_000, undefined, NOW + 100);
    // State should still be 'submitted' — router is no longer listening.
    expect(router.getOrder(record.clientOrderId)?.state).toBe('submitted');
  });
});
