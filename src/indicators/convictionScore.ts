import type { CompositeImbalanceResult } from '../orderbook/imbalance';

// ---------------------------------------------------------------------------
// Signal input types
// ---------------------------------------------------------------------------

/** Raw RSI value in [0, 100]. */
export interface RsiSignal {
  /** RSI value in [0, 100]. 50 = neutral, >70 overbought, <30 oversold. */
  readonly value: number;
}

/** MACD line, signal line, and histogram. */
export interface MacdSignal {
  /** MACD line (fast EMA − slow EMA), in price units. */
  readonly macd: number;
  /** Signal line (EMA of MACD line), in price units. */
  readonly signal: number;
  /** Histogram (macd − signal). Positive = bullish momentum, negative = bearish. */
  readonly histogram: number;
  /**
   * Positive scale used to map the histogram to [0, 100].
   * Use the ATR or the rolling range of recent histogram values.
   * Must be > 0; values ≤ 0 produce a neutral score.
   */
  readonly normalizer: number;
}

/** Bollinger Bands state at the current bar. */
export interface BollingerSignal {
  /** Current price. */
  readonly price: number;
  /** Upper Bollinger Band (middle + k × σ). */
  readonly upper: number;
  /** Middle band (SMA). */
  readonly middle: number;
  /** Lower Bollinger Band (middle − k × σ). */
  readonly lower: number;
}

/** EMA trend signal. */
export interface EmaTrendSignal {
  /** Current price. */
  readonly price: number;
  /** EMA value at the same bar. */
  readonly ema: number;
  /**
   * Positive scale used to map (price − ema) / ema to [0, 100].
   * Use a typical relative deviation such as ATR/price or 0.02 for a 2 % band.
   * Must be > 0; values ≤ 0 produce a neutral score.
   */
  readonly normalizer: number;
}

/** Rate-of-change momentum signal. */
export interface MomentumSignal {
  /**
   * (price_now / price_n_bars_ago) − 1.
   * Positive = upward momentum, negative = downward.  Unbounded.
   */
  readonly rate: number;
  /**
   * Positive scale used to clamp and map the rate to [0, 100].
   * Use a typical look-back rate such as ATR/price or 0.03 for a 3 % band.
   * Must be > 0; values ≤ 0 produce a neutral score.
   */
  readonly normalizer: number;
}

/**
 * Volume trend signal combining volume level and directional flow.
 *
 * When volume is low (current ≪ average) the directional information is down-
 * weighted toward neutral.  When volume is high (current ≫ average) the
 * directional information is amplified.
 */
export interface VolumeTrendSignal {
  /** Volume observed in the current period. */
  readonly current: number;
  /** Rolling average volume over a look-back window. Must be ≥ 0. */
  readonly average: number;
  /**
   * Fraction of current-period volume attributed to the buy side, in [0, 1].
   * 1 = entirely buy-driven, 0 = entirely sell-driven, 0.5 = balanced.
   * Derive from trade-flow data (e.g. aggressor side tagging).
   */
  readonly buyRatio: number;
}

/**
 * Pre-computed order-book signals derived from the imbalance and microprice
 * modules.  Both scores are already normalized to [0, 100].
 */
export interface OrderBookSignals {
  /**
   * Composite imbalance score in [0, 100].
   * 50 = neutral, >50 = net bid pressure, <50 = net ask pressure.
   * Use the `score` field from `computeCompositeImbalance`.
   */
  readonly imbalanceScore: number;
  /**
   * Microprice bias in [0, 100].
   * Derived from (microprice − midprice) / (spread / 2) mapped to [0, 100].
   * 50 = microprice equals midprice (no directional bias).
   * Use `deriveOrderBookSignals` to compute this from a `MicropriceResult`.
   */
  readonly micropriceBias: number;
}

/** Full set of inputs required to compute a conviction score. */
export interface ConvictionInput {
  readonly orderBook: OrderBookSignals;
  readonly rsi: RsiSignal;
  readonly macd: MacdSignal;
  readonly bollinger: BollingerSignal;
  readonly ema: EmaTrendSignal;
  readonly momentum: MomentumSignal;
  readonly volumeTrend: VolumeTrendSignal;
}

