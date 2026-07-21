import { EventEmitter } from 'events';
import {
  initTrailingStop,
  computeTrailingStop,
  type TrailingStopConfig,
  type TrailingStopState,
} from './trailingStop';
import type {
  BrokerAdapter,
  BrokerOrderRequest,
  BrokerOrderResult,
  BrokerOrderUpdate,
  TrailingStopParams,
} from './orderRouter';

// Re-export so callers only need a single import when constructing requests.
export type { TrailingStopParams };

// ---------------------------------------------------------------------------
// Internal constants
// ---------------------------------------------------------------------------

/**
 * Default seed-stop distance (as a fraction of entry price) used when a
 * trailing stop is configured but no explicit `stopLossPrice` is provided.
 * The paper broker places the initial hard stop 5 % away from the entry in
 * the adverse direction to seed the trailing-stop engine.
 */
const DEFAULT_TRAILING_SEED_STOP_PERCENT = 0.05;

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type PaperOrderStatus = 'open' | 'partiallyFilled' | 'filled' | 'cancelled';

/** Reason that caused a simulated position to be closed. */
export type PositionExitReason = 'stopLoss' | 'takeProfit' | 'trailingStop' | 'manual';

/** Internal mutable order record maintained by the paper broker. */
export interface PaperOrder {
  readonly clientOrderId: string;
  readonly symbol: string;
  readonly side: 'buy' | 'sell';
  readonly type: 'market' | 'limit';
  readonly requestedQuantity: number;
  readonly limitPrice: number | undefined;
  readonly stopLossPrice: number | undefined;
  readonly takeProfitPrice: number | undefined;
  readonly trailingStop: TrailingStopParams | undefined;
  status: PaperOrderStatus;
  filledQuantity: number;
  avgFillPrice: number | null;
  readonly createdAt: number;
}

/** An open simulated position. */
export interface PaperPosition {
  readonly positionId: string;
  readonly clientOrderId: string;
  readonly symbol: string;
  readonly side: 'long' | 'short';
  readonly quantity: number;
  readonly entryPrice: number;
  readonly stopLossPrice: number | null;
  readonly takeProfitPrice: number | null;
  /** Mutable: updated on every `tick()` call when trailing stop is active. */
  trailingStopState: TrailingStopState | null;
  readonly trailingStopConfig: TrailingStopConfig | null;
  readonly openedAt: number;
}

/** Immutable record of a closed trade added to trade history. */
export interface ClosedTrade {
  readonly positionId: string;
  readonly clientOrderId: string;
  readonly symbol: string;
  readonly side: 'long' | 'short';
  readonly quantity: number;
  readonly entryPrice: number;
  readonly exitPrice: number;
  readonly pnl: number;
  readonly reason: PositionExitReason;
  readonly openedAt: number;
  readonly closedAt: number;
}

/** Emitted when an order is (partially) filled. */
export interface FillEvent {
  readonly type: 'fill';
  readonly clientOrderId: string;
  readonly symbol: string;
  readonly side: 'buy' | 'sell';
  readonly filledQuantity: number;
  readonly price: number;
  readonly cumFilledQuantity: number;
  /** `true` when this fill completes the full requested quantity. */
  readonly isFinal: boolean;
  readonly timestamp: number;
}

/** Emitted when an open position is closed. */
export interface ExitEvent {
  readonly type: 'exit';
  readonly positionId: string;
  readonly clientOrderId: string;
  readonly symbol: string;
  readonly side: 'long' | 'short';
  readonly quantity: number;
  readonly entryPrice: number;
  readonly exitPrice: number;
  readonly pnl: number;
  readonly reason: PositionExitReason;
  readonly timestamp: number;
}

/** Emitted when a pending or partially-filled order is cancelled. */
export interface CancelEvent {
  readonly type: 'cancel';
  readonly clientOrderId: string;
  readonly symbol: string;
  readonly timestamp: number;
}

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

export interface PaperBrokerConfig {
  /**
   * Fraction of the remaining order quantity to fill on each trigger.
   *
   * Must be in `(0, 1]`.  Defaults to `1.0` (entire quantity on the first
   * trigger).  Set to a value below `1.0` to simulate partial fills; the
   * order will continue filling on subsequent `tick()` calls until the full
   * quantity is exhausted.
   */
  readonly partialFillFraction?: number;
}

// ---------------------------------------------------------------------------
// Typed EventEmitter overloads
// ---------------------------------------------------------------------------

