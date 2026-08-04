/**
 * Is this consensus load bearing, or is one source holding it up?
 *
 * The core module returns a verdict. This module attacks it.
 *
 * **Which single source is the verdict resting on?** — {@link sourceInfluence}
 * Leave-one-out, over every source in turn. If removing one flips `consensus` to
 * `insufficient_sources` or `disputed`, the agreement you are publishing is one outage
 * away from not existing — invisible in the verdict itself, since four agreeing sources
 * against a quorum of three look robust right up until any one drops.
 *
 * **How independent are these sources, really?** — {@link ownerConcentration}
 * "We have six price sources" is a procurement fact; "six sources and three owners" is
 * the operational one. `effective_sources` is what actually gets to vote.
 *
 * **Where are the cliff edges in my policy?** — {@link quorumSensitivity},
 * {@link toleranceSweep}
 * Both parameters are chosen by judgement and then never revisited.
 *
 * **What is failing across a whole session?** — {@link exclusionSummary}
 * One `stale` is a hiccup; four hundred is a feed to take out of the quorum.
 *
 * Nothing here estimates a price. Every function returns evidence about the *verdict*.
 */

import { type Verdict, consensus, validatePolicy } from "./core.ts";

export interface OwnerConcentration {
  observed_sources: number;
  distinct_owners: number;
  unowned_sources: number;
  owner_counts: Record<string, number>;
  effective_sources: number;
  shared_owner_sources: number;
  largest_owner_share: number;
  independence_ratio: number;
}

export interface InfluenceRow {
  source: string;
  status_without: string | null;
  status_changed: boolean;
  price_without: number | null;
  price_impact: number | null;
  critical: boolean;
}

export interface SourceInfluence {
  baseline_status: string;
  baseline_price: number | null;
  sources: InfluenceRow[];
  critical_sources: string[];
  is_fragile: boolean;
  max_abs_price_impact: number | null;
}

export interface QuorumPoint {
  minimum_independent_sources: number;
  status: string;
  reason: string;
  consensus_price: number | null;
  eligible: number;
  inliers: number;
}

export interface TolerancePoint {
  absolute_tolerance: number;
  status: string;
  consensus_price: number | null;
  inliers: number;
  outliers: number;
  applied_tolerance: number | undefined;
}

export interface ExclusionSummary {
  total_results: number;
  statuses: Record<string, number>;
  reasons: Record<string, number>;
  by_source: Record<string, Record<string, number>>;
  contract_mismatch_fields: Record<string, number>;
  total_exclusions: number;
  consensus_share: number;
}

const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

const sortedRecord = <T>(record: Record<string, T>): Record<string, T> =>
  Object.fromEntries(Object.entries(record).sort(([a], [b]) => compare(a, b)));

function requireSnapshot(snapshot: unknown): Record<string, unknown> {
  if (
    snapshot === null || typeof snapshot !== "object" || Array.isArray(snapshot) ||
    !Array.isArray((snapshot as Record<string, unknown>).quotes)
  ) {
    throw new Error("snapshot must be a mapping with a quotes list");
  }
  return snapshot as Record<string, unknown>;
}

/**
 * Measure how much of your "redundancy" is actually one vendor.
 *
 * `effective_sources` counts sources whose owner is unique in the snapshot — the ones
 * the shared-owner rule will actually let vote. `independence_ratio` is that over the
 * raw count: 1.0 means every source is its own owner, and anything lower is redundancy
 * you are paying for and not receiving.
 */
export function ownerConcentration(snapshot: unknown): OwnerConcentration {
  const source = requireSnapshot(snapshot);
  const quotes = source.quotes as Array<Record<string, unknown>>;
  const owners = quotes.map((quote) => quote.owner_id);

  const counts: Record<string, number> = {};
  let unowned = 0;
  for (const owner of owners) {
    if (typeof owner !== "string" || owner === "") unowned += 1;
    else counts[owner] = (counts[owner] ?? 0) + 1;
  }

  const values = Object.values(counts);
  const effective = values.filter((count) => count === 1).length;
  const largest = values.length ? Math.max(...values) : 0;

  return {
    observed_sources: quotes.length,
    distinct_owners: Object.keys(counts).length,
    unowned_sources: unowned,
    owner_counts: sortedRecord(counts),
    // Sources that will survive the shared-owner rule.
    effective_sources: effective,
    shared_owner_sources: values.filter((c) => c > 1).reduce((sum, c) => sum + c, 0),
    largest_owner_share: quotes.length ? largest / quotes.length : 0,
    independence_ratio: quotes.length ? effective / quotes.length : 0,
  };
}

/**
 * Leave-one-out: which sources is the verdict actually resting on?
 *
 * A source is `critical` when removing it changes the **status** — the verdict exists
 * only because that source was there. `price_impact` is the shift in `consensus_price`
 * when it is dropped; a large impact from one source means the median is being anchored
 * by it, which is the thing a median is supposed to prevent.
 */
