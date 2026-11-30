"""Cost of pushing the radar with one new flagged wallet (scorer/manipulation.py)."""

from __future__ import annotations

import pytest

from scorer.config import Params
from scorer.manipulation import attack_cost_usd, cheapest_attack, shown_probability, summarize_costs
from scorer.radar import RadarPos

P = Params()
HONEST = [RadarPos(5_000.0, 1, 0.7), RadarPos(5_000.0, 1, 0.7), RadarPos(5_000.0, -1, 0.7), RadarPos(5_000.0, 1, 0.65)]


def test_the_cost_is_exact_the_smallest_position_that_moves_the_radar_by_the_shift():
    c = attack_cost_usd(0.5, HONEST, 5.0, -1, P)
    assert c is not None and c > 0
    before = shown_probability(0.5, HONEST, P)
    moved = lambda x: before - shown_probability(0.5, HONEST + [RadarPos(x, -1, 0.8)], P)  # noqa: E731
    assert moved(c) >= 0.05 - 1e-12
    assert moved(c * 0.999) < 0.05  # anything noticeably smaller falls short


def test_dampening_a_lean_is_cheaper_than_amplifying_it_and_more_honest_volume_raises_the_price():
    # 3 of 4 honest wallets lean ABOVE (s_y = 0.75): added BELOW weight moves s_y three times faster than added ABOVE
    # weight, and the ABOVE side is already close to the formula's cap. Muting a signal is the cheap attack.
    with_lean = attack_cost_usd(0.5, HONEST, 3.0, 1, P)
    against = attack_cost_usd(0.5, HONEST, 3.0, -1, P)
    assert against < with_lean
    deeper = [RadarPos(p.usd * 4, p.side, p.hit_rate) for p in HONEST]
    # positions weigh sqrt(usd): four times the honest volume needs about four times the attacking capital
    assert attack_cost_usd(0.5, deeper, 3.0, -1, P) == pytest.approx(4 * against, rel=0.02)
    assert cheapest_attack(0.5, HONEST, 3.0, P) == pytest.approx(against)


def test_a_detected_sybil_pays_four_times_and_the_move_is_bounded():
    plain = attack_cost_usd(0.5, HONEST, 2.0, -1, P)
    sybil = attack_cost_usd(0.5, HONEST, 2.0, -1, P, sybil=True)
    assert sybil == pytest.approx(4 * plain, rel=0.02)  # weight x0.5 on sqrt(usd)
    # logit gain 1.4 x n / (n + 6) caps how far flagged positions can move a 50 cent market
    assert attack_cost_usd(0.5, HONEST, 40.0, -1, P) is None


def test_a_building_market_is_measured_from_the_market_price():
    two = HONEST[:2]  # below radar_min_flagged: the radar shows the market price
    assert shown_probability(0.42, two, P) == 0.42
    c = attack_cost_usd(0.42, two, 2.0, 1, P)
    assert c is not None and c < attack_cost_usd(0.42, HONEST, 2.0, 1, P)  # the third wallet makes it ready cheaply


def test_summary_counts_unreachable_markets_without_averaging_them():
    s = summarize_costs([100.0, 300.0, None, 200.0])
    assert s["n"] == 4 and s["unreachable"] == 1 and s["median"] == 200.0
    assert summarize_costs([None]) == {"n": 1, "unreachable": 1, "median": None, "p10": None, "p90": None}