// Declaration merging gives PaperBroker typed overloads for `on` and `emit`.
export declare interface PaperBroker {
  on(event: 'fill', listener: (e: FillEvent) => void): this;
  on(event: 'exit', listener: (e: ExitEvent) => void): this;
  on(event: 'cancel', listener: (e: CancelEvent) => void): this;
  emit(event: 'fill', data: FillEvent): boolean;
  emit(event: 'exit', data: ExitEvent): boolean;
  emit(event: 'cancel', data: CancelEvent): boolean;
}

// ---------------------------------------------------------------------------
// Position ID counter
// ---------------------------------------------------------------------------

let _positionCounter = 0;

/**
 * Reset the position counter to zero.
 *
 * **Use only in tests** to produce deterministic position IDs.
 */
export function resetPositionCounter(): void {
  _positionCounter = 0;
}

// ---------------------------------------------------------------------------
// PaperBroker
// ---------------------------------------------------------------------------

/**
 * Simulates a broker for paper trading.
 *
 * ### Fill behaviour
 * - **Market orders** fill at the price supplied to the next `tick()` call.
 * - **Limit orders** fill when `tick()` receives a price that crosses the
 *   limit level (buy: price ≤ limit; sell: price ≥ limit).
 * - When `partialFillFraction` is less than `1.0`, each trigger fills only
 *   that fraction of the remaining quantity; the order stays open until fully
 *   consumed across multiple ticks.
 *
 * ### Exit behaviour (checked on every `tick()`)
 * 1. **Trailing stop** — evaluated first; uses `computeTrailingStop` from
 *    the `trailingStop` module.
 * 2. **Stop-loss** — triggers when price moves against the position past the
 *    configured level; fills at the stop price for determinism.
 * 3. **Take-profit** — triggers when price moves favourably past the target;
 *    fills at the take-profit price.
 *
 * ### Events
 * - `'fill'`   – emitted on each (partial) fill of an order
 * - `'exit'`   – emitted when a position is closed for any reason
 * - `'cancel'` – emitted when an open order is cancelled
 *
 * ### Determinism
 * All behaviour is driven by the prices passed to `placeOrder` / `tick()`.
 * No random numbers are used, making the broker fully deterministic for
 * replay-based back-tests and unit tests.
 */
export class PaperBroker extends EventEmitter implements BrokerAdapter {
  private readonly orders = new Map<string, PaperOrder>();
  private readonly positions = new Map<string, PaperPosition>();
  private readonly history: ClosedTrade[] = [];
  private readonly updateListeners = new Set<(update: BrokerOrderUpdate) => void>();
  private readonly fillFraction: number;

  constructor(
    config: PaperBrokerConfig = {},
    private readonly clock: () => number = Date.now,
  ) {
    super();
    const fraction = config.partialFillFraction ?? 1.0;
    if (!Number.isFinite(fraction) || fraction <= 0 || fraction > 1) {
      throw new Error(
        `PaperBroker: partialFillFraction must be in (0, 1], got ${fraction}.`,
      );
    }
    this.fillFraction = fraction;
  }

  // -------------------------------------------------------------------------
  // BrokerAdapter implementation
  // -------------------------------------------------------------------------

  /**
   * Accept an order into the simulation.
   *
   * Market orders are queued and filled on the next `tick()`.
   * Limit orders are queued and fill when the price crosses their limit.
   */
  async placeOrder(request: BrokerOrderRequest): Promise<BrokerOrderResult> {
    const now = this.clock();
    const order: PaperOrder = {
      clientOrderId: request.clientOrderId,
      symbol: request.symbol,
      side: request.side,
      type: request.type,
      requestedQuantity: request.quantity,
      limitPrice: request.limitPrice,
      stopLossPrice: request.stopLossPrice,
      takeProfitPrice: request.takeProfitPrice,
      trailingStop: request.trailingStop,
      status: 'open',
      filledQuantity: 0,
      avgFillPrice: null,
      createdAt: now,
    };
    this.orders.set(order.clientOrderId, order);
    return { clientOrderId: request.clientOrderId, accepted: true };
  }

  /** Cancel an open or partially-filled order. Already-terminal orders are silently ignored. */
  async cancelOrder(clientOrderId: string): Promise<void> {
    const order = this.orders.get(clientOrderId);
    if (!order) return;
    if (order.status === 'filled' || order.status === 'cancelled') return;

    order.status = 'cancelled';
    const timestamp = this.clock();
    const event: CancelEvent = { type: 'cancel', clientOrderId, symbol: order.symbol, timestamp };
    this.emit('cancel', event);
    this.pushUpdate({ clientOrderId, status: 'cancelled' });
  }

