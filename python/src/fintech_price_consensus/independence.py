"""Is this consensus load bearing, or is one source holding it up?

The core module returns a verdict. This module attacks it.

**Which single source is the verdict resting on?** — :func:`source_influence`
Leave-one-out, over every source in turn. If removing one source flips ``consensus``
to ``insufficient_sources`` or ``disputed``, then the agreement you are publishing is
one outage away from not existing. That is worth knowing *before* the outage, and it
is invisible in the verdict itself — a snapshot with four agreeing sources and a
quorum of three looks robust right up until any one of them drops.

**How independent are these sources, really?** — :func:`owner_concentration`
Counts distinct owners and reports the share held by the largest. "We have six price
sources" is a procurement fact; "we have six sources and three owners" is the
operational one. ``effective_sources`` is the number that actually gets to vote after
the shared-owner rule, and the gap between it and the raw count is the answer to how
much of your redundancy you are really buying.

**Where are the cliff edges in my policy?** — :func:`quorum_sensitivity` and
:func:`tolerance_sweep`
Both parameters are chosen by judgement and then never revisited. These re-run the
verdict across candidate values so the chosen one can be seen sitting on a plateau or
on a cliff. A quorum that only just passes, or a tolerance one tick from flipping the
answer, is a decision that will behave differently next week.

**What is failing across a whole session?** — :func:`exclusion_summary`
Rolls up exclusion reasons across many snapshots. One ``stale`` is a hiccup; four
hundred is a feed that should be taken out of the quorum entirely.

Nothing here estimates a price. Every function returns evidence about the *verdict*.
"""

from __future__ import annotations

from collections import Counter
from typing import Any, Iterable, Mapping

from .core import consensus, validate_policy

__all__ = [
    "exclusion_summary",
    "owner_concentration",
    "quorum_sensitivity",
    "source_influence",
    "tolerance_sweep",
]


def _require_snapshot(snapshot: Mapping[str, Any]) -> Mapping[str, Any]:
    if not isinstance(snapshot, Mapping) or not isinstance(snapshot.get("quotes"), list):
        raise ValueError("snapshot must be a mapping with a quotes list")
    return snapshot


def owner_concentration(snapshot: Mapping[str, Any]) -> dict[str, Any]:
    """Measure how much of your "redundancy" is actually one vendor.

    ``effective_sources`` counts sources whose owner is unique in the snapshot — the
    ones the shared-owner rule will actually let vote. ``independence_ratio`` is that
    over the raw count: 1.0 means every source is its own owner, and anything lower is
    redundancy you are paying for and not receiving.
    """

    _require_snapshot(snapshot)
    quotes = snapshot["quotes"]
    owners = [quote.get("owner_id") for quote in quotes]
    counts = Counter(owner for owner in owners if isinstance(owner, str) and owner)
    unowned = sum(1 for owner in owners if not isinstance(owner, str) or not owner)

    effective = sum(1 for owner, count in counts.items() if count == 1)
    largest = max(counts.values()) if counts else 0

    return {
        "observed_sources": len(quotes),
        "distinct_owners": len(counts),
        "unowned_sources": unowned,
        "owner_counts": dict(sorted(counts.items())),
        # Sources that will survive the shared-owner rule.
        "effective_sources": effective,
        "shared_owner_sources": sum(count for count in counts.values() if count > 1),
        "largest_owner_share": (largest / len(quotes)) if quotes else 0.0,
        "independence_ratio": (effective / len(quotes)) if quotes else 0.0,
    }


def source_influence(
    snapshot: Mapping[str, Any], policy: Mapping[str, Any]
) -> dict[str, Any]:
    """Leave-one-out: which sources is the verdict actually resting on?

    For each source, re-run the consensus without it and record what changed. A source
    is ``critical`` when removing it changes the **status** — the verdict exists only
    because that source was there.

    ``price_impact`` is the shift in ``consensus_price`` when the source is dropped,
    for the cases where a price still exists either way. A large impact from a single
    source means the median is being anchored by it, which is the thing a median is
    supposed to prevent.

    Returns:
        Per-source rows plus ``critical_sources`` and ``is_fragile`` — the one-line
        answer to "is this agreement one outage from disappearing?".
    """

    _require_snapshot(snapshot)
    validate_policy(policy)
    baseline = consensus(snapshot, policy)
    quotes = snapshot["quotes"]

    rows: list[dict[str, Any]] = []
    for quote in quotes:
        source = str(quote["source_id"])
        reduced = {
            **snapshot,
            "quotes": [row for row in quotes if row["source_id"] != source],
        }
        # Removing a quote can never make a valid snapshot invalid, so this cannot
        # raise: an emptied snapshot simply fails quorum like any other.
        without = consensus(reduced, policy)
        status_changed = without["status"] != baseline["status"]
        price_impact = (
            without["consensus_price"] - baseline["consensus_price"]
            if without["consensus_price"] is not None
            and baseline["consensus_price"] is not None
            else None
        )
        rows.append(
            {
                "source": source,
                "status_without": without["status"],
                "status_changed": status_changed,
                "price_without": without["consensus_price"],
                "price_impact": price_impact,
                "critical": status_changed,
            }
        )

    rows.sort(key=lambda row: str(row["source"]))
    critical = [row["source"] for row in rows if row["critical"]]
    impacts = [
        abs(float(row["price_impact"]))
        for row in rows
        if row["price_impact"] is not None
    ]

    return {
        "baseline_status": baseline["status"],
        "baseline_price": baseline["consensus_price"],
        "sources": rows,
        "critical_sources": critical,
        # The one-line answer: is this agreement one outage from disappearing?
        "is_fragile": bool(critical),
        "max_abs_price_impact": max(impacts) if impacts else None,
    }


