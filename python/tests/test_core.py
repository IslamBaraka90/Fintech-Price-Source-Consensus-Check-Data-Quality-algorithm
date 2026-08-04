"""Contract tests for the consensus check.

The fixture is the cross-language acceptance anchor: 24 operational scenarios across
four themes — clean, zero-MAD, eligibility, and conflict — each with the full verdict
frozen from the reference implementation. Every field is asserted verbatim by this
suite and by the TypeScript one.
"""

from __future__ import annotations

import pytest
from conftest import AS_OF, CASES, POLICY, STALE_EVENT_TIME, case, cases, policy, quote, snapshot, verdict

from fintech_price_consensus import (
    CONTRACT_FIELDS,
    NORMAL_MAD_DENOMINATOR,
    consensus,
    parse_timestamp_ms,
    validate_policy,
)

# --- the shared fixture ------------------------------------------------------- #
def test_every_case_reproduces_the_reference_verdict():
    for row in CASES:
        assert consensus(row["snapshot"], POLICY) == row["expected"], (
            row["scenario"],
            row["index"],
        )


def test_every_case_matches_its_expected_status():
    for row in CASES:
        assert (
            consensus(row["snapshot"], POLICY)["status"] == row["expected_status"]
        ), (row["scenario"], row["index"])


def test_the_fixture_covers_four_scenarios():
    assert {row["scenario"] for row in CASES} == {
        "clean",
        "zero-mad",
        "eligibility",
        "conflict",
    }


def test_the_fixture_exercises_all_three_statuses():
    assert {row["expected_status"] for row in CASES} == {
        "consensus",
        "insufficient_sources",
        "disputed",
    }


# --- independence is a gate ------------------------------------------------------ #
def test_two_sources_sharing_an_owner_are_both_excluded():
    """Not down-weighted — excluded. One observation counted twice is not agreement."""

    result = verdict(
        quote("A", 100.0),
        quote("B", 100.01),
        quote("M1", 100.0, owner_id="OWNER-M"),
        quote("M2", 100.0, owner_id="OWNER-M"),
    )
    reasons = {row["source"]: row["reason"] for row in result["diagnostics"]["excluded"]}
    assert reasons == {"M1": "shared_owner", "M2": "shared_owner"}


def test_five_sources_can_fail_quorum_while_three_pass():
    """Looks backwards until you remember what quorum is for."""

    three = verdict(quote("A", 100.0), quote("B", 100.01), quote("C", 100.02))
    five = verdict(
        quote("A", 100.0),
        quote("B", 100.01),
        quote("M1", 100.0, owner_id="OWNER-M"),
        quote("M2", 100.0, owner_id="OWNER-M"),
        quote("M3", 100.0, owner_id="OWNER-M"),
    )
    assert three["status"] == "consensus"
    assert five["status"] == "insufficient_sources"


def test_a_missing_owner_cannot_vote():
    result = verdict(
        quote("A", 100.0), quote("B", 100.01), quote("C", 100.02, owner_id="")
    )
    assert result["diagnostics"]["excluded"] == [{"source": "C", "reason": "missing_owner"}]


def test_the_fixture_shared_owner_case_loses_quorum():
    row = case("eligibility", 4)
    assert row["expected_status"] == "insufficient_sources"
    excluded = {e["source"]: e["reason"] for e in row["expected"]["diagnostics"]["excluded"]}
    assert excluded["M1"] == "shared_owner"
    assert excluded["M2"] == "shared_owner"


# --- contract compatibility -------------------------------------------------------- #
@pytest.mark.parametrize("field", CONTRACT_FIELDS)
def test_a_mismatched_contract_field_is_named(field):
    """A price in another currency is not a disagreement; it is another quantity."""

    result = verdict(
        quote("A", 100.0),
        quote("B", 100.01),
        quote("C", 100.02, **{field: "SOMETHING-ELSE"}),
    )
    assert result["diagnostics"]["excluded"] == [
        {"source": "C", "reason": f"contract_mismatch:{field}"}
    ]


def test_two_mismatches_drop_quorum():
    row = case("eligibility", 5)
    assert row["expected_status"] == "insufficient_sources"
    reasons = [e["reason"] for e in row["expected"]["diagnostics"]["excluded"]]
    assert all(reason.startswith("contract_mismatch:") for reason in reasons)


def test_one_mismatch_still_leaves_quorum():
    row = case("eligibility", 2)
    assert row["expected_status"] == "consensus"


