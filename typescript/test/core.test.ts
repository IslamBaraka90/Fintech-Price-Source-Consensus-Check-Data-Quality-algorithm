/**
 * Contract tests for the consensus check.
 *
 * The fixture is the cross-language acceptance anchor: 24 operational scenarios across
 * four themes — clean, zero-MAD, eligibility, and conflict — each with the full verdict
 * frozen from the reference implementation. Every field is asserted verbatim by this
 * suite and by the Python one.
 */

import assert from "node:assert/strict";
import { test } from "node:test";

import {
  CONTRACT_FIELDS,
  NORMAL_MAD_DENOMINATOR,
  consensus,
  parseTimestampMs,
  validatePolicy,
} from "../src/core.ts";
import {
  AS_OF,
  CASES,
  POLICY,
  STALE_EVENT_TIME,
  policy,
  quote,
  snapshot,
  testCase,
  verdict,
} from "./fixtures.ts";

const close = (a: number, b: number, tol = 1e-9) => Math.abs(a - b) < tol;

// --- the shared fixture ------------------------------------------------------- //
test("every case reproduces the reference verdict", () => {
  for (const row of CASES) {
    assert.deepEqual(consensus(row.snapshot, POLICY), row.expected, `${row.scenario}/${row.index}`);
  }
});

test("every case matches its expected status", () => {
  for (const row of CASES) {
    assert.equal(consensus(row.snapshot, POLICY).status, row.expected_status);
  }
});

test("the fixture covers four scenarios", () => {
  assert.deepEqual([...new Set(CASES.map((row) => row.scenario))].sort(), [
    "clean",
    "conflict",
    "eligibility",
    "zero-mad",
  ]);
});

test("the fixture exercises all three statuses", () => {
  assert.deepEqual([...new Set(CASES.map((row) => row.expected_status))].sort(), [
    "consensus",
    "disputed",
    "insufficient_sources",
  ]);
});

// --- independence is a gate ------------------------------------------------------ //
test("two sources sharing an owner are both excluded", () => {
  // Not down-weighted — excluded. One observation counted twice is not agreement.
  const result = verdict([
    quote("A", 100.0),
    quote("B", 100.01),
    quote("M1", 100.0, { owner_id: "OWNER-M" }),
    quote("M2", 100.0, { owner_id: "OWNER-M" }),
  ]);
  const excluded = result.diagnostics.excluded as Array<{ source: string; reason: string }>;
  assert.deepEqual(
    Object.fromEntries(excluded.map((row) => [row.source, row.reason])),
    { M1: "shared_owner", M2: "shared_owner" },
  );
});

test("five sources can fail quorum while three pass", () => {
  const three = verdict([quote("A", 100.0), quote("B", 100.01), quote("C", 100.02)]);
  const five = verdict([
    quote("A", 100.0),
    quote("B", 100.01),
    quote("M1", 100.0, { owner_id: "OWNER-M" }),
    quote("M2", 100.0, { owner_id: "OWNER-M" }),
    quote("M3", 100.0, { owner_id: "OWNER-M" }),
  ]);
  assert.equal(three.status, "consensus");
  assert.equal(five.status, "insufficient_sources");
});

test("a missing owner cannot vote", () => {
  const result = verdict([
    quote("A", 100.0),
    quote("B", 100.01),
    quote("C", 100.02, { owner_id: "" }),
  ]);
  assert.deepEqual(result.diagnostics.excluded, [{ source: "C", reason: "missing_owner" }]);
});

test("the fixture shared-owner case loses quorum", () => {
  const row = testCase("eligibility", 4);
  assert.equal(row.expected_status, "insufficient_sources");
  const excluded = row.expected.diagnostics.excluded as Array<{ source: string; reason: string }>;
  const byId = Object.fromEntries(excluded.map((e) => [e.source, e.reason]));
  assert.equal(byId.M1, "shared_owner");
  assert.equal(byId.M2, "shared_owner");
});

// --- contract compatibility -------------------------------------------------------- //
for (const field of CONTRACT_FIELDS) {
  test(`a mismatched ${field} is named`, () => {
    const result = verdict([
      quote("A", 100.0),
      quote("B", 100.01),
      quote("C", 100.02, { [field]: "SOMETHING-ELSE" }),
    ]);
    assert.deepEqual(result.diagnostics.excluded, [
      { source: "C", reason: `contract_mismatch:${field}` },
    ]);
  });
}

test("two mismatches drop quorum", () => {
  const row = testCase("eligibility", 5);
  assert.equal(row.expected_status, "insufficient_sources");
  const excluded = row.expected.diagnostics.excluded as Array<{ reason: string }>;
  assert.ok(excluded.every((e) => e.reason.startsWith("contract_mismatch:")));
});

