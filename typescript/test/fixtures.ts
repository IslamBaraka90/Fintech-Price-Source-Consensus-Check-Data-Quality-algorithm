/** Shared fixture access. The same JSON backs the Python suite. */

import { createRequire } from "node:module";

import {
  type Policy,
  type Quote,
  type Snapshot,
  type Verdict,
  consensus,
} from "../src/core.ts";

const require = createRequire(import.meta.url);
const FIXTURE = require("./fixtures/fixtures.json") as {
  as_of: string;
  contract: Record<string, string>;
  policy: Policy;
  sources: Record<string, { owner_id: string }>;
  stale_event_time: string;
  cases: Array<{
    scenario: string;
    label: string;
    index: number;
    snapshot: Snapshot;
    expected_status: string;
    expected: Verdict;
  }>;
};

export const AS_OF = FIXTURE.as_of;
export const CONTRACT = FIXTURE.contract;
export const POLICY = FIXTURE.policy;
export const SOURCES = FIXTURE.sources;
export const CASES = FIXTURE.cases;
export const STALE_EVENT_TIME = FIXTURE.stale_event_time;

const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

export const policy = (overrides: Record<string, unknown> = {}): Policy =>
  ({ ...clone(POLICY), ...overrides }) as Policy;

export const cases = (scenario?: string) =>
  scenario === undefined
    ? clone(CASES)
    : clone(CASES).filter((row) => row.scenario === scenario);

export const testCase = (scenario: string, index: number) =>
  clone(CASES.find((row) => row.scenario === scenario && row.index === index)!);

/** A contract-compatible, fresh quote. */
export const quote = (
  sourceId: string,
  price: unknown,
  overrides: Record<string, unknown> = {},
): Quote =>
  ({
    source_id: sourceId,
    owner_id: `OWNER-${sourceId}`,
    price,
    event_time: AS_OF,
    ...clone(CONTRACT),
    ...overrides,
  }) as unknown as Quote;

export const snapshot = (...quotes: Quote[]): Snapshot => ({
  as_of: AS_OF,
  quotes,
});

export const verdict = (
  quotes: Quote[],
  policyOverrides: Record<string, unknown> = {},
): Verdict => consensus(snapshot(...quotes), policy(policyOverrides));
