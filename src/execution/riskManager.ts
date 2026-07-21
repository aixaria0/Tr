// ---------------------------------------------------------------------------
// Execution mode
// ---------------------------------------------------------------------------

/**
 * Execution mode for the session.
 *
 * - `paper` – orders are simulated; risk rules still apply in full so that
 *   paper trading accurately reflects how a live session would behave.
 * - `live`  – orders are routed to a real venue.
 */
export type ExecutionMode = 'paper' | 'live';

// ---------------------------------------------------------------------------
// Deny reason codes
// ---------------------------------------------------------------------------

/**
 * Machine-readable code identifying the rule that blocked a trade request.
 * One code is returned per evaluation; checks are evaluated in priority order
 * and stop at the first denial.
 *
 * - `feedDegraded`                  – a required market feed is not healthy
 * - `convictionBelowThreshold`      – conviction score is below the required minimum
 * - `dailyLossLimitReached`         – cumulative daily loss has hit the configured cap
 * - `cooldownActive`                – cooldown period after a loss has not expired
 * - `maxConcurrentPositionsReached` – the position-count ceiling is already full
 * - `notionalExceedsMaxRisk`        – trade size exceeds the per-trade risk budget
 */
export type RiskDenyReason =
  | 'feedDegraded'
  | 'convictionBelowThreshold'
  | 'dailyLossLimitReached'
  | 'cooldownActive'
  | 'maxConcurrentPositionsReached'
  | 'notionalExceedsMaxRisk';

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

/**
 * Static risk parameters for the session.  All fractions are in the range
 * (0, 1] unless otherwise noted.
 */
export interface RiskConfig {
  /**
   * Execution mode.  Paper mode applies all rules identically; the mode is
   * surfaced in `RiskDecision.details` so downstream consumers can distinguish
   * simulated from live decisions.
   */
  readonly mode: ExecutionMode;
  /**
   * Maximum fraction of account equity that may be at risk on a single trade.
   * E.g. `0.02` = 2 %.  Must be in (0, 1].
   */
  readonly maxRiskPerTradeFraction: number;
  /**
   * Maximum cumulative daily loss expressed as a fraction of account equity.
   * E.g. `0.05` = 5 %.  Once reached, all new entries are blocked for the
   * remainder of the session.
   */
  readonly dailyLossLimitFraction: number;
  /**
   * Current account equity in quote currency.  Used to derive absolute
   * monetary limits from the fractional parameters above.  Must be > 0.
   */
  readonly accountEquity: number;
  /** Maximum number of positions that may be open at the same time. */
  readonly maxConcurrentPositions: number;
  /**
   * Duration in milliseconds to block new entries after any realized-loss
   * event.  Set to `0` to disable the cooldown.
   */
  readonly cooldownAfterLossMs: number;
  /**
   * Minimum conviction score in [0, 100] required to permit entry.  Requests
   * with a lower score are blocked regardless of all other conditions.
   */
  readonly minConvictionScore: number;
}

// ---------------------------------------------------------------------------
// Inputs
// ---------------------------------------------------------------------------

/** Properties of the trade being evaluated. */
export interface RiskCheckInput {
  /** Direction of the proposed trade. */
  readonly side: 'long' | 'short';
  /** Proposed trade size in quote currency. */
  readonly notional: number;
  /**
   * Conviction score in [0, 100] produced by the scoring model for this signal.
   * Higher values indicate stronger alignment across indicators.
   */
  readonly convictionScore: number;
  /**
   * `true` when all required market feeds are healthy; `false` when any feed
   * is degraded, stale, or disconnected.
   */
  readonly feedHealthy: boolean;
}

// ---------------------------------------------------------------------------
// Session state
// ---------------------------------------------------------------------------

/**
 * Mutable counters maintained by the caller across trades in a session.
 * This type is intentionally read-only so callers must build and pass a new
 * state object rather than mutating in place.
 */
export interface RiskSessionState {
  /** Number of positions currently open. */
  readonly openPositionCount: number;
  /**
   * Cumulative realized loss incurred today, expressed as a positive number in
   * quote currency.  Gains do not offset this value; it is a monotonically
   * increasing accumulator reset at the start of each trading day.
   */
  readonly dailyRealizedLoss: number;
  /**
   * Unix timestamp (ms) of the most recent realized-loss event, or `null` when
   * no loss has been recorded in the current session.
   */
  readonly lastLossAt: number | null;
}

// ---------------------------------------------------------------------------
// Decision output
// ---------------------------------------------------------------------------

/** Outcome of a single risk evaluation. */
export interface RiskDecision {
  /** `true` if all risk checks passed and execution may proceed. */
  readonly allowed: boolean;
  /** Human-readable summary of the decision outcome. */
  readonly reason: string;
  /**
   * The specific rule that blocked the request, or `null` when the decision is
   * `allowed`.
   */
  readonly rule: RiskDenyReason | null;
  /**
   * Key values used to reach the decision, included for logging and debugging.
   * Field names and value types are stable.
   */
  readonly details: Readonly<Record<string, number | string | boolean>>;
}

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

