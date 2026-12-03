"""Deterministic minute-by-minute charging candidates."""
from datetime import datetime, timedelta

POLICY = "Maximize on-time departures, then minimize unmet kWh at deadlines, then candidate ID."
PLAYBACK_SPEED = 30


def project_playback(vehicles, event_time, schedule, elapsed_seconds):
    """Project the approved schedule without changing the planning snapshot."""
    status = "paused" if schedule is None else "running"
    schedule = schedule or []
    horizon = len(schedule) * 60
    elapsed = min(horizon, max(0, elapsed_seconds))
    if status == "running" and elapsed == horizon:
        status = "completed"
    active_minute = int(elapsed // 60)
    allocations = schedule[active_minute]["allocations_kw"] if status == "running" else {}
    rows = []
    for vehicle in vehicles:
        key = vehicle["vehicle_id"]
        need = vehicle["remaining_kwh"]
        deadline = (datetime.fromisoformat(vehicle["departure_at"]) - event_time).total_seconds()
        charge_until = min(elapsed, deadline)
        delivered = min(need, sum(
            step["allocations_kw"].get(key, 0) * min(60, max(0, charge_until - step["minute"] * 60)) / 3600
            for step in schedule[:active_minute + 1]
        ))
        departed = elapsed >= deadline
        rows.append({"vehicle_id": key, "delivered_kwh": delivered, "remaining_kwh": need - delivered,
                     "charging_kw": 0 if departed or delivered >= need else allocations.get(key, 0),
                     "departed": departed})
    return {"status": status, "elapsed_minutes": elapsed / 60,
            "clock_at": (event_time + timedelta(seconds=elapsed)).isoformat(), "vehicles": rows}


def fixture(now: datetime):
    if now.tzinfo is None or now.utcoffset() != timedelta(0):
        raise ValueError("Clock must be UTC")
    return [{"vehicle_id": name, "remaining_kwh": 10.0, "max_charge_kw": 60.0,
             "departure_at": (now + timedelta(minutes=minutes)).isoformat()}
            for name, minutes in zip("ABC", (10, 30, 40))]


def calculate(vehicles, capacity_kw, now, candidate_id):
    if capacity_kw < 0 or candidate_id not in ("equal-share", "earliest-departure"):
        raise ValueError("Invalid capacity or candidate")
    if now.tzinfo is None or now.utcoffset() != timedelta(0):
        raise ValueError("Clock must be UTC")
    items = sorted(vehicles, key=lambda v: (v["departure_at"], v["vehicle_id"]))
    needs = {v["vehicle_id"]: float(v["remaining_kwh"]) for v in items}
    if any(needs[v["vehicle_id"]] < 0 or v["max_charge_kw"] <= 0 for v in items):
        raise ValueError("Invalid vehicle")
    deadlines = {v["vehicle_id"]: datetime.fromisoformat(v["departure_at"]) for v in items}
    if any(d.tzinfo is None or d.utcoffset() != timedelta(0) for d in deadlines.values()):
        raise ValueError("Deadlines must be UTC")
    schedule = []
    horizon = max((max(0, int((d - now).total_seconds() // 60)) for d in deadlines.values()), default=0)
    for minute in range(horizon):
        time = now + timedelta(minutes=minute)
        active = [v for v in items if deadlines[v["vehicle_id"]] > time and needs[v["vehicle_id"]] > 1e-9]
        rates = {v["vehicle_id"]: 0.0 for v in active}
        remaining = float(capacity_kw)
        if candidate_id == "earliest-departure":
            for v in active:
                key = v["vehicle_id"]
                rate = min(remaining, float(v["max_charge_kw"]), needs[key] * 60)
                rates[key] = rate
                remaining -= rate
        else:
            eligible = active[:]
            while eligible and remaining > 1e-9:
                share = remaining / len(eligible)
                used = 0.0
                next_eligible = []
                for v in eligible:
                    key = v["vehicle_id"]
                    room = min(float(v["max_charge_kw"]), needs[key] * 60) - rates[key]
                    amount = min(share, room)
                    rates[key] += amount
                    used += amount
                    if room - amount > 1e-9:
                        next_eligible.append(v)
                remaining -= used
                eligible = next_eligible
                if used < 1e-9:
                    break
        for key, rate in rates.items():
            needs[key] = max(0.0, needs[key] - rate / 60)
        schedule.append({"minute": minute, "allocations_kw": rates})
    unmet = {key: round(value, 8) for key, value in needs.items()}
    return {"candidate_id": candidate_id, "feasible": True, "schedule": schedule,
            "on_time_count": sum(value <= 1e-6 for value in unmet.values()),
            "unmet_kwh_at_deadlines": unmet,
            "impacted_vehicle_ids": [key for key, value in unmet.items() if value > 1e-6]}