// ---------------------------------------------------------------------------
// Output types
// ---------------------------------------------------------------------------

/**
 * Recommended trading action driven by the conviction score.
 *
 * - `enter`  – score strongly favours a direction; open or add to position
 * - `arm`    – score moderately favours a direction; prepare but do not execute
 * - `hold`   – score is near neutral; maintain current state
 * - `reduce` – score moderately opposes current position; trim exposure
 * - `exit`   – score strongly opposes current position; close or reverse
 */
export type ConvictionDecision = 'enter' | 'arm' | 'hold' | 'reduce' | 'exit';

/** Normalized score for each contributing signal, all in [0, 100]. */
export interface SignalScores {
  readonly imbalance: number;
  readonly micropriceBias: number;
  readonly rsi: number;
  readonly macd: number;
  readonly bollingerB: number;
  readonly emaTrend: number;
  readonly momentum: number;
  readonly volumeTrend: number;
}

/** Full output of the conviction scoring function. */
export interface ConvictionResult {
  /**
   * Composite conviction score in [0, 100].
   * 50 = neutral, >50 = bullish lean, <50 = bearish lean.
   * Damped toward 50 when signals conflict strongly.
   */
  readonly score: number;
  /** Recommended trading decision derived from the score and conflict level. */
  readonly decision: ConvictionDecision;
  /**
   * True when signal conflict is too high to act reliably.
   * Callers must not execute when this flag is set.
   */
  readonly blocked: boolean;
  /**
   * Normalized conflict level in [0, 1].
   * 0 = all signals agree, 1 = signals maximally disagree.
   */
  readonly conflictLevel: number;
  /** Each signal's normalized score in [0, 100] before weighting. */
  readonly signals: SignalScores;
}

// ---------------------------------------------------------------------------
// Weights and thresholds
// ---------------------------------------------------------------------------

/**
 * Per-signal weights for the weighted average.  Sum = 1.0.
 *
 * Order-book signals (30 %) reflect live market microstructure and respond
 * immediately to changes.  Technical indicators (70 %) capture price trends and
 * momentum over a look-back window and provide directional confirmation.
 */
export const SIGNAL_WEIGHTS = {
  imbalance: 0.20,
  micropriceBias: 0.10,
  rsi: 0.15,
  macd: 0.15,
  bollingerB: 0.10,
  emaTrend: 0.10,
  momentum: 0.10,
  volumeTrend: 0.10,
} as const satisfies Record<keyof SignalScores, number>;

/** Score at or above this value → decision: `enter`. */
const ENTER_THRESHOLD = 72;
/** Score at or above this value (and below ENTER_THRESHOLD) → decision: `arm`. */
const ARM_THRESHOLD = 60;
/** Score at or below this value → decision: `exit`. */
const EXIT_THRESHOLD = 28;
/** Score at or below this value (and above EXIT_THRESHOLD) → decision: `reduce`. */
const REDUCE_THRESHOLD = 40;
/** conflictLevel above this blocks execution. */
const CONFLICT_BLOCK_LEVEL = 0.50;
/**
 * Maximum fraction by which the raw score is pulled toward 50 when signals
 * fully conflict (conflictLevel = 1).
 */
const CONFLICT_MAX_DAMPING = 0.60;

// ---------------------------------------------------------------------------
// Internal normalization helpers
// ---------------------------------------------------------------------------

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

/**
 * Map a signed value in [−1, 1] to a score in [0, 100].
 * −1 → 0 (fully bearish), 0 → 50 (neutral), +1 → 100 (fully bullish).
 */
function signedToScore(signed: number): number {
  return clamp(50 + 50 * signed, 0, 100);
}

/**
 * Clamp value to [−1, 1] using scale as the unit radius, then map to [0, 100].
 * Returns 50 when scale is not a positive finite number.
 */
function normalizeWithScale(value: number, scale: number): number {
  if (!Number.isFinite(scale) || scale <= 0) return 50;
  return signedToScore(clamp(value / scale, -1, 1));
}

