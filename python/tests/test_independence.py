"""Tests for leave-one-out influence, owner concentration and the policy sweeps."""

from __future__ import annotations

import pytest
from conftest import CASES, POLICY, STALE_EVENT_TIME, cases, case, policy, quote, snapshot

from fintech_price_consensus import (
    consensus,
    exclusion_summary,
    owner_concentration,
    quorum_sensitivity,
    source_influence,
    tolerance_sweep,
)


def snap(*quotes):
    return snapshot(*quotes)


# --- owner_concentration --------------------------------------------------------- #
def test_fully_independent_sources_score_one():
    report = owner_concentration(snap(quote("A", 100.0), quote("B", 100.01), quote("C", 100.02)))
    assert report["independence_ratio"] == 1.0
    assert report["distinct_owners"] == 3
    assert report["effective_sources"] == 3


def test_a_shared_owner_reduces_the_effective_count():
    """'Six sources' is procurement; 'six sources, three owners' is operations."""

    report = owner_concentration(
        snap(
            quote("A", 100.0),
            quote("M1", 100.0, owner_id="OWNER-M"),
            quote("M2", 100.0, owner_id="OWNER-M"),
        )
    )
    assert report["observed_sources"] == 3
    assert report["distinct_owners"] == 2
    assert report["effective_sources"] == 1
    assert report["shared_owner_sources"] == 2
    assert report["independence_ratio"] == pytest.approx(1 / 3)


def test_the_largest_owner_share_is_reported():
    report = owner_concentration(
        snap(
            quote("A", 100.0),
            quote("M1", 100.0, owner_id="OWNER-M"),
            quote("M2", 100.0, owner_id="OWNER-M"),
            quote("M3", 100.0, owner_id="OWNER-M"),
        )
    )
    assert report["largest_owner_share"] == pytest.approx(0.75)


def test_unowned_sources_are_counted_separately():
    report = owner_concentration(snap(quote("A", 100.0), quote("B", 100.01, owner_id="")))
    assert report["unowned_sources"] == 1
    assert report["distinct_owners"] == 1


def test_the_concentration_agrees_with_the_verdict_exclusions():
    rows = [
        quote("A", 100.0),
        quote("B", 100.01),
        quote("M1", 100.0, owner_id="OWNER-M"),
        quote("M2", 100.0, owner_id="OWNER-M"),
    ]
    report = owner_concentration(snap(*rows))
    result = consensus(snap(*rows), POLICY)
    shared = [e for e in result["diagnostics"]["excluded"] if e["reason"] == "shared_owner"]
    assert len(shared) == report["shared_owner_sources"]


def test_the_report_rejects_a_non_snapshot():
    with pytest.raises(ValueError, match="quotes list"):
        owner_concentration({"nope": 1})


# --- source_influence ------------------------------------------------------------- #
def test_a_verdict_resting_on_one_source_is_fragile():
    """Three sources and a quorum of three: every one of them is critical."""

    result = source_influence(
        snap(quote("A", 100.0), quote("B", 100.01), quote("C", 100.02)), POLICY
    )
    assert result["baseline_status"] == "consensus"
    assert result["is_fragile"] is True
    assert sorted(result["critical_sources"]) == ["A", "B", "C"]


def test_a_comfortable_quorum_is_not_fragile():
    result = source_influence(
        snap(
            quote("A", 100.0),
            quote("B", 100.01),
            quote("C", 100.02),
            quote("D", 100.01),
            quote("E", 100.02),
        ),
        POLICY,
    )
    assert result["is_fragile"] is False
    assert result["critical_sources"] == []


def test_dropping_a_source_can_change_the_price():
    result = source_influence(
        snap(quote("A", 100.0), quote("B", 100.01), quote("C", 100.02), quote("D", 100.03)),
        POLICY,
    )
    impacts = {row["source"]: row["price_impact"] for row in result["sources"]}
    assert any(value not in (None, 0.0) for value in impacts.values())
    assert result["max_abs_price_impact"] > 0


def test_removing_an_outlier_barely_moves_the_median():
    """What a median is for — asserted rather than asserted about."""

    result = source_influence(
        snap(quote("A", 100.0), quote("B", 100.01), quote("C", 100.02), quote("D", 100.4)),
        POLICY,
    )
    outlier = next(row for row in result["sources"] if row["source"] == "D")
    assert outlier["status_without"] == "consensus"
    assert abs(outlier["price_impact"]) < 0.02


def test_every_source_gets_a_row_sorted_by_id():
    rows = source_influence(
        snap(quote("C", 100.02), quote("A", 100.0), quote("B", 100.01)), POLICY
    )["sources"]
    assert [row["source"] for row in rows] == ["A", "B", "C"]


def test_fragility_only_speaks_about_verdicts_that_exist():
    """A snapshot that already failed quorum cannot be made worse by losing a source,
    so nothing is 'critical' — there was no consensus resting on anything."""

    result = source_influence(snap(quote("A", 100.0)), policy(minimum_independent_sources=2))
    assert result["baseline_status"] == "insufficient_sources"
    assert result["sources"][0]["status_without"] == "insufficient_sources"
    assert result["is_fragile"] is False


def test_emptying_a_snapshot_fails_quorum_rather_than_raising():
    result = source_influence(snap(quote("A", 100.0)), policy(minimum_independent_sources=2))
    assert result["sources"][0]["status_changed"] is False


def test_the_baseline_is_the_unmodified_verdict():
    rows = [quote("A", 100.0), quote("B", 100.01), quote("C", 100.02)]
    result = source_influence(snap(*rows), POLICY)
    direct = consensus(snap(*rows), POLICY)
    assert result["baseline_status"] == direct["status"]
    assert result["baseline_price"] == direct["consensus_price"]


