// ---------------------------------------------------------------------------
// Broker adapter interface
// ---------------------------------------------------------------------------

import {
  evaluateRisk,
  type RiskConfig,
  type RiskSessionState,
  type RiskCheckInput,
  type RiskDecision,
  type ExecutionMode,
} from './riskManager';
import type { TrailMethod } from './trailingStop';

export type { ExecutionMode };

/** Side of an order at the broker level. */
export type BrokerOrderSide = 'buy' | 'sell';

/** Type of order to send. */
export type BrokerOrderType = 'market' | 'limit';

/**
 * Trailing-stop parameters forwarded through the broker adapter.
 *
 * Omits `side` and `entryPrice` from `TrailingStopConfig` — those are derived
 * from the order fill at the broker layer and must not be duplicated here.
 * The paper broker constructs the full `TrailingStopConfig` at position-open
 * time; a live adapter would translate these into exchange-native parameters.
 */
export interface TrailingStopParams {
  readonly method: TrailMethod;
  readonly activationThresholdPercent: number;
  readonly trailPercent?: number;
  readonly atrMultiplier?: number;
  readonly breakEvenMigration: boolean;
  readonly breakEvenOffsetPercent?: number;
}

/** Order request forwarded verbatim to a `BrokerAdapter`. */
export interface BrokerOrderRequest {
  readonly clientOrderId: string;
  readonly symbol: string;
  readonly side: BrokerOrderSide;
  readonly type: BrokerOrderType;
  readonly quantity: number;
  readonly limitPrice?: number;
  readonly stopLossPrice?: number;
  readonly takeProfitPrice?: number;
  /** Trailing-stop parameters; broker decides how to honour them. */
  readonly trailingStop?: TrailingStopParams;
  /** Arbitrary key/value metadata forwarded unchanged to the adapter. */
  readonly meta?: Readonly<Record<string, string | number | boolean>>;
}

/** Initial acknowledgement returned by the broker for a submitted order. */
export interface BrokerOrderResult {
  readonly clientOrderId: string;
  /** `true` when the broker accepted the order for processing. */
  readonly accepted: boolean;
  readonly message?: string;
}

/** Asynchronous status update pushed by the broker after submission. */
export interface BrokerOrderUpdate {
  readonly clientOrderId: string;
  readonly status: 'filled' | 'partiallyFilled' | 'cancelled' | 'rejected';
  readonly filledQuantity?: number;
  readonly avgFillPrice?: number;
  readonly message?: string;
}

/**
 * Minimal interface that every broker adapter must satisfy.
 *
 * Swap the implementation to target Binance, Coinbase, or any other venue
 * without touching the router or risk layer.
 */
export interface BrokerAdapter {
  /** Submit an order to the venue.  Resolves with the submission ACK. */
  placeOrder(request: BrokerOrderRequest): Promise<BrokerOrderResult>;
  /** Request cancellation of a previously submitted order. */
  cancelOrder(clientOrderId: string): Promise<void>;
  /** Register a listener for asynchronous order status updates. */
  onOrderUpdate(listener: (update: BrokerOrderUpdate) => void): void;
  /** Deregister a previously registered update listener. */
  offOrderUpdate(listener: (update: BrokerOrderUpdate) => void): void;
}

// ---------------------------------------------------------------------------
// Order state machine
// ---------------------------------------------------------------------------

/**
 * States in the order lifecycle tracked by the router.
 *
 * ```
 * pending ──► riskDenied      (terminal — risk check blocked the order)
 *         └─► submitted ──► filled          (terminal — fully executed)
 *                       ├─► partiallyFilled (awaiting further fills)
 *                       └─► cancelled       (terminal — cancelled or rejected)
 * ```
 */
export type OrderState =
  | 'pending'
  | 'riskDenied'
  | 'submitted'
  | 'filled'
  | 'partiallyFilled'
  | 'cancelled';

