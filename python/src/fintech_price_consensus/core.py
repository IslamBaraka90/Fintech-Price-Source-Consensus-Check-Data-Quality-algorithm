"""Auditable median/MAD consensus across contract-compatible price sources.

The question this answers
-------------------------
Four vendors quote your instrument. They disagree. Which number do you publish?

The tempting answer is the average, and it is wrong twice over: a single bad tick
drags the mean, and — the part people miss — **four feeds are not four opinions if two
of them resell the same upstream**. This module answers with a median over sources
that have earned the right to vote, and it says explicitly when nobody has.

Independence is a gate, not a footnote
---------------------------------------
Every quote carries an ``owner_id``. Two sources sharing one owner are both excluded
as ``shared_owner`` — not down-weighted, **excluded**. Corroboration between two feeds
from the same vendor is not corroboration; it is the same observation counted twice,
and it is exactly the shape that makes a wrong price look agreed.

That is a deliberately harsh rule. It means a snapshot with five sources and two
owners can fail quorum while a snapshot with three sources passes, which looks
backwards until you remember what quorum is *for*.

Three more eligibility gates
-----------------------------
* **Contract compatibility.** A price in EUR, or an adjusted close where you asked for
  last trade, is not a disagreeing observation of the same thing — it is a different
  thing. Reported as ``contract_mismatch:<field>``, naming which field.
* **Freshness.** A quote older than ``max_age_ms`` is dropped as ``stale``. One dated
  ahead of the snapshot is ``future_event``, which is a clock problem, not a price one.
* **Usable price.** Non-finite or non-positive is ``invalid_price``.

Robust, and honest about its own scale
---------------------------------------
The centre is the **median**; the spread is the **MAD**, scaled by 0.6745 so it is
comparable to a standard deviation on normal data. A classical z-score divides by a
standard deviation the outlier itself inflates — it scores the very value it should
catch as small. Median and MAD have a 50% breakdown point instead.

When every source agrees exactly the MAD is **zero**, and an adaptive tolerance of zero
would flag any difference at all as an outlier. So ``absolute_tolerance`` is a floor
that always applies, and ``zero_mad_policy`` records when it was load bearing.

Three outcomes, and two of them are refusals
---------------------------------------------
``consensus``
    Quorum met among inliers. ``consensus_price`` is the median of those inliers.
``insufficient_sources``
    Not enough eligible independent sources to begin with.
``disputed``
    Either the dispersion exceeded ``maximum_tolerance`` — the sources do not agree
    enough for a median to mean anything — or the outlier filter removed so many that
    quorum was lost. Both return ``None`` rather than a number.

A consensus here is a **diagnostic over eligible observations**. It is not a fair-value
estimate and it is not evidence that the market price is correct.
"""

from __future__ import annotations

import re
from collections import Counter
from datetime import datetime, timedelta, timezone
from math import isfinite
from statistics import median
from typing import Any, Mapping

__all__ = [
    "CONTRACT_FIELDS",
    "EXCLUSION_REASONS",
    "NORMAL_MAD_DENOMINATOR",
    "STATUSES",
    "consensus",
    "parse_timestamp_ms",
    "validate_policy",
]

#: Scales the MAD so it is comparable to a standard deviation on normal data.
NORMAL_MAD_DENOMINATOR = 0.6745

#: Fields that must match the expected contract for a quote to be comparable.
CONTRACT_FIELDS = ("instrument_id", "currency", "price_type", "adjustment", "session")

#: Every reason a quote can be excluded, ``contract_mismatch`` gaining a ``:field``.
EXCLUSION_REASONS = (
    "missing_owner",
    "shared_owner",
    "invalid_price",
    "contract_mismatch",
    "invalid_event_time",
    "future_event",
    "stale",
)

STATUSES = ("consensus", "insufficient_sources", "disputed")

#: Compared with a tiny epsilon so a price landing exactly on the tolerance is an
#: inlier rather than a float-representation casualty.
COMPARISON_EPSILON = 1e-12

_TIMESTAMP = re.compile(
    r"^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,6}))?Z$"
)

_EPOCH = datetime(1970, 1, 1, tzinfo=timezone.utc)


