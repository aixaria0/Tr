import { randomInt } from 'node:crypto';
import {
  BinanceAdapterError,
  classifyBinanceError,
  classifyBinanceHttpError,
  createNetworkFailureError,
  isBinanceAdapterError,
  type BinanceErrorContext,
  type BinanceMode,
} from './binanceErrors';
import {
  createApiKeyHeaders,
  createClientOrderId,
  createSignedQueryString,
  type BinanceCredentials,
  type BinanceQueryValue,
} from './binanceAuth';
import { BinanceTimeSync } from './binanceTimeSync';
import { BinanceRateLimiter } from './binanceRateLimiter';

export type BinanceHttpMethod = 'GET' | 'POST' | 'DELETE';

export type BinanceOrderSide = 'BUY' | 'SELL';

export type BinanceOrderType = 'MARKET' | 'LIMIT';

export type BinanceTimeInForce = 'GTC' | 'IOC' | 'FOK';

interface PaperOrderRecord {
  readonly status: BinanceOrderStatus;
  readonly openOrder: BinanceOpenOrder;
}

export interface BinanceClientConfig {
  readonly mode: BinanceMode;
  readonly credentials?: BinanceCredentials;
  readonly baseUrl?: string;
  readonly recvWindowMs?: number;
  readonly timeoutMs?: number;
  readonly maxRetries?: number;
  readonly retryBaseDelayMs?: number;
  readonly retryMaxDelayMs?: number;
  readonly now?: () => number;
  readonly fetchImpl?: typeof fetch;
  readonly paperBalances?: readonly BinanceBalance[];
}

export interface BinanceOrderRequest {
  readonly symbol: string;
  readonly side: BinanceOrderSide;
  readonly type: BinanceOrderType;
  readonly quantity: string;
  readonly price?: string;
  readonly timeInForce?: BinanceTimeInForce;
  readonly clientOrderId?: string;
}

export interface BinanceOrderAck {
  readonly symbol: string;
  readonly orderId: number;
  readonly clientOrderId: string;
  readonly transactTime: number;
  readonly status: string;
  readonly mode: BinanceMode;
}

export interface BinanceOrderStatus {
  readonly symbol: string;
  readonly orderId: number;
  readonly clientOrderId: string;
  readonly status: string;
  readonly origQty?: string;
  readonly executedQty?: string;
  readonly cummulativeQuoteQty?: string;
}

export interface BinanceBalance {
  readonly asset: string;
  readonly free: string;
  readonly locked: string;
}

export interface BinanceOpenOrder {
  readonly symbol: string;
  readonly orderId: number;
  readonly clientOrderId: string;
  readonly price: string;
  readonly origQty: string;
  readonly executedQty: string;
  readonly status: string;
  readonly type: string;
  readonly side: string;
  readonly time: number;
}

export interface BinanceTradingClient {
  syncServerTime(): Promise<number>;
  getTimeOffsetMs(): number;
  createClientOrderId(prefix?: string): string;
  publicRequest<T>(path: string, params?: Record<string, string | number | boolean>): Promise<T>;
  submitOrder(request: BinanceOrderRequest): Promise<BinanceOrderAck>;
  getOrderStatus(input: { symbol: string; clientOrderId?: string; orderId?: number }): Promise<BinanceOrderStatus>;
  getBalances(): Promise<readonly BinanceBalance[]>;
  getOpenOrders(symbol?: string): Promise<readonly BinanceOpenOrder[]>;
}

interface RequestOptions {
  readonly method: BinanceHttpMethod;
  readonly path: string;
  readonly signed?: boolean;
  readonly requiresWriteAccess?: boolean;
  readonly params?: Record<string, BinanceQueryValue>;
}

const DEFAULT_BASE_URL = 'https://api.binance.com';
const DEFAULT_RECV_WINDOW_MS = 5000;
const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_MAX_RETRIES = 3;
const DEFAULT_RETRY_BASE_DELAY_MS = 250;
const DEFAULT_RETRY_MAX_DELAY_MS = 30_000;
// Upper bound used for randomInt exclusive max in paper mode to keep generated IDs safely in integer range.
const MAX_PAPER_ORDER_ID_EXCLUSIVE = 281_474_976_710_655;

