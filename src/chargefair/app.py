"""Local simulated decision API. No physical charging commands are issued."""
import json
import os
import sqlite3
import uuid
from datetime import datetime, timezone
from pathlib import Path

from fastapi import FastAPI, HTTPException
from fastapi.responses import FileResponse
from pydantic import BaseModel, Field

from .cloud import CloudError, CloudTimeout, FlinkTransport, load_infrastructure
from .day_api import DayService
from .planner import PLAYBACK_SPEED, POLICY, calculate, fixture, project_playback


class Request(BaseModel):
    request_id: str = Field(min_length=1, max_length=128)


class Drop(Request):
    scenario_id: str = Field(min_length=1)


class VersionedScenario(Drop):
    input_version: int = Field(ge=1)


class Approval(VersionedScenario):
    selected_candidate_id: str = Field(min_length=1)


def create_app(db_path=None, cloud_transport=None, *, clock=None):
    now_utc = clock or (lambda: datetime.now(timezone.utc))
    path = str(db_path or os.environ.get("CHARGEFAIR_DB", "chargefair.sqlite3"))
    day = DayService(path)
    app = FastAPI(title="ChargeFair", lifespan=day.lifespan)
    app.include_router(day.router())
    static_dir = Path(__file__).with_name("static")

    @app.get("/day", include_in_schema=False)
    def day_page():
        return static_file("day.html")

    @app.get("/", include_in_schema=False)
    @app.get("/static/{asset}", include_in_schema=False)
    def static_file(asset: str = "index.html"):
        if asset not in {"index.html", "chargefair.css", "chargefair.js", "day.html", "day.css", "day.js"}:
            raise HTTPException(404)
        file = static_dir / asset
        if not file.is_file():
            raise HTTPException(404, "Demo interface is not available")
        return FileResponse(file)

    def connect():
        connection = sqlite3.connect(path, timeout=30)
        connection.row_factory = sqlite3.Row
        return connection

    with connect() as db:
        db.executescript("""
            CREATE TABLE IF NOT EXISTS scenarios (id TEXT PRIMARY KEY, state TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS requests (kind TEXT NOT NULL, request_id TEXT NOT NULL, payload TEXT NOT NULL, result TEXT NOT NULL, PRIMARY KEY(kind, request_id));
            CREATE TABLE IF NOT EXISTS approvals (id TEXT PRIMARY KEY, scenario_id TEXT NOT NULL, input_version INTEGER NOT NULL, candidate_id TEXT NOT NULL, UNIQUE(scenario_id, input_version));
            CREATE TABLE IF NOT EXISTS playback (approval_id TEXT PRIMARY KEY, started_at TEXT NOT NULL);
        """)

    def read_state(db, scenario_id):
        row = db.execute("SELECT state FROM scenarios WHERE id=?", (scenario_id,)).fetchone()
        if not row:
            raise HTTPException(404, "Scenario not found")
        return json.loads(row[0])

    def save(db, state):
        db.execute("UPDATE scenarios SET state=? WHERE id=?", (json.dumps(state), state["scenario_id"]))

    def replay(db, kind, request_id, payload):
        row = db.execute("SELECT payload,result FROM requests WHERE kind=? AND request_id=?", (kind, request_id)).fetchone()
        if row:
            if json.loads(row[0]) != payload:
                raise HTTPException(409, "Request ID already used with different input")
            return json.loads(row[1])
        return None

    def remember(db, kind, request_id, payload, result):
        db.execute("INSERT INTO requests VALUES (?,?,?,?)", (kind, request_id, json.dumps(payload, sort_keys=True), json.dumps(result)))

    def context(state):
        now = datetime.fromisoformat(state["updated_at"])
        candidates = [calculate(state["vehicles"], state["station"]["available_kw"], now, name)
                      for name in ("equal-share", "earliest-departure")]
        return {"scenario_id": state["scenario_id"], "input_version": state["input_version"],
                "plan_version": state["plan_version"], "event_time": state["updated_at"],
                "candidates": candidates, "policy_text": POLICY}

    @app.get("/api/state")
    def state(scenario_id: str | None = None):
        with connect() as db:
            if scenario_id is None:
                row = db.execute("SELECT state FROM scenarios ORDER BY rowid DESC LIMIT 1").fetchone()
                if not row:
                    return {"scenario_id": None, "agent": {"status": "pending"}}
                snapshot = json.loads(row[0])
            else:
                snapshot = read_state(db, scenario_id)
            approval = snapshot["approval"]
            anchor = None
            if approval and approval["input_version"] == snapshot["input_version"]:
                anchor = db.execute("SELECT started_at FROM playback WHERE approval_id=?",
                                    (approval["approval_id"],)).fetchone()
        event_time = datetime.fromisoformat(snapshot["context"]["event_time"])
        schedule = None
        elapsed = 0
        if anchor:
            schedule = next(candidate["schedule"] for candidate in snapshot["context"]["candidates"]
                            if candidate["candidate_id"] == approval["selected_candidate_id"])
            elapsed = (now_utc() - datetime.fromisoformat(anchor["started_at"])).total_seconds() * PLAYBACK_SPEED
        snapshot["simulation"] = project_playback(snapshot["vehicles"], event_time, schedule, elapsed)
        return snapshot

    @app.post("/api/scenario/start")
    def start(request: Request):
        payload = {}
        with connect() as db:
            db.execute("BEGIN IMMEDIATE")
            old = replay(db, "start", request.request_id, payload)
            if old is not None:
                return old
            now = now_utc()
            state = {"scenario_id": str(uuid.uuid4()), "input_version": 1, "source_version": 1,
                     "plan_version": 1, "updated_at": now.isoformat(), "station": {"station_id": "station-1", "available_kw": 180},
                     "vehicles": fixture(now), "agent": {"status": "pending", "validation_status": "pending", "selected_candidate_id": None, "source_version": None}, "approval": None}
            state["context"] = context(state)
            db.execute("INSERT INTO scenarios VALUES (?,?)", (state["scenario_id"], json.dumps(state)))
            result = {"scenario_id": state["scenario_id"]}
            remember(db, "start", request.request_id, payload, result)
            return result

    @app.post("/api/scenario/power-drop")
    def drop(request: Drop):
        payload = {"scenario_id": request.scenario_id}
        with connect() as db:
            db.execute("BEGIN IMMEDIATE")
            old = replay(db, "drop", request.request_id, payload)
            if old is not None:
                return old
            state = read_state(db, request.scenario_id)
            if state["station"]["available_kw"] != 60:
                # Candidate planning stays at the original snapshot; playback is separate.
                state["station"]["available_kw"] = 60
                state["input_version"] += 1
                state["source_version"] += 1
                state["plan_version"] += 1
                state["context"] = context(state)
                state["agent"] = {"status": "pending", "validation_status": "pending", "selected_candidate_id": None, "source_version": None}
                state["approval"] = None
                save(db, state)
            remember(db, "drop", request.request_id, payload, state)
            return state

    @app.post("/api/approvals")
    def approve(request: Approval):
        payload = request.model_dump() if hasattr(request, "model_dump") else request.dict()
        payload.pop("request_id")
        with connect() as db:
            db.execute("BEGIN IMMEDIATE")
            old = replay(db, "approval", request.request_id, payload)
            if old is not None:
                return old
            state = read_state(db, request.scenario_id)
            agent = state["agent"]
            if (request.input_version != state["input_version"] or agent["status"] != "ready"
                    or agent["source_version"] != state["input_version"]
                    or request.selected_candidate_id != agent["selected_candidate_id"]):
                raise HTTPException(409, "Recommendation is stale or invalid")
            row = db.execute("SELECT id,candidate_id FROM approvals WHERE scenario_id=? AND input_version=?", (request.scenario_id, request.input_version)).fetchone()
            if row and row["candidate_id"] != request.selected_candidate_id:
                raise HTTPException(409, "Version already approved")
            receipt = {"approval_id": row["id"] if row else str(uuid.uuid4()), "scenario_id": request.scenario_id,
                       "input_version": request.input_version, "selected_candidate_id": request.selected_candidate_id, "simulated": True}
            if not row:
                db.execute("INSERT INTO approvals VALUES (?,?,?,?)", (receipt["approval_id"], request.scenario_id, request.input_version, request.selected_candidate_id))
                db.execute("INSERT INTO playback VALUES (?,?)", (receipt["approval_id"], now_utc().isoformat()))
            state["approval"] = receipt
            save(db, state)
            remember(db, "approval", request.request_id, payload, receipt)
            return receipt

    def accept_agent_output(scenario_id, input_version, raw_response):
        """Adapter boundary: trusted transport supplies envelope version and raw JSON output."""
        with connect() as db:
            db.execute("BEGIN IMMEDIATE")
            state = read_state(db, scenario_id)
            if input_version != state["input_version"]:
                return False
            if state["agent"]["status"] == "ready":
                return raw_response == state["agent"]["raw_response"]
            try:
                response = json.loads(raw_response)
                selected = response["selected_candidate_id"]
                explanation = response["explanation"]
                if not isinstance(selected, str) or not isinstance(explanation, str) or not explanation.strip():
                    raise ValueError("Invalid fields")
                candidates = state["context"]["candidates"]
                chosen = next(c for c in candidates if c["candidate_id"] == selected and c["feasible"])
                # Reject unvalidated generated metrics rather than displaying invented facts.
                if set(response) - {"selected_candidate_id", "explanation", "response_text"}:
                    raise ValueError("Unexpected generated fields")
                best = min(candidates, key=lambda c: (-c["on_time_count"], sum(c["unmet_kwh_at_deadlines"].values()), c["candidate_id"]))
                if chosen["candidate_id"] != best["candidate_id"]:
                    raise ValueError("Selection violates policy")
                state["agent"] = {"status": "ready", "validation_status": "valid", "selected_candidate_id": selected,
                                  "source_version": input_version, "explanation": explanation, "raw_response": raw_response}
            except (ValueError, TypeError, KeyError, StopIteration):
                state["agent"] = {"status": "error", "validation_status": "invalid", "selected_candidate_id": None,
                                  "source_version": input_version, "raw_response": raw_response}
            save(db, state)
            return state["agent"]["status"] == "ready"

    app.state.accept_agent_output = accept_agent_output

    @app.post("/api/scenario/infer")
    def infer(request: VersionedScenario):
        with connect() as db:
            state = read_state(db, request.scenario_id)
        if request.input_version != state["input_version"]:
            raise HTTPException(409, "Scenario version is stale")
        if state["agent"]["status"] == "ready":
            return state
        terraform_dir = os.environ.get("CHARGEFAIR_TERRAFORM_DIR")
        if cloud_transport is None and not terraform_dir:
            raise HTTPException(503, "Cloud transport is not configured")
        try:
            transport = cloud_transport or FlinkTransport(load_infrastructure(terraform_dir))
            scenario_id, version, raw = transport.exchange(state["context"])
        except CloudTimeout as exc:
            raise HTTPException(504, str(exc)) from None
        except CloudError as exc:
            raise HTTPException(502, str(exc)) from None
        if (scenario_id, version) != (request.scenario_id, request.input_version):
            raise HTTPException(502, "Cloud decision envelope does not match the request")
        app.state.accept_agent_output(scenario_id, version, raw)
        with connect() as db:
            state = read_state(db, scenario_id)
        if version != state["input_version"]:
            raise HTTPException(409, "Scenario version changed during inference")
        return state

    return app


app = create_app()
