import { describe, it, expect } from 'vitest';
import {
  evaluateRisk,
  type RiskConfig,
  type RiskSessionState,
  type RiskCheckInput,
} from '../riskManager';

// ---------------------------------------------------------------------------
// Shared fixtures
// ---------------------------------------------------------------------------

const baseConfig: RiskConfig = {
  mode: 'live',
  maxRiskPerTradeFraction: 0.02,
  dailyLossLimitFraction: 0.05,
  accountEquity: 10_000,
  maxConcurrentPositions: 5,
  cooldownAfterLossMs: 60_000,
  minConvictionScore: 60,
};

const cleanState: RiskSessionState = {
  openPositionCount: 0,
  dailyRealizedLoss: 0,
  lastLossAt: null,
};

const goodInput: RiskCheckInput = {
  side: 'long',
  notional: 100,
  convictionScore: 75,
  feedHealthy: true,
};

// A fixed timestamp used wherever `now` must be controlled.
const NOW = 1_700_000_000_000;

// ---------------------------------------------------------------------------
// Helper
// ---------------------------------------------------------------------------

function evaluate(
  overrides: {
    config?: Partial<RiskConfig>;
    state?: Partial<RiskSessionState>;
    input?: Partial<RiskCheckInput>;
    now?: number;
  } = {},
) {
  return evaluateRisk(
    { ...baseConfig, ...overrides.config },
    { ...cleanState, ...overrides.state },
    { ...goodInput, ...overrides.input },
    overrides.now ?? NOW,
  );
}

// ---------------------------------------------------------------------------
// 1. Feed quality gate
// ---------------------------------------------------------------------------

describe('evaluateRisk – feed quality gate', () => {
  it('denies when feed is unhealthy', () => {
    const result = evaluate({ input: { feedHealthy: false } });
    expect(result.allowed).toBe(false);
    expect(result.rule).toBe('feedDegraded');
  });

  it('includes feedHealthy in details', () => {
    const result = evaluate({ input: { feedHealthy: false } });
    expect(result.details.feedHealthy).toBe(false);
  });

  it('permits when feed is healthy', () => {
    const result = evaluate({ input: { feedHealthy: true } });
    expect(result.allowed).toBe(true);
  });

  it('feed check takes priority over conviction check', () => {
    const result = evaluate({
      input: { feedHealthy: false, convictionScore: 0 },
    });
    expect(result.rule).toBe('feedDegraded');
  });
});

// ---------------------------------------------------------------------------
// 2. Conviction threshold gate
// ---------------------------------------------------------------------------

describe('evaluateRisk – conviction threshold gate', () => {
  it('denies when conviction score is below the minimum', () => {
    const result = evaluate({ input: { convictionScore: 59 } });
    expect(result.allowed).toBe(false);
    expect(result.rule).toBe('convictionBelowThreshold');
  });

  it('permits when conviction score equals the minimum', () => {
    const result = evaluate({ input: { convictionScore: 60 } });
    expect(result.allowed).toBe(true);
  });

  it('permits when conviction score is above the minimum', () => {
    const result = evaluate({ input: { convictionScore: 100 } });
    expect(result.allowed).toBe(true);
  });

  it('includes conviction values in details', () => {
    const result = evaluate({ input: { convictionScore: 30 } });
    expect(result.details.convictionScore).toBe(30);
    expect(result.details.minConvictionScore).toBe(60);
  });

  it('conviction check takes priority over daily loss check', () => {
    const result = evaluate({
      input: { convictionScore: 0 },
      state: { dailyRealizedLoss: 10_000 },
    });
    expect(result.rule).toBe('convictionBelowThreshold');
  });
});

// ---------------------------------------------------------------------------
// 3. Daily loss limit gate
// ---------------------------------------------------------------------------