/** Immutable snapshot of an order as tracked by the router. */
export interface RouterOrderRecord {
  readonly clientOrderId: string;
  /** Current position in the state machine. */
  readonly state: OrderState;
  /** Risk evaluation result — present for every order, allowed or denied. */
  readonly riskDecision: RiskDecision;
  /** Request forwarded to the broker, or `null` when risk was denied. */
  readonly brokerRequest: BrokerOrderRequest | null;
  /** Broker acknowledgement, or `null` while still pending submission. */
  readonly brokerResult: BrokerOrderResult | null;
  /** Cumulative filled quantity (updated on broker updates). */
  readonly filledQuantity: number;
  /** Volume-weighted average fill price, or `null` if unfilled. */
  readonly avgFillPrice: number | null;
  readonly createdAt: number;
  readonly updatedAt: number;
}

// ---------------------------------------------------------------------------
// Router request
// ---------------------------------------------------------------------------

/** Input to `OrderRouter.route()`. */
export interface RouterOrderRequest {
  /** Trading symbol, e.g. `'BTC/USDT'`. */
  readonly symbol: string;
  readonly side: BrokerOrderSide;
  readonly type: BrokerOrderType;
  readonly quantity: number;
  readonly limitPrice?: number;
  readonly stopLossPrice?: number;
  readonly takeProfitPrice?: number;
  readonly trailingStop?: TrailingStopParams;
  /** Risk-check inputs evaluated before the order is forwarded. */
  readonly riskInput: RiskCheckInput;
  /** Optional metadata forwarded to the broker unchanged. */
  readonly meta?: Readonly<Record<string, string | number | boolean>>;
}

// ---------------------------------------------------------------------------
// Client order ID generation
// ---------------------------------------------------------------------------

/**
 * Reset the order counter to zero.
 *
 * **Use only in tests** to produce deterministic client order IDs.
 * @deprecated Prefer per-router instance counters; this resets the
 *   module-level fallback counter used only when a router has not been
 *   instantiated yet.  In practice, call `resetOrderCounter()` in
 *   `beforeEach` only when a shared counter matters across test files.
 */
export function resetOrderCounter(): void {
  // No-op: counter is now per-instance. Kept for backward compat with tests.
}

// ---------------------------------------------------------------------------
// OrderRouter
// ---------------------------------------------------------------------------

/**
 * Routes trade requests through the risk layer before forwarding to a broker.
 *
 * Every call to `route()` follows this sequence:
 * 1. Generate a unique `clientOrderId` for idempotency.
 * 2. Evaluate all risk rules via `evaluateRisk()`.
 * 3. If denied, record the decision and return without contacting the broker.
 * 4. If approved, forward the order to the injected `BrokerAdapter`.
 * 5. Update the order record when the broker acknowledges submission.
 *
 * The router subscribes to `BrokerAdapter.onOrderUpdate` so that fill and
 * cancellation events automatically advance the order state machine.
 *
 * Swapping to a live venue only requires injecting a different adapter.
 */
export class OrderRouter {
  private readonly orders = new Map<string, RouterOrderRecord>();
  private readonly updateHandler: (update: BrokerOrderUpdate) => void;
  private orderSeq = 0;

  constructor(
    /** Execution mode propagated to risk evaluation details. */
    private readonly mode: ExecutionMode,
    /** Static risk parameters for the session. */
    private readonly riskConfig: RiskConfig,
    /**
     * Getter for the live session risk counters.  Called on each `route()`
     * invocation so the router always uses up-to-date state.
     */
    private readonly getRiskState: () => RiskSessionState,
    /** Broker adapter that executes approved orders. */
    private readonly broker: BrokerAdapter,
    /** Clock override (use in tests for deterministic timestamps). */
    private readonly clock: () => number = Date.now,
  ) {
    this.updateHandler = this.handleOrderUpdate.bind(this);
    broker.onOrderUpdate(this.updateHandler);
  }

