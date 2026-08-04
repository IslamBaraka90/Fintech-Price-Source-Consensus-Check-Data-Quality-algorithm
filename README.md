# Fintech Price-Source Consensus Check — Data Quality Algorithm

> A canonical, well-specified, **cross-language (Python + TypeScript)** reference
> implementation of median/MAD price consensus with **owner-independence gating**. Four
> vendors quote your instrument and disagree — the average is wrong twice over: a single
> bad tick drags the mean, and four feeds are not four opinions if two of them resell the
> same upstream. This takes a median over sources that have earned the right to vote,
> excludes shared-owner feeds outright, refuses to publish a number when the sources do
> not actually agree, and reports **which single source the verdict is resting on**.

<p>
  <img alt="Python" src="https://img.shields.io/badge/python-3.10%2B-blue">
  <img alt="TypeScript" src="https://img.shields.io/badge/typescript-5.7%2B-3178c6">
  <img alt="License" src="https://img.shields.io/badge/license-MIT-green">
  <img alt="Tests" src="https://img.shields.io/badge/tests-98%20py%20%2F%2096%20ts-brightgreen">
</p>

**📖 Full article (canonical):** **[Price-Source Consensus Check — The Fintech Builder](https://thefintechbuilder.com/market-data-engineering/data-quality/price-source-consensus-check/)**

This repository is the runnable, production-oriented companion to that article.
The article teaches the concept; this repo is the code you install and build on.

🧭 **Browse all algorithms:** [Awesome FinTech Algorithms](https://github.com/IslamBaraka90/Fintech-Algorithms-Awesome) — the full index of the library.
🗂️ **This algorithm's domain:** [Market Data Engineering](https://thefintechbuilder.com/domains/market-data-engineering/) › **Data Quality**
📥 **Just want to call it?** It also ships in the [`fintech-algorithms`](https://www.npmjs.com/package/fintech-algorithms) npm package — see [Two ways to use this](#two-ways-to-use-this).

| | |
|---|---|
| **Catalog topic** | `D01-F04-A03` |
| **Domain** | D01 — Market Data Engineering |
| **Family** | D01-F04 — Data Quality |
| **Difficulty** | 3 / 5 |
| **Languages** | Python, TypeScript |

---

## Table of contents

- [The question](#the-question)
- [Independence is a gate, not a footnote](#independence-is-a-gate-not-a-footnote)
- [Four eligibility gates](#four-eligibility-gates)
- [Robust, and honest about its own scale](#robust-and-honest-about-its-own-scale)
- [Three outcomes, two of them refusals](#three-outcomes-two-of-them-refusals)
- [Two ways to use this](#two-ways-to-use-this)
- [Install](#install)
- [Quickstart](#quickstart)
- [Worked example (exact)](#worked-example-exact)
- [Independence: what is the verdict resting on?](#independence-what-is-the-verdict-resting-on)
- [Row shapes](#row-shapes)
- [API reference](#api-reference)
- [Edge cases & limitations](#edge-cases--limitations)
- [Testing](#testing)
- [Related algorithms](#related-algorithms)
- [License](#license)

---

## The question

Four vendors quote your instrument. They disagree. **Which number do you publish?**

The tempting answer is the average, and it is wrong twice over:

```
prices: [100.0, 100.01, 100.02, 100.4]
mean would be  100.1075     <- dragged by one source
consensus is   100.0100     <- outliers: D
```

A mean has a **0% breakdown point**: one bad value moves it, and the further out that
value is the further it moves. A median has 50%. That is the first half of the fix.

The second half is the part people miss.

---

## Independence is a gate, not a footnote

Every quote carries an `owner_id`. Two sources sharing one owner are both excluded as
`shared_owner` — **not down-weighted, excluded**.

```
observed sources: 4  distinct owners: 3
effective (independent) sources: 2  independence ratio 50%
verdict: insufficient_sources
  excluded M1: shared_owner
  excluded M2: shared_owner
```

Corroboration between two feeds from the same vendor is not corroboration. It is the
same observation counted twice — and it is exactly the shape that makes a **wrong price
look agreed**, because both copies of the error arrive together and outvote the sources
that were right.

That is a deliberately harsh rule with a consequence worth stating: a snapshot with five
sources and two owners can fail quorum while one with three sources passes. It looks
backwards until you remember what quorum is *for*.

---

## Four eligibility gates

| Reason | Meaning |
|---|---|
| `missing_owner` | No owner declared — independence cannot be established |
| `shared_owner` | Another source in this snapshot has the same owner |
| `invalid_price` | Non-finite or non-positive |
| `contract_mismatch:<field>` | Names the field: a price in EUR is not a *disagreement* |
| `invalid_event_time` | Unparseable — excluded, not thrown |
| `future_event` | Dated ahead of the snapshot: a clock problem, not a price one |
| `stale` | Older than `max_age_ms` |

`contract_mismatch` naming the field matters operationally: `currency` failing is a
mapping bug, `session` failing is a calendar bug, and they go to different people.

---

## Robust, and honest about its own scale

The centre is the **median**; the spread is the **MAD**, scaled by 0.6745 so it is
comparable to a standard deviation on normal data. A classical z-score divides by a
standard deviation the outlier itself inflates — it scores the very value it should
catch as small.

When every source agrees **exactly**, the MAD is zero:

```
mad 0.0  adaptive 0.0  floor 0.03
applied tolerance: 0.03  (absolute_floor)
```

An adaptive tolerance of zero would flag any difference at all as an outlier. So
`absolute_tolerance` is a floor that always applies, and `zero_mad_policy` records when
it was load bearing rather than leaving you to infer it.

---

## Three outcomes, two of them refusals

| `status` | Meaning | `consensus_price` |
|---|---|---|
| `consensus` | Quorum met among inliers | the median of those inliers |
| `insufficient_sources` | Not enough eligible independent sources | `null` |
| `disputed` | Dispersion beyond `maximum_tolerance`, **or** quorum lost after the outlier filter | `null` |

`disputed` is the interesting one. Either the sources do not agree closely enough for a
median to mean anything, or the outlier filter removed so many that what remains is no
longer a quorum. Both return `null` — **a refusal, not a best guess**.

The published price is re-taken over the **inliers**, not the eligible set. The outliers
have been removed, so the number must not still be anchored by them.

A consensus here is a **diagnostic over eligible observations**. It is not a fair-value
estimate and it is not evidence that the market price is correct.

---

## Two ways to use this

**📥 The fast path — one call, TypeScript only:**

```bash
npm install fintech-algorithms
```

```ts
import { consensus } from "fintech-algorithms/market-data-engineering/data-quality/price-source-consensus-check";
```

That package is the breadth option: 271 algorithms, one install, the tutorial-level
kernel for each.

**🔬 This repo — the depth option.** Python *and* TypeScript, the `independence` surface
(leave-one-out fragility, owner concentration, quorum and tolerance sweeps, session
roll-ups), and 194 tests pinning both languages to one shared fixture of 24 operational
scenarios with the complete verdict frozen for each.

---

## Install

**Python** (3.10+, no dependencies):

```bash
git clone https://github.com/IslamBaraka90/Fintech-Price-Source-Consensus-Check-Data-Quality-algorithm.git
cd Fintech-Price-Source-Consensus-Check-Data-Quality-algorithm/python
pip install -e ".[dev]"
```

**TypeScript** (Node 20+, no runtime dependencies):

```bash
cd Fintech-Price-Source-Consensus-Check-Data-Quality-algorithm/typescript
npm install
npm run build
```

---

## Quickstart

**Python**

```python
from fintech_price_consensus import consensus, source_influence

verdict = consensus(snapshot, policy)
if verdict["status"] != "consensus":
    raise SystemExit(verdict["reason"])

# Is that agreement one outage from disappearing?
if source_influence(snapshot, policy)["is_fragile"]:
    log.warning("consensus depends on a single source")

print(verdict["consensus_price"], verdict["outliers"])
```

**TypeScript**

```ts
import { consensus, sourceInfluence } from "fintech-price-consensus";

const verdict = consensus(snapshot, policy);
console.log(verdict.status, verdict.consensus_price);
```

---

## Worked example (exact)

24 operational scenarios across four themes — clean, zero-MAD, eligibility, and conflict
— with the complete verdict frozen from the reference implementation. Every field is
asserted verbatim by both suites.

```
consensus              17
disputed                3
insufficient_sources    4
consensus share: 71%
exclusions by reason: {contract_mismatch: 3, shared_owner: 4, stale: 3}
contract mismatches by field: {currency: 1, price_type: 2}
```

**71%.** On a synthetic set built to exercise the gates, roughly three snapshots in ten
produce no publishable price at all — and every one of them says why.

---

## Independence: what is the verdict resting on?

This is the surface that does not fit in a tutorial, and the reason to install the repo
rather than copy the snippet. The core module returns a verdict; this module attacks it.

### `source_influence` — leave-one-out fragility

```
three sources, quorum 3: fragile=True  critical=A, B, C
five sources, quorum 3 : fragile=False critical=none
```

For each source, re-run the consensus without it. A source is **critical** when removing
it changes the status — the verdict exists only because that source was there.

Three agreeing sources against a quorum of three look robust right up until any one of
them drops. That fragility is completely invisible in the verdict itself, and it is
worth knowing *before* the outage rather than during it.

`price_impact` reports the shift in `consensus_price` when each source is dropped. A
large impact from one source means the median is being anchored by it — the thing a
median is supposed to prevent.

### `owner_concentration` — how much redundancy are you actually buying?

`effective_sources` counts sources whose owner is unique. The gap between that and the
raw count is redundancy you are paying for and not receiving. "We have six price
sources" is a procurement fact; "six sources, three owners" is the operational one.

### `quorum_sensitivity` and `tolerance_sweep` — the policy cliffs

```
quorum 2: consensus  eligible 4 inliers 3
quorum 3: consensus  eligible 4 inliers 3
quorum 4: disputed   eligible 4 inliers 3
```

Both parameters are chosen by judgement and then never revisited. These re-run the
verdict across candidates so the chosen value can be seen sitting on a plateau or one
step from a cliff.

The tolerance sweep raises the ceiling alongside the floor — otherwise every widening
trips the dispersion guard instead of showing what the floor alone would have done.

### `exclusion_summary` — a whole session

Rolls up reasons across many verdicts, `by_source` and by contract field. One `stale` is
a hiccup; four hundred from one source is a feed that should be taken out of the quorum
entirely.

---

## Row shapes

**Quote** — `source_id`, `owner_id` (non-empty strings), `price` (finite, positive),
`event_time` (RFC 3339 UTC, `Z` only), plus the five contract fields: `instrument_id`,
`currency`, `price_type`, `adjustment`, `session`.

**Snapshot** — `as_of` plus a `quotes` list. Source ids must be unique.

**Policy** — `minimum_independent_sources` (integer ≥ 2), `z_threshold` (positive),
`absolute_tolerance` (≥ 0), `maximum_tolerance` (≥ the floor), `max_age_ms` (integer ≥ 0)
and `expected_contract`.

A quorum of 1 is refused: a "consensus" of one source is that source's opinion wearing a
different hat.

Timestamps are validated by explicit civil arithmetic rather than `Date.parse`, which
rolls `2026-02-30` over to March 2. The tolerance comparison carries a `1e-12` epsilon so
a price landing exactly on the boundary is an inlier rather than a float-representation
casualty.

---

## API reference

| Python | TypeScript | Purpose |
|---|---|---|
| `consensus(snapshot, policy)` | `consensus(...)` | The verdict |
| `validate_policy(policy)` | `validatePolicy(...)` | Reject an unusable policy |
| `source_influence(snapshot, policy)` | `sourceInfluence(...)` | Leave-one-out fragility |
| `owner_concentration(snapshot)` | `ownerConcentration(...)` | Real independence |
| `quorum_sensitivity(snapshot, policy, candidates)` | `quorumSensitivity(...)` | Quorum cliffs |
| `tolerance_sweep(snapshot, policy, candidates)` | `toleranceSweep(...)` | Tolerance cliffs |
| `exclusion_summary(results)` | `exclusionSummary(...)` | Session roll-up |
| `parse_timestamp_ms(value)` | `parseTimestampMs(...)` | Strict RFC 3339 → milliseconds |

---

## Edge cases & limitations

- **`owner_id` is an input you have to get right.** The whole independence guarantee
  rests on it being accurate. Two vendors reselling one upstream that you have recorded
  as separate owners will be treated as independent, and this package cannot know.
- **This is a diagnostic, not a fair value.** A `consensus` price is the median of the
  sources that were allowed to vote. It is not evidence the market price is correct.
- **Exactly one snapshot at a time.** Cross-time smoothing, staleness carry-forward and
  regime detection are all deliberately out of scope.
- **`disputed` returns `null`.** If your pipeline needs a number regardless, that
  fallback is a decision to make explicitly, upstream of this call.
- **The quorum is a count, not a weight.** Sources are equal once eligible; there is no
  quality-weighting. That is intentional — weights are where the judgement calls hide.
- **Contract equality is exact.** `"USD"` and `"usd"` are different currencies to this
  code. Normalise before you get here.

---

## Testing

```bash
cd python && pytest -q          # 98 tests
cd typescript && npm test       # 96 tests
```

Both suites read the **same** `fixtures.json` and assert the full verdict — status,
reason, price, inliers, outliers and every diagnostic — for all 24 scenarios in each
language.

The suites also pin the behaviours most likely to drift: five sources failing quorum
while three pass, each contract field being named individually on mismatch, the zero-MAD
floor being load bearing, the inclusive tolerance edge, `disputed` returning `null` for
both of its reasons, and quote order never changing the verdict.

---

## Related algorithms

**Same family — D01-F04 Data Quality**

- **[Missing-Bar Gap Classifier](https://github.com/IslamBaraka90/Fintech-Missing-Bar-Gap-Classifier-algorithm)** · **[Feed Latency Monitor](https://github.com/IslamBaraka90/Fintech-Feed-Latency-Monitor-Data-Quality-algorithm)**

**Upstream — D01-F02 Cleaning and Validation**

- **[MAD Outlier Filter](https://github.com/IslamBaraka90/Fintech-MAD-Median-Absolute-Deviation-Outlier-Filter-algorithm)** — the same median/MAD statistic applied within one source's cross-section rather than across sources.
- **[Stale Quote Detector](https://github.com/IslamBaraka90/Fintech-Stale-Quote-Detector-Data-Quality-algorithm)** — the freshness gate, in much more depth.

🧭 **[Browse all algorithms →](https://github.com/IslamBaraka90/Fintech-Algorithms-Awesome)**

---

## License

MIT — see [LICENSE](LICENSE).

The synthetic fixture data is CC0-1.0. No market data is redistributed.
