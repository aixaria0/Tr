import type { FeedHealth, NormalizedMarketEvent, OrderBookDelta, OrderBookSnapshot, MarketTrade } from '../types/market';
import type { FeedSupervisorResult } from './feedSupervisor';

export interface FeedRouterConsumer {
  readonly id: string;
  onTrade?: (trade: MarketTrade) => void;
  onSnapshot?: (snapshot: OrderBookSnapshot) => void;
  onDelta?: (delta: OrderBookDelta) => void;
  onHealth?: (health: FeedHealth) => void;
  onError?: (error: Error) => void;
}

export interface FeedRouterCallbacks {
  onConsumerError?: (consumerId: string, error: Error) => void;
}

export class FeedRouter {
  private readonly consumers = new Map<string, FeedRouterConsumer>();
  private callbacks: FeedRouterCallbacks = {};

  setCallbacks(callbacks: FeedRouterCallbacks): void {
    this.callbacks = { ...callbacks };
  }

  clearCallbacks(): void {
    this.callbacks = {};
  }

  registerConsumer(consumer: FeedRouterConsumer): void {
    this.consumers.set(consumer.id, consumer);
  }

  unregisterConsumer(consumerId: string): boolean {
    return this.consumers.delete(consumerId);
  }

  clearConsumers(): void {
    this.consumers.clear();
  }

  routeEvent(event: NormalizedMarketEvent): void {
    for (const consumer of this.consumers.values()) {
      try {
        switch (event.type) {
          case 'trade':
            consumer.onTrade?.(event);
            break;
          case 'orderBookSnapshot':
            consumer.onSnapshot?.(event);
            break;
          case 'orderBookDelta':
            consumer.onDelta?.(event);
            break;
        }
      } catch (error) {
        this.handleConsumerError(consumer.id, toError(error));
      }
    }
  }

  routeHealth(health: FeedHealth): void {
    for (const consumer of this.consumers.values()) {
      try {
        consumer.onHealth?.(health);
      } catch (error) {
        this.handleConsumerError(consumer.id, toError(error));
      }
    }
  }

  routeError(error: Error): void {
    for (const consumer of this.consumers.values()) {
      try {
        consumer.onError?.(error);
      } catch (consumerError) {
        this.handleConsumerError(consumer.id, toError(consumerError));
      }
    }
  }

  routeSupervisorResult(result: FeedSupervisorResult): void {
    this.routeHealth(result.health);
    if (result.accepted && result.event !== undefined) {
      this.routeEvent(result.event);
      return;
    }
    if (result.error !== undefined) {
      this.routeError(result.error);
    }
  }

  private handleConsumerError(consumerId: string, error: Error): void {
    this.callbacks.onConsumerError?.(consumerId, error);
  }
}

function toError(error: unknown): Error {
  if (error instanceof Error) {
    return error;
  }
  return new Error(String(error));
}
