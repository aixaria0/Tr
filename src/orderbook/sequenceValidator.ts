import type { ExchangeId, NormalizedSymbol, SequenceNumber } from '../types/market';

export type SequenceRejectReason =
  | 'no_snapshot'
  | 'delta_gap'
  | 'delta_regression'
  | 'delta_prev_mismatch'
  | 'snapshot_regression';

export interface SequenceValidationResult {
  readonly accepted: boolean;
  readonly reason?: SequenceRejectReason;
  readonly message?: string;
}

interface ValidatorState {
  lastSequence: SequenceNumber | undefined;
  hasSnapshot: boolean;
}

export class SequenceValidator {
  private readonly states = new Map<string, ValidatorState>();

  validateSnapshot(
    exchangeId: ExchangeId,
    symbol: NormalizedSymbol,
    sequenceNumber: SequenceNumber,
  ): SequenceValidationResult {
    const key = stateKey(exchangeId, symbol);
    const state = this.getOrCreate(key);

    if (state.lastSequence !== undefined && sequenceNumber <= state.lastSequence) {
      return {
        accepted: false,
        reason: 'snapshot_regression',
        message: `Snapshot sequence ${sequenceNumber} is not greater than last known ${state.lastSequence}.`,
      };
    }

    state.lastSequence = sequenceNumber;
    state.hasSnapshot = true;
    return { accepted: true };
  }

  validateDelta(
    exchangeId: ExchangeId,
    symbol: NormalizedSymbol,
    sequenceNumber: SequenceNumber,
    previousSequenceNumber?: SequenceNumber,
  ): SequenceValidationResult {
    const key = stateKey(exchangeId, symbol);
    const state = this.getOrCreate(key);

    if (!state.hasSnapshot) {
      return {
        accepted: false,
        reason: 'no_snapshot',
        message: 'Delta received before a snapshot was established.',
      };
    }

    if (state.lastSequence === undefined) {
      state.lastSequence = sequenceNumber;
      return { accepted: true };
    }

    if (sequenceNumber <= state.lastSequence) {
      return {
        accepted: false,
        reason: 'delta_regression',
        message: `Delta sequence ${sequenceNumber} is not greater than last known ${state.lastSequence}.`,
      };
    }

    if (previousSequenceNumber !== undefined && previousSequenceNumber !== state.lastSequence) {
      return {
        accepted: false,
        reason: 'delta_prev_mismatch',
        message: `Delta previousSequenceNumber ${previousSequenceNumber} does not match last known ${state.lastSequence}.`,
      };
    }

    if (sequenceNumber !== state.lastSequence + 1) {
      return {
        accepted: false,
        reason: 'delta_gap',
        message: `Delta sequence gap: expected ${state.lastSequence + 1}, received ${sequenceNumber}.`,
      };
    }

    state.lastSequence = sequenceNumber;
    return { accepted: true };
  }

  reset(exchangeId: ExchangeId, symbol: NormalizedSymbol): void {
    this.states.delete(stateKey(exchangeId, symbol));
  }

  resetAll(): void {
    this.states.clear();
  }

  getLastSequence(exchangeId: ExchangeId, symbol: NormalizedSymbol): SequenceNumber | undefined {
    return this.states.get(stateKey(exchangeId, symbol))?.lastSequence;
  }

  hasSnapshot(exchangeId: ExchangeId, symbol: NormalizedSymbol): boolean {
    return this.states.get(stateKey(exchangeId, symbol))?.hasSnapshot ?? false;
  }

  private getOrCreate(key: string): ValidatorState {
    let state = this.states.get(key);
    if (state === undefined) {
      state = { lastSequence: undefined, hasSnapshot: false };
      this.states.set(key, state);
    }
    return state;
  }
}

function stateKey(exchangeId: ExchangeId, symbol: NormalizedSymbol): string {
  return `${exchangeId}:${symbol}`;
}