  onOrderUpdate(listener: (update: BrokerOrderUpdate) => void): void {
    this.updateListeners.add(listener);
  }

  offOrderUpdate(listener: (update: BrokerOrderUpdate) => void): void {
    this.updateListeners.delete(listener);
  }

  // -------------------------------------------------------------------------
  // Simulation API
  // -------------------------------------------------------------------------

  /**
   * Advance the simulation to the given market price.
   *
   * Processing order on each tick:
   * 1. Fill eligible orders (market orders and limit orders whose price was
   *    crossed).
   * 2. For each newly opened position, check whether any exit trigger fires
   *    immediately at the same price (e.g. a stop below the fill price).
   * 3. For pre-existing open positions, advance trailing stops and check
   *    stop-loss / take-profit levels.
   *
   * @param price   - current market price
   * @param atr     - current Average True Range (required for ATR-based
   *                  trailing stops; ignored otherwise)
   * @param nowMs   - timestamp override (defaults to `clock()`)
   */
  tick(price: number, atr?: number, nowMs?: number): void {
    const timestamp = nowMs ?? this.clock();

    // Step 1: fill eligible orders.
    for (const order of this.orders.values()) {
      if (order.status === 'filled' || order.status === 'cancelled') continue;
      this.tryFill(order, price, timestamp);
    }

    // Step 2 & 3: process exits for all open positions (including newly opened).
    for (const position of this.positions.values()) {
      this.processExits(position, price, atr, timestamp);
    }
  }

  /** Snapshot of all currently open positions. */
  getOpenPositions(): readonly PaperPosition[] {
    return Array.from(this.positions.values());
  }

  /** Full closed-trade history in chronological order. */
  getTradeHistory(): readonly ClosedTrade[] {
    return [...this.history];
  }

  /** Look up a single order by its client order ID. */
  getOrder(clientOrderId: string): PaperOrder | undefined {
    return this.orders.get(clientOrderId);
  }

  // -------------------------------------------------------------------------
  // Private helpers
  // -------------------------------------------------------------------------

  private tryFill(order: PaperOrder, price: number, timestamp: number): void {
    const remaining = order.requestedQuantity - order.filledQuantity;
    if (remaining <= 0) return;

    const shouldFill =
      order.type === 'market' ||
      (order.type === 'limit' &&
        order.limitPrice !== undefined &&
        (order.side === 'buy' ? price <= order.limitPrice : price >= order.limitPrice));

    if (!shouldFill) return;

    // Limit orders fill at the limit price; market orders fill at tick price.
    const fillPrice =
      order.type === 'limit' && order.limitPrice !== undefined
        ? order.limitPrice
        : price;

    const fillQty = Math.min(order.requestedQuantity * this.fillFraction, remaining);
    // `requestedQuantity * fillFraction` is the fixed batch size per trigger — capped at
    // `remaining` to avoid over-filling.  Using a fixed absolute batch (rather than a
    // fraction of the diminishing remainder) means a 50%-fraction order always completes
    // in exactly 2 ticks, making the behaviour deterministic and easy to reason about.

    // Update weighted-average fill price.
    const prevTotal = (order.avgFillPrice ?? 0) * order.filledQuantity;
    order.filledQuantity += fillQty;
    order.avgFillPrice = (prevTotal + fillPrice * fillQty) / order.filledQuantity;

    // Use an epsilon comparison to handle floating-point residue.
    const isFinal = order.requestedQuantity - order.filledQuantity < 1e-10;
    order.status = isFinal ? 'filled' : 'partiallyFilled';

    this.emit('fill', {
      type: 'fill',
      clientOrderId: order.clientOrderId,
      symbol: order.symbol,
      side: order.side,
      filledQuantity: fillQty,
      price: fillPrice,
      cumFilledQuantity: order.filledQuantity,
      isFinal,
      timestamp,
    } satisfies FillEvent);

    this.pushUpdate({
      clientOrderId: order.clientOrderId,
      status: isFinal ? 'filled' : 'partiallyFilled',
      filledQuantity: order.filledQuantity,
      avgFillPrice: order.avgFillPrice,
    });

    // Open a position only when the order is fully filled.
    if (isFinal) {
      this.openPosition(order, order.avgFillPrice, timestamp);
    }
  }