export class BinanceClient implements BinanceTradingClient {
  private readonly mode: BinanceMode;
  private readonly credentials?: BinanceCredentials;
  private readonly baseUrl: string;
  private readonly recvWindowMs: number;
  private readonly timeoutMs: number;
  private readonly maxRetries: number;
  private readonly now: () => number;
  private readonly fetchImpl: typeof fetch;
  private readonly paperBalances: readonly BinanceBalance[];
  private readonly timeSync: BinanceTimeSync;
  private readonly rateLimiter: BinanceRateLimiter;
  private readonly paperOrders = new Map<string, PaperOrderRecord>();

  constructor(config: BinanceClientConfig) {
    if (typeof window !== 'undefined') {
      throw new Error('BinanceClient must run server-side only.');
    }

    this.mode = config.mode;
    this.credentials = config.credentials;
    this.baseUrl = config.baseUrl ?? DEFAULT_BASE_URL;
    this.recvWindowMs = config.recvWindowMs ?? DEFAULT_RECV_WINDOW_MS;
    this.timeoutMs = config.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.maxRetries = config.maxRetries ?? DEFAULT_MAX_RETRIES;
    this.now = config.now ?? Date.now;
    this.fetchImpl = config.fetchImpl ?? fetch;
    this.paperBalances = config.paperBalances ?? [{ asset: 'USDT', free: '100000', locked: '0' }];
    this.timeSync = new BinanceTimeSync({ now: this.now });
    this.rateLimiter = new BinanceRateLimiter({
      baseDelayMs: config.retryBaseDelayMs ?? DEFAULT_RETRY_BASE_DELAY_MS,
      maxDelayMs: config.retryMaxDelayMs ?? DEFAULT_RETRY_MAX_DELAY_MS,
      now: this.now,
    });
  }

  async syncServerTime(): Promise<number> {
    return this.timeSync.sync(this.fetchImpl, this.baseUrl, { mode: this.mode });
  }

  getTimeOffsetMs(): number {
    return this.timeSync.getOffsetMs();
  }

  createClientOrderId(prefix = 'ARIA'): string {
    return createClientOrderId(prefix);
  }

  publicRequest<T>(path: string, params?: Record<string, string | number | boolean>): Promise<T> {
    return this.requestWithRetry<T>({ method: 'GET', path, params });
  }

  async submitOrder(request: BinanceOrderRequest): Promise<BinanceOrderAck> {
    if (this.mode === 'readonly') {
      throw new BinanceAdapterError('permissionDenied', { mode: this.mode }, 'Order submission is disabled in readonly mode.');
    }

    const clientOrderId = request.clientOrderId ?? this.createClientOrderId();

    if (this.mode === 'paper') {
      const orderId = randomInt(1, MAX_PAPER_ORDER_ID_EXCLUSIVE);
      const now = this.now();
      const orderStatus: BinanceOrderStatus = {
        symbol: request.symbol,
        orderId,
        clientOrderId,
        status: 'NEW',
        origQty: request.quantity,
        executedQty: '0',
        cummulativeQuoteQty: '0',
      };
      const openOrder: BinanceOpenOrder = {
        symbol: request.symbol,
        orderId,
        clientOrderId,
        price: request.price ?? '0',
        origQty: request.quantity,
        executedQty: '0',
        status: 'NEW',
        type: request.type,
        side: request.side,
        time: now,
      };
      this.paperOrders.set(clientOrderId, { status: orderStatus, openOrder });
      return {
        symbol: request.symbol,
        orderId,
        clientOrderId,
        transactTime: now,
        status: 'NEW',
        mode: this.mode,
      };
    }

    const payload = await this.requestWithRetry<{
      symbol: string;
      orderId: number;
      clientOrderId: string;
      transactTime: number;
      status?: string;
    }>({
      method: 'POST',
      path: '/api/v3/order',
      signed: true,
      requiresWriteAccess: true,
      params: {
        symbol: request.symbol,
        side: request.side,
        type: request.type,
        quantity: request.quantity,
        price: request.price,
        timeInForce: request.type === 'LIMIT' ? request.timeInForce ?? 'GTC' : undefined,
        newClientOrderId: clientOrderId,
      },
    });

    return {
      symbol: payload.symbol,
      orderId: payload.orderId,
      clientOrderId: payload.clientOrderId,
      transactTime: payload.transactTime,
      status: payload.status ?? 'NEW',
      mode: this.mode,
    };
  }

