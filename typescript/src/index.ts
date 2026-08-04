/**
 * Auditable median/MAD consensus across contract-compatible price sources.
 *
 * Four vendors quote your instrument and they disagree. The average is wrong twice over:
 * a single bad tick drags the mean, and four feeds are not four opinions if two of them
 * resell the same upstream. This package answers with a median over sources that have
 * earned the right to vote — and says explicitly when nobody has.
 *
 * ```ts
 * import { consensus } from "fintech-price-consensus";
 *
 * const verdict = consensus(snapshot, policy);
 * ```
 *
 * Article: https://thefintechbuilder.com/market-data-engineering/data-quality/price-source-consensus-check/
 */

export {
  type Policy,
  type Quote,
  type Snapshot,
  type Status,
  type Verdict,
  COMPARISON_EPSILON,
  CONTRACT_FIELDS,
  EXCLUSION_REASONS,
  NORMAL_MAD_DENOMINATOR,
  STATUSES,
  consensus,
  parseTimestampMs,
  validatePolicy,
} from "./core.ts";

export {
  type ExclusionSummary,
  type InfluenceRow,
  type OwnerConcentration,
  type QuorumPoint,
  type SourceInfluence,
  type TolerancePoint,
  exclusionSummary,
  ownerConcentration,
  quorumSensitivity,
  sourceInfluence,
  toleranceSweep,
} from "./independence.ts";
