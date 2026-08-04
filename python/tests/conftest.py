"""Shared fixture access. The same JSON backs the TypeScript suite."""

from __future__ import annotations

import copy
import json
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "src"))

FIXTURE = json.loads(
    (Path(__file__).parent / "fixtures" / "fixtures.json").read_text(encoding="utf-8")
)
AS_OF = FIXTURE["as_of"]
CONTRACT = FIXTURE["contract"]
POLICY = FIXTURE["policy"]
SOURCES = FIXTURE["sources"]
CASES = FIXTURE["cases"]
STALE_EVENT_TIME = FIXTURE["stale_event_time"]


def policy(**overrides) -> dict:
    return {**copy.deepcopy(POLICY), **overrides}


def cases(scenario: str | None = None) -> list[dict]:
    rows = copy.deepcopy(CASES)
    return rows if scenario is None else [row for row in rows if row["scenario"] == scenario]


def case(scenario: str, index: int) -> dict:
    return next(
        copy.deepcopy(row)
        for row in CASES
        if row["scenario"] == scenario and row["index"] == index
    )


def quote(source_id: str, price: float, owner_id: str | None = None, **overrides) -> dict:
    """A contract-compatible, fresh quote."""

    row = {
        "source_id": source_id,
        "owner_id": owner_id if owner_id is not None else f"OWNER-{source_id}",
        "price": price,
        "event_time": AS_OF,
        **copy.deepcopy(CONTRACT),
    }
    row.update(overrides)
    return row


def snapshot(*quotes: dict, as_of: str | None = None) -> dict:
    return {"as_of": as_of or AS_OF, "quotes": list(quotes)}


def verdict(*quotes: dict, **policy_overrides) -> dict:
    from fintech_price_consensus import consensus

    return consensus(snapshot(*quotes), policy(**policy_overrides))
