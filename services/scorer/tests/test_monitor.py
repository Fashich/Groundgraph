"""Model monitoring: feature drift (PSI) and live radar calibration on settled markets (scorer/monitor.py)."""

from __future__ import annotations

import dataclasses
from datetime import timedelta

import numpy as np
import pytest

from scorer import monitor
from scorer.features import compute_features
from scorer.monitor import SettledRadar, drift_level, live_calibration, measure_drift, monitor_rows, psi, reference_bins

DAY = 86400.0
NOW = 1_800_000_000.0


# --------------------------------------------------------------------------- PSI
def test_psi_is_zero_for_the_reference_itself_and_grows_with_the_shift():
    rng = np.random.default_rng(1)
    ref = rng.normal(0.0, 1.0, 5000)
    b = reference_bins(ref)
    assert len(b["edges"]) == 9 and sum(b["p"]) == pytest.approx(1.0)
    assert psi(b, ref) == pytest.approx(0.0, abs=1e-9)
    same = psi(b, rng.normal(0.0, 1.0, 5000))
    small = psi(b, rng.normal(0.2, 1.0, 5000))
    big = psi(b, rng.normal(1.0, 1.0, 5000))
    assert same < 0.02 < small < monitor.PSI_MAJOR < big
    assert drift_level(same) == "stable" and drift_level(big) == "major" and drift_level(None) == "unknown"


def test_psi_handles_ties_constants_and_small_samples():
    tied = np.r_[np.zeros(800), np.linspace(0.1, 1.0, 200)]  # most wallets at exactly 0, like whale_overlap
    b = reference_bins(tied)
    assert len(b["edges"]) < 9 and b["p"][0] == pytest.approx(0.8)  # the ties collapse into one bin
    assert psi(b, tied) == pytest.approx(0.0, abs=1e-9)
    assert psi(b, np.linspace(0.1, 1.0, 1000)) > monitor.PSI_MAJOR  # nobody at 0 any more: a major shift
    assert reference_bins(np.full(500, 0.5)) is None  # a constant feature has no bins
    assert reference_bins(np.arange(10.0)) is None and psi(b, np.arange(10.0)) is None  # below MIN_DRIFT_WALLETS
    assert psi(b, np.r_[tied, np.nan, np.inf]) == pytest.approx(0.0, abs=1e-9)  # non finite values are ignored


@pytest.fixture(scope="module")
def ft(small_ds, params):
    return compute_features(small_ds, small_ds.end_ts, params)


def test_drift_reference_and_measurement_on_the_synthetic_world(ft):
    ref = monitor.drift_reference([ft], "v1", 1.0)
    assert ref["model_version"] == "v1" and ref["n"] == int(ft.active.sum())
    assert set(ref["features"]) <= set(monitor.DRIFT_FEATURES) and "entry_timing" in ref["features"]
    d = measure_drift(ref, ft, 2.0)
    assert d["psi_max"] == pytest.approx(0.0, abs=1e-9) and d["model_version"] == "v1"
    shifted = dataclasses.replace(ft, entry_timing=np.clip(ft.entry_timing + 0.3, 0.0, 1.0))
    d2 = measure_drift(ref, shifted, 2.0)
    assert d2["psi"]["entry_timing"] > monitor.PSI_MAJOR and d2["psi_max"] == d2["psi"]["entry_timing"]
    assert d2["psi"]["hit_rate"] == pytest.approx(0.0, abs=1e-9)  # only the shifted feature moves
    assert measure_drift(None, ft, 2.0)["psi_max"] is None  # no reference (cold start or another model version)


# --------------------------------------------------------------------------- live calibration
def settled(i, days_ago, outcome, radar_p=None, state="ready", market_p=0.5):
    return SettledRadar(f"m{i}", NOW - days_ago * DAY, outcome, radar_p, state, market_p)