describe('evaluateRisk – daily loss limit gate', () => {
  it('denies when realized loss equals the limit', () => {
    // limit = 0.05 × 10_000 = 500
    const result = evaluate({ state: { dailyRealizedLoss: 500 } });
    expect(result.allowed).toBe(false);
    expect(result.rule).toBe('dailyLossLimitReached');
  });

  it('denies when realized loss exceeds the limit', () => {
    const result = evaluate({ state: { dailyRealizedLoss: 501 } });
    expect(result.allowed).toBe(false);
    expect(result.rule).toBe('dailyLossLimitReached');
  });

  it('permits when realized loss is just below the limit', () => {
    const result = evaluate({ state: { dailyRealizedLoss: 499.99 } });
    expect(result.allowed).toBe(true);
  });

  it('permits when daily loss is zero', () => {
    const result = evaluate({ state: { dailyRealizedLoss: 0 } });
    expect(result.allowed).toBe(true);
  });

  it('includes limit and current loss in details', () => {
    const result = evaluate({ state: { dailyRealizedLoss: 600 } });
    expect(result.details.dailyRealizedLoss).toBe(600);
    expect(result.details.dailyLossLimit).toBe(500);
  });

  it('daily loss check runs after conviction check', () => {
    const result = evaluate({
      state: { dailyRealizedLoss: 999 },
      input: { convictionScore: 59 },
    });
    expect(result.rule).toBe('convictionBelowThreshold');
  });
});

// ---------------------------------------------------------------------------
// 4. Cooldown gate
// ---------------------------------------------------------------------------

describe('evaluateRisk – cooldown gate', () => {
  it('denies when within cooldown window', () => {
    const lastLossAt = NOW - 30_000; // 30 s ago, cooldown is 60 s
    const result = evaluate({ state: { lastLossAt } });
    expect(result.allowed).toBe(false);
    expect(result.rule).toBe('cooldownActive');
  });

  it('permits when cooldown has exactly elapsed', () => {
    const lastLossAt = NOW - 60_000;
    const result = evaluate({ state: { lastLossAt } });
    expect(result.allowed).toBe(true);
  });

  it('permits when cooldown has passed', () => {
    const lastLossAt = NOW - 90_000;
    const result = evaluate({ state: { lastLossAt } });
    expect(result.allowed).toBe(true);
  });

  it('permits when lastLossAt is null', () => {
    const result = evaluate({ state: { lastLossAt: null } });
    expect(result.allowed).toBe(true);
  });

  it('permits when cooldownAfterLossMs is 0 (feature disabled)', () => {
    const result = evaluate({
      config: { cooldownAfterLossMs: 0 },
      state: { lastLossAt: NOW - 1 },
    });
    expect(result.allowed).toBe(true);
  });

  it('includes elapsed and remaining time in details', () => {
    const lastLossAt = NOW - 20_000;
    const result = evaluate({ state: { lastLossAt } });
    expect(result.details.elapsedMs).toBe(20_000);
    expect(result.details.remainingMs).toBe(40_000);
  });

  it('cooldown check runs after daily loss check', () => {
    const result = evaluate({
      state: { dailyRealizedLoss: 9_999, lastLossAt: NOW - 1 },
    });
    expect(result.rule).toBe('dailyLossLimitReached');
  });
});

// ---------------------------------------------------------------------------
// 5. Maximum concurrent positions gate
// ---------------------------------------------------------------------------

describe('evaluateRisk – max concurrent positions gate', () => {
  it('denies when open positions equal the maximum', () => {
    const result = evaluate({ state: { openPositionCount: 5 } });
    expect(result.allowed).toBe(false);
    expect(result.rule).toBe('maxConcurrentPositionsReached');
  });

  it('denies when open positions exceed the maximum', () => {
    const result = evaluate({ state: { openPositionCount: 6 } });
    expect(result.allowed).toBe(false);
    expect(result.rule).toBe('maxConcurrentPositionsReached');
  });

  it('permits when one slot is still available', () => {
    const result = evaluate({ state: { openPositionCount: 4 } });
    expect(result.allowed).toBe(true);
  });

  it('includes openPositionCount and max in details', () => {
    const result = evaluate({ state: { openPositionCount: 5 } });
    expect(result.details.openPositionCount).toBe(5);
    expect(result.details.maxConcurrentPositions).toBe(5);
  });

  it('position check runs after cooldown check', () => {
    const result = evaluate({
      state: { openPositionCount: 99, lastLossAt: NOW - 1 },
    });
    expect(result.rule).toBe('cooldownActive');
  });
});

