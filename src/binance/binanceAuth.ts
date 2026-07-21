import { createHmac, randomUUID } from 'node:crypto';

export interface BinanceCredentials {
  readonly apiKey: string;
  readonly apiSecret: string;
}

export type BinanceQueryValue = string | number | boolean | undefined;

export function createClientOrderId(prefix = 'ARIA'): string {
  const safePrefix = prefix.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 12) || 'ARIA';
  const uuid = randomUUID().replace(/-/g, '');
  const maxRandomLength = Math.max(8, 36 - safePrefix.length);
  return `${safePrefix}${uuid.slice(0, maxRandomLength)}`;
}

export function createSignedQueryString(
  params: Record<string, BinanceQueryValue>,
  input: {
    timestampMs: number;
    recvWindowMs: number;
    apiSecret: string;
  },
): string {
  const searchParams = new URLSearchParams();

  for (const [key, value] of Object.entries(params)) {
    if (value === undefined) {
      continue;
    }
    searchParams.set(key, String(value));
  }

  searchParams.set('recvWindow', String(input.recvWindowMs));
  searchParams.set('timestamp', String(input.timestampMs));

  const queryString = searchParams.toString();
  const signature = createHmac('sha256', input.apiSecret).update(queryString).digest('hex');

  searchParams.set('signature', signature);
  return searchParams.toString();
}

export function createApiKeyHeaders(apiKey?: string): Headers {
  const headers = new Headers({
    'Content-Type': 'application/x-www-form-urlencoded',
  });

  if (apiKey) {
    headers.set('X-MBX-APIKEY', apiKey);
  }

  return headers;
}