def test_live_calibration_uses_ready_markets_in_the_window_and_compares_with_the_pool():
    rows = [
        settled(1, 1, 1, 0.9, market_p=0.6),
        settled(2, 2, 0, 0.2, market_p=0.4),
        settled(3, 3, 1, 0.5, "building", 0.5),  # the radar was still building at T-24h: coverage only
        settled(4, 4, 1, None, None, 0.5),  # created less than a day before settlement: no radar row
        settled(5, 5, 0, 0.3, market_p=None),  # no pool price yet: cannot be compared
        settled(6, 45, 1, 0.1, market_p=0.9),  # outside the 30 day window
    ]
    r = live_calibration(rows, NOW, 30, seed=1)
    assert (r["n_settled"], r["n_ready"]) == (5, 2)
    assert r["brier_radar"] == pytest.approx(((0.9 - 1) ** 2 + 0.2 ** 2) / 2)
    assert r["brier_market"] == pytest.approx(((0.6 - 1) ** 2 + 0.4 ** 2) / 2)
    assert r["brier_diff_ci"] is None  # below 20 markets an interval would mean nothing
    assert sum(b["n"] for b in r["calibration"]) == 2
    r90 = live_calibration(rows, NOW, 90, seed=1)
    assert (r90["n_settled"], r90["n_ready"]) == (6, 3)
    empty = live_calibration([], NOW, 30, seed=1)
    assert empty["n_ready"] == 0 and empty["brier_radar"] is None and empty["calibration"] == []


def test_the_interval_flags_a_radar_that_is_reliably_worse_than_the_pool():
    rng = np.random.default_rng(3)
    y = rng.integers(0, 2, 60)
    good = [settled(i, 1 + i % 20, int(o), 0.5, market_p=0.8 if o else 0.2) for i, o in enumerate(y)]  # pool knew, radar did not
    r = live_calibration(good, NOW, 30, seed=1)
    lo, hi = r["brier_diff_ci"]
    assert 0 < lo <= hi  # radar minus pool Brier is positive across the whole interval: the alert condition
    swapped = [dataclasses.replace(x, radar_p=x.market_p, market_p=0.5) for x in good]
    lo2, hi2 = live_calibration(swapped, NOW, 30, seed=1)["brier_diff_ci"]
    assert lo2 <= hi2 < 0  # radar closer to the outcome than the pool


def test_monitor_rows_carry_the_latest_drift_into_each_window():
    drift = {"as_of": NOW - 3600, "n": 120, "psi": {"hit_rate": 0.31}, "psi_max": 0.31}
    out = monitor_rows([settled(1, 1, 1, 0.8)], drift, NOW, seed=1)
    assert [o["window_days"] for o in out] == list(monitor.WINDOWS_DAYS)
    assert all(o["psi_max"] == 0.31 and o["drift_n"] == 120 and o["drift_as_of"] == NOW - 3600 for o in out)
    none = monitor_rows([], None, NOW, seed=1)
    assert none[0]["psi"] == {} and none[0]["psi_max"] is None


