import { classifyBinanceHttpError, type BinanceMode } from './binanceErrors';

export interface BinanceTimeSyncConfig {
  readonly now?: () => number;
}

export class BinanceTimeSync {
  private readonly now: () => number;
  private offsetMs = 0;

  constructor(config: BinanceTimeSyncConfig = {}) {
    this.now = config.now ?? Date.now;
  }

  getOffsetMs(): number {
    return this.offsetMs;
  }

  getTimestampMs(): number {
    return this.now() + this.offsetMs;
  }

  applyServerTime(serverTimeMs: number): number {
    this.offsetMs = serverTimeMs - this.now();
    return this.offsetMs;
  }

  async sync(
    fetchImpl: typeof fetch,
    baseUrl: string,
    context?: { readonly mode?: BinanceMode },
  ): Promise<number> {
    const response = await fetchImpl(`${baseUrl}/api/v3/time`, { method: 'GET' });
    if (!response.ok) {
      throw classifyBinanceHttpError(response.status, await response.text(), {
        endpoint: '/api/v3/time',
        method: 'GET',
        mode: context?.mode,
      });
    }

    const payload = (await response.json()) as { serverTime?: number };
    if (typeof payload.serverTime !== 'number') {
      throw new TypeError('Binance time response did not include a numeric serverTime.');
    }

    return this.applyServerTime(payload.serverTime);
  }
}
