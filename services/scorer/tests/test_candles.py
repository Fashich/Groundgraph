"""Public candle price source with MOCKED HTTP, in each exchange's documented response format.

Coinbase was also checked live while writing this (SOL, BTC, ETH, WIF, BONK answered; JUP-USD is a dead token).
Binance and OKX could not be reached from the build environment; their first live use is `helius-probe`.
"""

from __future__ import annotations

import json
import re
from datetime import datetime
from urllib.parse import parse_qs, urlparse

import pytest
import responses

from scorer.config import DAY
from scorer.sources.candles import PROVIDERS, PublicCandles
from scorer.sources.http import JsonClient
from scorer.sources.pyth import PythError

T0 = int(1_795_000_000 - (1_795_000_000 % DAY))  # a UTC midnight
STEP = 300


def client():
    return PublicCandles(JsonClient(sleep=lambda s: None))


def price(t):
    return 100.0 + (t - T0) / 3600.0  # +1 per hour, easy to check


def coinbase_cb(request):
    q = parse_qs(urlparse(request.url).query)
    lo = datetime.fromisoformat(q["start"][0]).timestamp()
    hi = datetime.fromisoformat(q["end"][0]).timestamp()
    assert (hi - lo) / STEP <= 300 and q["granularity"] == ["300"]
    rows = [[t, price(t) - 1, price(t) + 1, price(t), price(t), 5.0] for t in range(int(lo), int(hi) + 1, STEP)]
    return 200, {}, json.dumps(rows[::-1])  # newest first


def binance_cb(request):
    q = parse_qs(urlparse(request.url).query)
    lo, hi, lim = int(q["startTime"][0]) // 1000, int(q["endTime"][0]) // 1000, int(q["limit"][0])
    rows = [[t * 1000, str(price(t)), "0", "0", str(price(t)), "1", t * 1000 + 299_999] for t in range(lo, hi + 1, STEP)][:lim]
    return 200, {}, json.dumps(rows)


def okx_cb(request):
    q = parse_qs(urlparse(request.url).query)
    after, lim = int(q["after"][0]) // 1000, int(q["limit"][0])
    ts = [t for t in range(after - STEP, int(T0 - 10 * DAY), -STEP)][:lim]  # strictly older than the cursor, newest first
    return 200, {}, json.dumps({"code": "0", "msg": "", "data": [[str(t * 1000), "1", "1", "1", str(price(t)), "1"] for t in ts]})


def mock(coinbase=True, binance=True, okx=True):
    for on, pat, cb in (
        (coinbase, r"https://api\.exchange\.coinbase\.com/products/.*", coinbase_cb),
        (binance, r"https://data-api\.binance\.vision/api/v3/klines.*", binance_cb),
        (okx, r"https://www\.okx\.com/api/v5/market/history-candles.*", okx_cb),
    ):
        if on:
            responses.add_callback(responses.GET, re.compile(pat), callback=cb)
        else:
            responses.add(responses.GET, re.compile(pat), status=451, json={"msg": "unavailable in your region"})


@responses.activate
@pytest.mark.parametrize("provider", ["coinbase", "binance", "okx"])
def test_each_provider_returns_one_day_of_ordered_5_minute_closes(provider):
    mock()
    ts, px = getattr(client(), provider)("SOL", T0, T0 + DAY)
    assert ts.size == 288 and ts[0] == T0 and ts[-1] == T0 + DAY - STEP
    assert (px == [price(t) for t in ts]).all()


@responses.activate
def test_fallback_order_and_jup_never_asks_coinbase():
    mock(coinbase=True, binance=False, okx=True)
    c = client()
    c.fetch("SOL", T0, T0 + DAY)
    c.fetch("JUP", T0, T0 + DAY)
    assert c.served_by == {"SOL": {"coinbase"}, "JUP": {"okx"}}  # Binance refuses the region: next provider
    assert not any("/products/JUP-USD/" in call.request.url for call in responses.calls)
    assert PROVIDERS["JUP"] == ("binance", "okx") and all(p[0] == "binance" for p in PROVIDERS.values())
    assert c.down.keys() == {"binance"}


@responses.activate
def test_load_series_spans_several_days_on_the_shared_5_minute_grid():
    mock()
    c = client()
    series = c.load_series(["SOL", "JUP"], T0, T0 + 3 * DAY)
    sol = series["SOL"]
    assert sol.t0 == T0 and sol.step == STEP and abs(float(sol.at(T0 + 2 * DAY)) - price(T0 + 2 * DAY)) < 1e-9
    assert c.served_by == {"SOL": {"binance"}, "JUP": {"binance"}}  # Binance first: it lists all six assets


@responses.activate
def test_no_provider_answering_is_a_clear_error():
    mock(coinbase=False, binance=False, okx=False)
    with pytest.raises(PythError, match="not enough price history for SOL"):
        client().load_series(["SOL"], T0, T0 + DAY)


@responses.activate
def test_an_unreachable_provider_is_tried_once_then_skipped_for_the_rest_of_the_run():
    """The owner's ISP: Binance answers, Coinbase and OKX time out. Here Binance is the one that times out."""
    import requests

    responses.add(responses.GET, re.compile(r"https://data-api\.binance\.vision/.*"), body=requests.ConnectionError("timed out"))
    responses.add_callback(responses.GET, re.compile(r"https://api\.exchange\.coinbase\.com/products/.*"), callback=coinbase_cb)
    c = PublicCandles(JsonClient(sleep=lambda s: None, max_retries=1))
    series = c.load_series(["SOL"], T0, T0 + 5 * DAY)
    assert series["SOL"].px.size > 1000 and c.served_by == {"SOL": {"coinbase"}}
    binance_calls = [x for x in responses.calls if "binance" in x.request.url]
    assert len(binance_calls) == 2  # one request plus one retry on the first day, then never again for days 2..5
    assert "binance" in c.down