test("one mismatch still leaves quorum", () => {
  assert.equal(testCase("eligibility", 2).expected_status, "consensus");
});

// --- freshness ---------------------------------------------------------------------- //
test("a stale quote is excluded", () => {
  const result = verdict([
    quote("A", 100.0),
    quote("B", 100.01),
    quote("C", 100.02, { event_time: STALE_EVENT_TIME }),
  ]);
  assert.deepEqual(result.diagnostics.excluded, [{ source: "C", reason: "stale" }]);
});

test("a future quote is a clock problem", () => {
  const result = verdict([
    quote("A", 100.0),
    quote("B", 100.01),
    quote("C", 100.02, { event_time: "2026-07-13T13:31:00.000Z" }),
  ]);
  assert.deepEqual(result.diagnostics.excluded, [{ source: "C", reason: "future_event" }]);
});

test("an unparseable event time is excluded not thrown", () => {
  const result = verdict([
    quote("A", 100.0),
    quote("B", 100.01),
    quote("C", 100.02, { event_time: "not-a-time" }),
  ]);
  assert.deepEqual(result.diagnostics.excluded, [
    { source: "C", reason: "invalid_event_time" },
  ]);
});

test("the age boundary is inclusive", () => {
  const result = verdict([
    quote("A", 100.0),
    quote("B", 100.01),
    quote("C", 100.02, { event_time: "2026-07-13T13:30:00.500Z" }),
  ]);
  assert.deepEqual(result.diagnostics.excluded, []);
});

// --- price validity -------------------------------------------------------------------- //
for (const bad of [0, -1, "100", null, true, NaN, Infinity] as unknown[]) {
  test(`an unusable price is excluded (${String(bad)})`, () => {
    const result = verdict([quote("A", 100.0), quote("B", 100.01), quote("C", bad)]);
    assert.deepEqual(result.diagnostics.excluded, [{ source: "C", reason: "invalid_price" }]);
  });
}

// --- robust statistics ------------------------------------------------------------------ //
test("the center is the median not the mean", () => {
  // A single wild source drags a mean; it cannot drag a median.
  const result = verdict([
    quote("A", 100.0), quote("B", 100.01), quote("C", 100.02), quote("D", 200.0),
  ]);
  assert.ok(close(result.diagnostics.initial_center as number, 100.015));
});

test("a lone outlier is filtered and the price retaken", () => {
  const result = verdict([
    quote("A", 100.0), quote("B", 100.01), quote("C", 100.02), quote("D", 100.4),
  ]);
  assert.equal(result.status, "consensus");
  assert.deepEqual(result.outliers, ["D"]);
  // The published price must not still be anchored by the removed source.
  assert.ok(close(result.consensus_price!, 100.01));
});

test("the robust scale divides by the normal constant", () => {
  const result = verdict([
    quote("A", 100.0), quote("B", 100.01), quote("C", 100.02), quote("D", 100.03),
  ]);
  const mad = result.diagnostics.mad as number;
  assert.ok(close(result.diagnostics.robust_scale as number, mad / NORMAL_MAD_DENOMINATOR));
});

test("zero MAD falls back to the absolute floor", () => {
  const result = verdict([
    quote("A", 100.0), quote("B", 100.0), quote("C", 100.0), quote("D", 100.4),
  ]);
  assert.equal(result.diagnostics.mad, 0);
  assert.equal(result.diagnostics.zero_mad_policy, "absolute_floor");
  assert.equal(result.diagnostics.applied_tolerance, POLICY.absolute_tolerance);
  assert.equal(result.status, "consensus");
  assert.deepEqual(result.outliers, ["D"]);
});

test("the floor is inclusive at its edge", () => {
  const result = verdict([
    quote("A", 100.0),
    quote("B", 100.0),
    quote("C", 100.0),
    quote("D", 100.0 + POLICY.absolute_tolerance),
  ]);
  assert.deepEqual(result.outliers, []);
  assert.ok((result.diagnostics.comparison_epsilon as number) > 0);
});

test("the applied tolerance is the larger of floor and adaptive", () => {
  const result = verdict(
    [quote("A", 100.0), quote("B", 100.5), quote("C", 101.0)],
    { maximum_tolerance: 100.0 },
  );
  const d = result.diagnostics;
  assert.equal(
    d.applied_tolerance,
    Math.max(d.absolute_tolerance as number, d.adaptive_tolerance as number),
  );
});

