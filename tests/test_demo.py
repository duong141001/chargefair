import json
from datetime import datetime, timedelta, timezone

import pytest
from fastapi.testclient import TestClient

from chargefair.app import create_app
from chargefair.planner import calculate, fixture


NOW = datetime(2026, 1, 1, tzinfo=timezone.utc)


def test_candidates_and_conservation():
    vehicles = fixture(NOW)
    equal = calculate(vehicles, 60, NOW, "equal-share")
    earliest = calculate(vehicles, 60, NOW, "earliest-departure")
    assert equal["on_time_count"] == 2
    assert equal["unmet_kwh_at_deadlines"]["A"] == pytest.approx(20 / 3)
    assert earliest["on_time_count"] == 3
    assert calculate(vehicles, 180, NOW, "equal-share")["on_time_count"] == 3
    for candidate in (equal, earliest):
        assert all(sum(step["allocations_kw"].values()) <= 60 + 1e-8 for step in candidate["schedule"])
        assert all(0 <= rate <= 60 for step in candidate["schedule"] for rate in step["allocations_kw"].values())
        for vehicle in vehicles:
            key = vehicle["vehicle_id"]
            delivered = sum(step["allocations_kw"].get(key, 0) / 60 for step in candidate["schedule"])
            assert delivered + candidate["unmet_kwh_at_deadlines"][key] == pytest.approx(10)


def test_zero_capacity_empty_needs_and_ties():
    vehicles = fixture(NOW)
    assert calculate(vehicles, 0, NOW, "equal-share")["on_time_count"] == 0
    vehicles[0]["remaining_kwh"] = 0
    assert calculate(vehicles, 0, NOW, "equal-share")["on_time_count"] == 1
    vehicles[0]["remaining_kwh"] = 10
    vehicles[1]["departure_at"] = vehicles[0]["departure_at"]
    candidate = calculate(list(reversed(vehicles)), 60, NOW, "earliest-departure")
    assert candidate["schedule"][0]["allocations_kw"]["A"] == 60
    with pytest.raises(ValueError):
        calculate(vehicles, -1, NOW, "equal-share")


def test_api_versions_idempotency_and_adapter(tmp_path):
    app = create_app(tmp_path / "test.db")
    client = TestClient(app)
    start = client.post("/api/scenario/start", json={"request_id": "s"}).json()
    assert client.post("/api/scenario/start", json={"request_id": "s"}).json() == start
    sid = start["scenario_id"]
    assert client.post("/api/scenario/power-drop", json={"scenario_id": sid, "request_id": "d"}).json()["input_version"] == 2
    assert client.post("/api/scenario/power-drop", json={"scenario_id": sid, "request_id": "d"}).json()["input_version"] == 2
    body = {"scenario_id": sid, "input_version": 2, "selected_candidate_id": "earliest-departure", "request_id": "a"}
    assert client.post("/api/approvals", json=body).status_code == 409
    output = json.dumps({"selected_candidate_id": "earliest-departure", "explanation": "Three departures meet their energy needs."})
    assert not app.state.accept_agent_output(sid, 1, output)
    assert not app.state.accept_agent_output(sid, 2, '{"selected_candidate_id":"unknown","explanation":"x"}')
    assert not app.state.accept_agent_output(sid, 2, "not json")
    assert app.state.accept_agent_output(sid, 2, output)
    first = client.post("/api/approvals", json=body)
    assert first.status_code == 200 and first.json()["simulated"]
    assert client.post("/api/approvals", json=body).json() == first.json()
    body["request_id"] = "another"
    assert client.post("/api/approvals", json=body).json() == first.json()
    body["input_version"] = 1
    body["request_id"] = "stale"
    assert client.post("/api/approvals", json=body).status_code == 409
    assert app.state.accept_agent_output(sid, 2, output)
    assert not app.state.accept_agent_output(sid, 2, "not json")
    state = client.get("/api/state", params={"scenario_id": sid}).json()
    assert state["agent"]["status"] == "ready"
    assert state["agent"]["raw_response"] == output
    assert state["approval"] == first.json()
    body.update(request_id="after-late-delivery", input_version=2)
    assert client.post("/api/approvals", json=body).json() == first.json()


def test_infer_requires_current_trusted_envelope_and_reuses_valid_result(tmp_path):
    calls = []

    class Transport:
        def exchange(self, context):
            calls.append(context)
            raw = json.dumps({"selected_candidate_id": "earliest-departure", "explanation": "All three meet deadlines."})
            if len(calls) == 1:
                return context["scenario_id"], 1, raw
            return context["scenario_id"], context["input_version"], raw

    client = TestClient(create_app(tmp_path / "test.db", Transport()))
    sid = client.post("/api/scenario/start", json={"request_id": "start"}).json()["scenario_id"]
    client.post("/api/scenario/power-drop", json={"request_id": "drop", "scenario_id": sid})
    body = {"request_id": "infer", "scenario_id": sid, "input_version": 1}
    assert client.post("/api/scenario/infer", json=body).status_code == 409
    assert not calls
    body["input_version"] = 2
    assert client.post("/api/scenario/infer", json=body).status_code == 502
    assert client.get("/api/state", params={"scenario_id": sid}).json()["agent"]["status"] == "pending"
    result = client.post("/api/scenario/infer", json=body).json()
    assert result["agent"]["validation_status"] == "valid"
    assert client.post("/api/scenario/infer", json=body).json() == result
    assert [ctx["input_version"] for ctx in calls] == [2, 2]
