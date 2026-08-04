/** Tests for leave-one-out influence, owner concentration and the policy sweeps. */

import assert from "node:assert/strict";
import { test } from "node:test";

import { consensus } from "../src/core.ts";
import {
  exclusionSummary,
  ownerConcentration,
  quorumSensitivity,
  sourceInfluence,
  toleranceSweep,
} from "../src/independence.ts";
import { CASES, POLICY, STALE_EVENT_TIME, policy, quote, snapshot } from "./fixtures.ts";

const close = (a: number, b: number, tol = 1e-9) => Math.abs(a - b) < tol;

// --- ownerConcentration --------------------------------------------------------- //
test("fully independent sources score one", () => {
  const report = ownerConcentration(
    snapshot(quote("A", 100.0), quote("B", 100.01), quote("C", 100.02)),
  );
  assert.equal(report.independence_ratio, 1);
  assert.equal(report.distinct_owners, 3);
  assert.equal(report.effective_sources, 3);
});

test("a shared owner reduces the effective count", () => {
  // "Six sources" is procurement; "six sources, three owners" is operations.
  const report = ownerConcentration(
    snapshot(
      quote("A", 100.0),
      quote("M1", 100.0, { owner_id: "OWNER-M" }),
      quote("M2", 100.0, { owner_id: "OWNER-M" }),
    ),
  );
  assert.equal(report.observed_sources, 3);
  assert.equal(report.distinct_owners, 2);
  assert.equal(report.effective_sources, 1);
  assert.equal(report.shared_owner_sources, 2);
  assert.ok(close(report.independence_ratio, 1 / 3));
});

test("the largest owner share is reported", () => {
  const report = ownerConcentration(
    snapshot(
      quote("A", 100.0),
      quote("M1", 100.0, { owner_id: "OWNER-M" }),
      quote("M2", 100.0, { owner_id: "OWNER-M" }),
      quote("M3", 100.0, { owner_id: "OWNER-M" }),
    ),
  );
  assert.ok(close(report.largest_owner_share, 0.75));
});

test("unowned sources are counted separately", () => {
  const report = ownerConcentration(
    snapshot(quote("A", 100.0), quote("B", 100.01, { owner_id: "" })),
  );
  assert.equal(report.unowned_sources, 1);
  assert.equal(report.distinct_owners, 1);
});

test("the concentration agrees with the verdict exclusions", () => {
  const rows = [
    quote("A", 100.0),
    quote("B", 100.01),
    quote("M1", 100.0, { owner_id: "OWNER-M" }),
    quote("M2", 100.0, { owner_id: "OWNER-M" }),
  ];
  const report = ownerConcentration(snapshot(...rows));
  const excluded = consensus(snapshot(...rows), POLICY).diagnostics.excluded as Array<{
    reason: string;
  }>;
  assert.equal(
    excluded.filter((e) => e.reason === "shared_owner").length,
    report.shared_owner_sources,
  );
});

test("the report rejects a non-snapshot", () => {
  assert.throws(() => ownerConcentration({ nope: 1 }), /quotes list/);
});

// --- sourceInfluence ------------------------------------------------------------- //
test("a verdict resting on one source is fragile", () => {
  // Three sources and a quorum of three: every one of them is critical.
  const result = sourceInfluence(
    snapshot(quote("A", 100.0), quote("B", 100.01), quote("C", 100.02)),
    POLICY,
  );
  assert.equal(result.baseline_status, "consensus");
  assert.equal(result.is_fragile, true);
  assert.deepEqual([...result.critical_sources].sort(), ["A", "B", "C"]);
});

test("a comfortable quorum is not fragile", () => {
  const result = sourceInfluence(
    snapshot(
      quote("A", 100.0), quote("B", 100.01), quote("C", 100.02),
      quote("D", 100.01), quote("E", 100.02),
    ),
    POLICY,
  );
  assert.equal(result.is_fragile, false);
  assert.deepEqual(result.critical_sources, []);
});

