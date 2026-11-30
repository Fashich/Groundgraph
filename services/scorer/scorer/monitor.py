"""Model monitoring on live data: radar calibration on settled Groundgraph markets and feature drift.

The track record (track_record.py) is an out-of-time backtest on VIRTUAL markets built from price history. This module
watches what the deployed model does afterwards:

* Live calibration. For every Groundgraph market settled in a rolling window, the radar shown 24 hours before settlement
  is compared with the outcome, next to the pool price at the same moment: Brier score, expected calibration error and
  a paired bootstrap interval of (Brier radar - Brier market). Markets where the radar was still building at T-24h count
  towards coverage only.
* Feature drift. When a model is trained, the distribution of the five head features over the held out test snapshots
  (the population its reported metrics were measured on) is stored as decile bins. Every full run measures the
  population stability index (PSI) of the current snapshot against it. PSI above 0.25 means the reported metrics no
  longer describe the wallets being scored.

* Edge closure after publication. For each market whose radar was first shown with an edge of at least 3 cents, the
  share of the gap between radar and pool price that the pool price closed 1, 6 and 24 hours later (while the market
  still traded). A published signal that is copied or front run closes fast; one the market ignores stays open.

Results go to the model_monitor table (one row per window per nightly run); the keeper exports them to Prometheus.
"""

from __future__ import annotations

import math
from dataclasses import dataclass
from typing import Iterable, Sequence

import numpy as np

from .track_record import calibration_bins, expected_calibration_error, paired_bootstrap_diff

DRIFT_FEATURES = ("whale_overlap", "entry_timing", "hit_rate", "centrality", "lead_time_min")
DRIFT_BINS = 10
PSI_FLOOR = 1e-4  # empty bins get this share so the log stays finite
MIN_DRIFT_WALLETS = 30  # fewer active wallets than this: no PSI (the bins would be noise)
PSI_MODERATE, PSI_MAJOR = 0.1, 0.25  # the usual reading: < 0.1 stable, 0.1 to 0.25 moderate shift, > 0.25 major shift
WINDOWS_DAYS = (30, 90)
T_BEFORE_SETTLE_S = 24 * 3600.0
CLOSURE_HOURS = (1, 6, 24)
CLOSURE_MIN_EDGE_CENTS = 3


# --------------------------------------------------------------------------- feature drift
def _finite(x: np.ndarray) -> np.ndarray:
    x = np.asarray(x, dtype=np.float64)
    return x[np.isfinite(x)]


def reference_bins(values: np.ndarray, nbins: int = DRIFT_BINS) -> dict | None:
    """Decile edges of the reference sample and the share of it in each bin. Ties (many wallets at exactly 0 or at the
    shrinkage prior) collapse edges, so a feature can end up with fewer bins; a constant feature has none."""
    v = _finite(values)
    if v.size < MIN_DRIFT_WALLETS:
        return None
    edges = np.unique(np.quantile(v, np.linspace(0.0, 1.0, nbins + 1)[1:-1]))
    while True:
        if edges.size == 0:
            return None
        counts = np.bincount(np.searchsorted(edges, v, side="right"), minlength=edges.size + 1)
        empty = np.nonzero(counts == 0)[0]
        if empty.size == 0:
            break
        # an edge at the minimum leaves the bin below it empty: merge that bin into its neighbour
        j = int(empty[0])
        edges = np.delete(edges, 0 if j == 0 else j - 1)
    return {"edges": [float(e) for e in edges], "p": [float(c) / v.size for c in counts]}


def psi(ref: dict, values: np.ndarray) -> float | None:
    """Population stability index of `values` against reference bins: sum (q - p) * ln(q / p)."""
    v = _finite(values)
    if v.size < MIN_DRIFT_WALLETS:
        return None
    edges = np.asarray(ref["edges"], dtype=np.float64)
    p = np.maximum(np.asarray(ref["p"], dtype=np.float64), PSI_FLOOR)
    q = np.bincount(np.searchsorted(edges, v, side="right"), minlength=edges.size + 1) / v.size
    q = np.maximum(q, PSI_FLOOR)
    return float(np.sum((q - p) * np.log(q / p)))


def drift_reference(feature_tables: Iterable, model_version: str, as_of: float) -> dict:
    """Reference distribution from the active wallets of the given feature tables (the held out test snapshots)."""
    pooled: dict[str, list[np.ndarray]] = {k: [] for k in DRIFT_FEATURES}
    n = 0
    for ft in feature_tables:
        act = ft.active
        n += int(act.sum())
        for k in DRIFT_FEATURES:
            pooled[k].append(np.asarray(getattr(ft, k))[act])
    feats = {}
    for k in DRIFT_FEATURES:
        b = reference_bins(np.concatenate(pooled[k]) if pooled[k] else np.zeros(0))
        if b is not None:
            feats[k] = b
    return {"model_version": model_version, "as_of": as_of, "n": n, "features": feats}


