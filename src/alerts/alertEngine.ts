import type { ConvictionInput, ConvictionResult } from '../indicators/convictionScore';

// ---------------------------------------------------------------------------
// Alert types
// ---------------------------------------------------------------------------

/**
 * Classification of a market alert.
 *
 * - `breakout`          – price breaks above resistance with bullish book pressure
 * - `dump`              – price breaks below support with bearish book pressure
 * - `reversal`          – RSI extreme combined with opposing book imbalance
 * - `liquidityVacuum`   – very low volume with thin book; high slippage risk
 * - `trendContinuation` – multiple indicators aligned in the same direction
 * - `highUncertainty`   – signals internally inconsistent; execution unreliable
 */
export type AlertType =
  | 'breakout'
  | 'dump'
  | 'reversal'
  | 'liquidityVacuum'
  | 'trendContinuation'
  | 'highUncertainty';

/** Urgency level of an alert. */
export type AlertSeverity = 'low' | 'medium' | 'high' | 'critical';

/** Market direction implied by an alert. */
export type AlertDirection = 'bullish' | 'bearish' | 'neutral';

/** A single emitted market alert. */
export interface Alert {
  /** Classification of the alert. */
  readonly type: AlertType;
  /** Urgency / importance of the alert. */
  readonly severity: AlertSeverity;
  /**
   * Model confidence in this alert, in [0, 1].
   * Derived from the strength of the triggering conditions.
   */
  readonly confidence: number;
  /** Price direction the alert implies. */
  readonly direction: AlertDirection;
  /** Unix timestamp (ms) when the alert was triggered. */
  readonly triggeredAt: number;
  /**
   * Key contributing factor values for logging and inspection.
   * Keys and value types are stable within each alert type.
   */
  readonly details: Readonly<Record<string, number | string | boolean>>;
}

// ---------------------------------------------------------------------------
// Internal thresholds
// ---------------------------------------------------------------------------

/**
 * Conditions required to trigger each alert type.
 * All threshold values refer to normalized signal scores in [0, 100] unless
 * noted otherwise.
 */
const THRESHOLDS: Readonly<{
  breakoutBollingerB: number;
  breakoutImbalance: number;
  dumpBollingerB: number;
  dumpImbalance: number;
  reversalRsiOversold: number;
  reversalRsiOverbought: number;
  reversalImbalanceShift: number;
  reversalBollingerLow: number;
  reversalBollingerHigh: number;
  liquidityVacuumVolumeRatio: number;
  trendContinuationMinSignals: number;
  trendContinuationMinDeviation: number;
  highUncertaintyLevel: number;
}> = {
  /** Bollinger %B score above this triggers breakout evaluation. */
  breakoutBollingerB: 80,
  /** Imbalance score above this (bid pressure) triggers breakout evaluation. */
  breakoutImbalance: 65,

  /** Bollinger %B score below this triggers dump evaluation. */
  dumpBollingerB: 20,
  /** Imbalance score below this (ask pressure) triggers dump evaluation. */
  dumpImbalance: 35,

  /** RSI score below this is considered oversold for reversal detection. */
  reversalRsiOversold: 30,
  /** RSI score above this is considered overbought for reversal detection. */
  reversalRsiOverbought: 70,
  /** Imbalance must be at least this far from neutral (50) for reversal alignment. */
  reversalImbalanceShift: 2,
  /** Bollinger %B must be at or below this to confirm a bullish reversal. */
  reversalBollingerLow: 35,
  /** Bollinger %B must be at or above this to confirm a bearish reversal. */
  reversalBollingerHigh: 65,

  /**
   * volume ratio (current / average) below this triggers liquidity-vacuum
   * evaluation.  In raw ratio units, not a [0, 100] score.
   */
  liquidityVacuumVolumeRatio: 0.40,

  /**
   * Minimum number of aligned signals (out of 5 checked) required to emit a
   * trend-continuation alert.
   */
  trendContinuationMinSignals: 3,
  /** Minimum conviction score deviation from 50 for trend continuation. */
  trendContinuationMinDeviation: 12,

  /**
   * conflictLevel (in [0, 1]) at or above which a high-uncertainty alert fires.
   * This threshold is intentionally set slightly above the execution-block level
   * so low uncertainty always remains below the alert threshold.
   */
  highUncertaintyLevel: 0.55,
} as const;

