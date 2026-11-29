"""Manipulation tests for the radar: what an operator gains by funding clone wallets that copy one position.

The invariant (ADR-010): splitting capital over clones never buys more influence than holding it in one wallet.
Detected clones are merged into one vote (merge_sybil_clusters), so the attack collapses to "one wallet at half weight".
"""

from __future__ import annotations

import numpy as np
import pytest

from scorer import pipeline
from scorer.config import Params
from scorer.features import compute_features
from scorer.funding import sybil_groups
from scorer.radar import RadarPos, identity_calibrator, merge_sybil_clusters, radar_raw
from scorer.types import OpenMarket

P = Params()
HONEST = [RadarPos(5_000.0, -1, 0.7)] * 4  # four independent flagged wallets lean BELOW


def shift(positions, pm=0.5):
    """Radar move in cents away from the market price, None while building."""
    r = radar_raw(pm, positions, None, P)
    return None if r["state"] != "ready" else 100.0 * (r["p_raw"] - pm)


def clones(k, usd=5_000.0, hit=0.8, cluster=7):
    return [RadarPos(usd, 1, hit, True, cluster)] * k


# --------------------------------------------------------------------------- merge_sybil_clusters
def test_merge_turns_a_cluster_into_one_half_weight_vote_and_keeps_other_positions():
    a = RadarPos(1_000.0, 1, 0.6)
    merged = merge_sybil_clusters([a, RadarPos(3_000.0, 1, 0.8, True, 9), RadarPos(1_000.0, -1, 0.4, True, 9), RadarPos(2_000.0, -1, 0.5, True, 4)])
    assert merged[0] == a  # unclustered positions pass through first and unchanged
    assert merged[1] == RadarPos(2_000.0, -1, 0.5, True, 4)
    c9 = merged[2]
    assert (c9.usd, c9.side, c9.sybil, c9.cluster) == (2_000.0, 1, True, 9)  # 3000 above - 1000 below
    assert c9.hit_rate == pytest.approx((3_000 * 0.8 + 1_000 * 0.4) / 4_000)


def test_a_cluster_that_hedges_itself_out_casts_no_vote():
    assert merge_sybil_clusters([RadarPos(500.0, 1, 0.9, True, 1), RadarPos(500.0, -1, 0.9, True, 1)]) == []


# --------------------------------------------------------------------------- the attack
@pytest.mark.parametrize("k", [2, 3, 5, 10, 25, 50])
def test_splitting_capital_over_detected_clones_buys_no_more_than_one_half_weight_wallet(k):
    attacked = shift(HONEST + merge_sybil_clusters(clones(k)))
    one_wallet_half = shift(HONEST + [RadarPos(5_000.0 * k, 1, 0.8, True)])
    one_wallet_full = shift(HONEST + [RadarPos(5_000.0 * k, 1, 0.8, False)])
    unmerged = shift(HONEST + clones(k))  # the rule before this change: every clone a separate half weight vote
    assert attacked == pytest.approx(one_wallet_half)
    assert attacked < one_wallet_full
    assert attacked < unmerged


def test_ten_clones_no_longer_flip_four_honest_wallets():
    """Measured on the formula: before the merge, 10 detected clones turned a -5.6 cent BELOW lean into +1.9 ABOVE;
    merged they only soften it to -2.9."""
    honest_only = shift(HONEST)
    assert honest_only == pytest.approx(-5.58, abs=0.01)
    assert shift(HONEST + clones(10)) == pytest.approx(1.94, abs=0.01)  # old rule: flipped
    merged = shift(HONEST + merge_sybil_clusters(clones(10)))
    assert merged < 0 and merged == pytest.approx(-2.91, abs=0.01)  # still BELOW, the lean only softens


@pytest.mark.parametrize("k", [3, 5, 20])
def test_clones_alone_never_make_a_market_ready(k):
    """One operator is one voter: below radar_min_flagged (3) independent wallets the radar stays 'building'."""
    assert shift(clones(k)) is not None  # old rule: k clones were k flagged wallets, enough for 'ready'
    r = radar_raw(0.5, merge_sybil_clusters(clones(k)), None, P)
    assert r["state"] == "building" and r["n"] == 1