// ---------------------------------------------------------------------------
// 6. Notional risk per trade gate
// ---------------------------------------------------------------------------

describe('evaluateRisk – notional risk gate', () => {
  it('denies when notional exceeds the per-trade limit', () => {
    // limit = 0.02 × 10_000 = 200
    const result = evaluate({ input: { notional: 201 } });
    expect(result.allowed).toBe(false);
    expect(result.rule).toBe('notionalExceedsMaxRisk');
  });

  it('permits when notional equals the limit', () => {
    const result = evaluate({ input: { notional: 200 } });
    expect(result.allowed).toBe(true);
  });

  it('permits when notional is below the limit', () => {
    const result = evaluate({ input: { notional: 50 } });
    expect(result.allowed).toBe(true);
  });

  it('includes notional and maxNotional in details', () => {
    const result = evaluate({ input: { notional: 300 } });
    expect(result.details.notional).toBe(300);
    expect(result.details.maxNotional).toBe(200);
  });

  it('notional check runs after max-positions check', () => {
    const result = evaluate({
      state: { openPositionCount: 5 },
      input: { notional: 999 },
    });
    expect(result.rule).toBe('maxConcurrentPositionsReached');
  });
});

// ---------------------------------------------------------------------------
// 7. Happy-path: all checks passed
// ---------------------------------------------------------------------------

describe('evaluateRisk – happy path', () => {
  it('allows trade when all checks pass', () => {
    const result = evaluate();
    expect(result.allowed).toBe(true);
    expect(result.rule).toBeNull();
  });

  it('returns reason string when allowed', () => {
    const result = evaluate();
    expect(typeof result.reason).toBe('string');
    expect(result.reason.length).toBeGreaterThan(0);
  });

  it('includes full details in the allowed decision', () => {
    const result = evaluate();
    expect(result.details).toMatchObject({
      mode: 'live',
      side: 'long',
      notional: 100,
      convictionScore: 75,
      feedHealthy: true,
      openPositionCount: 0,
      dailyRealizedLoss: 0,
    });
  });

  it('details include dailyLossLimit and maxNotional', () => {
    const result = evaluate();
    expect(result.details.dailyLossLimit).toBe(500);
    expect(result.details.maxNotional).toBe(200);
  });
});

// ---------------------------------------------------------------------------
// 8. Execution mode is reflected in details
// ---------------------------------------------------------------------------

describe('evaluateRisk – execution mode', () => {
  it('surfaces paper mode in details when allowed', () => {
    const result = evaluate({ config: { mode: 'paper' } });
    expect(result.allowed).toBe(true);
    expect(result.details.mode).toBe('paper');
  });

  it('surfaces paper mode in details when denied', () => {
    const result = evaluate({
      config: { mode: 'paper' },
      input: { feedHealthy: false },
    });
    expect(result.details.mode).toBe('paper');
  });

  it('applies conviction check in paper mode just as in live mode', () => {
    const result = evaluate({
      config: { mode: 'paper' },
      input: { convictionScore: 0 },
    });
    expect(result.rule).toBe('convictionBelowThreshold');
  });
});

// ---------------------------------------------------------------------------
// 9. Short side
// ---------------------------------------------------------------------------

describe('evaluateRisk – short side', () => {
  it('allows a short trade when all checks pass', () => {
    const result = evaluate({ input: { side: 'short' } });
    expect(result.allowed).toBe(true);
    expect(result.details.side).toBe('short');
  });

  it('denies a short trade when feed is degraded', () => {
    const result = evaluate({ input: { side: 'short', feedHealthy: false } });
    expect(result.rule).toBe('feedDegraded');
  });
});