/**
 * Normalized score above this value is considered a bullish signal.
 * Used consistently across evaluators to classify individual signal scores.
 */
const BULLISH_SCORE_THRESHOLD = 55;

/**
 * Normalized score below this value is considered a bearish signal.
 * Used consistently across evaluators to classify individual signal scores.
 */
const BEARISH_SCORE_THRESHOLD = 45;

const SEVERITY_ORDER: Record<AlertSeverity, number> = {
  critical: 3,
  high: 2,
  medium: 1,
  low: 0,
};

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

/**
 * Map an absolute score deviation from 50 to an alert severity.
 * deviation ≥ 40 → critical, ≥ 30 → high, ≥ 15 → medium, else → low.
 */
function deviationToSeverity(deviation: number): AlertSeverity {
  if (deviation >= 40) return 'critical';
  if (deviation >= 30) return 'high';
  if (deviation >= 15) return 'medium';
  return 'low';
}

/**
 * Map a deviation from 50 (in [0, 50]) to a confidence in [0, 1].
 * Full deviation (50) → 1.0; zero deviation → 0.0.
 */
function deviationToConfidence(deviation: number): number {
  return clamp(deviation / 50, 0, 1);
}

// ---------------------------------------------------------------------------
// Per-alert evaluators
// ---------------------------------------------------------------------------

/**
 * Breakout: price has broken above the upper Bollinger Band with bid pressure
 * confirming buying interest.  Requires EMA and/or momentum alignment.
 *
 * Not emitted when conviction is blocked (conflicting signals).
 */
function evaluateBreakout(
  conviction: ConvictionResult,
  now: number,
): Alert | null {
  if (conviction.blocked) return null;

  const { bollingerB, imbalance, emaTrend, momentum } = conviction.signals;

  if (bollingerB < THRESHOLDS.breakoutBollingerB) return null;
  if (imbalance < THRESHOLDS.breakoutImbalance) return null;

  // Require at least one confirming signal (EMA or momentum bullish)
  const confirming = [emaTrend, momentum].filter(s => s > BULLISH_SCORE_THRESHOLD).length;
  if (confirming === 0) return null;

  const deviation = clamp(conviction.score - 50, 0, 50);
  // Confidence scales with score deviation and number of confirming signals
  const confidence = clamp(deviationToConfidence(deviation) * (0.70 + 0.15 * confirming), 0, 1);

  return {
    type: 'breakout',
    severity: deviationToSeverity(deviation),
    confidence,
    direction: 'bullish',
    triggeredAt: now,
    details: {
      bollingerB,
      imbalance,
      emaTrend,
      momentum,
      confirmingSignals: confirming,
      convictionScore: conviction.score,
    },
  };
}

/**
 * Dump: price has broken below the lower Bollinger Band with ask pressure
 * confirming selling interest.  Requires EMA and/or momentum alignment.
 *
 * Not emitted when conviction is blocked.
 */
function evaluateDump(
  conviction: ConvictionResult,
  now: number,
): Alert | null {
  if (conviction.blocked) return null;

  const { bollingerB, imbalance, emaTrend, momentum } = conviction.signals;

  if (bollingerB > THRESHOLDS.dumpBollingerB) return null;
  if (imbalance > THRESHOLDS.dumpImbalance) return null;

  const confirming = [emaTrend, momentum].filter(s => s < BEARISH_SCORE_THRESHOLD).length;
  if (confirming === 0) return null;

  const deviation = clamp(50 - conviction.score, 0, 50);
  const confidence = clamp(deviationToConfidence(deviation) * (0.70 + 0.15 * confirming), 0, 1);

  return {
    type: 'dump',
    severity: deviationToSeverity(deviation),
    confidence,
    direction: 'bearish',
    triggeredAt: now,
    details: {
      bollingerB,
      imbalance,
      emaTrend,
      momentum,
      confirmingSignals: confirming,
      convictionScore: conviction.score,
    },
  };
}