# --- freshness ---------------------------------------------------------------------- #
def test_a_stale_quote_is_excluded():
    result = verdict(
        quote("A", 100.0),
        quote("B", 100.01),
        quote("C", 100.02, event_time=STALE_EVENT_TIME),
    )
    assert result["diagnostics"]["excluded"] == [{"source": "C", "reason": "stale"}]


def test_a_future_quote_is_a_clock_problem():
    result = verdict(
        quote("A", 100.0),
        quote("B", 100.01),
        quote("C", 100.02, event_time="2026-07-13T13:31:00.000Z"),
    )
    assert result["diagnostics"]["excluded"] == [{"source": "C", "reason": "future_event"}]


def test_an_unparseable_event_time_is_excluded_not_raised():
    result = verdict(
        quote("A", 100.0),
        quote("B", 100.01),
        quote("C", 100.02, event_time="not-a-time"),
    )
    assert result["diagnostics"]["excluded"] == [
        {"source": "C", "reason": "invalid_event_time"}
    ]


def test_the_age_boundary_is_inclusive():
    at_limit = "2026-07-13T13:30:00.500Z"  # exactly max_age_ms old
    result = verdict(quote("A", 100.0), quote("B", 100.01), quote("C", 100.02, event_time=at_limit))
    assert result["diagnostics"]["excluded"] == []


# --- price validity -------------------------------------------------------------------- #
@pytest.mark.parametrize("bad", [0, -1, "100", None, True, float("nan"), float("inf")])
def test_an_unusable_price_is_excluded(bad):
    result = verdict(quote("A", 100.0), quote("B", 100.01), quote("C", bad))
    assert result["diagnostics"]["excluded"] == [{"source": "C", "reason": "invalid_price"}]


# --- robust statistics ------------------------------------------------------------------ #
def test_the_center_is_the_median_not_the_mean():
    """A single wild source drags a mean; it cannot drag a median."""

    result = verdict(
        quote("A", 100.0), quote("B", 100.01), quote("C", 100.02), quote("D", 200.0)
    )
    assert result["diagnostics"]["initial_center"] == pytest.approx(100.015)


def test_a_lone_outlier_is_filtered_and_the_price_retaken():
    result = verdict(
        quote("A", 100.0), quote("B", 100.01), quote("C", 100.02), quote("D", 100.4)
    )
    assert result["status"] == "consensus"
    assert result["outliers"] == ["D"]
    # The published price must not still be anchored by the removed source.
    assert result["consensus_price"] == pytest.approx(100.01)


def test_the_robust_scale_divides_by_the_normal_constant():
    result = verdict(
        quote("A", 100.0), quote("B", 100.01), quote("C", 100.02), quote("D", 100.03)
    )
    mad = result["diagnostics"]["mad"]
    assert result["diagnostics"]["robust_scale"] == pytest.approx(
        mad / NORMAL_MAD_DENOMINATOR
    )


def test_zero_mad_falls_back_to_the_absolute_floor():
    """With every source agreeing exactly, a zero tolerance would flag any difference."""

    result = verdict(quote("A", 100.0), quote("B", 100.0), quote("C", 100.0), quote("D", 100.4))
    assert result["diagnostics"]["mad"] == 0.0
    assert result["diagnostics"]["zero_mad_policy"] == "absolute_floor"
    assert result["diagnostics"]["applied_tolerance"] == POLICY["absolute_tolerance"]
    assert result["status"] == "consensus"
    assert result["outliers"] == ["D"]


def test_the_floor_is_inclusive_at_its_edge():
    result = verdict(
        quote("A", 100.0),
        quote("B", 100.0),
        quote("C", 100.0),
        quote("D", 100.0 + POLICY["absolute_tolerance"]),
    )
    assert result["outliers"] == []
    assert result["diagnostics"]["comparison_epsilon"] > 0


def test_the_applied_tolerance_is_the_larger_of_floor_and_adaptive():
    result = verdict(
        quote("A", 100.0), quote("B", 100.5), quote("C", 101.0), maximum_tolerance=100.0
    )
    diagnostics = result["diagnostics"]
    assert diagnostics["applied_tolerance"] == max(
        diagnostics["absolute_tolerance"], diagnostics["adaptive_tolerance"]
    )