# --------------------------------------------------------------------------- database
@pytest.mark.db
def test_monitor_job_reads_the_radar_24_hours_before_settlement(db, db_url, params):
    from fixtures import NOW as FNOW, fixture_id, insert_market
    from scorer import pipeline, store
    from scorer.config import Settings

    now = FNOW.timestamp()

    def market(name, outcome, settled_days_ago, status="settled"):
        mid = fixture_id("mon-" + name)
        settle = FNOW - timedelta(days=settled_days_ago)
        insert_market(db, mid, "SOL", 0.5, 100.0, 0, status=status, now=settle, with_tick=False)
        with db.cursor() as cur:
            cur.execute("UPDATE markets SET outcome = %s WHERE id = %s", (outcome, mid))
        return mid, settle

    def radar(mid, ts, p, state="ready", source="onchain"):
        with db.cursor() as cur:
            cur.execute("""INSERT INTO market_radar(market_id, ts, p_above, ci_pts, n_flagged, edge_cents, state, model_version, data_source)
                           VALUES (%s, %s, %s, 5, 4, 3, %s, 'radar-v1/x/identity', %s)""", (mid, ts, p, state, source))

    def tick(mid, ts, p):
        with db.cursor() as cur:
            cur.execute("INSERT INTO market_ticks(market_id, ts, price_above, reserve_above, reserve_below, fee_bps) VALUES (%s, %s, %s, 1, 1, 100)", (mid, ts, p))

    a, sa = market("a", "above", 2)
    radar(a, sa - timedelta(hours=24, minutes=30), 0.8)  # the row at T-24h30m is the one inside the hour before T-24h
    radar(a, sa - timedelta(hours=26), 0.1)  # older than that hour: ignored
    radar(a, sa - timedelta(hours=2), 0.99)  # after T-24h: must not leak into the measurement
    tick(a, sa - timedelta(hours=30), 0.6)
    tick(a, sa - timedelta(hours=3), 0.95)
    b, sb = market("b", "below", 5)
    radar(b, sb - timedelta(hours=24), 0.4, state="building")
    tick(b, sb - timedelta(hours=25), 0.45)
    c, sc = market("c", "above", 3)
    radar(c, sc - timedelta(hours=24), 0.9, source="demo-synthetic")  # demo radar: only counted in DEMO_MODE
    tick(c, sc - timedelta(hours=25), 0.7)
    v, sv = market("v", None, 1, status="voided")
    radar(v, sv - timedelta(hours=24), 0.5)
    db.commit()

    store.save_state(db, "scorer:drift:helius-mainnet", {"as_of": now - 600, "n": 77, "psi": {"hit_rate": 0.12}, "psi_max": 0.12})
    db.commit()
    s = Settings.from_env({"DATABASE_URL": db_url, "DEMO_MODE": "false"})
    rows = store.read_settled_radar(db, now - 90 * DAY, now, ["onchain"])
    by = {r.market_id: r for r in rows}
    assert set(by) == {a, b, c}  # voided markets have no outcome
    assert (by[a].radar_p, by[a].radar_state, by[a].market_p, by[a].outcome) == (0.8, "ready", 0.6, 1)
    assert (by[b].radar_state, by[b].market_p, by[b].outcome) == ("building", 0.45, 0)
    assert by[c].radar_p is None and by[c].market_p == 0.7

    out = pipeline.monitor_job(db, s, params, now)
    assert [(o["window_days"], o["n_settled"], o["n_ready"]) for o in out] == [(30, 3, 1), (90, 3, 1)]
    assert out[0]["brier_radar"] == pytest.approx(0.04) and out[0]["brier_market"] == pytest.approx(0.16)
    with db.cursor() as cur:
        cur.execute("SELECT data_source, window_days, n_ready, brier_radar::float, psi_max::float, drift_n, psi->>'hit_rate' FROM model_monitor ORDER BY window_days")
        got = cur.fetchall()
    db.commit()
    assert got == [("helius-mainnet", 30, 1, 0.04, 0.12, 77, "0.12"), ("helius-mainnet", 90, 1, 0.04, 0.12, 77, "0.12")]
    assert pipeline.load_meta(db, "helius-mainnet")["last_monitor_ts"] == now

    demo = Settings.from_env({"DATABASE_URL": db_url, "DEMO_MODE": "true"})
    out_demo = pipeline.monitor_job(db, demo, params, now)
    assert out_demo[0]["n_ready"] == 2  # the demo radar row of market c counts in DEMO_MODE