  private openPosition(
    order: PaperOrder,
    entryPrice: number,
    timestamp: number,
  ): void {
    _positionCounter += 1;
    const positionId = `POS-${String(_positionCounter).padStart(6, '0')}`;
    const side: 'long' | 'short' = order.side === 'buy' ? 'long' : 'short';

    // Build the full TrailingStopConfig using the actual fill price and side,
    // then initialise the stop state.
    let trailingStopConfig: TrailingStopConfig | null = null;
    let trailingStopState: TrailingStopState | null = null;

    if (order.trailingStop) {
      const initialStopPrice =
        order.stopLossPrice ??
        // Default seed stop: 5 % away from entry in the adverse direction.
        // This is only used when a trailing stop was requested but no explicit
        // stop-loss price was provided; the caller should usually supply one.
        (side === 'long'
          ? entryPrice * (1 - DEFAULT_TRAILING_SEED_STOP_PERCENT)
          : entryPrice * (1 + DEFAULT_TRAILING_SEED_STOP_PERCENT));

      trailingStopConfig = {
        method: order.trailingStop.method,
        side,
        entryPrice,
        activationThresholdPercent: order.trailingStop.activationThresholdPercent,
        trailPercent: order.trailingStop.trailPercent,
        atrMultiplier: order.trailingStop.atrMultiplier,
        breakEvenMigration: order.trailingStop.breakEvenMigration,
        breakEvenOffsetPercent: order.trailingStop.breakEvenOffsetPercent,
      };
      trailingStopState = initTrailingStop(trailingStopConfig, initialStopPrice);
    }

    const position: PaperPosition = {
      positionId,
      clientOrderId: order.clientOrderId,
      symbol: order.symbol,
      side,
      quantity: order.filledQuantity,
      entryPrice,
      stopLossPrice: order.stopLossPrice ?? null,
      takeProfitPrice: order.takeProfitPrice ?? null,
      trailingStopState,
      trailingStopConfig,
      openedAt: timestamp,
    };
    this.positions.set(positionId, position);
  }

  private processExits(
    position: PaperPosition,
    price: number,
    atr: number | undefined,
    timestamp: number,
  ): void {
    const { side, stopLossPrice, takeProfitPrice, trailingStopConfig } = position;

    // 1. Trailing stop — advance state and check trigger.
    if (trailingStopConfig && position.trailingStopState) {
      const update = computeTrailingStop(
        trailingStopConfig,
        position.trailingStopState,
        price,
        atr,
      );
      position.trailingStopState = update.state;

      const tsStop = update.stopPrice;
      const triggered = side === 'long' ? price <= tsStop : price >= tsStop;
      if (triggered) {
        this.closePosition(position, tsStop, 'trailingStop', timestamp);
        return;
      }
    }

    // 2. Stop-loss — fill at the stop price for determinism.
    if (stopLossPrice !== null) {
      const hit = side === 'long' ? price <= stopLossPrice : price >= stopLossPrice;
      if (hit) {
        this.closePosition(position, stopLossPrice, 'stopLoss', timestamp);
        return;
      }
    }

    // 3. Take-profit — fill at the take-profit price for determinism.
    if (takeProfitPrice !== null) {
      const hit = side === 'long' ? price >= takeProfitPrice : price <= takeProfitPrice;
      if (hit) {
        this.closePosition(position, takeProfitPrice, 'takeProfit', timestamp);
        return;
      }
    }
  }

  private closePosition(
    position: PaperPosition,
    exitPrice: number,
    reason: PositionExitReason,
    timestamp: number,
  ): void {
    const { positionId, clientOrderId, symbol, side, quantity, entryPrice, openedAt } =
      position;

    const pnl =
      side === 'long'
        ? (exitPrice - entryPrice) * quantity
        : (entryPrice - exitPrice) * quantity;

    const trade: ClosedTrade = {
      positionId,
      clientOrderId,
      symbol,
      side,
      quantity,
      entryPrice,
      exitPrice,
      pnl,
      reason,
      openedAt,
      closedAt: timestamp,
    };
    this.history.push(trade);
    this.positions.delete(positionId);

    this.emit('exit', {
      type: 'exit',
      positionId,
      clientOrderId,
      symbol,
      side,
      quantity,
      entryPrice,
      exitPrice,
      pnl,
      reason,
      timestamp,
    } satisfies ExitEvent);
  }

  private pushUpdate(update: BrokerOrderUpdate): void {
    for (const listener of this.updateListeners) {
      listener(update);
    }
  }
}