// --- the two refusals --------------------------------------------------------------------- //
test("wide dispersion is disputed not averaged", () => {
  const row = testCase("conflict", 0);
  assert.equal(row.expected_status, "disputed");
  assert.equal(row.expected.reason, "dispersion_exceeds_maximum_tolerance");
  assert.equal(row.expected.consensus_price, null);
});

test("a disputed snapshot marks every eligible source an outlier", () => {
  const row = testCase("conflict", 0);
  assert.equal(row.expected.outliers.length, row.snapshot.quotes.length);
  assert.deepEqual(row.expected.inliers, []);
});

test("quorum can be lost after the outlier filter", () => {
  const row = testCase("conflict", 1);
  assert.equal(row.expected_status, "disputed");
  assert.equal(row.expected.reason, "quorum_lost_after_outlier_filter");
});

test("insufficient sources reports before any statistics", () => {
  const result = verdict([quote("A", 100.0), quote("B", 100.01)]);
  assert.equal(result.status, "insufficient_sources");
  assert.ok(!("initial_center" in result.diagnostics));
});

test("every refusal returns null rather than a number", () => {
  for (const row of CASES) {
    if (row.expected.status !== "consensus") {
      assert.equal(row.expected.consensus_price, null);
    }
  }
});

// --- policy validation ---------------------------------------------------------------------- //
test("the fixture policy is valid", () => {
  validatePolicy(POLICY);
});

test("a quorum of one is refused", () => {
  // A "consensus" of one source is that source's opinion wearing a different hat.
  assert.throws(
    () => validatePolicy(policy({ minimum_independent_sources: 1 })),
    /invalid consensus policy/,
  );
});

for (const overrides of [
  { minimum_independent_sources: 2.5 },
  { z_threshold: 0 },
  { z_threshold: -1 },
  { z_threshold: Infinity },
  { absolute_tolerance: -0.01 },
  { maximum_tolerance: 0.0 },
  { max_age_ms: -1 },
  { max_age_ms: 1.5 },
  { expected_contract: {} },
  { expected_contract: null },
] as Array<Record<string, unknown>>) {
  test(`an invalid policy throws (${JSON.stringify(overrides)})`, () => {
    assert.throws(() => validatePolicy(policy(overrides)), /invalid consensus policy/);
  });
}

test("a maximum below the floor is refused", () => {
  assert.throws(
    () => validatePolicy(policy({ absolute_tolerance: 0.5, maximum_tolerance: 0.1 })),
    /invalid consensus policy/,
  );
});

// --- snapshot validation ---------------------------------------------------------------------- //
test("duplicate source ids throw", () => {
  assert.throws(
    () => verdict([quote("A", 100.0), quote("A", 100.01), quote("B", 100.02)]),
    /unique within a snapshot/,
  );
});

test("a missing source id throws", () => {
  const bad = quote("A", 100.0) as unknown as Record<string, unknown>;
  delete bad.source_id;
  assert.throws(
    () => verdict([bad as never, quote("B", 100.01)]),
    /non-empty source_id/,
  );
});

test("a non-list quotes throws", () => {
  assert.throws(
    () => consensus({ as_of: AS_OF, quotes: "nope" }, POLICY),
    /quotes must be a list/,
  );
});

test("input rows are never mutated", () => {
  const rows = [quote("A", 100.0), quote("B", 100.01), quote("C", 100.02)];
  const before = JSON.stringify(rows);
  consensus(snapshot(...rows), POLICY);
  assert.equal(JSON.stringify(rows), before);
});

test("quote order does not change the verdict", () => {
  const rows = [quote("A", 100.0), quote("B", 100.01), quote("C", 100.4), quote("D", 100.02)];
  const forward = consensus(snapshot(...rows), POLICY);
  const backward = consensus(snapshot(...[...rows].reverse()), POLICY);
  assert.equal(forward.status, backward.status);
  assert.equal(forward.consensus_price, backward.consensus_price);
  assert.deepEqual([...forward.inliers].sort(), [...backward.inliers].sort());
});

// --- timestamps ------------------------------------------------------------------------------- //
test("an impossible calendar date is rejected", () => {
  assert.throws(() => parseTimestampMs("2026-02-30T00:00:00Z"), /not a real calendar time/);
});

for (const timestamp of [
  "2026-07-13T13:30:00+00:00",
  "2026-07-13T13:30:00",
  "2026-13-13T13:30:00Z",
  "",
  null,
  0,
] as unknown[]) {
  test(`a malformed timestamp is rejected (${JSON.stringify(timestamp)})`, () => {
    assert.throws(() => parseTimestampMs(timestamp));
  });
}
