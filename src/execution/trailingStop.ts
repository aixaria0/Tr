// ---------------------------------------------------------------------------
// Position and method types
// ---------------------------------------------------------------------------

/** Direction of the open position the stop is protecting. */
export type PositionSide = 'long' | 'short';

/**
 * Algorithm used to compute the trailing stop distance.
 *
 * - `fixedPercent` – stop trails at a fixed percentage below (long) or above
 *   (short) the peak price seen since entry.
 * - `atr`          – stop trails at `atrMultiplier × ATR` below (long) or
 *   above (short) the *current* price.
 * - `chandelier`   – stop trails at `atrMultiplier × ATR` below (long) or
 *   above (short) the *highest high* (long) or *lowest low* (short) seen since
 *   activation, mirroring the classic Chandelier Exit formula.
 */
export type TrailMethod = 'fixedPercent' | 'atr' | 'chandelier';

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

/** Immutable configuration for a single trailing-stop instance. */
export interface TrailingStopConfig {
  /** Algorithm used to compute the stop distance. */
  readonly method: TrailMethod;
  /** Direction of the position being protected. */
  readonly side: PositionSide;
  /** Entry price of the position in quote currency. */
  readonly entryPrice: number;
  /**
   * Minimum favorable price movement as a percentage of the entry price
   * required before trailing activates.
   * E.g. `0.5` means the price must move at least 0.5 % in the favorable
   * direction before the stop starts to trail.
   */
  readonly activationThresholdPercent: number;
  /**
   * Trail distance expressed as a percentage of the peak price.
   * Required when `method` is `fixedPercent`.  E.g. `1.5` = 1.5 %.
   * Must be > 0.
   */
  readonly trailPercent?: number;
  /**
   * Multiplier applied to the ATR to derive the stop distance.
   * Required when `method` is `atr` or `chandelier`.  E.g. `2.0`.
   * Must be > 0.  When omitted the internal fallback is `2.0`; it is
   * recommended to supply an explicit value so the intent is unambiguous.
   */
  readonly atrMultiplier?: number;
  /**
   * When `true`, the stop is first migrated to the break-even level the moment
   * trailing activates, before any further trailing takes place.  This
   * guarantees that the position can never return a loss once the trail fires.
   */
  readonly breakEvenMigration: boolean;
  /**
   * Small buffer added to the break-even price, expressed as a percentage of
   * the entry price.  For a long position the stop is placed at
   * `entryPrice × (1 + offset)`, locking in a small profit; for a short at
   * `entryPrice × (1 − offset)`.  Defaults to `0` (exact break-even) when
   * omitted.
   */
  readonly breakEvenOffsetPercent?: number;
}

// ---------------------------------------------------------------------------
// State and output types
// ---------------------------------------------------------------------------

/** Persistent state carried across successive calls to `computeTrailingStop`. */
export interface TrailingStopState {
  /** Current stop price in quote currency. */
  readonly stopPrice: number;
  /**
   * Most favorable price seen since entry.  For a long position this is the
   * running highest price; for a short it is the running lowest price.  Used
   * as the reference point for the Chandelier calculation.
   */
  readonly peakPrice: number;
  /**
   * `true` once the price has moved favorably by at least
   * `config.activationThresholdPercent` from the entry price.  Before
   * activation the stop remains fixed at its initial level.
   */
  readonly activated: boolean;
  /**
   * `true` once the stop has been migrated to (or beyond) the break-even level.
   * Becomes permanently `true` after the first migration and is never reset.
   */
  readonly atBreakEven: boolean;
}

/** Result returned by `computeTrailingStop` for a single price bar. */
export interface TrailingStopUpdate {
  /** Updated stop price after processing the current price. */
  readonly stopPrice: number;
  /** Full updated state for use as the `state` argument on the next call. */
  readonly state: TrailingStopState;
  /**
   * `true` when the stop moved closer to the current price (tightened) relative
   * to the previous bar.  Always `false` before activation.
   */
  readonly tightened: boolean;
}

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

/**
 * Compute the raw trailing stop price from the peak price and current bar.
 *
 * Returns `null` when the required configuration parameter is missing or
 * invalid (e.g. `atr` not supplied for an ATR-based method), so callers can
 * fall back to the previous stop level safely.
 */
function computeRawStop(
  config: TrailingStopConfig,
  peakPrice: number,
  currentPrice: number,
  atr: number | undefined,
): number | null {
  const { method, side, trailPercent, atrMultiplier = 2 } = config;

  if (method === 'fixedPercent') {
    if (trailPercent === undefined || !Number.isFinite(trailPercent) || trailPercent <= 0) {
      return null;
    }
    const factor = trailPercent / 100;
    return side === 'long'
      ? peakPrice * (1 - factor)
      : peakPrice * (1 + factor);
  }

  // atr and chandelier methods require a positive finite ATR value.
  if (atr === undefined || !Number.isFinite(atr) || atr <= 0) {
    return null;
  }
  if (!Number.isFinite(atrMultiplier) || atrMultiplier <= 0) {
    return null;
  }

  const distance = atr * atrMultiplier;

  if (method === 'atr') {
    // Trails from the current price.
    return side === 'long'
      ? currentPrice - distance
      : currentPrice + distance;
  }

  // chandelier: trails from the running peak (highest high / lowest low).
  return side === 'long'
    ? peakPrice - distance
    : peakPrice + distance;
}