def parse_timestamp_ms(value: Any, field: str = "timestamp") -> int:
    """Parse a UTC timestamp to integer milliseconds. ``Z`` only, strict on dates."""

    if not isinstance(value, str) or not value.endswith("Z"):
        raise ValueError("timestamps must be UTC strings ending in Z")
    match = _TIMESTAMP.match(value)
    if match is None:
        raise ValueError("timestamps must be UTC strings ending in Z")

    year, month, day, hour, minute, second = (int(part) for part in match.groups()[:6])
    fraction = match.group(7) or ""
    microsecond = int(fraction.ljust(6, "0")) if fraction else 0
    try:
        moment = datetime(year, month, day, hour, minute, second, tzinfo=timezone.utc)
    except ValueError as exc:
        raise ValueError(f"{field} is not a real calendar time: {value!r}") from exc

    delta: timedelta = moment - _EPOCH
    return (
        delta.days * 86_400_000 + delta.seconds * 1000 + microsecond // 1000
    )


def validate_policy(policy: Mapping[str, Any]) -> dict[str, Any]:
    """Reject a policy that could not produce an auditable verdict.

    ``minimum_independent_sources`` must be at least 2: a "consensus" of one source is
    that source's opinion wearing a different hat.
    """

    if not isinstance(policy, Mapping):
        raise ValueError("invalid consensus policy")

    minimum = policy.get("minimum_independent_sources")
    z_threshold = policy.get("z_threshold")
    floor = policy.get("absolute_tolerance")
    maximum = policy.get("maximum_tolerance")
    max_age_ms = policy.get("max_age_ms")
    contract = policy.get("expected_contract")

    def _number(value: Any) -> bool:
        return (
            not isinstance(value, bool)
            and isinstance(value, (int, float))
            and isfinite(value)
        )

    if (
        isinstance(minimum, bool)
        or not isinstance(minimum, int)
        or minimum < 2
        or not _number(z_threshold)
        or z_threshold <= 0
        or not _number(floor)
        or floor < 0
        or not _number(maximum)
        or maximum < floor
        or isinstance(max_age_ms, bool)
        or not isinstance(max_age_ms, int)
        or max_age_ms < 0
        or not isinstance(contract, Mapping)
        or any(field not in contract for field in CONTRACT_FIELDS)
    ):
        raise ValueError("invalid consensus policy")
    return dict(policy)


def _exclusion_reason(
    quote: Mapping[str, Any],
    owner_counts: Counter,
    contract: Mapping[str, Any],
    as_of_ms: int,
    max_age_ms: int,
) -> str | None:
    """Why this quote may not vote, or ``None`` if it may.

    Ordered by how fundamental the problem is: an unowned or duplicated source cannot
    vote whatever its price says, and a mismatched contract makes freshness irrelevant.
    """

    owner = quote.get("owner_id")
    if not isinstance(owner, str) or not owner:
        return "missing_owner"
    if owner_counts[owner] > 1:
        # Not down-weighted — excluded. Two feeds from one vendor are one observation.
        return "shared_owner"

    price = quote.get("price")
    if (
        isinstance(price, bool)
        or not isinstance(price, (int, float))
        or not isfinite(price)
        or price <= 0
    ):
        return "invalid_price"

    mismatch = next(
        (field for field in CONTRACT_FIELDS if quote.get(field) != contract[field]), None
    )
    if mismatch:
        # A price in another currency is not a disagreement; it is another quantity.
        return f"contract_mismatch:{mismatch}"

    try:
        event_ms = parse_timestamp_ms(quote.get("event_time"), "event_time")
    except (TypeError, ValueError):
        return "invalid_event_time"

    age_ms = as_of_ms - event_ms
    if age_ms < 0:
        # Dated ahead of the snapshot: a clock problem, not a price one.
        return "future_event"
    if age_ms > max_age_ms:
        return "stale"
    return None


