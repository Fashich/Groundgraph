"""Price history from public exchange candles: free, no API key.

Replaces the Pyth Benchmarks TradingView shim, which Pyth retired on 26 August 2026 (its successor, the Pyth Pro
History API, needs a paid key). The series only value swaps in USD and build the virtual markets the model trains
on, so a large spot venue's 5 minute closes are as good as an oracle here. USDT pairs are treated as USD.

Each asset has an ordered list of providers; the first one that returns bars for a day serves that day. Binance comes
first because it lists all six assets; Coinbase's JUP-USD is a different, long dead token, so JUP never asks Coinbase.
Exchanges are blocked or unreachable from some networks (from one owner's ISP Coinbase and OKX time out), so a
provider that fails at the network level, or refuses the region, is tried once and then skipped for the rest of the
run instead of costing a timeout per day of history.
"""

from __future__ import annotations

import logging
from datetime import UTC, datetime

import numpy as np

from .http import HttpError, JsonClient
from .pyth import PythBenchmarks

log = logging.getLogger("scorer.candles")

STEP = 300  # 5 minute bars

PROVIDERS: dict[str, tuple[str, ...]] = {
    "SOL": ("binance", "coinbase", "okx"),
    "BTC": ("binance", "coinbase", "okx"),
    "ETH": ("binance", "coinbase", "okx"),
    "WIF": ("binance", "coinbase", "okx"),
    "BONK": ("binance", "coinbase", "okx"),
    "JUP": ("binance", "okx"),
}
# HTTP statuses that mean "not from here" rather than "try again later"
BLOCKED_STATUS = {401, 403, 451}

COINBASE = "https://api.exchange.coinbase.com"
BINANCE = "https://data-api.binance.vision"
OKX = "https://www.okx.com"


def _iso(t: float) -> str:
    return datetime.fromtimestamp(t, tz=UTC).strftime("%Y-%m-%dT%H:%M:%SZ")


def _clean(ts: list[float], px: list[float], t_from: float, t_to: float) -> tuple[np.ndarray, np.ndarray]:
    t = np.asarray(ts, dtype=np.float64)
    p = np.asarray(px, dtype=np.float64)
    ok = np.isfinite(t) & np.isfinite(p) & (p > 0) & (t >= t_from) & (t < t_to)
    t, p = t[ok], p[ok]
    order = np.argsort(t, kind="stable")
    t, p = t[order], p[order]
    keep = np.concatenate([[True], np.diff(t) > 0]) if t.size else np.zeros(0, dtype=bool)
    return t[keep], p[keep]


class PublicCandles:
    """Same interface as PythBenchmarks (fetch + load_series), backed by Coinbase, Binance and OKX public candles."""

    load_series = PythBenchmarks.load_series  # per-day fetching, closed-day caching and resampling are shared

    def __init__(self, client: JsonClient | None = None, providers: dict[str, tuple[str, ...]] | None = None):
        # one retry and a short timeout: a provider that does not answer is skipped, not waited for
        self.client = client or JsonClient(max_retries=1, timeout=10.0)
        self.providers = providers or PROVIDERS
        self.served_by: dict[str, set[str]] = {}
        self.down: dict[str, str] = {}  # provider -> why it is skipped for the rest of this run

    # ---- providers: (bar start times in seconds, close prices) for [t_from, t_to)
    def coinbase(self, asset: str, t_from: float, t_to: float) -> tuple[np.ndarray, np.ndarray]:
        ts: list[float] = []
        px: list[float] = []
        t = t_from
        while t < t_to:  # at most 300 bars per request
            hi = min(t + 300 * STEP, t_to)
            rows = self.client.get_json(
                f"{COINBASE}/products/{asset}-USD/candles", params={"granularity": STEP, "start": _iso(t), "end": _iso(hi)},
                headers={"User-Agent": "groundgraph-scorer"},
            )
            if not isinstance(rows, list):
                raise HttpError("unexpected coinbase candles response")
            for r in rows:  # [time, low, high, open, close, volume], newest first
                ts.append(float(r[0]))
                px.append(float(r[4]))
            t = hi
        return _clean(ts, px, t_from, t_to)

    def binance(self, asset: str, t_from: float, t_to: float) -> tuple[np.ndarray, np.ndarray]:
        ts: list[float] = []
        px: list[float] = []
        t = t_from
        while t < t_to:  # at most 1000 bars per request
            rows = self.client.get_json(
                f"{BINANCE}/api/v3/klines",
                params={"symbol": f"{asset}USDT", "interval": "5m", "startTime": int(t * 1000), "endTime": int(t_to * 1000) - 1, "limit": 1000},
            )
            if not isinstance(rows, list):
                raise HttpError("unexpected binance klines response")
            if not rows:
                break
            for r in rows:  # [open time ms, open, high, low, close, ...], oldest first
                ts.append(float(r[0]) / 1000)
                px.append(float(r[4]))
            t = float(rows[-1][0]) / 1000 + STEP
        return _clean(ts, px, t_from, t_to)

    def okx(self, asset: str, t_from: float, t_to: float) -> tuple[np.ndarray, np.ndarray]:
        ts: list[float] = []
        px: list[float] = []
        cursor = int(t_to * 1000)  # `after` pages backwards: records older than the cursor
        while cursor > t_from * 1000:
            doc = self.client.get_json(f"{OKX}/api/v5/market/history-candles", params={"instId": f"{asset}-USDT", "bar": "5m", "after": cursor, "limit": 100})
            if not isinstance(doc, dict) or str(doc.get("code")) != "0":
                raise HttpError(f"okx candles error: {str(doc)[:120]}")
            rows = doc.get("data") or []
            if not rows:
                break
            for r in rows:  # [ts ms, open, high, low, close, ...], newest first
                ts.append(float(r[0]) / 1000)
                px.append(float(r[4]))
            oldest = min(int(r[0]) for r in rows)
            if oldest >= cursor:
                break
            cursor = oldest
        return _clean(ts, px, t_from, t_to)

    # ---- the PythBenchmarks interface
    def fetch(self, asset: str, t_from: float, t_to: float) -> tuple[np.ndarray, np.ndarray]:
        errors = []
        for name in self.providers.get(asset, ()):
            if name in self.down:
                continue
            try:
                ts, px = getattr(self, name)(asset, t_from, t_to)
            except HttpError as e:
                errors.append(f"{name}: {e}")
                if e.status is None or e.status in BLOCKED_STATUS:
                    self.down[name] = str(e)[:120]
                    log.warning("price provider %s is unreachable from here, skipping it for this run: %s", name, e)
                continue
            if ts.size:
                self.served_by.setdefault(asset, set()).add(name)
                return ts, px
            errors.append(f"{name}: no bars")
        log.warning("no candles for %s on [%s, %s): %s", asset, _iso(t_from), _iso(t_to), "; ".join(errors) or "no provider")
        return np.zeros(0), np.zeros(0)