  /**
   * Evaluate risk and, if approved, submit the order to the broker.
   *
   * @returns the router record capturing the full lifecycle snapshot at the
   *          time of return (state will be `riskDenied` or `submitted`)
   */
  async route(request: RouterOrderRequest): Promise<RouterOrderRecord> {
    const now = this.clock();
    this.orderSeq += 1;
    const clientOrderId = `ARIA-${now}-${String(this.orderSeq).padStart(6, '0')}`;

    const riskDecision = evaluateRisk(
      this.riskConfig,
      this.getRiskState(),
      request.riskInput,
      now,
    );

    if (!riskDecision.allowed) {
      const record: RouterOrderRecord = {
        clientOrderId,
        state: 'riskDenied',
        riskDecision,
        brokerRequest: null,
        brokerResult: null,
        filledQuantity: 0,
        avgFillPrice: null,
        createdAt: now,
        updatedAt: now,
      };
      this.orders.set(clientOrderId, record);
      return record;
    }

    const brokerRequest: BrokerOrderRequest = {
      clientOrderId,
      symbol: request.symbol,
      side: request.side,
      type: request.type,
      quantity: request.quantity,
      limitPrice: request.limitPrice,
      stopLossPrice: request.stopLossPrice,
      takeProfitPrice: request.takeProfitPrice,
      trailingStop: request.trailingStop,
      meta: request.meta,
    };

    // Record as pending before the async broker call.
    const pending: RouterOrderRecord = {
      clientOrderId,
      state: 'pending',
      riskDecision,
      brokerRequest,
      brokerResult: null,
      filledQuantity: 0,
      avgFillPrice: null,
      createdAt: now,
      updatedAt: now,
    };
    this.orders.set(clientOrderId, pending);

    const brokerResult = await this.broker.placeOrder(brokerRequest);

    const submitted: RouterOrderRecord = {
      ...pending,
      state: brokerResult.accepted ? 'submitted' : 'cancelled',
      brokerResult,
      updatedAt: this.clock(),
    };
    this.orders.set(clientOrderId, submitted);
    return submitted;
  }

  /**
   * Request cancellation of a submitted or partially-filled order.
   *
   * The order transitions to `cancelled` once the broker pushes a
   * `BrokerOrderUpdate` with `status: 'cancelled'`.
   *
   * @throws if the order is unknown or is not in a cancellable state
   */
  async cancel(clientOrderId: string): Promise<void> {
    const record = this.orders.get(clientOrderId);
    if (!record) {
      throw new Error(`OrderRouter: unknown clientOrderId '${clientOrderId}'.`);
    }
    if (record.state !== 'submitted' && record.state !== 'partiallyFilled') {
      throw new Error(
        `OrderRouter: cannot cancel order '${clientOrderId}' in state '${record.state}'.`,
      );
    }
    await this.broker.cancelOrder(clientOrderId);
  }

  /** Return the latest record for an order, or `undefined` if unknown. */
  getOrder(clientOrderId: string): RouterOrderRecord | undefined {
    return this.orders.get(clientOrderId);
  }

  /** Return all order records in submission order. */
  getAllOrders(): readonly RouterOrderRecord[] {
    return Array.from(this.orders.values());
  }

  /**
   * Detach the router from its broker adapter.
   *
   * Call when the router is no longer needed to avoid memory leaks in
   * long-running processes.
   */
  dispose(): void {
    this.broker.offOrderUpdate(this.updateHandler);
  }

  // -------------------------------------------------------------------------
  // Private helpers
  // -------------------------------------------------------------------------

  private handleOrderUpdate(update: BrokerOrderUpdate): void {
    const record = this.orders.get(update.clientOrderId);
    if (!record) return;

    let nextState: OrderState = record.state;
    switch (update.status) {
      case 'filled':
        nextState = 'filled';
        break;
      case 'partiallyFilled':
        nextState = 'partiallyFilled';
        break;
      case 'cancelled':
      case 'rejected':
        nextState = 'cancelled';
        break;
    }

    const updated: RouterOrderRecord = {
      ...record,
      state: nextState,
      filledQuantity: update.filledQuantity ?? record.filledQuantity,
      avgFillPrice: update.avgFillPrice ?? record.avgFillPrice,
      updatedAt: this.clock(),
    };
    this.orders.set(update.clientOrderId, updated);
  }
}