/**
 * Compute the break-even stop price including the optional profit buffer.
 *
 * For a long position: `entryPrice × (1 + offset)`.
 * For a short position: `entryPrice × (1 − offset)`.
 */
function computeBreakEvenStop(config: TrailingStopConfig): number {
  const { entryPrice, breakEvenOffsetPercent = 0, side } = config;
  const offset = entryPrice * (clamp(breakEvenOffsetPercent, 0, 100) / 100);
  return side === 'long' ? entryPrice + offset : entryPrice - offset;
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Create the initial `TrailingStopState` for a newly opened position.
 *
 * The stop is placed at `initialStopPrice` and is inactive until price has
 * moved favorably by `config.activationThresholdPercent` from the entry.
 *
 * @param config           - trailing stop configuration
 * @param initialStopPrice - hard stop price set at entry (e.g. a fixed-risk stop)
 * @returns initial state to pass to the first `computeTrailingStop` call
 */
export function initTrailingStop(
  config: TrailingStopConfig,
  initialStopPrice: number,
): TrailingStopState {
  return {
    stopPrice: initialStopPrice,
    peakPrice: config.entryPrice,
    activated: false,
    atBreakEven: false,
  };
}

/**
 * Advance the trailing stop to the current price bar.
 *
 * The function is **pure**: it reads `config` and `state`, processes
 * `currentPrice` (and optionally `atr`), and returns a new `TrailingStopUpdate`
 * without mutating any argument.
 *
 * Guarantees:
 * - The stop never moves in the unfavourable direction (never loosened once set).
 * - Trailing activates only after the price has moved favorably by
 *   `config.activationThresholdPercent` from the entry price.
 * - When `config.breakEvenMigration` is `true`, the stop is first moved to the
 *   break-even level on the bar that triggers activation, before trailing begins.
 * - `atBreakEven` is set permanently once the stop reaches the break-even level
 *   and is never cleared.
 * - When the required ATR value is unavailable for `atr` or `chandelier` methods
 *   the stop is held at its previous level (safe no-change fallback).
 *
 * @param config       - trailing stop configuration (immutable across the life
 *                       of the position)
 * @param state        - stop state returned by the previous bar's call (or
 *                       `initTrailingStop` on the first bar)
 * @param currentPrice - current market price for the bar being processed
 * @param atr          - current ATR value; required for `atr` and `chandelier`
 *                       methods, ignored for `fixedPercent`
 * @returns updated stop price, full next state, and a tightened flag
 */
export function computeTrailingStop(
  config: TrailingStopConfig,
  state: TrailingStopState,
  currentPrice: number,
  atr?: number,
): TrailingStopUpdate {
  const { side, entryPrice, activationThresholdPercent, breakEvenMigration } = config;
  const { stopPrice: prevStop, peakPrice: prevPeak, activated: wasActivated, atBreakEven: wasAtBreakEven } = state;

  // --- Update the running peak (most favorable extreme price seen so far) ---
  const peakPrice =
    side === 'long'
      ? Math.max(prevPeak, currentPrice)
      : Math.min(prevPeak, currentPrice);

  // --- Check whether trailing should activate on this bar ------------------
  const activationFactor = activationThresholdPercent / 100;
  const activated =
    wasActivated ||
    (side === 'long'
      ? currentPrice >= entryPrice * (1 + activationFactor)
      : currentPrice <= entryPrice * (1 - activationFactor));

  // Before activation: stop is held fixed, peak is still tracked.
  if (!activated) {
    return {
      stopPrice: prevStop,
      state: { stopPrice: prevStop, peakPrice, activated: false, atBreakEven: wasAtBreakEven },
      tightened: false,
    };
  }

  // --- Compute raw trailing stop from method-specific formula --------------
  const rawTrailStop = computeRawStop(config, peakPrice, currentPrice, atr);

  // If computation is not possible (missing parameter), hold previous level.
  const trailStop = rawTrailStop ?? prevStop;

  // --- Determine break-even floor / ceiling --------------------------------
  const breakEvenStop = breakEvenMigration ? computeBreakEvenStop(config) : null;

  // Candidate stop: the more protective of the trailing level and break-even.
  let candidateStop: number;
  if (breakEvenStop !== null) {
    candidateStop =
      side === 'long'
        ? Math.max(trailStop, breakEvenStop)
        : Math.min(trailStop, breakEvenStop);
  } else {
    candidateStop = trailStop;
  }

  // --- Never loosen: stop can only move in the favorable direction ----------
  const nextStop =
    side === 'long'
      ? Math.max(candidateStop, prevStop)
      : Math.min(candidateStop, prevStop);

  // --- Update atBreakEven flag (permanently set once reached) --------------
  const atBreakEven =
    wasAtBreakEven ||
    (breakEvenStop !== null &&
      (side === 'long' ? nextStop >= breakEvenStop : nextStop <= breakEvenStop));

  // --- Determine whether the stop tightened on this bar --------------------
  const tightened =
    side === 'long' ? nextStop > prevStop : nextStop < prevStop;

  return {
    stopPrice: nextStop,
    state: { stopPrice: nextStop, peakPrice, activated: true, atBreakEven },
    tightened,
  };
}