def measure_drift(ref: dict | None, ft, as_of: float) -> dict:
    """PSI of every reference feature on the current snapshot. psi_max is None when nothing could be measured."""
    act = ft.active
    out: dict = {"as_of": as_of, "n": int(act.sum()), "model_version": (ref or {}).get("model_version"), "psi": {}, "psi_max": None}
    if not ref:
        return out
    for k, b in ref.get("features", {}).items():
        v = psi(b, np.asarray(getattr(ft, k))[act])
        if v is not None:
            out["psi"][k] = round(v, 6)
    if out["psi"]:
        out["psi_max"] = max(out["psi"].values())
    return out


def drift_level(psi_max: float | None) -> str:
    if psi_max is None:
        return "unknown"
    return "major" if psi_max > PSI_MAJOR else "moderate" if psi_max > PSI_MODERATE else "stable"


# --------------------------------------------------------------------------- live calibration
@dataclass(frozen=True)
class SettledRadar:
    """One settled market: the radar and the pool price 24 hours before settlement, and the outcome (1 = ABOVE)."""

    market_id: str
    settle_ts: float
    outcome: int
    radar_p: float | None  # p_above of the radar row at T-24h, None when there was no row
    radar_state: str | None  # 'ready' | 'building' | None
    market_p: float | None  # pool ABOVE price at T-24h, None before the first tick


def _r(x: float | None, nd: int = 6) -> float | None:
    return None if x is None or not math.isfinite(x) else round(float(x), nd)


def live_calibration(rows: Sequence[SettledRadar], now: float, window_days: int, seed: int) -> dict:
    """Calibration of the radar on markets settled in (now - window, now]. Metrics use the markets where the radar was
    ready at T-24h and a pool price existed; both Brier scores are on that same set."""
    lo = now - window_days * 86400.0
    inw = [r for r in rows if lo < r.settle_ts <= now]
    ready = [r for r in inw if r.radar_state == "ready" and r.radar_p is not None and r.market_p is not None]
    out = {"window_days": window_days, "n_settled": len(inw), "n_ready": len(ready), "brier_radar": None,
           "brier_market": None, "ece_radar": None, "ece_market": None, "brier_diff_ci": None, "calibration": []}
    if not ready:
        return out
    p = np.array([r.radar_p for r in ready])
    m = np.array([r.market_p for r in ready])
    y = np.array([float(r.outcome) for r in ready])
    ci = paired_bootstrap_diff(p, m, y, seed)  # None below 20 markets
    out.update(
        brier_radar=_r(np.mean((p - y) ** 2)), brier_market=_r(np.mean((m - y) ** 2)),
        ece_radar=_r(expected_calibration_error(p, y)), ece_market=_r(expected_calibration_error(m, y)),
        brier_diff_ci=None if ci is None else [_r(ci[0]), _r(ci[1])],
        calibration=[{k: (_r(v) if isinstance(v, float) else v) for k, v in b.items()} for b in calibration_bins(p, y)],
    )
    return out


@dataclass(frozen=True)
class Publication:
    """The first radar row of a market with |edge| >= CLOSURE_MIN_EDGE_CENTS, and the pool ABOVE price at that time and
    `hours` later (None when there is no tick yet)."""

    market_id: str
    ts: float
    p_radar: float
    trading_end_ts: float
    p_market: float | None
    later: dict  # hours -> pool price or None


def edge_closure(pubs: Sequence[Publication], now: float, window_days: int) -> list[dict]:
    """Median and mean share of the radar-pool gap closed after each horizon, over publications in the window whose
    horizon had passed while the market still traded. 1 means the price moved all the way to the radar, 0 not at all,
    negative away from it."""
    lo = now - window_days * 86400.0
    out = []
    for h in CLOSURE_HOURS:
        vals = []
        for p in pubs:
            end = p.ts + h * 3600.0
            if not (lo < p.ts <= now) or end > now or end > p.trading_end_ts or p.p_market is None:
                continue
            later = p.later.get(h)
            gap = p.p_radar - p.p_market
            if later is None or abs(gap) < 1e-9:
                continue
            vals.append((later - p.p_market) / gap)
        arr = np.array(vals, dtype=np.float64)
        out.append({"hours": h, "n": int(arr.size), "median": _r(float(np.median(arr))) if arr.size else None,
                    "mean": _r(float(np.mean(arr))) if arr.size else None})
    return out


def monitor_rows(rows: Sequence[SettledRadar], drift: dict | None, now: float, seed: int,
                 windows: Sequence[int] = WINDOWS_DAYS, publications: Sequence[Publication] = ()) -> list[dict]:
    """One model_monitor record per window, each carrying the latest drift measurement."""
    d = drift or {}
    return [{**live_calibration(rows, now, w, seed), "drift_as_of": d.get("as_of"), "psi": d.get("psi") or {},
             "psi_max": d.get("psi_max"), "drift_n": d.get("n"), "edge_closure": edge_closure(publications, now, w)} for w in windows]
