export type BinanceMode = 'readonly' | 'paper' | 'live';

export type BinanceErrorCategory =
  | 'authenticationFailure'
  | 'invalidSignature'
  | 'permissionDenied'
  | 'timestampDrift'
  | 'rateLimit'
  | 'banCooldown'
  | 'networkFailure'
  | 'unknownOrderState'
  | 'orderRejected'
  | 'insufficientBalance';

export type BinanceErrorCode =
  | 'BINANCE_AUTHENTICATION_FAILURE'
  | 'BINANCE_INVALID_SIGNATURE'
  | 'BINANCE_PERMISSION_DENIED'
  | 'BINANCE_TIMESTAMP_DRIFT'
  | 'BINANCE_RATE_LIMIT'
  | 'BINANCE_BAN_COOLDOWN'
  | 'BINANCE_NETWORK_FAILURE'
  | 'BINANCE_UNKNOWN_ORDER_STATE'
  | 'BINANCE_ORDER_REJECTED'
  | 'BINANCE_INSUFFICIENT_BALANCE';

export interface BinanceErrorContext {
  readonly endpoint?: string;
  readonly method?: string;
  readonly httpStatus?: number;
  readonly binanceCode?: number;
  readonly retryAfterMs?: number;
  readonly mode?: BinanceMode;
}

export interface BinanceErrorDetails {
  readonly category: BinanceErrorCategory;
  readonly code: BinanceErrorCode;
  readonly message: string;
  readonly retryable: boolean;
}

const DETAILS_BY_CATEGORY: Record<BinanceErrorCategory, BinanceErrorDetails> = {
  authenticationFailure: {
    category: 'authenticationFailure',
    code: 'BINANCE_AUTHENTICATION_FAILURE',
    message: 'Authentication with Binance failed.',
    retryable: false,
  },
  invalidSignature: {
    category: 'invalidSignature',
    code: 'BINANCE_INVALID_SIGNATURE',
    message: 'The Binance API signature is invalid.',
    retryable: false,
  },
  permissionDenied: {
    category: 'permissionDenied',
    code: 'BINANCE_PERMISSION_DENIED',
    message: 'The API key does not have permission for this action.',
    retryable: false,
  },
  timestampDrift: {
    category: 'timestampDrift',
    code: 'BINANCE_TIMESTAMP_DRIFT',
    message: 'Client timestamp drift exceeded Binance recvWindow.',
    retryable: true,
  },
  rateLimit: {
    category: 'rateLimit',
    code: 'BINANCE_RATE_LIMIT',
    message: 'Binance rate limit reached.',
    retryable: true,
  },
  banCooldown: {
    category: 'banCooldown',
    code: 'BINANCE_BAN_COOLDOWN',
    message: 'Binance temporary ban/cooldown in effect.',
    retryable: true,
  },
  networkFailure: {
    category: 'networkFailure',
    code: 'BINANCE_NETWORK_FAILURE',
    message: 'Network failure while communicating with Binance.',
    retryable: true,
  },
  unknownOrderState: {
    category: 'unknownOrderState',
    code: 'BINANCE_UNKNOWN_ORDER_STATE',
    message: 'Binance returned an unknown or missing order state.',
    retryable: false,
  },
  orderRejected: {
    category: 'orderRejected',
    code: 'BINANCE_ORDER_REJECTED',
    message: 'Binance rejected the order.',
    retryable: false,
  },
  insufficientBalance: {
    category: 'insufficientBalance',
    code: 'BINANCE_INSUFFICIENT_BALANCE',
    message: 'Insufficient balance for the requested order.',
    retryable: false,
  },
};

const BINANCE_HTTP_BAN_COOLDOWN = 418;
const BINANCE_HTTP_RATE_LIMIT = 429;
const BINANCE_HTTP_UNAUTHORIZED = 401;
const BINANCE_HTTP_FORBIDDEN = 403;
const BINANCE_CODE_RATE_LIMIT = -1003;
const BINANCE_CODE_TIMESTAMP_DRIFT = -1021;
const BINANCE_CODE_INVALID_SIGNATURE = -1022;
const BINANCE_CODE_AUTH_FAILURE = -2014;
const BINANCE_CODE_PERMISSION_DENIED = -2015;
const BINANCE_CODE_UNKNOWN_ORDER = -2013;
const BINANCE_CODE_ORDER_FILTER_REJECTED = -1013;
const BINANCE_CODE_ORDER_REJECTED = -2010;

export class BinanceAdapterError extends Error {
  readonly category: BinanceErrorCategory;
  readonly code: BinanceErrorCode;
  readonly retryable: boolean;
  readonly context: BinanceErrorContext;