function deny(
  rule: RiskDenyReason,
  reason: string,
  details: Record<string, number | string | boolean>,
): RiskDecision {
  return { allowed: false, reason, rule, details };
}

function allow(details: Record<string, number | string | boolean>): RiskDecision {
  return { allowed: true, reason: 'All risk checks passed.', rule: null, details };
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Evaluate all risk rules against the current session state and proposed trade.
 *
 * Checks run in priority order and short-circuit on the first denial so that
 * `rule` always identifies the most critical blocker.  The function is pure
 * and deterministic: identical inputs always produce identical output.
 *
 * Evaluation order:
 * 1. Feed quality (data integrity gate)
 * 2. Conviction threshold (signal quality gate)
 * 3. Daily loss limit (capital preservation gate)
 * 4. Loss cooldown (emotional-control gate)
 * 5. Maximum concurrent positions (exposure concentration gate)
 * 6. Per-trade notional risk (sizing gate)
 *
 * @param config - static risk parameters for the session
 * @param state  - current session counters (positions, daily loss, last loss)
 * @param input  - properties of the proposed trade
 * @param now    - Unix timestamp in milliseconds (defaults to `Date.now()`)
 * @returns allow or deny decision with reason and diagnostic details
 */
export function evaluateRisk(
  config: RiskConfig,
  state: RiskSessionState,
  input: RiskCheckInput,
  now = Date.now(),
): RiskDecision {
  const {
    mode,
    accountEquity,
    maxRiskPerTradeFraction,
    dailyLossLimitFraction,
    maxConcurrentPositions,
    cooldownAfterLossMs,
    minConvictionScore,
  } = config;

  const { openPositionCount, dailyRealizedLoss, lastLossAt } = state;
  const { notional, convictionScore, feedHealthy, side } = input;

  // 1. Feed quality ----------------------------------------------------------
  if (!feedHealthy) {
    return deny(
      'feedDegraded',
      'Market feed is degraded; execution blocked until the feed recovers.',
      {
        mode,
        side,
        notional,
        convictionScore,
        feedHealthy,
        openPositionCount,
        dailyRealizedLoss,
      },
    );
  }

  // 2. Conviction threshold --------------------------------------------------
  if (convictionScore < minConvictionScore) {
    return deny(
      'convictionBelowThreshold',
      `Conviction score ${convictionScore} is below the required minimum of ${minConvictionScore}.`,
      {
        mode,
        side,
        notional,
        convictionScore,
        minConvictionScore,
        feedHealthy,
        openPositionCount,
        dailyRealizedLoss,
      },
    );
  }

  // 3. Daily loss limit ------------------------------------------------------
  const dailyLossLimit = dailyLossLimitFraction * accountEquity;
  if (dailyRealizedLoss >= dailyLossLimit) {
    return deny(
      'dailyLossLimitReached',
      `Daily loss limit of ${dailyLossLimit.toFixed(2)} reached (current loss: ${dailyRealizedLoss.toFixed(2)}).`,
      {
        mode,
        side,
        notional,
        convictionScore,
        feedHealthy,
        openPositionCount,
        dailyRealizedLoss,
        dailyLossLimit,
      },
    );
  }

  // 4. Cooldown after loss ---------------------------------------------------
  if (cooldownAfterLossMs > 0 && lastLossAt !== null) {
    const elapsedMs = now - lastLossAt;
    if (elapsedMs < cooldownAfterLossMs) {
      const remainingMs = cooldownAfterLossMs - elapsedMs;
      return deny(
        'cooldownActive',
        `Cooldown active: ${remainingMs} ms remaining after last loss.`,
        {
          mode,
          side,
          notional,
          convictionScore,
          feedHealthy,
          openPositionCount,
          dailyRealizedLoss,
          cooldownAfterLossMs,
          elapsedMs,
          remainingMs,
        },
      );
    }
  }

  // 5. Maximum concurrent positions ------------------------------------------
  if (openPositionCount >= maxConcurrentPositions) {
    return deny(
      'maxConcurrentPositionsReached',
      `Maximum concurrent positions (${maxConcurrentPositions}) already open.`,
      {
        mode,
        side,
        notional,
        convictionScore,
        feedHealthy,
        openPositionCount,
        maxConcurrentPositions,
        dailyRealizedLoss,
      },
    );
  }

  // 6. Notional risk per trade -----------------------------------------------
  const maxNotional = maxRiskPerTradeFraction * accountEquity;
  if (notional > maxNotional) {
    return deny(
      'notionalExceedsMaxRisk',
      `Trade notional ${notional.toFixed(2)} exceeds the maximum allowed ${maxNotional.toFixed(2)} (${(maxRiskPerTradeFraction * 100).toFixed(2)} % of equity).`,
      {
        mode,
        side,
        notional,
        convictionScore,
        feedHealthy,
        openPositionCount,
        dailyRealizedLoss,
        maxNotional,
        maxRiskPerTradeFraction,
      },
    );
  }

  // All checks passed --------------------------------------------------------
  return allow({
    mode,
    side,
    notional,
    convictionScore,
    feedHealthy,
    openPositionCount,
    dailyRealizedLoss,
    dailyLossLimit,
    maxNotional,
  });
}