/**
 * Reversal: RSI is at an extreme (overbought or oversold) while the order-book
 * imbalance and Bollinger %B suggest the opposing direction is gaining ground.
 *
 * Not emitted when conviction is blocked.
 */
function evaluateReversal(
  conviction: ConvictionResult,
  now: number,
): Alert | null {
  if (conviction.blocked) return null;

  const { rsi, imbalance, bollingerB } = conviction.signals;

  // Bullish reversal: RSI oversold, imbalance shifting to bid, price near lower band
  const isBullishReversal =
    rsi < THRESHOLDS.reversalRsiOversold &&
    imbalance > (50 + THRESHOLDS.reversalImbalanceShift) &&
    bollingerB <= THRESHOLDS.reversalBollingerLow;

  // Bearish reversal: RSI overbought, imbalance shifting to ask, price near upper band
  const isBearishReversal =
    rsi > THRESHOLDS.reversalRsiOverbought &&
    imbalance < (50 - THRESHOLDS.reversalImbalanceShift) &&
    bollingerB >= THRESHOLDS.reversalBollingerHigh;

  if (!isBullishReversal && !isBearishReversal) return null;

  const direction: AlertDirection = isBullishReversal ? 'bullish' : 'bearish';

  // RSI extremity drives confidence: deeper extreme = higher confidence
  const rsiExtremity = isBullishReversal
    ? THRESHOLDS.reversalRsiOversold - rsi    // positive when RSI is below threshold
    : rsi - THRESHOLDS.reversalRsiOverbought; // positive when RSI is above threshold

  // Max RSI extremity in each direction is 30 (0 to threshold or threshold to 100)
  const confidence = clamp(rsiExtremity / 30, 0, 1) * 0.85;
  const severity = deviationToSeverity(rsiExtremity * 1.5);

  return {
    type: 'reversal',
    severity,
    confidence: clamp(confidence, 0, 1),
    direction,
    triggeredAt: now,
    details: {
      rsi,
      imbalance,
      bollingerB,
      rsiExtremity,
      convictionScore: conviction.score,
    },
  };
}

/**
 * Liquidity vacuum: current volume is far below average, creating thin book
 * conditions where execution carries high slippage risk.
 *
 * May fire even when conviction is blocked, since liquidity risk exists
 * independently of signal alignment.
 */
function evaluateLiquidityVacuum(
  input: ConvictionInput,
  conviction: ConvictionResult,
  now: number,
): Alert | null {
  const { current, average } = input.volumeTrend;
  const volumeRatio = average > 0 ? current / average : 1;

  if (volumeRatio >= THRESHOLDS.liquidityVacuumVolumeRatio) return null;

  // Confidence scales with how far below the threshold the ratio is
  const confidence = clamp(
    (1 - volumeRatio / THRESHOLDS.liquidityVacuumVolumeRatio) * 0.90,
    0,
    1,
  );

  const imbalanceExtreme = Math.abs(conviction.signals.imbalance - 50);

  // Direction derived from book imbalance: which side is thin
  const direction: AlertDirection =
    conviction.signals.imbalance > BULLISH_SCORE_THRESHOLD ? 'bullish' :
    conviction.signals.imbalance < BEARISH_SCORE_THRESHOLD ? 'bearish' : 'neutral';

  return {
    type: 'liquidityVacuum',
    severity: deviationToSeverity(imbalanceExtreme),
    confidence,
    direction,
    triggeredAt: now,
    details: {
      volumeRatio,
      imbalance: conviction.signals.imbalance,
      blocked: conviction.blocked,
      convictionScore: conviction.score,
    },
  };
}

/**
 * Trend continuation: three or more of the five directional signals (RSI, MACD,
 * EMA trend, momentum, imbalance) agree on the same direction and the overall
 * conviction score is sufficiently far from neutral.
 *
 * Not emitted when conviction is blocked.
 */