export function sourceInfluence(snapshot: unknown, policy: unknown): SourceInfluence {
  const source = requireSnapshot(snapshot);
  validatePolicy(policy);
  const baseline = consensus(snapshot, policy);
  const quotes = source.quotes as Array<Record<string, unknown>>;

  const rows: InfluenceRow[] = quotes.map((quote) => {
    const id = String(quote.source_id);
    const reduced = {
      ...source,
      quotes: quotes.filter((row) => row.source_id !== id),
    };
    // Removing a quote can never make a valid snapshot invalid, so this cannot throw:
    // an emptied snapshot simply fails quorum like any other.
    const without = consensus(reduced, policy);
    const statusChanged = without.status !== baseline.status;
    const priceImpact =
      without.consensus_price !== null && baseline.consensus_price !== null
        ? without.consensus_price - baseline.consensus_price
        : null;

    return {
      source: id,
      status_without: without.status,
      status_changed: statusChanged,
      price_without: without.consensus_price,
      price_impact: priceImpact,
      critical: statusChanged,
    };
  });

  rows.sort((a, b) => compare(a.source, b.source));
  const critical = rows.filter((row) => row.critical).map((row) => row.source);
  const impacts = rows
    .filter((row) => row.price_impact !== null)
    .map((row) => Math.abs(row.price_impact!));

  return {
    baseline_status: baseline.status,
    baseline_price: baseline.consensus_price,
    sources: rows,
    critical_sources: critical,
    // The one-line answer: is this agreement one outage from disappearing?
    is_fragile: critical.length > 0,
    max_abs_price_impact: impacts.length ? Math.max(...impacts) : null,
  };
}

/**
 * Re-run the verdict across candidate quorum sizes.
 *
 * Read it for the point where the status changes. If your configured minimum sits one
 * step from that boundary, a single source going dark flips your published answer.
 */
export function quorumSensitivity(
  snapshot: unknown,
  policy: unknown,
  candidates: Iterable<number>,
): QuorumPoint[] {
  requireSnapshot(snapshot);
  validatePolicy(policy);
  const candidateList = [...candidates];
  if (candidateList.length === 0) throw new Error("candidates must not be empty");

  return candidateList.map((candidate) => {
    if (typeof candidate !== "number" || !Number.isInteger(candidate) || candidate < 2) {
      throw new Error("each quorum candidate must be an integer >= 2");
    }
    const verdict = consensus(snapshot, {
      ...(policy as Record<string, unknown>),
      minimum_independent_sources: candidate,
    });
    return {
      minimum_independent_sources: candidate,
      status: verdict.status,
      reason: verdict.reason,
      consensus_price: verdict.consensus_price,
      eligible: verdict.diagnostics.eligible_independent_source_count as number,
      inliers: verdict.inliers.length,
    };
  });
}

/**
 * Re-run the verdict across candidate absolute-tolerance floors.
 *
 * Widening the floor can only ever admit more sources, so `inliers` is monotonic — a
 * sweep where it is not indicates the snapshot changed under you.
 */
export function toleranceSweep(
  snapshot: unknown,
  policy: unknown,
  candidates: Iterable<number>,
): TolerancePoint[] {
  requireSnapshot(snapshot);
  const validated = validatePolicy(policy);
  const candidateList = [...candidates].map(Number);
  if (candidateList.length === 0) throw new Error("candidates must not be empty");
  if (candidateList.some((value) => !(value >= 0))) {
    throw new Error("tolerance candidates must be non-negative");
  }

  return candidateList.map((candidate) => {
    const verdict = consensus(snapshot, {
      ...(policy as Record<string, unknown>),
      absolute_tolerance: candidate,
      // The ceiling has to keep up, or every widening trips the dispersion guard
      // instead of showing what the floor alone would have done.
      maximum_tolerance: Math.max(validated.maximum_tolerance, candidate),
    });
    return {
      absolute_tolerance: candidate,
      status: verdict.status,
      consensus_price: verdict.consensus_price,
      inliers: verdict.inliers.length,
      outliers: verdict.outliers.length,
      applied_tolerance: verdict.diagnostics.applied_tolerance as number | undefined,
    };
  });
}

/**
 * Roll up exclusion reasons across many verdicts.
 *
 * `by_source` is the operational view. Contract mismatches are additionally grouped by
 * the offending *field*, because `currency` failing is a mapping bug and `session`
 * failing is a calendar bug.
 */
export function exclusionSummary(results: Iterable<unknown>): ExclusionSummary {
  const rows = [...results] as Verdict[];
  rows.forEach((row, index) => {
    if (
      row === null || typeof row !== "object" ||
      !("status" in row) || !("diagnostics" in row)
    ) {
      throw new Error(`results[${index}] must come from consensus()`);
    }
  });

  const statuses: Record<string, number> = {};
  const reasons: Record<string, number> = {};
  const bySource: Record<string, Record<string, number>> = {};
  const mismatchFields: Record<string, number> = {};

  for (const row of rows) {
    statuses[row.status] = (statuses[row.status] ?? 0) + 1;
    const excluded = (row.diagnostics.excluded ?? []) as Array<{
      source: string;
      reason: string;
    }>;
    for (const exclusion of excluded) {
      const reason = String(exclusion.reason);
      const source = String(exclusion.source);
      const head = reason.split(":", 1)[0]!;
      reasons[head] = (reasons[head] ?? 0) + 1;
      const bucket = (bySource[source] ??= {});
      bucket[head] = (bucket[head] ?? 0) + 1;
      if (head === "contract_mismatch" && reason.includes(":")) {
        const field = reason.slice(reason.indexOf(":") + 1);
        mismatchFields[field] = (mismatchFields[field] ?? 0) + 1;
      }
    }
  }

  return {
    total_results: rows.length,
    statuses: sortedRecord(statuses),
    reasons: sortedRecord(reasons),
    by_source: Object.fromEntries(
      Object.entries(bySource)
        .sort(([a], [b]) => compare(a, b))
        .map(([source, counts]) => [source, sortedRecord(counts)]),
    ),
    // currency failing is a mapping bug; session failing is a calendar bug.
    contract_mismatch_fields: sortedRecord(mismatchFields),
    total_exclusions: Object.values(reasons).reduce((sum, count) => sum + count, 0),
    consensus_share: rows.length ? (statuses.consensus ?? 0) / rows.length : 0,
  };
}