def test_two_operators_and_one_honest_wallet_are_three_voters():
    pos = merge_sybil_clusters(clones(4, cluster=1) + clones(6, cluster=2) + [RadarPos(5_000.0, -1, 0.7)])
    r = radar_raw(0.5, pos, None, P)
    assert r["state"] == "ready" and r["n"] == 3


# --------------------------------------------------------------------------- the live and backtest paths
def test_compute_radar_rows_counts_a_sybil_cluster_once():
    m = OpenMarket("M1", "SOL", 0.0, 86400.0 * 5, 86400.0 * 5 + 3600, 0.5, 200.0)

    def row(w, side, cid):
        return {"market_id": "M1", "wallet": w, "side": side, "usdc": 5e9, "data_source": "onchain", "scored": True, "smart": True, "hit_rate": 0.8, "sybil_cluster_id": cid}

    honest = [row(f"h{i}", "below", None) for i in range(4)]
    sybils = [row(f"s{i}", "above", 123) for i in range(10)]
    out = pipeline.compute_radar_rows([m], honest + sybils, 0.0, P, identity_calibrator(), "v")
    assert out[0]["state"] == "ready" and out[0]["n_flagged"] == 5  # 4 honest + 1 cluster
    assert out[0]["p_above"] < 0.5  # the clones do not outvote the honest wallets
    alone = pipeline.compute_radar_rows([m], sybils, 0.0, P, identity_calibrator(), "v")
    assert alone[0]["state"] == "building" and alone[0]["n_flagged"] == 1


@pytest.fixture(scope="module")
def ft(small_ds, params):
    return compute_features(small_ds, small_ds.end_ts, params)


def test_planted_synthetic_operators_collapse_to_one_vote_each(small_ds, params, ft):
    """End to end on the synthetic world: every planted operator's wallets are found and become exactly one vote."""
    lat = small_ds.meta["latent"]
    group = {int(w): lat.get(small_ds.nodes[w], {"sybil_group": -1})["sybil_group"] for w in ft.wallets.tolist()}
    planted = np.array([w for w, g in group.items() if g >= 0])
    found = sybil_groups(small_ds, planted, params)
    assert set(found) == set(planted.tolist())
    pos = [RadarPos(1_000.0, 1, 0.8, True, hash(found[int(w)]) & 0xFFFF) for w in planted.tolist()]
    n_operators = len({g for g in group.values() if g >= 0})
    assert len(merge_sybil_clusters(pos)) == n_operators


def test_backtest_merges_clusters_like_the_live_radar():
    """The track record (and the calibrator fitted on it) must see the same one-vote-per-cluster positions as the live radar."""
    from scorer.track_record import backtest_positions

    net = {1: -5_000.0, 2: -5_000.0, 3: -5_000.0, 10: 5_000.0, 11: 5_000.0, 12: 5_000.0, 99: 7_000.0}  # 99 is not flagged
    smart_by_node = {1: 0, 2: 1, 3: 2, 10: 3, 11: 4, 12: 5}
    hit = np.array([0.7, 0.7, 0.7, 0.8, 0.8, 0.8])
    rp = backtest_positions(net, smart_by_node, hit, {10: 55, 11: 55, 12: 55})
    assert len(rp) == 4 and rp[-1] == RadarPos(15_000.0, 1, pytest.approx(0.8), True, 55)
    assert radar_raw(0.5, rp, None, P)["n"] == 4


# --------------------------------------------------------------------------- known gaps (documented in MODEL_CARD.md)
def test_known_gap_funding_through_three_hops_is_not_detected():
    """An operator that funds clones through two intermediaries (three hops) stays below sybil_hops = 2."""
    from scorer.dataset import DatasetBuilder

    b = DatasetBuilder("gap", 0.0, 100 * 86400.0)
    for i in range(4):
        b.wallet(f"c{i}", 0.0, f"m{i}")  # clone <- m_i <- n_i <- operator
        b.node(f"m{i}", 0.0, f"n{i}")
        b.node(f"n{i}", 0.0, "OP")
    ds = b.build(P)
    flagged = np.array([ds.index[f"c{i}"] for i in range(4)])
    assert sybil_groups(ds, flagged, P) == {}