# --- the two refusals --------------------------------------------------------------------- #
def test_wide_dispersion_is_disputed_not_averaged():
    """The sources do not agree enough for a median to mean anything."""

    row = case("conflict", 0)
    assert row["expected_status"] == "disputed"
    assert row["expected"]["reason"] == "dispersion_exceeds_maximum_tolerance"
    assert row["expected"]["consensus_price"] is None


def test_a_disputed_snapshot_marks_every_eligible_source_an_outlier():
    row = case("conflict", 0)
    assert len(row["expected"]["outliers"]) == len(row["snapshot"]["quotes"])
    assert row["expected"]["inliers"] == []


def test_quorum_can_be_lost_after_the_outlier_filter():
    row = case("conflict", 1)
    assert row["expected_status"] == "disputed"
    assert row["expected"]["reason"] == "quorum_lost_after_outlier_filter"


def test_insufficient_sources_reports_before_any_statistics():
    result = verdict(quote("A", 100.0), quote("B", 100.01))
    assert result["status"] == "insufficient_sources"
    assert "initial_center" not in result["diagnostics"]


def test_every_refusal_returns_none_rather_than_a_number():
    for row in CASES:
        expected = row["expected"]
        if expected["status"] != "consensus":
            assert expected["consensus_price"] is None


# --- policy validation ---------------------------------------------------------------------- #
def test_the_fixture_policy_is_valid():
    validate_policy(POLICY)


def test_a_quorum_of_one_is_refused():
    """A 'consensus' of one source is that source's opinion wearing a different hat."""

    with pytest.raises(ValueError, match="invalid consensus policy"):
        validate_policy(policy(minimum_independent_sources=1))


@pytest.mark.parametrize(
    "overrides",
    [
        {"minimum_independent_sources": 2.5},
        {"minimum_independent_sources": True},
        {"z_threshold": 0},
        {"z_threshold": -1},
        {"z_threshold": float("inf")},
        {"absolute_tolerance": -0.01},
        {"maximum_tolerance": 0.0},
        {"max_age_ms": -1},
        {"max_age_ms": 1.5},
        {"expected_contract": {}},
        {"expected_contract": None},
    ],
)
def test_an_invalid_policy_raises(overrides):
    with pytest.raises(ValueError, match="invalid consensus policy"):
        validate_policy(policy(**overrides))


def test_a_maximum_below_the_floor_is_refused():
    with pytest.raises(ValueError, match="invalid consensus policy"):
        validate_policy(policy(absolute_tolerance=0.5, maximum_tolerance=0.1))


# --- snapshot validation ---------------------------------------------------------------------- #
def test_duplicate_source_ids_raise():
    with pytest.raises(ValueError, match="unique within a snapshot"):
        verdict(quote("A", 100.0), quote("A", 100.01), quote("B", 100.02))


def test_a_missing_source_id_raises():
    bad = quote("A", 100.0)
    del bad["source_id"]
    with pytest.raises(ValueError, match="non-empty source_id"):
        verdict(bad, quote("B", 100.01))


def test_a_non_list_quotes_raises():
    with pytest.raises(ValueError, match="quotes must be a list"):
        consensus({"as_of": AS_OF, "quotes": "nope"}, POLICY)


def test_input_rows_are_never_mutated():
    rows = [quote("A", 100.0), quote("B", 100.01), quote("C", 100.02)]
    before = [dict(row) for row in rows]
    consensus(snapshot(*rows), POLICY)
    assert rows == before


def test_quote_order_does_not_change_the_verdict():
    rows = [quote("A", 100.0), quote("B", 100.01), quote("C", 100.4), quote("D", 100.02)]
    forward = consensus(snapshot(*rows), POLICY)
    backward = consensus(snapshot(*reversed(rows)), POLICY)
    assert forward["status"] == backward["status"]
    assert forward["consensus_price"] == backward["consensus_price"]
    assert sorted(forward["inliers"]) == sorted(backward["inliers"])


# --- timestamps ------------------------------------------------------------------------------- #
def test_an_impossible_calendar_date_is_rejected():
    with pytest.raises(ValueError, match="not a real calendar time"):
        parse_timestamp_ms("2026-02-30T00:00:00Z")


@pytest.mark.parametrize(
    "timestamp",
    ["2026-07-13T13:30:00+00:00", "2026-07-13T13:30:00", "2026-13-13T13:30:00Z", "", None, 0],
)
def test_a_malformed_timestamp_is_rejected(timestamp):
    with pytest.raises(ValueError):
        parse_timestamp_ms(timestamp)
