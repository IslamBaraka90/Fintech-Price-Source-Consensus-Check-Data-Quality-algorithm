"""Take a consensus price, then find out what it is resting on.

Run:  python examples/quickstart.py
"""

from __future__ import annotations

import json
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "src"))

from fintech_price_consensus import (  # noqa: E402
    consensus,
    exclusion_summary,
    owner_concentration,
    quorum_sensitivity,
    source_influence,
    tolerance_sweep,
)

FIXTURE = json.loads(
    (ROOT / "tests" / "fixtures" / "fixtures.json").read_text(encoding="utf-8")
)
AS_OF = FIXTURE["as_of"]
CONTRACT = FIXTURE["contract"]
POLICY = FIXTURE["policy"]
CASES = FIXTURE["cases"]
STALE = FIXTURE["stale_event_time"]


def rule(title: str) -> None:
    print(f"\n{title}\n{'-' * len(title)}")


def quote(source_id, price, owner_id=None, **overrides):
    row = {
        "source_id": source_id,
        "owner_id": owner_id or f"OWNER-{source_id}",
        "price": price,
        "event_time": AS_OF,
        **CONTRACT,
    }
    row.update(overrides)
    return row


def snap(*quotes):
    return {"as_of": AS_OF, "quotes": list(quotes)}


# --- 1. the median, not the mean -------------------------------------------- #
rule("1. One bad tick drags a mean; it cannot drag a median")

rows = [quote("A", 100.0), quote("B", 100.01), quote("C", 100.02), quote("D", 100.4)]
result = consensus(snap(*rows), POLICY)
prices = [row["price"] for row in rows]
print(f"  prices: {prices}")
print(f"  mean would be {sum(prices) / len(prices):.4f}")
print(f"  consensus is {result['consensus_price']:.4f}  "
      f"(outliers: {result['outliers']})")

# --- 2. independence is a gate ----------------------------------------------- #
rule("2. Four sources, two owners")

shared = [
    quote("A", 100.0),
    quote("B", 100.01),
    quote("M1", 100.0, owner_id="OWNER-M"),
    quote("M2", 100.0, owner_id="OWNER-M"),
]
report = owner_concentration(snap(*shared))
verdict = consensus(snap(*shared), POLICY)
print(f"  observed sources: {report['observed_sources']}  "
      f"distinct owners: {report['distinct_owners']}")
print(f"  effective (independent) sources: {report['effective_sources']}  "
      f"independence ratio {report['independence_ratio']:.0%}")
print(f"  verdict: {verdict['status']}")
for row in verdict["diagnostics"]["excluded"]:
    print(f"    excluded {row['source']}: {row['reason']}")
print("  Two feeds from one vendor are one observation counted twice, not agreement.")

# --- 3. what is the verdict resting on? -------------------------------------- #
rule("3. Leave-one-out: is this consensus fragile?")

for label, quotes in (
    ("three sources, quorum 3", [quote("A", 100.0), quote("B", 100.01), quote("C", 100.02)]),
    ("five sources, quorum 3 ", [quote("A", 100.0), quote("B", 100.01), quote("C", 100.02),
                                 quote("D", 100.01), quote("E", 100.02)]),
):
    influence = source_influence(snap(*quotes), POLICY)
    critical = ", ".join(influence["critical_sources"]) or "none"
    print(f"  {label}: fragile={str(influence['is_fragile']):<5} critical={critical}")
print("  A verdict that vanishes when any single source drops is one outage from gone.")

# --- 4. the zero-MAD floor --------------------------------------------------- #
rule("4. When every source agrees exactly, the adaptive tolerance is zero")

exact = [quote("A", 100.0), quote("B", 100.0), quote("C", 100.0), quote("D", 100.4)]
diagnostics = consensus(snap(*exact), POLICY)["diagnostics"]
print(f"  mad {diagnostics['mad']}  adaptive {diagnostics['adaptive_tolerance']}  "
      f"floor {diagnostics['absolute_tolerance']}")
print(f"  applied tolerance: {diagnostics['applied_tolerance']}  "
      f"({diagnostics['zero_mad_policy']})")
print("  Without the floor, any difference at all would be an outlier.")

# --- 5. the policy cliffs ---------------------------------------------------- #
rule("5. Where the policy flips")

for point in quorum_sensitivity(snap(*rows), POLICY, [2, 3, 4]):
    print(f"  quorum {point['minimum_independent_sources']}: {point['status']:<21} "
          f"eligible {point['eligible']} inliers {point['inliers']}")
print()
for point in tolerance_sweep(snap(*exact), POLICY, [0.01, 0.1, 0.5]):
    print(f"  floor {point['absolute_tolerance']:>5}: {point['status']:<10} "
          f"inliers {point['inliers']} outliers {point['outliers']}")

# --- 6. a whole session ------------------------------------------------------- #
rule("6. Rolling up 24 operational scenarios")

summary = exclusion_summary([consensus(c["snapshot"], POLICY) for c in CASES])
for status, count in summary["statuses"].items():
    print(f"  {status:<22} {count:>2}")
print(f"  consensus share: {summary['consensus_share']:.0%}")
print(f"  exclusions by reason: {summary['reasons']}")
if summary["contract_mismatch_fields"]:
    print(f"  contract mismatches by field: {summary['contract_mismatch_fields']}")
    print("  (currency failing is a mapping bug; session failing is a calendar bug)")