  async getOrderStatus(input: {
    symbol: string;
    clientOrderId?: string;
    orderId?: number;
  }): Promise<BinanceOrderStatus> {
    if (this.mode === 'paper') {
      const byClientOrderId = input.clientOrderId ? this.paperOrders.get(input.clientOrderId) : undefined;
      const byOrderId =
        input.orderId !== undefined
          ? Array.from(this.paperOrders.values()).find((record) => record.status.orderId === input.orderId)
          : undefined;
      const paperOrder = byClientOrderId ?? byOrderId;
      if (!paperOrder) {
        const missingId =
          input.clientOrderId !== undefined
            ? `clientOrderId=${input.clientOrderId}`
            : input.orderId !== undefined
              ? `orderId=${input.orderId}`
              : 'orderId or clientOrderId';
        throw new BinanceAdapterError(
          'unknownOrderState',
          { mode: this.mode },
          `Paper order status not found for ${missingId}.`,
        );
      }
      return paperOrder.status;
    }

    this.assertLivePrivateReadAccess();

    return this.requestWithRetry<BinanceOrderStatus>({
      method: 'GET',
      path: '/api/v3/order',
      signed: true,
      params: {
        symbol: input.symbol,
        origClientOrderId: input.clientOrderId,
        orderId: input.orderId,
      },
    });
  }

  async getBalances(): Promise<readonly BinanceBalance[]> {
    if (this.mode === 'paper') {
      return this.paperBalances;
    }

    this.assertLivePrivateReadAccess();

    const account = await this.requestWithRetry<{ balances: BinanceBalance[] }>({
      method: 'GET',
      path: '/api/v3/account',
      signed: true,
    });

    return account.balances;
  }

  async getOpenOrders(symbol?: string): Promise<readonly BinanceOpenOrder[]> {
    if (this.mode === 'paper') {
      return Array.from(this.paperOrders.values())
        .map((order) => order.openOrder)
        .filter((order) => (symbol ? order.symbol === symbol : true));
    }

    this.assertLivePrivateReadAccess();

    return this.requestWithRetry<BinanceOpenOrder[]>({
      method: 'GET',
      path: '/api/v3/openOrders',
      signed: true,
      params: {
        symbol,
      },
    });
  }

  private async requestWithRetry<T>(request: RequestOptions): Promise<T> {
    let attempt = 0;
    let timestampDriftRetried = false;

    while (true) {
      await this.rateLimiter.waitForCooldown((ms) => this.sleep(ms));

      try {
        return await this.executeRequest<T>(request);
      } catch (error) {
        const normalizedError = this.normalizeError(error, request);

        if (normalizedError.category === 'timestampDrift' && request.signed && !timestampDriftRetried) {
          await this.syncServerTime();
          timestampDriftRetried = true;
          continue;
        }

        if (!normalizedError.retryable || attempt >= this.maxRetries) {
          throw normalizedError;
        }

        attempt += 1;

        const kind = normalizedError.category === 'banCooldown' ? 'banCooldown' : 'rateLimit';
        const delayMs = this.rateLimiter.registerThrottle({
          kind,
          attempt,
          retryAfterMs: normalizedError.context.retryAfterMs,
        });

        await this.sleep(delayMs);
      }
    }
  }