# --- quorum_sensitivity ------------------------------------------------------------ #
def test_the_sweep_finds_the_quorum_cliff():
    rows = [quote("A", 100.0), quote("B", 100.01), quote("C", 100.02), quote("D", 100.4)]
    sweep = quorum_sensitivity(snap(*rows), POLICY, [2, 3, 4])
    statuses = {row["minimum_independent_sources"]: row["status"] for row in sweep}
    assert statuses[2] == "consensus"
    assert statuses[3] == "consensus"
    # Four required but the outlier filter leaves three.
    assert statuses[4] == "disputed"


def test_one_point_per_candidate_in_order():
    sweep = quorum_sensitivity(
        snap(quote("A", 100.0), quote("B", 100.01), quote("C", 100.02)), POLICY, [2, 3, 5]
    )
    assert [row["minimum_independent_sources"] for row in sweep] == [2, 3, 5]


def test_a_higher_quorum_never_makes_a_verdict_more_confident():
    rows = [quote("A", 100.0), quote("B", 100.01), quote("C", 100.02)]
    sweep = quorum_sensitivity(snap(*rows), POLICY, [2, 3, 4, 5])
    seen_failure = False
    for row in sweep:
        if row["status"] != "consensus":
            seen_failure = True
        elif seen_failure:
            raise AssertionError("consensus reappeared at a higher quorum")


@pytest.mark.parametrize("bad", [[], [1], [0], [2.5], [True]])
def test_a_bad_quorum_candidate_raises(bad):
    with pytest.raises(ValueError):
        quorum_sensitivity(snap(quote("A", 100.0), quote("B", 100.01)), POLICY, bad)


# --- tolerance_sweep ---------------------------------------------------------------- #
def test_widening_the_floor_admits_more_sources():
    rows = [quote("A", 100.0), quote("B", 100.0), quote("C", 100.0), quote("D", 100.4)]
    sweep = tolerance_sweep(snap(*rows), POLICY, [0.01, 0.1, 0.5, 1.0])
    inliers = [row["inliers"] for row in sweep]
    assert inliers == sorted(inliers)
    assert sweep[-1]["outliers"] == 0


def test_the_applied_tolerance_tracks_the_floor():
    rows = [quote("A", 100.0), quote("B", 100.0), quote("C", 100.0)]
    sweep = tolerance_sweep(snap(*rows), POLICY, [0.05, 0.2])
    assert sweep[0]["applied_tolerance"] == pytest.approx(0.05)
    assert sweep[1]["applied_tolerance"] == pytest.approx(0.2)


def test_the_ceiling_keeps_up_with_the_floor():
    """Otherwise every widening trips the dispersion guard instead of showing the floor."""

    rows = [quote("A", 100.0), quote("B", 100.0), quote("C", 100.0), quote("D", 100.4)]
    sweep = tolerance_sweep(snap(*rows), POLICY, [5.0])
    assert sweep[0]["status"] == "consensus"


def test_one_point_per_tolerance_in_order():
    sweep = tolerance_sweep(
        snap(quote("A", 100.0), quote("B", 100.01), quote("C", 100.02)), POLICY, [0.01, 0.5]
    )
    assert [row["absolute_tolerance"] for row in sweep] == [0.01, 0.5]


@pytest.mark.parametrize("bad", [[], [-0.1]])
def test_a_bad_tolerance_candidate_raises(bad):
    with pytest.raises(ValueError):
        tolerance_sweep(snap(quote("A", 100.0), quote("B", 100.01)), POLICY, bad)


# --- exclusion_summary --------------------------------------------------------------- #
def test_the_summary_counts_statuses_across_a_session():
    results = [consensus(row["snapshot"], POLICY) for row in CASES]
    summary = exclusion_summary(results)
    assert summary["total_results"] == 24
    assert summary["statuses"]["consensus"] == 17
    assert summary["consensus_share"] == pytest.approx(17 / 24)


def test_reasons_are_rolled_up_without_their_field_suffix():
    results = [consensus(row["snapshot"], POLICY) for row in CASES]
    summary = exclusion_summary(results)
    assert "contract_mismatch" in summary["reasons"]
    assert not any(":" in reason for reason in summary["reasons"])


def test_contract_mismatch_fields_are_broken_out():
    """currency failing is a mapping bug; session failing is a calendar bug."""

    results = [consensus(row["snapshot"], POLICY) for row in CASES]
    fields = exclusion_summary(results)["contract_mismatch_fields"]
    assert set(fields) <= {"instrument_id", "currency", "price_type", "adjustment", "session"}
    assert sum(fields.values()) == exclusion_summary(results)["reasons"]["contract_mismatch"]


def test_by_source_names_the_repeat_offender():
    """One stale is a hiccup; four hundred is a feed to take out of the quorum."""

    rows = [quote("A", 100.0), quote("B", 100.01), quote("C", 100.02, event_time=STALE_EVENT_TIME)]
    results = [consensus(snap(*rows), POLICY) for _ in range(5)]
    summary = exclusion_summary(results)
    assert summary["by_source"]["C"]["stale"] == 5
    assert "A" not in summary["by_source"]


def test_a_clean_session_has_no_exclusions():
    rows = [quote("A", 100.0), quote("B", 100.01), quote("C", 100.02)]
    summary = exclusion_summary([consensus(snap(*rows), POLICY)])
    assert summary["total_exclusions"] == 0
    assert summary["by_source"] == {}
    assert summary["consensus_share"] == 1.0


def test_an_empty_batch_summarises_to_zero():
    summary = exclusion_summary([])
    assert summary["total_results"] == 0
    assert summary["consensus_share"] == 0.0


def test_the_summary_rejects_foreign_rows():
    with pytest.raises(ValueError, match="consensus"):
        exclusion_summary([{"nope": 1}])
