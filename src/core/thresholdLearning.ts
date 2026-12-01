import { DecisionLogEntry } from "./decisionLog";
import { Tier, TIERS } from "./types";

export interface TierStats {
  /** Answered without ever escalating — the only proxy for "this tier was enough" we have. */
  successes: number;
  /** Escalated, by the model or the user — "this tier was not enough." */
  failures: number;
}

/**
 * Weak uniform Beta(1,1) prior per tier. With `successes = failures = 0` the
 * posterior failure rate below is exactly 0.5 — maximally uncertain, not "this
 * tier is unreliable." The MIN_OBSERVATIONS gate (not this prior) is what
 * keeps a handful of early escalations from swinging a threshold; the prior
 * only keeps the rate estimate itself sane before that gate opens.
 */
const PRIOR = 1;

/**
 * Observations below this count never adjust anything — "priors alone never
 * move a dispatch" (the property this item's design is explicitly borrowed
 * from; see docs/competitive-analysis.md on opencode-model-router). Below the
 * gate, `learnedAdjustment` returns 0 for that tier regardless of what the
 * few observations happened to show.
 */
export const MIN_OBSERVATIONS = 20;

/**
 * Escalation rate this calibration targets. There is no measured "correct"
 * value — like budget.ts's THRESHOLD_SHIFT, this is a declared product
 * default, not a tuned optimum: some escalation is healthy (it is the safety
 * net for tasks that looked easy and weren't), so the target is not zero.
 */
const TARGET_ESCALATION_RATE = 0.15;

/** How strongly the observed rate's distance from the target moves the threshold. */
const ADJUSTMENT_SCALE = 1;

/** Same order of magnitude as budget/quality's shift in budget.ts; keeps this from acting like a pin. */
const MAX_ADJUSTMENT = 0.15;

function emptyStats(): Record<Tier, TierStats> {
  const stats = {} as Record<Tier, TierStats>;
  for (const tier of TIERS) stats[tier] = { successes: 0, failures: 0 };
  return stats;
}

/**
 * Only entries where the classifier's own tier was actually used (not
 * overridden by a pin) say anything about whether that tier was calibrated
 * well, so a pinned turn's escalation history is excluded rather than
 * blamed on the classifier.
 */
export function tallyOutcomes(entries: readonly DecisionLogEntry[]): Record<Tier, TierStats> {
  const stats = emptyStats();
  for (const entry of entries) {
    if (entry.tier === undefined || entry.decided.source !== "classifier") continue;
    if (entry.escalations.length > 0) stats[entry.tier].failures++;
    else stats[entry.tier].successes++;
  }
  return stats;
}

function posteriorFailureRate(s: TierStats): number {
  return (s.failures + PRIOR) / (s.successes + s.failures + 2 * PRIOR);
}

function clamp(min: number, max: number, n: number): number {
  return Math.min(max, Math.max(min, n));
}

/**
 * Per-tier threshold adjustment learned from real escalation outcomes — the
 * "online learning" counterpart to the offline CV tuning TIER_THRESHOLD
 * itself got (see classifier-accuracy-findings memory / budget.ts). Added to
 * `thresholdsFor(mode)` via `applyAdjustment`, never replacing it.
 *
 * A tier escalating more than the target rate raises its bar (demand more
 * model confidence before trusting it — it has been proving insufficient);
 * escalating less than the target lowers it (the evidence says it can be
 * trusted more readily). Below MIN_OBSERVATIONS the adjustment is exactly 0,
 * so a tier with little real usage keeps the measured "normal" baseline.
 */
export function learnedAdjustment(stats: Record<Tier, TierStats>): Record<Tier, number> {
  const adjustment = {} as Record<Tier, number>;
  for (const tier of TIERS) {
    const s = stats[tier];
    const n = s.successes + s.failures;
    adjustment[tier] = n < MIN_OBSERVATIONS ? 0 : clamp(-MAX_ADJUSTMENT, MAX_ADJUSTMENT, (posteriorFailureRate(s) - TARGET_ESCALATION_RATE) * ADJUSTMENT_SCALE);
  }
  return adjustment;
}
