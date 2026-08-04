/**
 * Auditable median/MAD consensus across contract-compatible price sources.
 *
 * ## The question this answers
 *
 * Four vendors quote your instrument. They disagree. Which number do you publish?
 *
 * The tempting answer is the average, and it is wrong twice over: a single bad tick
 * drags the mean, and — the part people miss — **four feeds are not four opinions if
 * two of them resell the same upstream**. This module answers with a median over
 * sources that have earned the right to vote, and says explicitly when nobody has.
 *
 * ## Independence is a gate, not a footnote
 *
 * Every quote carries an `owner_id`. Two sources sharing one owner are both excluded as
 * `shared_owner` — not down-weighted, **excluded**. Corroboration between two feeds from
 * the same vendor is not corroboration; it is the same observation counted twice, and it
 * is exactly the shape that makes a wrong price look agreed.
 *
 * That is a deliberately harsh rule. A snapshot with five sources and two owners can fail
 * quorum while one with three sources passes, which looks backwards until you remember
 * what quorum is *for*.
 *
 * ## Robust, and honest about its own scale
 *
 * The centre is the **median**; the spread is the **MAD**, scaled by 0.6745. A classical
 * z-score divides by a standard deviation the outlier itself inflates — it scores the
 * very value it should catch as small. Median and MAD have a 50% breakdown point.
 *
 * When every source agrees exactly the MAD is **zero**, and an adaptive tolerance of zero
 * would flag any difference at all. So `absolute_tolerance` is a floor that always
 * applies, and `zero_mad_policy` records when it was load bearing.
 *
 * ## Three outcomes, two of them refusals
 *
 * `consensus` (quorum met among inliers), `insufficient_sources` (not enough eligible
 * independent sources) and `disputed` (dispersion beyond `maximum_tolerance`, or quorum
 * lost after the outlier filter). Both refusals return `null` rather than a number.
 *
 * A consensus here is a **diagnostic over eligible observations**. It is not a fair-value
 * estimate and not evidence that the market price is correct.
 */

/** Scales the MAD so it is comparable to a standard deviation on normal data. */
export const NORMAL_MAD_DENOMINATOR = 0.6745;

/** Fields that must match the expected contract for a quote to be comparable. */
export const CONTRACT_FIELDS = [
  "instrument_id",
  "currency",
  "price_type",
  "adjustment",
  "session",
] as const;

/** Every reason a quote can be excluded, `contract_mismatch` gaining a `:field`. */
export const EXCLUSION_REASONS = [
  "missing_owner",
  "shared_owner",
  "invalid_price",
  "contract_mismatch",
  "invalid_event_time",
  "future_event",
  "stale",
] as const;

export const STATUSES = ["consensus", "insufficient_sources", "disputed"] as const;

/**
 * Compared with a tiny epsilon so a price landing exactly on the tolerance is an inlier
 * rather than a float-representation casualty.
 */
export const COMPARISON_EPSILON = 1e-12;

export type Status = (typeof STATUSES)[number];

export interface Quote {
  source_id: string;
  owner_id: string;
  price: number;
  event_time: string;
  instrument_id: string;
  currency: string;
  price_type: string;
  adjustment: string;
  session: string;
  [key: string]: unknown;
}

export interface Snapshot {
  as_of: string;
  quotes: Quote[];
  [key: string]: unknown;
}

export interface Policy {
  minimum_independent_sources: number;
  z_threshold: number;
  absolute_tolerance: number;
  maximum_tolerance: number;
  max_age_ms: number;
  expected_contract: Record<string, unknown>;
  [key: string]: unknown;
}

export interface Verdict {
  status: Status;
  reason: string;
  consensus_price: number | null;
  inliers: string[];
  outliers: string[];
  diagnostics: Record<string, unknown>;
}

const TIMESTAMP = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,6}))?Z$/;