  constructor(category: BinanceErrorCategory, context: BinanceErrorContext = {}, message?: string) {
    const details = DETAILS_BY_CATEGORY[category];
    super(message ?? details.message);
    this.name = 'BinanceAdapterError';
    this.category = details.category;
    this.code = details.code;
    this.retryable = details.retryable;
    this.context = context;
  }
}

export interface BinanceErrorClassifierInput extends BinanceErrorContext {
  readonly message?: string;
  readonly cause?: unknown;
}

export interface ParsedBinanceErrorBody {
  readonly binanceCode?: number;
  readonly message?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function isInsufficientBalanceMessage(value: string | undefined): boolean {
  if (!value) {
    return false;
  }

  const normalized = value.toLowerCase();
  return normalized.includes('insufficient') && normalized.includes('balance');
}

export function parseBinanceErrorBody(body?: string): ParsedBinanceErrorBody {
  if (!body) {
    return {};
  }

  try {
    const parsed = JSON.parse(body) as unknown;
    if (!isRecord(parsed)) {
      return { message: body };
    }

    return {
      binanceCode: typeof parsed.code === 'number' ? parsed.code : undefined,
      message: typeof parsed.msg === 'string' ? parsed.msg : body,
    };
  } catch {
    return { message: body };
  }
}

export function classifyBinanceHttpError(
  httpStatus: number,
  body?: string,
  context: Omit<BinanceErrorClassifierInput, 'httpStatus' | 'binanceCode' | 'message'> = {},
): BinanceAdapterError {
  const parsed = parseBinanceErrorBody(body);
  return classifyBinanceError({
    ...context,
    httpStatus,
    binanceCode: parsed.binanceCode,
    message: parsed.message,
  });
}

export function classifyBinanceError(input: BinanceErrorClassifierInput): BinanceAdapterError {
  const { httpStatus, binanceCode, message, ...context } = input;

  if (httpStatus === BINANCE_HTTP_BAN_COOLDOWN) {
    return new BinanceAdapterError(
      'banCooldown',
      { ...context, httpStatus, binanceCode, retryAfterMs: input.retryAfterMs },
      message,
    );
  }

  if (httpStatus === BINANCE_HTTP_RATE_LIMIT || binanceCode === BINANCE_CODE_RATE_LIMIT) {
    return new BinanceAdapterError(
      'rateLimit',
      { ...context, httpStatus, binanceCode, retryAfterMs: input.retryAfterMs },
      message,
    );
  }

  if (binanceCode === BINANCE_CODE_TIMESTAMP_DRIFT) {
    return new BinanceAdapterError('timestampDrift', { ...context, httpStatus, binanceCode }, message);
  }

  if (binanceCode === BINANCE_CODE_INVALID_SIGNATURE) {
    return new BinanceAdapterError('invalidSignature', { ...context, httpStatus, binanceCode }, message);
  }

  if (httpStatus === BINANCE_HTTP_UNAUTHORIZED || binanceCode === BINANCE_CODE_AUTH_FAILURE) {
    return new BinanceAdapterError('authenticationFailure', { ...context, httpStatus, binanceCode }, message);
  }

  if (httpStatus === BINANCE_HTTP_FORBIDDEN || binanceCode === BINANCE_CODE_PERMISSION_DENIED) {
    return new BinanceAdapterError('permissionDenied', { ...context, httpStatus, binanceCode }, message);
  }

  if (binanceCode === BINANCE_CODE_UNKNOWN_ORDER) {
    return new BinanceAdapterError('unknownOrderState', { ...context, httpStatus, binanceCode }, message);
  }

  if (httpStatus !== undefined && httpStatus >= 500) {
    return new BinanceAdapterError('networkFailure', { ...context, httpStatus, binanceCode }, message);
  }

  if (binanceCode === BINANCE_CODE_ORDER_FILTER_REJECTED || binanceCode === BINANCE_CODE_ORDER_REJECTED) {
    if (isInsufficientBalanceMessage(message)) {
      return new BinanceAdapterError('insufficientBalance', { ...context, httpStatus, binanceCode }, message);
    }
    return new BinanceAdapterError('orderRejected', { ...context, httpStatus, binanceCode }, message);
  }

  if (input.cause !== undefined) {
    return new BinanceAdapterError('networkFailure', { ...context, httpStatus, binanceCode }, message);
  }

  return new BinanceAdapterError('orderRejected', { ...context, httpStatus, binanceCode }, message ?? 'Binance request failed.');
}

export function createNetworkFailureError(
  message: string,
  context: BinanceErrorContext,
  cause: unknown,
): BinanceAdapterError {
  return classifyBinanceError({ ...context, message, cause });
}

export function isBinanceAdapterError(error: unknown): error is BinanceAdapterError {
  return error instanceof BinanceAdapterError;
}