  private async executeRequest<T>(request: RequestOptions): Promise<T> {
    this.assertAccess(request);

    const context: BinanceErrorContext = {
      endpoint: request.path,
      method: request.method,
      mode: this.mode,
    };

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), this.timeoutMs);

    try {
      const url = this.buildUrl(request);
      const headers = request.signed ? createApiKeyHeaders(this.credentials?.apiKey) : createApiKeyHeaders();

      const response = await this.fetchImpl(url, {
        method: request.method,
        headers,
        signal: controller.signal,
      });

      if (!response.ok) {
        const body = await response.text();
        throw classifyBinanceHttpError(response.status, body, {
          ...context,
          retryAfterMs: this.readRetryAfterMs(response.headers),
        });
      }

      return (await response.json()) as T;
    } catch (error) {
      if (isBinanceAdapterError(error)) {
        throw error;
      }

      if (error instanceof DOMException && error.name === 'AbortError') {
        throw createNetworkFailureError('Binance request timed out.', context, error);
      }

      throw createNetworkFailureError('Request to Binance failed.', context, error);
    } finally {
      clearTimeout(timeout);
    }
  }

  private assertLivePrivateReadAccess(): void {
    if (this.mode === 'readonly') {
      throw new BinanceAdapterError('permissionDenied', { mode: this.mode }, 'Private Binance account endpoints require live mode.');
    }

    if (this.mode === 'paper') {
      throw new BinanceAdapterError('permissionDenied', { mode: this.mode }, 'Paper mode does not call private Binance REST endpoints.');
    }
  }

  private assertAccess(request: RequestOptions): void {
    if (!request.signed) {
      return;
    }

    if (this.mode !== 'live') {
      throw new BinanceAdapterError('permissionDenied', { mode: this.mode }, 'Signed Binance requests require live mode.');
    }

    if (!this.credentials) {
      throw new BinanceAdapterError('authenticationFailure', { mode: this.mode }, 'Binance API credentials are required.');
    }
  }

  private buildUrl(request: RequestOptions): string {
    const queryString = request.signed
      ? this.buildSignedQueryString(request.params ?? {})
      : this.buildQueryString(request.params ?? {});

    return `${this.baseUrl}${request.path}${queryString ? `?${queryString}` : ''}`;
  }

  private buildSignedQueryString(params: Record<string, BinanceQueryValue>): string {
    if (!this.credentials) {
      throw new BinanceAdapterError('authenticationFailure', { mode: this.mode }, 'Binance API credentials are required.');
    }

    return createSignedQueryString(params, {
      timestampMs: this.timeSync.getTimestampMs(),
      recvWindowMs: this.recvWindowMs,
      apiSecret: this.credentials.apiSecret,
    });
  }

  private buildQueryString(params: Record<string, BinanceQueryValue>): string {
    const searchParams = new URLSearchParams();
    for (const [key, value] of Object.entries(params)) {
      if (value === undefined) {
        continue;
      }
      searchParams.set(key, String(value));
    }

    return searchParams.toString();
  }

  private readRetryAfterMs(headers: Headers): number | undefined {
    const retryAfter = headers.get('retry-after');
    if (!retryAfter) {
      return undefined;
    }

    const asNumber = Number(retryAfter);
    if (!Number.isNaN(asNumber)) {
      return Math.max(0, asNumber * 1000);
    }

    const asDateMs = Date.parse(retryAfter);
    if (Number.isNaN(asDateMs)) {
      return undefined;
    }

    return Math.max(0, asDateMs - this.now());
  }

  private normalizeError(error: unknown, request: RequestOptions): BinanceAdapterError {
    if (isBinanceAdapterError(error)) {
      return error;
    }

    return classifyBinanceError({
      endpoint: request.path,
      method: request.method,
      mode: this.mode,
      message: error instanceof Error ? error.message : undefined,
      cause: error,
    });
  }

  private async sleep(ms: number): Promise<void> {
    await new Promise<void>((resolve) => {
      setTimeout(resolve, ms);
    });
  }
}