const isLeapYear = (year: number): boolean =>
  (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;

const MONTH_LENGTHS = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

const daysInMonth = (year: number, month: number): number =>
  month === 2 && isLeapYear(year) ? 29 : MONTH_LENGTHS[month - 1]!;

/** Days since 1970-01-01 by integer arithmetic — not `Date.UTC`, which rolls over. */
function daysFromCivil(year: number, month: number, day: number): number {
  const y = year - (month <= 2 ? 1 : 0);
  const era = Math.floor(y / 400);
  const yearOfEra = y - era * 400;
  const dayOfYear = Math.floor((153 * (month + (month > 2 ? -3 : 9)) + 2) / 5) + day - 1;
  const dayOfEra =
    yearOfEra * 365 + Math.floor(yearOfEra / 4) - Math.floor(yearOfEra / 100) + dayOfYear;
  return era * 146097 + dayOfEra - 719468;
}

/** Parse a UTC timestamp to integer milliseconds. `Z` only, strict on calendar dates. */
export function parseTimestampMs(value: unknown, field = "timestamp"): number {
  if (typeof value !== "string" || !value.endsWith("Z")) {
    throw new Error("timestamps must be UTC strings ending in Z");
  }
  const match = TIMESTAMP.exec(value);
  if (match === null) throw new Error("timestamps must be UTC strings ending in Z");

  const [year, month, day, hour, minute, second] = match
    .slice(1, 7)
    .map(Number) as [number, number, number, number, number, number];
  const fraction = match[7] ?? "";
  const microsecond = fraction === "" ? 0 : Number(fraction.padEnd(6, "0"));

  if (
    month < 1 || month > 12 ||
    day < 1 || day > daysInMonth(year, month) ||
    hour > 23 || minute > 59 || second > 59
  ) {
    throw new Error(`${field} is not a real calendar time: ${JSON.stringify(value)}`);
  }

  return (
    daysFromCivil(year, month, day) * 86_400_000 +
    (hour * 3600 + minute * 60 + second) * 1000 +
    Math.floor(microsecond / 1000)
  );
}

/** The median of a non-empty list of numbers. */
function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0
    ? (sorted[middle - 1]! + sorted[middle]!) / 2
    : sorted[middle]!;
}

const isNumber = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value);

/**
 * Reject a policy that could not produce an auditable verdict.
 *
 * `minimum_independent_sources` must be at least 2: a "consensus" of one source is that
 * source's opinion wearing a different hat.
 */
export function validatePolicy(policy: unknown): Policy {
  if (policy === null || typeof policy !== "object" || Array.isArray(policy)) {
    throw new Error("invalid consensus policy");
  }
  const source = policy as Record<string, unknown>;
  const minimum = source.minimum_independent_sources;
  const zThreshold = source.z_threshold;
  const floor = source.absolute_tolerance;
  const maximum = source.maximum_tolerance;
  const maxAgeMs = source.max_age_ms;
  const contract = source.expected_contract;

  if (
    typeof minimum !== "number" || !Number.isInteger(minimum) || minimum < 2 ||
    !isNumber(zThreshold) || zThreshold <= 0 ||
    !isNumber(floor) || floor < 0 ||
    !isNumber(maximum) || maximum < floor ||
    typeof maxAgeMs !== "number" || !Number.isInteger(maxAgeMs) || maxAgeMs < 0 ||
    contract === null || typeof contract !== "object" || Array.isArray(contract) ||
    CONTRACT_FIELDS.some((field) => !(field in (contract as Record<string, unknown>)))
  ) {
    throw new Error("invalid consensus policy");
  }
  return { ...source } as Policy;
}

/**
 * Why this quote may not vote, or `null` if it may.
 *
 * Ordered by how fundamental the problem is: an unowned or duplicated source cannot vote
 * whatever its price says, and a mismatched contract makes freshness irrelevant.
 */
function exclusionReason(
  quote: Record<string, unknown>,
  ownerCounts: Map<unknown, number>,
  contract: Record<string, unknown>,
  asOfMs: number,
  maxAgeMs: number,
): string | null {
  const owner = quote.owner_id;
  if (typeof owner !== "string" || owner === "") return "missing_owner";
  // Not down-weighted — excluded. Two feeds from one vendor are one observation.
  if ((ownerCounts.get(owner) ?? 0) > 1) return "shared_owner";

  const price = quote.price;
  if (typeof price !== "number" || !Number.isFinite(price) || price <= 0) {
    return "invalid_price";
  }

  const mismatch = CONTRACT_FIELDS.find((field) => quote[field] !== contract[field]);
  // A price in another currency is not a disagreement; it is another quantity.
  if (mismatch) return `contract_mismatch:${mismatch}`;

  let eventMs: number;
  try {
    eventMs = parseTimestampMs(quote.event_time, "event_time");
  } catch {
    return "invalid_event_time";
  }

  const ageMs = asOfMs - eventMs;
  // Dated ahead of the snapshot: a clock problem, not a price one.
  if (ageMs < 0) return "future_event";
  if (ageMs > maxAgeMs) return "stale";
  return null;
}

/**
 * Classify one aligned snapshot without repairing or normalizing its inputs.
 *
 * Returns a verdict with `status`, `reason`, `consensus_price` (`null` unless
 * `consensus`), the `inliers` and `outliers` by source id, and `diagnostics` carrying
 * every intermediate quantity — the centre, the MAD, the adaptive and applied
 * tolerances, and the full exclusion list with reasons.
 */