function evaluateTrendContinuation(
  conviction: ConvictionResult,
  now: number,
): Alert | null {
  if (conviction.blocked) return null;

  const { rsi, macd, emaTrend, momentum, imbalance } = conviction.signals;
  const tracked = [rsi, macd, emaTrend, momentum, imbalance];

  const bullishCount = tracked.filter(s => s > BULLISH_SCORE_THRESHOLD).length;
  const bearishCount = tracked.filter(s => s < BEARISH_SCORE_THRESHOLD).length;

  const dominantCount = Math.max(bullishCount, bearishCount);
  if (dominantCount < THRESHOLDS.trendContinuationMinSignals) return null;

  const deviation = Math.abs(conviction.score - 50);
  if (deviation < THRESHOLDS.trendContinuationMinDeviation) return null;

  const direction: AlertDirection = bullishCount >= bearishCount ? 'bullish' : 'bearish';

  // Confidence combines alignment ratio and score deviation
  const alignmentRatio = dominantCount / tracked.length;
  const confidence = clamp(alignmentRatio * deviationToConfidence(deviation), 0, 1);

  return {
    type: 'trendContinuation',
    severity: deviationToSeverity(deviation),
    confidence,
    direction,
    triggeredAt: now,
    details: {
      bullishSignalCount: bullishCount,
      bearishSignalCount: bearishCount,
      dominantSignalCount: dominantCount,
      convictionScore: conviction.score,
    },
  };
}

/**
 * High uncertainty: signals are internally inconsistent to a degree that makes
 * any directional decision unreliable.  Fires when `conviction.conflictLevel`
 * exceeds the threshold, which may coincide with `blocked` being true.
 *
 * Unlike the directional evaluators this alert can fire at any conflict level
 * above its threshold, regardless of whether the conviction is blocked.
 */
function evaluateHighUncertainty(
  conviction: ConvictionResult,
  now: number,
): Alert | null {
  if (conviction.conflictLevel < THRESHOLDS.highUncertaintyLevel) return null;

  const severity: AlertSeverity =
    conviction.conflictLevel >= 0.80 ? 'critical' :
    conviction.conflictLevel >= 0.65 ? 'high' : 'medium';

  return {
    type: 'highUncertainty',
    severity,
    confidence: conviction.conflictLevel,
    direction: 'neutral',
    triggeredAt: now,
    details: {
      conflictLevel: conviction.conflictLevel,
      blocked: conviction.blocked,
      convictionScore: conviction.score,
    },
  };
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Evaluate all alert conditions against the current conviction result.
 *
 * Each evaluator runs independently and is deterministic given the same inputs.
 * Zero or more alerts may fire per call.  The returned array is sorted by
 * severity descending (critical first), then by alert type alphabetically as
 * a stable tiebreaker.
 *
 * The `now` parameter is exposed so that callers can inject a fixed timestamp
 * for testing; it defaults to `Date.now()` in production use.
 *
 * @param input     - the same ConvictionInput passed to `computeConvictionScore`
 * @param conviction - result returned by `computeConvictionScore`
 * @param now       - Unix timestamp in milliseconds (defaults to `Date.now()`)
 * @returns alerts that triggered, sorted by severity descending
 */
export function evaluateAlerts(
  input: ConvictionInput,
  conviction: ConvictionResult,
  now = Date.now(),
): readonly Alert[] {
  const candidates: Array<Alert | null> = [
    evaluateBreakout(conviction, now),
    evaluateDump(conviction, now),
    evaluateReversal(conviction, now),
    evaluateLiquidityVacuum(input, conviction, now),
    evaluateTrendContinuation(conviction, now),
    evaluateHighUncertainty(conviction, now),
  ];

  const fired = candidates.filter((a): a is Alert => a !== null);

  return fired.sort((a, b) => {
    const severityDiff = SEVERITY_ORDER[b.severity] - SEVERITY_ORDER[a.severity];
    if (severityDiff !== 0) return severityDiff;
    return a.type < b.type ? -1 : a.type > b.type ? 1 : 0;
  });
}