def quorum_sensitivity(
    snapshot: Mapping[str, Any], policy: Mapping[str, Any], candidates: Iterable[int]
) -> list[dict[str, Any]]:
    """Re-run the verdict across candidate quorum sizes.

    Read it for the point where the status changes. If your configured minimum sits one
    step from that boundary, a single source going dark flips your published answer.
    """

    _require_snapshot(snapshot)
    validate_policy(policy)
    candidate_list = list(candidates)
    if not candidate_list:
        raise ValueError("candidates must not be empty")

    rows: list[dict[str, Any]] = []
    for candidate in candidate_list:
        if isinstance(candidate, bool) or not isinstance(candidate, int) or candidate < 2:
            raise ValueError("each quorum candidate must be an integer >= 2")
        verdict = consensus(snapshot, {**policy, "minimum_independent_sources": candidate})
        rows.append(
            {
                "minimum_independent_sources": candidate,
                "status": verdict["status"],
                "reason": verdict["reason"],
                "consensus_price": verdict["consensus_price"],
                "eligible": verdict["diagnostics"]["eligible_independent_source_count"],
                "inliers": len(verdict["inliers"]),
            }
        )
    return rows


def tolerance_sweep(
    snapshot: Mapping[str, Any], policy: Mapping[str, Any], candidates: Iterable[float]
) -> list[dict[str, Any]]:
    """Re-run the verdict across candidate absolute-tolerance floors.

    The floor is the parameter that decides what counts as agreement when the sources
    are tightly clustered, and it is almost always picked once and forgotten. Widening
    it can only ever admit more sources, so ``inliers`` is monotonic — a sweep where it
    is not indicates the snapshot changed under you.
    """

    _require_snapshot(snapshot)
    validate_policy(policy)
    candidate_list = [float(value) for value in candidates]
    if not candidate_list:
        raise ValueError("candidates must not be empty")
    if any(value < 0 for value in candidate_list):
        raise ValueError("tolerance candidates must be non-negative")

    rows: list[dict[str, Any]] = []
    for candidate in candidate_list:
        verdict = consensus(
            snapshot,
            {
                **policy,
                "absolute_tolerance": candidate,
                # The ceiling has to keep up, or every widening trips the dispersion
                # guard instead of showing what the floor alone would have done.
                "maximum_tolerance": max(float(policy["maximum_tolerance"]), candidate),
            },
        )
        rows.append(
            {
                "absolute_tolerance": candidate,
                "status": verdict["status"],
                "consensus_price": verdict["consensus_price"],
                "inliers": len(verdict["inliers"]),
                "outliers": len(verdict["outliers"]),
                "applied_tolerance": verdict["diagnostics"].get("applied_tolerance"),
            }
        )
    return rows


def exclusion_summary(results: Iterable[Mapping[str, Any]]) -> dict[str, Any]:
    """Roll up exclusion reasons across many verdicts.

    ``by_source`` is the operational view: one ``stale`` is a hiccup, four hundred from
    the same source is a feed that should be taken out of the quorum entirely. Contract
    mismatches are additionally grouped by the offending *field*, because
    ``currency`` failing is a mapping bug and ``session`` failing is a calendar bug.
    """

    rows = list(results)
    for index, row in enumerate(rows):
        if not isinstance(row, Mapping) or "status" not in row or "diagnostics" not in row:
            raise ValueError(f"results[{index}] must come from consensus()")

    statuses = Counter(str(row["status"]) for row in rows)
    reasons: Counter[str] = Counter()
    by_source: dict[str, Counter[str]] = {}
    mismatch_fields: Counter[str] = Counter()

    for row in rows:
        for exclusion in row["diagnostics"].get("excluded", []):
            reason = str(exclusion["reason"])
            source = str(exclusion["source"])
            head = reason.split(":", 1)[0]
            reasons[head] += 1
            by_source.setdefault(source, Counter())[head] += 1
            if head == "contract_mismatch" and ":" in reason:
                mismatch_fields[reason.split(":", 1)[1]] += 1

    return {
        "total_results": len(rows),
        "statuses": dict(sorted(statuses.items())),
        "reasons": dict(sorted(reasons.items())),
        "by_source": {
            source: dict(sorted(counts.items()))
            for source, counts in sorted(by_source.items())
        },
        # currency failing is a mapping bug; session failing is a calendar bug.
        "contract_mismatch_fields": dict(sorted(mismatch_fields.items())),
        "total_exclusions": sum(reasons.values()),
        "consensus_share": (
            statuses.get("consensus", 0) / len(rows) if rows else 0.0
        ),
    }