export function consensus(snapshot: unknown, policy: unknown): Verdict {
  const validated = validatePolicy(policy);
  const minimum = validated.minimum_independent_sources;
  const zThreshold = validated.z_threshold;
  const floor = validated.absolute_tolerance;
  const maximum = validated.maximum_tolerance;
  const maxAgeMs = validated.max_age_ms;
  const contract = validated.expected_contract;

  if (snapshot === null || typeof snapshot !== "object" || Array.isArray(snapshot)) {
    throw new Error("snapshot must be a mapping");
  }
  const source = snapshot as Record<string, unknown>;
  const quotes = source.quotes;
  if (!Array.isArray(quotes)) throw new Error("snapshot.quotes must be a list");
  const asOfMs = parseTimestampMs(source.as_of, "as_of");

  const rows = quotes as Array<Record<string, unknown>>;
  const sourceIds = rows
    .filter((row) => row !== null && typeof row === "object" && !Array.isArray(row))
    .map((row) => row.source_id);
  if (
    sourceIds.length !== rows.length ||
    sourceIds.some((value) => typeof value !== "string" || value === "")
  ) {
    throw new Error("every quote needs a non-empty source_id");
  }
  if (new Set(sourceIds).size !== sourceIds.length) {
    throw new Error("source_id values must be unique within a snapshot");
  }

  const ownerCounts = new Map<unknown, number>();
  for (const row of rows) {
    ownerCounts.set(row.owner_id, (ownerCounts.get(row.owner_id) ?? 0) + 1);
  }

  const eligible: Array<Record<string, unknown>> = [];
  const excluded: Array<{ source: string; reason: string }> = [];
  for (const row of rows) {
    const reason = exclusionReason(row, ownerCounts, contract, asOfMs, maxAgeMs);
    if (reason) excluded.push({ source: row.source_id as string, reason });
    else eligible.push(row);
  }

  const baseDiagnostics: Record<string, unknown> = {
    observed_source_count: rows.length,
    eligible_independent_source_count: eligible.length,
    minimum_independent_sources: minimum,
    excluded,
  };

  if (eligible.length < minimum) {
    return {
      status: "insufficient_sources",
      reason: "quorum_not_met_after_eligibility",
      consensus_price: null,
      inliers: [],
      outliers: [],
      diagnostics: baseDiagnostics,
    };
  }

  const center = median(eligible.map((row) => row.price as number));
  const rawMad = median(eligible.map((row) => Math.abs((row.price as number) - center)));
  const robustScale = rawMad > 0 ? rawMad / NORMAL_MAD_DENOMINATOR : 0;
  const adaptiveTolerance = zThreshold * robustScale;
  // The floor always applies. With every source agreeing exactly the MAD is zero, and a
  // zero tolerance would flag any difference at all.
  const appliedTolerance = Math.max(floor, adaptiveTolerance);

  const diagnostics: Record<string, unknown> = {
    ...baseDiagnostics,
    initial_center: center,
    mad: rawMad,
    robust_scale: robustScale,
    adaptive_tolerance: adaptiveTolerance,
    absolute_tolerance: floor,
    applied_tolerance: appliedTolerance,
    maximum_tolerance: maximum,
    zero_mad_policy: rawMad === 0 ? "absolute_floor" : "not_applicable",
  };

  if (appliedTolerance > maximum) {
    // The sources do not agree enough for a median to mean anything.
    return {
      status: "disputed",
      reason: "dispersion_exceeds_maximum_tolerance",
      consensus_price: null,
      inliers: [],
      outliers: eligible.map((row) => row.source_id as string),
      diagnostics,
    };
  }

  diagnostics.comparison_epsilon = COMPARISON_EPSILON;
  const inlierRows = eligible.filter(
    (row) =>
      Math.abs((row.price as number) - center) <= appliedTolerance + COMPARISON_EPSILON,
  );
  const outlierRows = eligible.filter(
    (row) =>
      Math.abs((row.price as number) - center) > appliedTolerance + COMPARISON_EPSILON,
  );
  diagnostics.inlier_independent_source_count = inlierRows.length;

  if (inlierRows.length < minimum) {
    return {
      status: "disputed",
      reason: "quorum_lost_after_outlier_filter",
      consensus_price: null,
      inliers: inlierRows.map((row) => row.source_id as string),
      outliers: outlierRows.map((row) => row.source_id as string),
      diagnostics,
    };
  }

  return {
    status: "consensus",
    reason: "quorum_met",
    // Re-taken over the inliers, not the eligible set: the outliers have been removed,
    // so the published number must not still be anchored by them.
    consensus_price: median(inlierRows.map((row) => row.price as number)),
    inliers: inlierRows.map((row) => row.source_id as string),
    outliers: outlierRows.map((row) => row.source_id as string),
    diagnostics,
  };
}
