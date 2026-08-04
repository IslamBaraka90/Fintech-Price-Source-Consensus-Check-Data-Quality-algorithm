"""Auditable median/MAD consensus across contract-compatible price sources.

Four vendors quote your instrument and they disagree. The average is wrong twice over:
a single bad tick drags the mean, and four feeds are not four opinions if two of them
resell the same upstream. This package answers with a median over sources that have
earned the right to vote — and says explicitly when nobody has.

Quickstart::

    from fintech_price_consensus import consensus

    verdict = consensus(snapshot, policy)

See :mod:`fintech_price_consensus.core` for the verdict and
:mod:`fintech_price_consensus.independence` for leave-one-out influence, owner
concentration, and the quorum and tolerance sweeps.

Article: https://thefintechbuilder.com/market-data-engineering/data-quality/price-source-consensus-check/
"""

from .core import (
    CONTRACT_FIELDS,
    EXCLUSION_REASONS,
    NORMAL_MAD_DENOMINATOR,
    STATUSES,
    consensus,
    parse_timestamp_ms,
    validate_policy,
)
from .independence import (
    exclusion_summary,
    owner_concentration,
    quorum_sensitivity,
    source_influence,
    tolerance_sweep,
)

__version__ = "0.1.0"

__all__ = [
    "CONTRACT_FIELDS",
    "EXCLUSION_REASONS",
    "NORMAL_MAD_DENOMINATOR",
    "STATUSES",
    "__version__",
    "consensus",
    "exclusion_summary",
    "owner_concentration",
    "parse_timestamp_ms",
    "quorum_sensitivity",
    "source_influence",
    "tolerance_sweep",
    "validate_policy",
]