function normalizeImbalanceScore(score: number): number {
  return clamp(score, 0, 100);
}

function normalizeMicropriceBiasScore(score: number): number {
  return clamp(score, 0, 100);
}

/** RSI is natively in [0, 100]; clamp to guard against out-of-range inputs. */
function normalizeRsi(value: number): number {
  return clamp(value, 0, 100);
}

/**
 * Normalize the MACD histogram.
 * score = 50 + 50 × clamp(histogram / normalizer, −1, 1)
 */
function normalizeMacd(histogram: number, normalizer: number): number {
  return normalizeWithScale(histogram, normalizer);
}

/**
 * Normalize Bollinger %B = (price − lower) / (upper − lower).
 * Returns 50 when the band has zero width.
 */
function normalizeBollinger(price: number, upper: number, lower: number): number {
  const bandwidth = upper - lower;
  if (!Number.isFinite(bandwidth) || bandwidth <= 0) return 50;
  return clamp(((price - lower) / bandwidth) * 100, 0, 100);
}

/**
 * Normalize the EMA deviation: (price − ema) / ema, scaled by normalizer.
 * Returns 50 when ema ≤ 0 or normalizer ≤ 0.
 */
function normalizeEmaTrend(price: number, ema: number, normalizer: number): number {
  if (!Number.isFinite(ema) || ema <= 0 || !Number.isFinite(normalizer) || normalizer <= 0) {
    return 50;
  }
  return normalizeWithScale((price - ema) / ema, normalizer);
}

/**
 * Normalize the rate-of-change momentum value.
 * score = 50 + 50 × clamp(rate / normalizer, −1, 1)
 */
function normalizeMomentum(rate: number, normalizer: number): number {
  return normalizeWithScale(rate, normalizer);
}

/**
 * Normalize the volume trend signal.
 *
 * Directional base = buyRatio × 100 (0 → full sell, 50 → neutral, 100 → full buy).
 * A volume magnitude blend factor scales the deviation from 50 proportionally to
 * current/average ratio, capped at 2× average for full weight.  Below average,
 * the directional signal is down-weighted toward neutral.
 */
function normalizeVolumeTrend(buyRatio: number, current: number, average: number): number {
  const directional = clamp(buyRatio, 0, 1) * 100;
  if (!Number.isFinite(average) || average <= 0) return directional;
  // blend ∈ [0, 1]: 0 at zero volume, 0.5 at volume=average, 1.0 at volume=2×average+
  const blend = clamp(current / (2 * average), 0, 1);
  return clamp(50 + (directional - 50) * blend, 0, 100);
}

// ---------------------------------------------------------------------------
// Conflict detection
// ---------------------------------------------------------------------------

/**
 * Compute the population standard deviation of an array.
 * Returns 0 for arrays with fewer than 2 elements.
 */
function stdDev(values: readonly number[]): number {
  if (values.length < 2) return 0;
  const mean = values.reduce((s, v) => s + v, 0) / values.length;
  const variance = values.reduce((s, v) => s + (v - mean) ** 2, 0) / values.length;
  return Math.sqrt(variance);
}

// ---------------------------------------------------------------------------
// Decision derivation
// ---------------------------------------------------------------------------

