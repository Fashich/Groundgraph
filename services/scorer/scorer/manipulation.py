"""What it costs to push the radar, and how quickly its edge fades (ADR-010 follow up).

attack_cost_usd answers: how many USD must ONE new flagged wallet put on one side of a market to move the radar shown
to users by `shift_cents`? The attacker's wallet must already be flagged as smart money, which takes a history of at
least min_flag_entries early entries and min_flag_resolved resolved positions with a score above the cut, so the
number is a lower bound on the total cost: it prices the position, not the reputation. A wallet the sybil detector
links to others counts at x0.5 weight (sybil=True), which multiplies the capital needed by four.

The radar weights a position by sqrt(usd), so moving it costs capital that grows roughly with the square of the honest
flagged volume already in the market: thin markets are cheap to push, which is why the radar stays 'building' until at
least radar_min_flagged independent wallets hold positions.
"""

from __future__ import annotations

import numpy as np

from .config import Params
from .radar import RadarPos, radar_raw

ATTACKER_HIT_RATE = 0.8  # a strong track record: the cheaper case for the attacker, so costs are lower bounds
MAX_USD = 1e9
GRID = 181


def shown_probability(p_market: float, positions: list[RadarPos], params: Params) -> float:
    """What the radar shows before calibration: its raw probability when ready, the market price while building."""
    r = radar_raw(p_market, positions, None, params)
    return float(r["p_raw"]) if r["state"] == "ready" else float(p_market)


def attack_cost_usd(p_market: float, positions: list[RadarPos], shift_cents: float, direction: int, params: Params | None = None,
                    attacker_hit: float = ATTACKER_HIT_RATE, sybil: bool = False, max_usd: float = MAX_USD) -> float | None:
    """Smallest position (USD) of one added flagged wallet on side `direction` (+1 ABOVE, -1 BELOW) that moves the shown
    radar probability by at least shift_cents in that direction. None when no position up to max_usd gets there (the
    radar's move is bounded: logit gain x n / (n + shrink) caps it)."""
    prm = params or Params()
    before = shown_probability(p_market, positions, prm)
    need = shift_cents / 100.0

    def moved(x: float) -> float:
        after = shown_probability(p_market, positions + [RadarPos(float(x), direction, attacker_hit, sybil)], prm)
        return direction * (after - before)

    grid = np.geomspace(1.0, max_usd, GRID)
    hit = next((i for i, x in enumerate(grid) if moved(x) >= need), None)
    if hit is None:
        return None
    lo, hi = (0.0 if hit == 0 else float(grid[hit - 1])), float(grid[hit])
    for _ in range(60):
        mid = 0.5 * (lo + hi)
        if moved(mid) >= need:
            hi = mid
        else:
            lo = mid
    return hi


def cheapest_attack(p_market: float, positions: list[RadarPos], shift_cents: float, params: Params | None = None) -> float | None:
    """The cheaper of pushing ABOVE or BELOW (None when neither is reachable)."""
    costs = [c for c in (attack_cost_usd(p_market, positions, shift_cents, d, params) for d in (1, -1)) if c is not None]
    return min(costs) if costs else None


def summarize_costs(costs: list[float | None]) -> dict:
    """Distribution of attack costs over markets; unreachable ones are counted, not averaged."""
    ok = np.array([c for c in costs if c is not None], dtype=np.float64)
    out = {"n": len(costs), "unreachable": int(sum(c is None for c in costs)), "median": None, "p10": None, "p90": None}
    if ok.size:
        out.update(median=float(np.median(ok)), p10=float(np.quantile(ok, 0.1)), p90=float(np.quantile(ok, 0.9)))
    return out