def consensus(
    snapshot: Mapping[str, Any], policy: Mapping[str, Any]
) -> dict[str, Any]:
    """Classify one aligned snapshot without repairing or normalizing its inputs.

    Args:
        snapshot: ``as_of`` plus a ``quotes`` list, each with ``source_id``,
            ``owner_id``, ``price``, ``event_time`` and the contract fields.
        policy: ``minimum_independent_sources``, ``z_threshold``,
            ``absolute_tolerance``, ``maximum_tolerance``, ``max_age_ms`` and
            ``expected_contract``.

    Returns:
        A verdict with ``status``, ``reason``, ``consensus_price`` (``None`` unless
        ``consensus``), the ``inliers`` and ``outliers`` by source id, and
        ``diagnostics`` carrying every intermediate quantity — the centre, the MAD, the
        adaptive and applied tolerances, and the full exclusion list with reasons.
    """

    validated = validate_policy(policy)
    minimum = validated["minimum_independent_sources"]
    z_threshold = float(validated["z_threshold"])
    floor = float(validated["absolute_tolerance"])
    maximum = float(validated["maximum_tolerance"])
    max_age_ms = validated["max_age_ms"]
    contract = validated["expected_contract"]

    if not isinstance(snapshot, Mapping):
        raise ValueError("snapshot must be a mapping")
    quotes = snapshot.get("quotes")
    if not isinstance(quotes, list):
        raise ValueError("snapshot.quotes must be a list")
    as_of_ms = parse_timestamp_ms(snapshot.get("as_of"), "as_of")

    source_ids = [
        quote.get("source_id") for quote in quotes if isinstance(quote, Mapping)
    ]
    if len(source_ids) != len(quotes) or any(
        not isinstance(value, str) or not value for value in source_ids
    ):
        raise ValueError("every quote needs a non-empty source_id")
    if len(set(source_ids)) != len(source_ids):
        raise ValueError("source_id values must be unique within a snapshot")

    owner_counts = Counter(quote.get("owner_id") for quote in quotes)
    eligible: list[Mapping[str, Any]] = []
    excluded: list[dict[str, str]] = []
    for quote in quotes:
        reason = _exclusion_reason(quote, owner_counts, contract, as_of_ms, max_age_ms)
        if reason:
            excluded.append({"source": quote["source_id"], "reason": reason})
        else:
            eligible.append(quote)

    base_diagnostics: dict[str, Any] = {
        "observed_source_count": len(quotes),
        "eligible_independent_source_count": len(eligible),
        "minimum_independent_sources": minimum,
        "excluded": excluded,
    }

    if len(eligible) < minimum:
        return {
            "status": "insufficient_sources",
            "reason": "quorum_not_met_after_eligibility",
            "consensus_price": None,
            "inliers": [],
            "outliers": [],
            "diagnostics": base_diagnostics,
        }

    center = float(median(quote["price"] for quote in eligible))
    raw_mad = float(median(abs(quote["price"] - center) for quote in eligible))
    robust_scale = raw_mad / NORMAL_MAD_DENOMINATOR if raw_mad > 0 else 0.0
    adaptive_tolerance = z_threshold * robust_scale
    # The floor always applies. With every source agreeing exactly the MAD is zero, and
    # a zero tolerance would flag any difference at all.
    applied_tolerance = max(floor, adaptive_tolerance)

    diagnostics = {
        **base_diagnostics,
        "initial_center": center,
        "mad": raw_mad,
        "robust_scale": robust_scale,
        "adaptive_tolerance": adaptive_tolerance,
        "absolute_tolerance": floor,
        "applied_tolerance": applied_tolerance,
        "maximum_tolerance": maximum,
        "zero_mad_policy": "absolute_floor" if raw_mad == 0 else "not_applicable",
    }

    if applied_tolerance > maximum:
        # The sources do not agree enough for a median to mean anything.
        return {
            "status": "disputed",
            "reason": "dispersion_exceeds_maximum_tolerance",
            "consensus_price": None,
            "inliers": [],
            "outliers": [quote["source_id"] for quote in eligible],
            "diagnostics": diagnostics,
        }

    diagnostics["comparison_epsilon"] = COMPARISON_EPSILON
    inlier_rows = [
        quote
        for quote in eligible
        if abs(quote["price"] - center) <= applied_tolerance + COMPARISON_EPSILON
    ]
    outlier_rows = [
        quote
        for quote in eligible
        if abs(quote["price"] - center) > applied_tolerance + COMPARISON_EPSILON
    ]
    diagnostics["inlier_independent_source_count"] = len(inlier_rows)

    if len(inlier_rows) < minimum:
        return {
            "status": "disputed",
            "reason": "quorum_lost_after_outlier_filter",
            "consensus_price": None,
            "inliers": [quote["source_id"] for quote in inlier_rows],
            "outliers": [quote["source_id"] for quote in outlier_rows],
            "diagnostics": diagnostics,
        }

    return {
        "status": "consensus",
        "reason": "quorum_met",
        # Re-taken over the inliers, not the eligible set: the outliers have been
        # removed, so the published number must not still be anchored by them.
        "consensus_price": float(median(quote["price"] for quote in inlier_rows)),
        "inliers": [quote["source_id"] for quote in inlier_rows],
        "outliers": [quote["source_id"] for quote in outlier_rows],
        "diagnostics": diagnostics,
    }
