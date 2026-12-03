import sqlite3
from datetime import datetime, timedelta, timezone

import pytest
from fastapi.testclient import TestClient

from chargefair.app import create_app
from chargefair.planner import calculate, fixture, project_playback

NOW = datetime(2026, 1, 1, tzinfo=timezone.utc)
RAW = '{"selected_candidate_id":"earliest-departure","explanation":"Three on time."}'


def test_projection_conserves_energy_and_honors_rates_and_departures():
    vehicles = fixture(NOW)
    plan = calculate(vehicles, 60, NOW, "equal-share")
    for elapsed in (0, 30, 599, 600, 600.5, 1799, 1800, 2400, 3000):
        result = project_playback(vehicles, NOW, plan["schedule"], elapsed)
        assert sum(row["charging_kw"] for row in result["vehicles"]) <= 60 + 1e-9
        for vehicle, row in zip(vehicles, result["vehicles"]):
            assert 0 <= row["charging_kw"] <= vehicle["max_charge_kw"]
            assert 0 <= row["delivered_kwh"] <= vehicle["remaining_kwh"]
            assert row["remaining_kwh"] >= 0
            assert row["delivered_kwh"] + row["remaining_kwh"] == pytest.approx(vehicle["remaining_kwh"])
            if row["departed"]:
                assert row["charging_kw"] == 0
    half = project_playback(vehicles, NOW, plan["schedule"], 30)
    assert half["elapsed_minutes"] == 0.5
    assert half["vehicles"][0]["delivered_kwh"] == pytest.approx(1 / 6)
    deadline = project_playback(vehicles, NOW, plan["schedule"], 600)["vehicles"][0]
    assert deadline["departed"]
    assert deadline["remaining_kwh"] == pytest.approx(plan["unmet_kwh_at_deadlines"]["A"])
    assert result["vehicles"][0] == deadline
    assert result["status"] == "completed"
    assert result["elapsed_minutes"] == 40
    assert all(row["departed"] for row in result["vehicles"])


def test_first_approval_starts_playback_without_changing_plan_or_receipt(tmp_path):
    db_path = tmp_path / "playback.db"
    tick = NOW

    def clock():
        return tick

    app = create_app(db_path, clock=clock)
    client = TestClient(app)
    assert "simulation" not in client.get("/api/state").json()
    sid = client.post("/api/scenario/start", json={"request_id": "start"}).json()["scenario_id"]
    client.post("/api/scenario/power-drop", json={"request_id": "drop", "scenario_id": sid})
    assert app.state.accept_agent_output(sid, 2, RAW)
    url = f"/api/state?scenario_id={sid}"
    tick += timedelta(minutes=5)
    before = client.get(url).json()
    assert before["simulation"]["status"] == "paused"
    assert before["simulation"]["clock_at"] == NOW.isoformat()
    assert all(row["delivered_kwh"] == row["charging_kw"] == 0 for row in before["simulation"]["vehicles"])
    body = {"request_id": "approval", "scenario_id": sid, "input_version": 2,
            "selected_candidate_id": "earliest-departure"}
    assert client.post("/api/approvals", json={**body, "input_version": 1}).status_code == 409
    assert client.get(url).json()["simulation"] == before["simulation"]
    response = client.post("/api/approvals", json=body)
    assert response.status_code == 200
    receipt = response.json()
    assert client.get(url).json()["simulation"]["elapsed_minutes"] == 0
    tick += timedelta(seconds=1)
    assert client.post("/api/approvals", json=body).json() == receipt
    body["request_id"] = "new-approval-id"
    assert client.post("/api/approvals", json=body).json() == receipt
    # Reloading the application must preserve the first approval anchor.
    client = TestClient(create_app(db_path, clock=clock))
    after = client.get(url).json()
    sim = after["simulation"]
    assert sim["status"] == "running"
    assert sim["elapsed_minutes"] == 0.5
    assert sim["clock_at"] == (NOW + timedelta(seconds=30)).isoformat()
    assert sim["vehicles"][0] == {"vehicle_id": "A", "delivered_kwh": 0.5, "remaining_kwh": 9.5,
                                  "charging_kw": 60.0, "departed": False}
    for key in ("context", "input_version", "source_version", "plan_version", "vehicles", "agent", "updated_at"):
        assert after[key] == before[key]
    assert after["approval"] == receipt
    assert client.get("/api/state").json() == after
    # Simulate upgrading a pre-playback database: its receipt exists but the table does not.
    with sqlite3.connect(db_path) as db:
        db.execute("DROP TABLE playback")
    client = TestClient(create_app(db_path, clock=clock))
    body["request_id"] = "legacy-approval-retry"
    assert client.post("/api/approvals", json=body).json() == receipt
    legacy = client.get(url).json()
    assert legacy["approval"] == receipt
    assert legacy["simulation"] == before["simulation"]