test("dropping a source can change the price", () => {
  const result = sourceInfluence(
    snapshot(quote("A", 100.0), quote("B", 100.01), quote("C", 100.02), quote("D", 100.03)),
    POLICY,
  );
  assert.ok(result.sources.some((row) => row.price_impact !== null && row.price_impact !== 0));
  assert.ok(result.max_abs_price_impact! > 0);
});

test("removing an outlier barely moves the median", () => {
  // What a median is for — asserted rather than asserted about.
  const result = sourceInfluence(
    snapshot(quote("A", 100.0), quote("B", 100.01), quote("C", 100.02), quote("D", 100.4)),
    POLICY,
  );
  const outlier = result.sources.find((row) => row.source === "D")!;
  assert.equal(outlier.status_without, "consensus");
  assert.ok(Math.abs(outlier.price_impact!) < 0.02);
});

test("every source gets a row sorted by id", () => {
  const rows = sourceInfluence(
    snapshot(quote("C", 100.02), quote("A", 100.0), quote("B", 100.01)),
    POLICY,
  ).sources;
  assert.deepEqual(rows.map((row) => row.source), ["A", "B", "C"]);
});

test("fragility only speaks about verdicts that exist", () => {
  // A snapshot that already failed quorum cannot be made worse by losing a source.
  const result = sourceInfluence(
    snapshot(quote("A", 100.0)),
    policy({ minimum_independent_sources: 2 }),
  );
  assert.equal(result.baseline_status, "insufficient_sources");
  assert.equal(result.sources[0]!.status_without, "insufficient_sources");
  assert.equal(result.is_fragile, false);
});

test("emptying a snapshot fails quorum rather than throwing", () => {
  const result = sourceInfluence(
    snapshot(quote("A", 100.0)),
    policy({ minimum_independent_sources: 2 }),
  );
  assert.equal(result.sources[0]!.status_changed, false);
});

test("the baseline is the unmodified verdict", () => {
  const rows = [quote("A", 100.0), quote("B", 100.01), quote("C", 100.02)];
  const result = sourceInfluence(snapshot(...rows), POLICY);
  const direct = consensus(snapshot(...rows), POLICY);
  assert.equal(result.baseline_status, direct.status);
  assert.equal(result.baseline_price, direct.consensus_price);
});

// --- quorumSensitivity ------------------------------------------------------------ //
test("the sweep finds the quorum cliff", () => {
  const rows = [quote("A", 100.0), quote("B", 100.01), quote("C", 100.02), quote("D", 100.4)];
  const sweep = quorumSensitivity(snapshot(...rows), POLICY, [2, 3, 4]);
  const statuses = Object.fromEntries(
    sweep.map((row) => [row.minimum_independent_sources, row.status]),
  );
  assert.equal(statuses[2], "consensus");
  assert.equal(statuses[3], "consensus");
  // Four required but the outlier filter leaves three.
  assert.equal(statuses[4], "disputed");
});

test("one point per candidate in order", () => {
  const sweep = quorumSensitivity(
    snapshot(quote("A", 100.0), quote("B", 100.01), quote("C", 100.02)),
    POLICY,
    [2, 3, 5],
  );
  assert.deepEqual(sweep.map((row) => row.minimum_independent_sources), [2, 3, 5]);
});

test("a higher quorum never makes a verdict more confident", () => {
  const rows = [quote("A", 100.0), quote("B", 100.01), quote("C", 100.02)];
  const sweep = quorumSensitivity(snapshot(...rows), POLICY, [2, 3, 4, 5]);
  let seenFailure = false;
  for (const row of sweep) {
    if (row.status !== "consensus") seenFailure = true;
    else assert.ok(!seenFailure, "consensus reappeared at a higher quorum");
  }
});

for (const bad of [[], [1], [0], [2.5]] as number[][]) {
  test(`a bad quorum candidate throws (${JSON.stringify(bad)})`, () => {
    assert.throws(() =>
      quorumSensitivity(snapshot(quote("A", 100.0), quote("B", 100.01)), POLICY, bad),
    );
  });
}