# --------------------------------------------------------------------------- edge closure after publication
def test_edge_closure_measures_how_much_of_the_gap_the_price_closed():
    from scorer.monitor import Publication, edge_closure

    t0 = NOW - 5 * DAY
    pubs = [
        # radar 0.60 against a 0.50 pool: the price reached 0.55 after 1h (half the gap) and 0.60 after 6h (all of it)
        Publication("a", t0, 0.60, t0 + 10 * DAY, 0.50, {1: 0.55, 6: 0.60, 24: 0.58}),
        # radar below the pool: the price moved away from the radar (negative closure)
        Publication("b", t0, 0.30, t0 + 10 * DAY, 0.40, {1: 0.42, 6: 0.40, 24: 0.35}),
        # trading ended after 3h: only the 1 hour horizon counts
        Publication("c", t0, 0.70, t0 + 3 * 3600, 0.60, {1: 0.70, 6: 0.70, 24: 0.70}),
        # published 2 hours ago: no horizon beyond 1h has passed
        Publication("d", NOW - 2 * 3600, 0.20, NOW + DAY, 0.30, {1: 0.25, 6: None, 24: None}),
        # outside the 30 day window
        Publication("e", NOW - 40 * DAY, 0.90, NOW, 0.50, {1: 0.90, 6: 0.90, 24: 0.90}),
    ]
    by_h = {r["hours"]: r for r in edge_closure(pubs, NOW, 30)}
    assert by_h[1]["n"] == 4 and by_h[1]["median"] == pytest.approx((0.5 + 0.5) / 2)  # a .5, b -.2, c 1, d .5
    assert by_h[6] == {"hours": 6, "n": 2, "median": pytest.approx(0.5), "mean": pytest.approx(0.5)}  # a 1, b 0
    assert by_h[24]["n"] == 2 and by_h[24]["mean"] == pytest.approx((0.8 + 0.5) / 2)
    assert edge_closure([], NOW, 30)[0] == {"hours": 1, "n": 0, "median": None, "mean": None}


@pytest.mark.db
def test_publications_are_read_from_the_first_ready_radar_with_an_edge(db, db_url, params):
    from fixtures import NOW as FNOW, fixture_id, insert_market
    from scorer import pipeline, store
    from scorer.config import Settings

    now = FNOW.timestamp()
    mid = fixture_id("closure")
    insert_market(db, mid, "SOL", 0.5, 100.0, 24 * 10, now=FNOW - timedelta(days=4), with_tick=False)  # trades for days
    t0 = FNOW - timedelta(days=3)
    with db.cursor() as cur:
        for ts, p, edge, state in [(t0 - timedelta(hours=2), 0.52, 1, "ready"), (t0 - timedelta(hours=1), 0.50, 0, "building"),
                                   (t0, 0.60, 10, "ready"), (t0 + timedelta(hours=2), 0.61, 8, "ready")]:
            cur.execute("""INSERT INTO market_radar(market_id, ts, p_above, ci_pts, n_flagged, edge_cents, state, model_version, data_source)
                           VALUES (%s, %s, %s, 5, 4, %s, %s, 'radar-v1/x/identity', 'onchain')""", (mid, ts, p, edge, state))
        for ts, p in [(t0 - timedelta(minutes=1), 0.50), (t0 + timedelta(minutes=30), 0.55), (t0 + timedelta(hours=5), 0.60), (t0 + timedelta(hours=20), 0.58)]:
            cur.execute("INSERT INTO market_ticks(market_id, ts, price_above, reserve_above, reserve_below, fee_bps) VALUES (%s, %s, %s, 1, 1, 100)", (mid, ts, p))
    db.commit()
    pubs = store.read_publications(db, now - 30 * DAY, now, ["onchain"], 3, (1, 6, 24))
    assert len(pubs) == 1
    p = pubs[0]
    assert (p.market_id, p.ts, p.p_radar, p.p_market) == (mid, t0.timestamp(), 0.60, 0.50)  # the 1 cent row does not count
    assert p.later == {1: 0.55, 6: 0.60, 24: 0.58}

    out = pipeline.monitor_job(db, Settings.from_env({"DATABASE_URL": db_url, "DEMO_MODE": "false"}), params, now)
    closure = {r["hours"]: r["median"] for r in out[0]["edge_closure"]}
    assert closure == {1: pytest.approx(0.5), 6: pytest.approx(1.0), 24: pytest.approx(0.8)}
    with db.cursor() as cur:
        cur.execute("SELECT edge_closure FROM model_monitor WHERE window_days = 30")
        stored = cur.fetchone()[0]
    db.commit()
    assert [r["n"] for r in stored] == [1, 1, 1]
