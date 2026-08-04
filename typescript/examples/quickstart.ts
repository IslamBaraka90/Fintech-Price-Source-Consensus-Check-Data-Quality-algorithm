/**
 * Take a consensus price, then find out what it is resting on.
 *
 * Run:  npm run example
 */

import { createRequire } from "node:module";

import {
  type Policy,
  type Quote,
  type Snapshot,
  consensus,
  exclusionSummary,
  ownerConcentration,
  quorumSensitivity,
  sourceInfluence,
  toleranceSweep,
} from "../src/index.ts";

const require = createRequire(import.meta.url);
const FIXTURE = require("../test/fixtures/fixtures.json") as {
  as_of: string;
  contract: Record<string, string>;
  policy: Policy;
  cases: Array<{ snapshot: Snapshot }>;
};

const { as_of: AS_OF, contract: CONTRACT, policy: POLICY, cases: CASES } = FIXTURE;

const rule = (title: string) => console.log(`\n${title}\n${"-".repeat(title.length)}`);
const pct = (value: number) => `${Math.round(value * 100)}%`;
const pad = (value: unknown, width: number) => String(value).padEnd(width);

const quote = (
  sourceId: string,
  price: number,
  overrides: Record<string, unknown> = {},
): Quote =>
  ({
    source_id: sourceId,
    owner_id: `OWNER-${sourceId}`,
    price,
    event_time: AS_OF,
    ...CONTRACT,
    ...overrides,
  }) as unknown as Quote;

const snap = (...quotes: Quote[]): Snapshot => ({ as_of: AS_OF, quotes });

// --- 1. the median, not the mean -------------------------------------------- //
rule("1. One bad tick drags a mean; it cannot drag a median");

const rows = [quote("A", 100.0), quote("B", 100.01), quote("C", 100.02), quote("D", 100.4)];
const result = consensus(snap(...rows), POLICY);
const prices = rows.map((row) => row.price);
console.log(`  prices: [${prices.join(", ")}]`);
console.log(`  mean would be ${(prices.reduce((a, b) => a + b, 0) / prices.length).toFixed(4)}`);
console.log(
  `  consensus is ${result.consensus_price!.toFixed(4)}  (outliers: ${result.outliers.join(", ")})`,
);

// --- 2. independence is a gate ----------------------------------------------- //
rule("2. Four sources, two owners");

const shared = [
  quote("A", 100.0),
  quote("B", 100.01),
  quote("M1", 100.0, { owner_id: "OWNER-M" }),
  quote("M2", 100.0, { owner_id: "OWNER-M" }),
];
const report = ownerConcentration(snap(...shared));
const sharedVerdict = consensus(snap(...shared), POLICY);
console.log(
  `  observed sources: ${report.observed_sources}  distinct owners: ${report.distinct_owners}`,
);
console.log(
  `  effective (independent) sources: ${report.effective_sources}  ` +
    `independence ratio ${pct(report.independence_ratio)}`,
);
console.log(`  verdict: ${sharedVerdict.status}`);
for (const row of sharedVerdict.diagnostics.excluded as Array<{ source: string; reason: string }>) {
  console.log(`    excluded ${row.source}: ${row.reason}`);
}
console.log("  Two feeds from one vendor are one observation counted twice, not agreement.");

// --- 3. what is the verdict resting on? -------------------------------------- //
rule("3. Leave-one-out: is this consensus fragile?");

for (const [label, quotes] of [
  ["three sources, quorum 3", [quote("A", 100.0), quote("B", 100.01), quote("C", 100.02)]],
  ["five sources, quorum 3 ", [quote("A", 100.0), quote("B", 100.01), quote("C", 100.02),
                               quote("D", 100.01), quote("E", 100.02)]],
] as Array<[string, Quote[]]>) {
  const influence = sourceInfluence(snap(...quotes), POLICY);
  const critical = influence.critical_sources.join(", ") || "none";
  console.log(
    `  ${label}: fragile=${pad(influence.is_fragile, 6)}critical=${critical}`,
  );
}
console.log("  A verdict that vanishes when any single source drops is one outage from gone.");

// --- 4. the zero-MAD floor --------------------------------------------------- //
rule("4. When every source agrees exactly, the adaptive tolerance is zero");

const exact = [quote("A", 100.0), quote("B", 100.0), quote("C", 100.0), quote("D", 100.4)];
const d = consensus(snap(...exact), POLICY).diagnostics;
console.log(
  `  mad ${d.mad}  adaptive ${d.adaptive_tolerance}  floor ${d.absolute_tolerance}`,
);
console.log(`  applied tolerance: ${d.applied_tolerance}  (${d.zero_mad_policy})`);
console.log("  Without the floor, any difference at all would be an outlier.");

// --- 5. the policy cliffs ---------------------------------------------------- //
rule("5. Where the policy flips");

for (const point of quorumSensitivity(snap(...rows), POLICY, [2, 3, 4])) {
  console.log(
    `  quorum ${point.minimum_independent_sources}: ${pad(point.status, 21)} ` +
      `eligible ${point.eligible} inliers ${point.inliers}`,
  );
}
console.log();
for (const point of toleranceSweep(snap(...exact), POLICY, [0.01, 0.1, 0.5])) {
  console.log(
    `  floor ${String(point.absolute_tolerance).padStart(5)}: ${pad(point.status, 10)} ` +
      `inliers ${point.inliers} outliers ${point.outliers}`,
  );
}

// --- 6. a whole session ------------------------------------------------------- //
rule("6. Rolling up 24 operational scenarios");

const summary = exclusionSummary(CASES.map((row) => consensus(row.snapshot, POLICY)));
for (const [status, count] of Object.entries(summary.statuses)) {
  console.log(`  ${pad(status, 22)}${String(count).padStart(2)}`);
}
console.log(`  consensus share: ${pct(summary.consensus_share)}`);
console.log(`  exclusions by reason: ${JSON.stringify(summary.reasons)}`);
if (Object.keys(summary.contract_mismatch_fields).length) {
  console.log(
    `  contract mismatches by field: ${JSON.stringify(summary.contract_mismatch_fields)}`,
  );
  console.log("  (currency failing is a mapping bug; session failing is a calendar bug)");
}
