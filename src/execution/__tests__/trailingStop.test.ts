import { describe, it, expect } from 'vitest';
import {
  initTrailingStop,
  computeTrailingStop,
  type TrailingStopConfig,
  type TrailingStopState,
} from '../trailingStop';

// ---------------------------------------------------------------------------
// Shared fixtures
// ---------------------------------------------------------------------------

const longFixedConfig: TrailingStopConfig = {
  method: 'fixedPercent',
  side: 'long',
  entryPrice: 100,
  activationThresholdPercent: 1, // activates after 1 % move
  trailPercent: 2, // trail 2 % below peak
  breakEvenMigration: false,
};

const shortFixedConfig: TrailingStopConfig = {
  method: 'fixedPercent',
  side: 'short',
  entryPrice: 100,
  activationThresholdPercent: 1,
  trailPercent: 2,
  breakEvenMigration: false,
};

// ---------------------------------------------------------------------------
// initTrailingStop
// ---------------------------------------------------------------------------

describe('initTrailingStop', () => {
  it('sets stopPrice to the supplied initial stop', () => {
    const state = initTrailingStop(longFixedConfig, 97);
    expect(state.stopPrice).toBe(97);
  });

  it('sets peakPrice to the entry price', () => {
    const state = initTrailingStop(longFixedConfig, 97);
    expect(state.peakPrice).toBe(100);
  });

  it('starts inactive', () => {
    const state = initTrailingStop(longFixedConfig, 97);
    expect(state.activated).toBe(false);
  });

  it('starts with atBreakEven false', () => {
    const state = initTrailingStop(longFixedConfig, 97);
    expect(state.atBreakEven).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// computeTrailingStop – before activation
// ---------------------------------------------------------------------------

describe('computeTrailingStop – before activation', () => {
  const initialState = initTrailingStop(longFixedConfig, 95);

  it('holds the stop fixed when price has not moved enough', () => {
    // 0.5 % move, threshold is 1 %
    const result = computeTrailingStop(longFixedConfig, initialState, 100.5);
    expect(result.stopPrice).toBe(95);
    expect(result.state.activated).toBe(false);
    expect(result.tightened).toBe(false);
  });

  it('still holds when price moves exactly at the threshold boundary', () => {
    // exactly 1 %, no strict inequality needed – entry × 1.01 = 101
    // price = 100.99 is below 101, so not yet activated
    const result = computeTrailingStop(longFixedConfig, initialState, 100.99);
    expect(result.state.activated).toBe(false);
  });

  it('tracks peak price upward even before activation', () => {
    const result = computeTrailingStop(longFixedConfig, initialState, 100.5);
    expect(result.state.peakPrice).toBe(100.5);
  });

  it('never loosens: stop stays at initial level even when price drops', () => {
    const result = computeTrailingStop(longFixedConfig, initialState, 90);
    expect(result.stopPrice).toBe(95);
  });
});

// ---------------------------------------------------------------------------
// computeTrailingStop – activation
// ---------------------------------------------------------------------------

describe('computeTrailingStop – activation (long, fixedPercent)', () => {
  const initialState = initTrailingStop(longFixedConfig, 95);

  it('activates when price meets or exceeds entry × (1 + threshold)', () => {
    // entry × 1.01 = 101
    const result = computeTrailingStop(longFixedConfig, initialState, 101);
    expect(result.state.activated).toBe(true);
  });

  it('computes stop as peak × (1 − trailPercent/100) on activation bar', () => {
    // peak = 101, stop = 101 × 0.98 = 98.98
    const result = computeTrailingStop(longFixedConfig, initialState, 101);
    expect(result.stopPrice).toBeCloseTo(98.98, 5);
  });

  it('remains activated on subsequent bars (sticky activation)', () => {
    const activated = computeTrailingStop(longFixedConfig, initialState, 101).state;
    const next = computeTrailingStop(longFixedConfig, activated, 100);
    expect(next.state.activated).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// computeTrailingStop – trailing behavior (long, fixedPercent)
// ---------------------------------------------------------------------------

describe('computeTrailingStop – trailing (long, fixedPercent)', () => {
  it('stop rises as price climbs', () => {
    const s0 = initTrailingStop(longFixedConfig, 95);
    const r1 = computeTrailingStop(longFixedConfig, s0, 101); // activates
    const r2 = computeTrailingStop(longFixedConfig, r1.state, 110);
    // peak = 110, stop = 110 × 0.98 = 107.8
    expect(r2.stopPrice).toBeCloseTo(107.8, 5);
    expect(r2.tightened).toBe(true);
  });

  it('stop holds when price pulls back below peak', () => {
    const s0 = initTrailingStop(longFixedConfig, 95);
    const r1 = computeTrailingStop(longFixedConfig, s0, 110); // activates
    const r2 = computeTrailingStop(longFixedConfig, r1.state, 105); // pullback
    // peak stays at 110, stop = 110 × 0.98 = 107.8 – no change
    expect(r2.stopPrice).toBeCloseTo(r1.stopPrice, 5);
    expect(r2.tightened).toBe(false);
  });

  it('stop never moves down (never loosens)', () => {
    const s0 = initTrailingStop(longFixedConfig, 95);
    const r1 = computeTrailingStop(longFixedConfig, s0, 150); // big peak
    const r2 = computeTrailingStop(longFixedConfig, r1.state, 101); // price collapses
    expect(r2.stopPrice).toBeGreaterThanOrEqual(r1.stopPrice);
  });
});

// ---------------------------------------------------------------------------
// computeTrailingStop – trailing behavior (short, fixedPercent)
// ---------------------------------------------------------------------------

describe('computeTrailingStop – trailing (short, fixedPercent)', () => {
  const initialState = initTrailingStop(shortFixedConfig, 105);

  it('activates when price drops to entry × (1 − threshold)', () => {
    // entry × 0.99 = 99
    const result = computeTrailingStop(shortFixedConfig, initialState, 99);
    expect(result.state.activated).toBe(true);
  });

  it('stop = peak × (1 + trailPercent/100) on activation', () => {
    // peakPrice tracks lowest price; at first bar with price 99: peak = 99
    // stop = 99 × 1.02 = 100.98
    const result = computeTrailingStop(shortFixedConfig, initialState, 99);
    expect(result.stopPrice).toBeCloseTo(100.98, 5);
  });

  it('stop falls as price falls', () => {
    const r1 = computeTrailingStop(shortFixedConfig, initialState, 99);
    const r2 = computeTrailingStop(shortFixedConfig, r1.state, 90);
    // peak = 90, stop = 90 × 1.02 = 91.8
    expect(r2.stopPrice).toBeCloseTo(91.8, 5);
    expect(r2.tightened).toBe(true);
  });

  it('stop never rises (never loosens for short)', () => {
    const r1 = computeTrailingStop(shortFixedConfig, initialState, 80); // deep drop
    const r2 = computeTrailingStop(shortFixedConfig, r1.state, 99); // bounce up
    expect(r2.stopPrice).toBeLessThanOrEqual(r1.stopPrice);
  });
});

// ---------------------------------------------------------------------------
// computeTrailingStop – ATR method (long)
// ---------------------------------------------------------------------------

describe('computeTrailingStop – ATR method (long)', () => {
  const atrConfig: TrailingStopConfig = {
    method: 'atr',
    side: 'long',
    entryPrice: 100,
    activationThresholdPercent: 1,
    atrMultiplier: 2,
    breakEvenMigration: false,
  };

  it('computes stop as currentPrice − atrMultiplier × atr after activation', () => {
    const s0 = initTrailingStop(atrConfig, 95);
    // activate: price 102 ≥ 101
    const r1 = computeTrailingStop(atrConfig, s0, 102, 1.5);
    // stop = 102 − 2 × 1.5 = 99
    expect(r1.stopPrice).toBeCloseTo(99, 5);
  });

  it('holds stop at previous level when atr is not provided', () => {
    const s0 = initTrailingStop(atrConfig, 95);
    const r1 = computeTrailingStop(atrConfig, s0, 102, 1.5);
    const r2 = computeTrailingStop(atrConfig, r1.state, 105); // no atr
    expect(r2.stopPrice).toBeCloseTo(r1.stopPrice, 5);
  });

  it('stop rises when price rises (ATR trailing from current price)', () => {
    const s0 = initTrailingStop(atrConfig, 95);
    const r1 = computeTrailingStop(atrConfig, s0, 102, 1.5); // stop = 99
    const r2 = computeTrailingStop(atrConfig, r1.state, 110, 1.5); // stop = 107
    expect(r2.stopPrice).toBeGreaterThan(r1.stopPrice);
  });

  it('stop never loosens (never moves down for long)', () => {
    const s0 = initTrailingStop(atrConfig, 95);
    const r1 = computeTrailingStop(atrConfig, s0, 120, 1); // high price → high stop
    const r2 = computeTrailingStop(atrConfig, r1.state, 102, 5); // large atr → would push stop down
    expect(r2.stopPrice).toBeGreaterThanOrEqual(r1.stopPrice);
  });
});

// ---------------------------------------------------------------------------
// computeTrailingStop – ATR method (short)
// ---------------------------------------------------------------------------

describe('computeTrailingStop – ATR method (short)', () => {
  const atrShortConfig: TrailingStopConfig = {
    method: 'atr',
    side: 'short',
    entryPrice: 100,
    activationThresholdPercent: 1,
    atrMultiplier: 2,
    breakEvenMigration: false,
  };

  it('computes stop as currentPrice + atrMultiplier × atr after activation', () => {
    const s0 = initTrailingStop(atrShortConfig, 105);
    const r1 = computeTrailingStop(atrShortConfig, s0, 99, 1.5);
    // stop = 99 + 2 × 1.5 = 102
    expect(r1.stopPrice).toBeCloseTo(102, 5);
  });

  it('stop falls as price falls (ATR trailing from current price)', () => {
    const s0 = initTrailingStop(atrShortConfig, 105);
    const r1 = computeTrailingStop(atrShortConfig, s0, 99, 1.5); // stop = 102
    const r2 = computeTrailingStop(atrShortConfig, r1.state, 90, 1.5); // stop = 93
    expect(r2.stopPrice).toBeLessThan(r1.stopPrice);
  });
});

// ---------------------------------------------------------------------------
// computeTrailingStop – chandelier method
// ---------------------------------------------------------------------------

describe('computeTrailingStop – chandelier method (long)', () => {
  const chandelierConfig: TrailingStopConfig = {
    method: 'chandelier',
    side: 'long',
    entryPrice: 100,
    activationThresholdPercent: 1,
    atrMultiplier: 2,
    breakEvenMigration: false,
  };

  it('computes stop as peakPrice − atrMultiplier × atr (not current price)', () => {
    const s0 = initTrailingStop(chandelierConfig, 95);
    // activate at 102, then new high at 110
    const r1 = computeTrailingStop(chandelierConfig, s0, 102, 1.5);
    const r2 = computeTrailingStop(chandelierConfig, r1.state, 110, 1.5);
    // peakPrice = 110, stop = 110 − 2 × 1.5 = 107
    expect(r2.stopPrice).toBeCloseTo(107, 5);
  });

  it('uses default atrMultiplier of 2 when not provided', () => {
    const cfg: TrailingStopConfig = { ...chandelierConfig, atrMultiplier: undefined };
    const s0 = initTrailingStop(cfg, 95);
    const r1 = computeTrailingStop(cfg, s0, 110, 3);
    // stop = 110 − 2 × 3 = 104
    expect(r1.stopPrice).toBeCloseTo(104, 5);
  });
});

describe('computeTrailingStop – chandelier method (short)', () => {
  const chandelierShortConfig: TrailingStopConfig = {
    method: 'chandelier',
    side: 'short',
    entryPrice: 100,
    activationThresholdPercent: 1,
    atrMultiplier: 2,
    breakEvenMigration: false,
  };

  it('computes stop as peakPrice + atrMultiplier × atr for short', () => {
    const s0 = initTrailingStop(chandelierShortConfig, 105);
    const r1 = computeTrailingStop(chandelierShortConfig, s0, 98, 2); // activate
    const r2 = computeTrailingStop(chandelierShortConfig, r1.state, 90, 2); // new low
    // peakPrice = 90, stop = 90 + 2 × 2 = 94
    expect(r2.stopPrice).toBeCloseTo(94, 5);
  });
});

// ---------------------------------------------------------------------------
// computeTrailingStop – break-even migration
// ---------------------------------------------------------------------------

describe('computeTrailingStop – break-even migration (long)', () => {
  const beConfig: TrailingStopConfig = {
    method: 'fixedPercent',
    side: 'long',
    entryPrice: 100,
    activationThresholdPercent: 1,
    trailPercent: 2,
    breakEvenMigration: true,
    breakEvenOffsetPercent: 0,
  };

  it('migrates stop to at least entry price on activation', () => {
    const s0 = initTrailingStop(beConfig, 95);
    // activate at 101; trail = 101 × 0.98 = 98.98; break-even floor = 100
    const r1 = computeTrailingStop(beConfig, s0, 101);
    expect(r1.stopPrice).toBeGreaterThanOrEqual(100);
  });

  it('sets atBreakEven flag once stop >= break-even', () => {
    const s0 = initTrailingStop(beConfig, 95);
    const r1 = computeTrailingStop(beConfig, s0, 101);
    expect(r1.state.atBreakEven).toBe(true);
  });

  it('atBreakEven flag is permanent once set', () => {
    const s0 = initTrailingStop(beConfig, 95);
    const r1 = computeTrailingStop(beConfig, s0, 101);
    const r2 = computeTrailingStop(beConfig, r1.state, 101.5);
    expect(r2.state.atBreakEven).toBe(true);
  });

  it('applies break-even offset correctly', () => {
    const cfg: TrailingStopConfig = { ...beConfig, breakEvenOffsetPercent: 0.5 };
    // break-even stop = 100 × 1.005 = 100.5
    const s0 = initTrailingStop(cfg, 95);
    const r1 = computeTrailingStop(cfg, s0, 101);
    expect(r1.stopPrice).toBeGreaterThanOrEqual(100.5);
  });
});

describe('computeTrailingStop – break-even migration (short)', () => {
  const beShortConfig: TrailingStopConfig = {
    method: 'fixedPercent',
    side: 'short',
    entryPrice: 100,
    activationThresholdPercent: 1,
    trailPercent: 2,
    breakEvenMigration: true,
    breakEvenOffsetPercent: 0,
  };

  it('migrates stop to at most entry price (ceiling) for short', () => {
    const s0 = initTrailingStop(beShortConfig, 105);
    const r1 = computeTrailingStop(beShortConfig, s0, 99);
    expect(r1.stopPrice).toBeLessThanOrEqual(100);
  });

  it('sets atBreakEven flag for short', () => {
    const s0 = initTrailingStop(beShortConfig, 105);
    const r1 = computeTrailingStop(beShortConfig, s0, 99);
    expect(r1.state.atBreakEven).toBe(true);
  });

  it('applies break-even offset for short (stop = entry × (1 − offset))', () => {
    const cfg: TrailingStopConfig = { ...beShortConfig, breakEvenOffsetPercent: 0.5 };
    // break-even stop = 100 × (1 − 0.005) = 99.5
    const s0 = initTrailingStop(cfg, 105);
    const r1 = computeTrailingStop(cfg, s0, 99);
    expect(r1.stopPrice).toBeLessThanOrEqual(99.5);
  });
});

// ---------------------------------------------------------------------------
// computeTrailingStop – tightened flag
// ---------------------------------------------------------------------------

describe('computeTrailingStop – tightened flag', () => {
  it('is false when stop does not move', () => {
    const s0 = initTrailingStop(longFixedConfig, 95);
    const r1 = computeTrailingStop(longFixedConfig, s0, 110); // activate & peak
    const r2 = computeTrailingStop(longFixedConfig, r1.state, 105); // no new peak
    expect(r2.tightened).toBe(false);
  });

  it('is true when stop moves to a higher level (long)', () => {
    const s0 = initTrailingStop(longFixedConfig, 95);
    const r1 = computeTrailingStop(longFixedConfig, s0, 101);
    const r2 = computeTrailingStop(longFixedConfig, r1.state, 110);
    expect(r2.tightened).toBe(true);
  });

  it('is true when stop moves to a lower level (short)', () => {
    const s0 = initTrailingStop(shortFixedConfig, 105);
    const r1 = computeTrailingStop(shortFixedConfig, s0, 99);
    const r2 = computeTrailingStop(shortFixedConfig, r1.state, 90);
    expect(r2.tightened).toBe(true);
  });

  it('is false before activation', () => {
    const s0 = initTrailingStop(longFixedConfig, 95);
    const r1 = computeTrailingStop(longFixedConfig, s0, 100.5);
    expect(r1.tightened).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// computeTrailingStop – state immutability
// ---------------------------------------------------------------------------

describe('computeTrailingStop – state immutability', () => {
  it('returns a new state object each call', () => {
    const s0 = initTrailingStop(longFixedConfig, 95);
    const r1 = computeTrailingStop(longFixedConfig, s0, 101);
    expect(r1.state).not.toBe(s0);
  });

  it('does not mutate the input state', () => {
    const s0 = initTrailingStop(longFixedConfig, 95);
    const original: TrailingStopState = { ...s0 };
    computeTrailingStop(longFixedConfig, s0, 110);
    expect(s0).toEqual(original);
  });
});

// ---------------------------------------------------------------------------
// computeTrailingStop – missing required parameters
// ---------------------------------------------------------------------------

describe('computeTrailingStop – missing config parameters', () => {
  it('holds stop at previous level when trailPercent is missing for fixedPercent method', () => {
    const cfg: TrailingStopConfig = {
      ...longFixedConfig,
      trailPercent: undefined,
    };
    const s0 = initTrailingStop(cfg, 95);
    const r1 = computeTrailingStop(cfg, s0, 110);
    // Cannot compute trail stop – falls back to previous level
    expect(r1.stopPrice).toBe(95);
  });

  it('holds stop at previous level when atr is missing for atr method', () => {
    const atrConfig: TrailingStopConfig = {
      method: 'atr',
      side: 'long',
      entryPrice: 100,
      activationThresholdPercent: 1,
      atrMultiplier: 2,
      breakEvenMigration: false,
    };
    const s0 = initTrailingStop(atrConfig, 95);
    const r1 = computeTrailingStop(atrConfig, s0, 110); // atr undefined
    expect(r1.stopPrice).toBe(95);
  });
});