// --- toleranceSweep ---------------------------------------------------------------- //
test("widening the floor admits more sources", () => {
  const rows = [quote("A", 100.0), quote("B", 100.0), quote("C", 100.0), quote("D", 100.4)];
  const sweep = toleranceSweep(snapshot(...rows), POLICY, [0.01, 0.1, 0.5, 1.0]);
  const inliers = sweep.map((row) => row.inliers);
  assert.deepEqual(inliers, [...inliers].sort((a, b) => a - b));
  assert.equal(sweep.at(-1)!.outliers, 0);
});

test("the applied tolerance tracks the floor", () => {
  const rows = [quote("A", 100.0), quote("B", 100.0), quote("C", 100.0)];
  const sweep = toleranceSweep(snapshot(...rows), POLICY, [0.05, 0.2]);
  assert.ok(close(sweep[0]!.applied_tolerance!, 0.05));
  assert.ok(close(sweep[1]!.applied_tolerance!, 0.2));
});

test("the ceiling keeps up with the floor", () => {
  // Otherwise every widening trips the dispersion guard instead of showing the floor.
  const rows = [quote("A", 100.0), quote("B", 100.0), quote("C", 100.0), quote("D", 100.4)];
  assert.equal(toleranceSweep(snapshot(...rows), POLICY, [5.0])[0]!.status, "consensus");
});

test("one point per tolerance in order", () => {
  const sweep = toleranceSweep(
    snapshot(quote("A", 100.0), quote("B", 100.01), quote("C", 100.02)),
    POLICY,
    [0.01, 0.5],
  );
  assert.deepEqual(sweep.map((row) => row.absolute_tolerance), [0.01, 0.5]);
});

for (const bad of [[], [-0.1]] as number[][]) {
  test(`a bad tolerance candidate throws (${JSON.stringify(bad)})`, () => {
    assert.throws(() =>
      toleranceSweep(snapshot(quote("A", 100.0), quote("B", 100.01)), POLICY, bad),
    );
  });
}

// --- exclusionSummary --------------------------------------------------------------- //
test("the summary counts statuses across a session", () => {
  const results = CASES.map((row) => consensus(row.snapshot, POLICY));
  const summary = exclusionSummary(results);
  assert.equal(summary.total_results, 24);
  assert.equal(summary.statuses.consensus, 17);
  assert.ok(close(summary.consensus_share, 17 / 24));
});

test("reasons are rolled up without their field suffix", () => {
  const summary = exclusionSummary(CASES.map((row) => consensus(row.snapshot, POLICY)));
  assert.ok("contract_mismatch" in summary.reasons);
  assert.ok(!Object.keys(summary.reasons).some((reason) => reason.includes(":")));
});

test("contract mismatch fields are broken out", () => {
  // currency failing is a mapping bug; session failing is a calendar bug.
  const summary = exclusionSummary(CASES.map((row) => consensus(row.snapshot, POLICY)));
  assert.equal(
    Object.values(summary.contract_mismatch_fields).reduce((a, b) => a + b, 0),
    summary.reasons.contract_mismatch,
  );
});

test("by_source names the repeat offender", () => {
  const rows = [
    quote("A", 100.0),
    quote("B", 100.01),
    quote("C", 100.02, { event_time: STALE_EVENT_TIME }),
  ];
  const results = Array.from({ length: 5 }, () => consensus(snapshot(...rows), POLICY));
  const summary = exclusionSummary(results);
  assert.equal(summary.by_source.C!.stale, 5);
  assert.ok(!("A" in summary.by_source));
});

test("a clean session has no exclusions", () => {
  const rows = [quote("A", 100.0), quote("B", 100.01), quote("C", 100.02)];
  const summary = exclusionSummary([consensus(snapshot(...rows), POLICY)]);
  assert.equal(summary.total_exclusions, 0);
  assert.deepEqual(summary.by_source, {});
  assert.equal(summary.consensus_share, 1);
});

test("an empty batch summarises to zero", () => {
  const summary = exclusionSummary([]);
  assert.equal(summary.total_results, 0);
  assert.equal(summary.consensus_share, 0);
});

test("the summary rejects foreign rows", () => {
  assert.throws(() => exclusionSummary([{ nope: 1 }]), /consensus/);
});
