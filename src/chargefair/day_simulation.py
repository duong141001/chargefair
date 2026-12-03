"""Deterministic day model; times are simulated seconds from the service day start."""
from copy import deepcopy
from datetime import datetime, timedelta, timezone

DAY = 86400
SLOT = 300
EPS = 1e-7
BASE = "equal-share"
RULES = (BASE, "earliest-departure")
EPOCH = datetime(2026, 1, 1, tzinfo=timezone.utc)


def timestamp(seconds):
    return (EPOCH + timedelta(seconds=seconds)).isoformat()


def fixture():
    stations, vehicles = [], []
    for index, name in enumerate(("north", "central", "south")):
        profile = [180] * (DAY // SLOT)
        profile[1:14] = [60 if index != 2 else 90] * 13
        profile[72:74] = [0 if index == 1 else 60] * 2
        profile[156:162] = [60] * 6
        stations.append({"station_id": name, "location_name": ("North Depot", "Central Yard", "South Hub")[index],
                         "rated_kw": 180, "profile": profile})
        for slot, (arrival, departure, need) in enumerate((
            (7, 3307, 30), (17, 5407, 30), (27, 6007, 30), (21911, 24217, 24),
            (21113, 26021, 26), (46423, 48611, 30), (46011, 50617, 30), (66617, 73823, 20),
        ), 1):
            vehicles.append({"vehicle_id": f"{name}-{slot}", "station_id": name,
                             "arrival": arrival, "departure": departure, "required_kwh": need,
                             "max_charge_kw": 60, "delivered_kwh": 0.0})
    return {"cursor": 0.0, "stations": stations, "vehicles": vehicles, "active_rule_id": BASE}


def caps(state):
    slot = min(int(state["cursor"] // SLOT), DAY // SLOT - 1)
    return {s["station_id"]: s["profile"][slot] for s in state["stations"]}


def present(vehicle, seconds):
    return vehicle["arrival"] <= seconds < vehicle["departure"]


def remaining(vehicle):
    return max(0.0, vehicle["required_kwh"] - vehicle["delivered_kwh"])


def rates(state, capacity, rule):
    result = {}
    for station, budget in capacity.items():
        active = sorted((v for v in state["vehicles"] if v["station_id"] == station
                         and present(v, state["cursor"]) and remaining(v) > EPS),
                        key=lambda v: (v["departure"], v["vehicle_id"]))
        if rule == BASE:
            active.sort(key=lambda v: v["max_charge_kw"])
        for index, v in enumerate(active):
            share = budget / (len(active) - index) if rule == BASE else budget
            allocation = min(v["max_charge_kw"], share)
            result[v["vehicle_id"]] = allocation
            budget -= allocation
    return result


def next_boundary(state):
    now = state["cursor"]
    return min((int(now // SLOT) + 1) * SLOT, DAY, *(t for v in state["vehicles"]
               for t in (v["arrival"], v["departure"]) if t > now))


def advance(state, target, fixed_caps=None):
    """Integrate on a private copy; fixed_caps is only for the forecast."""
    state = deepcopy(state)
    target = min(DAY, target)
    while state["cursor"] < target:
        now = state["cursor"]
        allocation = rates(state, caps(state) if fixed_caps is None else fixed_caps, state["active_rule_id"])
        end = min(target, next_boundary(state))
        for v in state["vehicles"]:
            kw = allocation.get(v["vehicle_id"], 0)
            if kw:
                end = min(end, now + remaining(v) * 3600 / kw)
        for v in state["vehicles"]:
            v["delivered_kwh"] = min(v["required_kwh"], v["delivered_kwh"] +
                                     allocation.get(v["vehicle_id"], 0) * (end - now) / 3600)
        state["cursor"] = end
    return state


def forecast(state, rule, capacity=None):
    end = advance({**state, "active_rule_id": rule}, DAY, caps(state) if capacity is None else capacity)
    unmet = {v["vehicle_id"]: round(remaining(v), 6) for v in end["vehicles"] if v["departure"] > state["cursor"]}
    return {"candidate_id": rule, "feasible": True,
            "on_time_count": sum(value <= EPS for value in unmet.values()), "unmet_kwh_at_deadlines": unmet}


def metrics(candidate):
    return -candidate["on_time_count"], round(sum(candidate["unmet_kwh_at_deadlines"].values()), 6)


def winner(candidates):
    return min((c for c in candidates if c["feasible"]), key=lambda c: (*metrics(c), c["candidate_id"]))


def summary(vehicles):
    def totals(rows):
        on_time = sum(remaining(v) <= EPS for v in rows)
        return {"on_time_count": on_time, "missed_count": len(rows) - on_time,
                "delivered_kwh": sum(v["delivered_kwh"] for v in rows),
                "unmet_kwh_at_departure": sum(remaining(v) for v in rows)}
    return {**totals(vehicles), "by_station": {station: totals([v for v in vehicles if v["station_id"] == station])
            for station in sorted({v["station_id"] for v in vehicles})}}