function deriveDecision(score: number): ConvictionDecision {
  if (score >= ENTER_THRESHOLD) return 'enter';
  if (score >= ARM_THRESHOLD) return 'arm';
  if (score <= EXIT_THRESHOLD) return 'exit';
  if (score <= REDUCE_THRESHOLD) return 'reduce';
  return 'hold';
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Compute a composite conviction score from multi-modal market signals.
 *
 * Each signal is normalized independently to [0, 100] (50 = neutral, >50 = bullish,
 * <50 = bearish) and combined via a weighted average with explicit weights defined in
 * `SIGNAL_WEIGHTS`.
 *
 * Conflict detection measures the population standard deviation of all normalized
 * signal scores.  When signals disagree strongly the composite score is damped toward
 * 50 and `blocked` is set to true, preventing execution.
 *
 * @param input - raw signal values and their normalization parameters
 * @returns composite score, decision, conflict level, and per-signal breakdown
 */
export function computeConvictionScore(input: ConvictionInput): ConvictionResult {
  const signals: SignalScores = {
    imbalance: normalizeImbalanceScore(input.orderBook.imbalanceScore),
    micropriceBias: normalizeMicropriceBiasScore(input.orderBook.micropriceBias),
    rsi: normalizeRsi(input.rsi.value),
    macd: normalizeMacd(input.macd.histogram, input.macd.normalizer),
    bollingerB: normalizeBollinger(
      input.bollinger.price,
      input.bollinger.upper,
      input.bollinger.lower,
    ),
    emaTrend: normalizeEmaTrend(input.ema.price, input.ema.ema, input.ema.normalizer),
    momentum: normalizeMomentum(input.momentum.rate, input.momentum.normalizer),
    volumeTrend: normalizeVolumeTrend(
      input.volumeTrend.buyRatio,
      input.volumeTrend.current,
      input.volumeTrend.average,
    ),
  };

  const rawScore =
    signals.imbalance * SIGNAL_WEIGHTS.imbalance +
    signals.micropriceBias * SIGNAL_WEIGHTS.micropriceBias +
    signals.rsi * SIGNAL_WEIGHTS.rsi +
    signals.macd * SIGNAL_WEIGHTS.macd +
    signals.bollingerB * SIGNAL_WEIGHTS.bollingerB +
    signals.emaTrend * SIGNAL_WEIGHTS.emaTrend +
    signals.momentum * SIGNAL_WEIGHTS.momentum +
    signals.volumeTrend * SIGNAL_WEIGHTS.volumeTrend;

  // Conflict detection: population std dev across all normalized signal scores.
  // Maximum achievable std dev for values in [0, 100] is 50 (half at 0, half at 100).
  const signalValues: readonly number[] = Object.values(signals);
  const deviation = stdDev(signalValues);
  const conflictLevel = clamp(deviation / 50, 0, 1);

  // Damp the raw score toward neutral (50) proportionally to conflict severity.
  const damping = conflictLevel * CONFLICT_MAX_DAMPING;
  const score = clamp(rawScore * (1 - damping) + 50 * damping, 0, 100);

  const blocked = conflictLevel > CONFLICT_BLOCK_LEVEL;
  const decision = deriveDecision(score);

  return { score, decision, blocked, conflictLevel, signals };
}

/**
 * Derive `OrderBookSignals` from pre-computed imbalance and microprice values.
 *
 * This is a convenience helper that bridges the outputs of `computeCompositeImbalance`
 * and `computeMicroprice` / `computeWeightedMicroprice` into the format expected by
 * `ConvictionInput.orderBook`.
 *
 * The microprice bias is derived as:
 *   bias = clamp(50 + (microprice − midprice) / halfSpread × 50, 0, 100)
 *
 * A microprice above the midprice indicates bid pressure (score > 50).
 * A microprice below indicates ask pressure (score < 50).
 * Returns 50 when spread is zero or either price is not finite.
 *
 * @param imbalanceResult - output of `computeCompositeImbalance`
 * @param microprice - computed microprice (from `computeMicroprice` or `computeWeightedMicroprice`)
 * @param midprice - arithmetic midprice: (bestBid + bestAsk) / 2
 * @param spread - current bid-ask spread: bestAsk − bestBid
 */
export function deriveOrderBookSignals(
  imbalanceResult: CompositeImbalanceResult,
  microprice: number,
  midprice: number,
  spread: number,
): OrderBookSignals {
  const imbalanceScore = clamp(imbalanceResult.score, 0, 100);

  const halfSpread = spread / 2;
  const micropriceBias =
    Number.isFinite(halfSpread) && halfSpread > 0 && Number.isFinite(microprice) && Number.isFinite(midprice)
      ? clamp(50 + ((microprice - midprice) / halfSpread) * 50, 0, 100)
      : 50;

  return { imbalanceScore, micropriceBias };
}
