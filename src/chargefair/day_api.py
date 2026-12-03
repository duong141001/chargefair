"""Local day-mode persistence, approval gate and single-worker dispatch loop."""
import asyncio
import json
import os
import sqlite3
import time
from contextlib import asynccontextmanager, closing, contextmanager
from uuid import uuid4

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel, Field

from . import day_simulation as sim
from .cloud import CloudTimeout, FlinkTransport, load_infrastructure
from .planner import POLICY

LIMIT = 6
SPEED = 30
PENDING = {"queued", "in_flight", "ready"}


class Request(BaseModel):
    request_id: str = Field(min_length=1, max_length=128)


class Approval(Request):
    input_version: int = Field(ge=1)
    selected_candidate_id: str = Field(min_length=1)


def event(run, name, decision=None, **details):
    decision = decision or {}
    run["history"].append({"at": sim.timestamp(run["domain"]["cursor"]),
                           "input_version": decision.get("input_version", run["input_version"]),
                           "event": name, "selected_candidate_id": decision.get("selected_candidate_id"),
                           "approval_id": (decision.get("approval") or {}).get("approval_id"),
                           "affected_station_ids": decision.get("affected_station_ids", []), **details})


def invalidate(run):
    decision = run["decision"]
    if decision and decision["status"] in PENDING:
        decision["status"] = "stale"
        event(run, "stale", decision)


def candidates(domain):
    return [sim.forecast(domain, rule) for rule in sim.RULES]


def risk_for(candidate, material=False):
    unmet = candidate["unmet_kwh_at_deadlines"]
    return {"at_risk_vehicle_ids": [key for key, val in unmet.items() if val > sim.EPS],
            "forecast_unmet_kwh": round(sum(unmet.values()), 6), "material": material}


def step(run, target):
    domain = run["domain"]
    while domain["cursor"] < target:
        boundary = sim.next_boundary(domain)
        previous_caps = sim.caps(domain)
        old_time = domain["cursor"]
        domain = run["domain"] = sim.advance(domain, min(target, boundary))
        if domain["cursor"] != boundary:
            break
        capacity = sim.caps(domain)
        changed = capacity != previous_caps or any(sim.present(v, old_time) != sim.present(v, boundary)
                                                   for v in domain["vehicles"])
        if not changed and boundary != sim.DAY:
            continue
        invalidate(run)
        run["input_version"] += 1
        if domain["active_rule_id"] != sim.BASE:
            domain["active_rule_id"] = sim.BASE
            event(run, "baseline_fallback", run["decision"])
        ranked = candidates(domain)
        base = ranked[0]
        material = False
        if any(capacity[k] < previous_caps[k] for k in capacity):
            old = sim.forecast(domain, sim.BASE, previous_caps)["unmet_kwh_at_deadlines"]
            new = base["unmet_kwh_at_deadlines"]
            material = (any(val > sim.EPS and old[key] <= sim.EPS for key, val in new.items())
                        or sum(max(0, val - old[key]) for key, val in new.items() if old[key] > sim.EPS) >= 1)
            material = material and sim.metrics(sim.winner(ranked)) < sim.metrics(base)
        if material:
            status = "budget_exhausted" if len(run["reserved"]) == LIMIT else "queued"
            best_unmet = sim.winner(ranked)["unmet_kwh_at_deadlines"]
            base_unmet = base["unmet_kwh_at_deadlines"]
            affected = sorted({v["station_id"] for v in domain["vehicles"]
                               if abs(base_unmet.get(v["vehicle_id"], 0)
                                      - best_unmet.get(v["vehicle_id"], 0)) > sim.EPS})
            run["decision"] = {"input_version": run["input_version"], "status": status,
                               "selected_candidate_id": None, "explanation": None,
                               "candidates": ranked, "approval": None,
                               "affected_station_ids": affected}
            event(run, status, run["decision"])
        run["risk"] = risk_for(base, material)
    if target == sim.DAY:
        run["status"] = "completed"
        invalidate(run)


class DayService:
    def __init__(self, path, clock=time.monotonic, exchange=None):
        self.path = path
        self.clock = clock
        self.exchange = exchange
        with self.transaction() as db:
            db.execute("CREATE TABLE IF NOT EXISTS day_runs (id TEXT PRIMARY KEY, data TEXT NOT NULL)")
            db.execute("CREATE TABLE IF NOT EXISTS day_requests (scope TEXT, id TEXT, payload TEXT, result TEXT, PRIMARY KEY(scope,id))")

    @contextmanager
    def transaction(self, write=True):
        with closing(sqlite3.connect(self.path, timeout=30)) as db, db:
            if write:
                db.execute("BEGIN IMMEDIATE")
            yield db

    @staticmethod
    def read(db, run_id):
        row = db.execute("SELECT data FROM day_runs WHERE id=?", (run_id,)).fetchone()
        if not row:
            raise HTTPException(404, "Day run not found")
        return json.loads(row[0])

    @staticmethod
    def save(db, run):
        run["revision"] += 1
        db.execute("INSERT OR REPLACE INTO day_runs VALUES (?,?)", (run["run_id"], json.dumps(run)))

    @staticmethod
    def active(db):
        row = db.execute("SELECT data FROM day_runs WHERE json_extract(data,'$.status') != 'completed' LIMIT 1").fetchone()
        return json.loads(row[0]) if row else None

    def request(self, db, scope, request_id, payload, action):
        row = db.execute("SELECT payload,result FROM day_requests WHERE scope=? AND id=?", (scope, request_id)).fetchone()
        if row:
            if json.loads(row[0]) != payload:
                raise HTTPException(409, "Request ID already used with different input")
            return json.loads(row[1])
        result = action()
        db.execute("INSERT INTO day_requests VALUES (?,?,?,?)", (scope, request_id, json.dumps(payload), json.dumps(result)))
        return result

    def start(self, body: Request):
        with self.transaction() as db:
            def create():
                active = self.active(db)
                if active:
                    raise HTTPException(409, {"code": "day_run_exists", "message": "A day run already exists",
                                              "run_id": active["run_id"], "status": active["status"]})
                domain = sim.fixture()
                run = {"run_id": str(uuid4()), "status": "running", "revision": 0, "input_version": 1,
                       "anchor": self.clock(), "domain": domain, "reserved": [], "in_flight": None,
                       "risk": risk_for(sim.forecast(domain, sim.BASE)), "decision": None, "history": []}
                self.save(db, run)
                return {"run_id": run["run_id"]}
            return self.request(db, "start", body.request_id, {}, create)

    def pause(self):
        with self.transaction() as db:
            run = self.active(db)
            if not run or run["status"] != "running":
                return
            if run["in_flight"] is not None:
                event(run, "interrupted", {"input_version": run["in_flight"]})
                if run["decision"]["status"] == "in_flight":
                    run["decision"]["status"] = "failed"
                run["in_flight"] = None
            run["status"] = "paused"
            self.save(db, run)

    def resume(self, run_id: str, body: Request):
        with self.transaction() as db:
            def resume():
                run = self.read(db, run_id)
                if run["status"] != "paused":
                    raise HTTPException(409, "Only a paused run can resume")
                run["status"] = "running"
                run["anchor"] = self.clock()
                self.save(db, run)
                return {"run_id": run_id}
            return self.request(db, "resume", body.request_id, {"run_id": run_id}, resume)

    def advance_clock(self, run):
        now = self.clock()
        target = min(sim.DAY, run["domain"]["cursor"] + max(0, now - run["anchor"]) * SPEED)
        step(run, target)
        run["anchor"] = now

    @staticmethod
    def eligible(run, decision, ranked):
        return (decision["input_version"] == run["input_version"]
                and run["status"] == "running" and sim.metrics(sim.winner(ranked)) < sim.metrics(ranked[0]))

    def tick(self, cloud_enabled, *, dispatch_available=True):
        with self.transaction() as db:
            run = self.active(db)
            if not run or run["status"] != "running":
                return None
            self.advance_clock(run)
            decision = run["decision"]
            domain = run["domain"]
            context = None
            if decision and decision["status"] in {"queued", "in_flight", "ready"}:
                ranked = candidates(domain)
                best = sim.winner(ranked)["candidate_id"]
                if not self.eligible(run, decision, ranked) or best != sim.winner(decision["candidates"])["candidate_id"]:
                    invalidate(run)
                    run["input_version"] += 1
                    run["risk"] = risk_for(ranked[0])
                elif decision["status"] == "queued" and run["in_flight"] is None and dispatch_available:
                    version = decision["input_version"]
                    if not cloud_enabled:
                        decision["status"] = "failed"
                        event(run, "cloud_unconfigured", decision)
                    elif len(run["reserved"]) < LIMIT and version not in run["reserved"]:
                        run["reserved"].append(version)
                        run["in_flight"] = version
                        decision["status"] = "in_flight"
                        event(run, "reserved", decision)
                        context = {"scenario_id": run["run_id"], "input_version": version,
                                   "event_time": sim.timestamp(domain["cursor"]), "policy_text": POLICY,
                                   "forecast_assumption": "Current station power held constant; known arrivals and deadlines.",
                                   "stations": [{"station_id": s["station_id"], "location_name": s["location_name"],
                                                 "available_kw": sim.caps(domain)[s["station_id"]]} for s in domain["stations"]],
                                   "affected_station_ids": decision["affected_station_ids"], "risk": run["risk"],
                                   "candidates": decision["candidates"]}
            self.save(db, run)
            return context

    def finish(self, context, result=None, failure=None):
        run_id, version = context["scenario_id"], context["input_version"]
        with self.transaction() as db:
            run = self.read(db, run_id)
            if run["in_flight"] != version:
                return
            if run["status"] == "running":
                self.advance_clock(run)
            run["in_flight"] = None
            decision = run["decision"]
            trusted = result is not None and result[:2] == (run_id, version)
            if trusted:
                event(run, "cloud_result", {"input_version": version}, raw_response=result[2])
            if not decision or decision["input_version"] != version or decision["status"] != "in_flight":
                event(run, "stale_result", {"input_version": version})
            elif failure:
                decision["status"] = failure
                event(run, failure, decision)
            else:
                ranked = candidates(run["domain"])
                try:
                    decoded = json.loads(result[2]) if trusted else None
                    if (not isinstance(decoded, dict) or set(decoded) != {"explanation", "selected_candidate_id"}
                            or not isinstance(decoded["explanation"], str) or not decoded["explanation"].strip()
                            or decoded["selected_candidate_id"] != sim.winner(decision["candidates"])["candidate_id"]):
                        raise ValueError("Invalid decision")
                    if (not self.eligible(run, decision, ranked)
                            or decoded["selected_candidate_id"] != sim.winner(ranked)["candidate_id"]):
                        decision["status"] = "stale"
                    else:
                        decision.update(decoded, status="ready")
                except (ValueError, TypeError):
                    decision["status"] = "invalid"
                event(run, decision["status"], decision)
            self.save(db, run)

    def approve(self, run_id: str, body: Approval):
        payload = {"run_id": run_id, "input_version": body.input_version,
                   "selected_candidate_id": body.selected_candidate_id}
        with self.transaction() as db:
            def approve():
                run = self.read(db, run_id)
                if run["status"] == "running":
                    self.advance_clock(run)
                decision = run["decision"]
                if (not decision or decision["status"] != "ready" or decision["input_version"] != body.input_version
                        or decision["selected_candidate_id"] != body.selected_candidate_id):
                    raise HTTPException(409, "Recommendation is stale or invalid")
                ranked = candidates(run["domain"])
                if (not self.eligible(run, decision, ranked)
                        or sim.winner(ranked)["candidate_id"] != body.selected_candidate_id):
                    raise HTTPException(409, "Recommendation is stale or invalid")
                receipt = {"approval_id": str(uuid4()), **payload, "simulated": True,
                           "affected_station_ids": decision["affected_station_ids"]}
                decision.update(status="approved", approval=receipt)
                event(run, "approved", decision)
                run["domain"]["active_rule_id"] = body.selected_candidate_id
                event(run, "applied", decision)
                run["input_version"] += 1
                run["risk"] = risk_for(sim.winner(ranked))
                self.save(db, run)
                return receipt
            return self.request(db, "approval", body.request_id, payload, approve)

    def state(self, run_id: str):
        with self.transaction(write=False) as db:
            run = self.read(db, run_id)
        domain = run["domain"]
        cursor = domain["cursor"]
        capacity = sim.caps(domain)
        rates = sim.rates(domain, capacity, domain["active_rule_id"]) if run["status"] == "running" else {}
        vehicles = [{**{key: v[key] for key in ("vehicle_id", "station_id", "required_kwh", "max_charge_kw", "delivered_kwh")},
                     "arrival_at": sim.timestamp(v["arrival"]), "departure_at": sim.timestamp(v["departure"]),
                     "remaining_kwh": sim.remaining(v), "charging_kw": rates.get(v["vehicle_id"], 0),
                     "status": "scheduled" if cursor < v["arrival"] else "present" if sim.present(v, cursor) else "departed"}
                    for v in domain["vehicles"]]
        stations = [{"station_id": s["station_id"], "location_name": s["location_name"], "rated_kw": s["rated_kw"], "available_kw": capacity[s["station_id"]],
                     "allocated_kw": sum(v["charging_kw"] for v in vehicles if v["station_id"] == s["station_id"])}
                    for s in domain["stations"]]
        used = len(run["reserved"])
        return {**{key: run[key] for key in ("run_id", "status", "revision", "input_version", "risk", "decision")},
                "sim_time": sim.timestamp(cursor), "active_rule_id": domain["active_rule_id"],
                "stations": stations, "vehicles": vehicles,
                "budget": {"limit": LIMIT, "used": used, "remaining": LIMIT - used, "exhausted": used == LIMIT},
                "history": [{k: v for k, v in entry.items() if k != "raw_response"} for entry in run["history"]],
                "summary": sim.summary(domain["vehicles"]) if run["status"] == "completed" else None}

    def call(self, context):
        try:
            exchange = self.exchange
            if exchange is None:
                exchange = FlinkTransport(load_infrastructure(os.environ["CHARGEFAIR_TERRAFORM_DIR"])).exchange
            return exchange(context), None
        except CloudTimeout:
            return None, "timeout"
        except (RuntimeError, KeyError, ValueError, OSError):
            return None, "failed"

    @asynccontextmanager
    async def lifespan(self, app):
        self.pause()

        async def run_loop():
            pending = None
            while True:
                if pending and pending[1].done():
                    context, task = pending
                    result, failure = task.result()
                    await asyncio.to_thread(self.finish, context, result, failure)
                    pending = None
                cloud_enabled = self.exchange is not None or bool(os.environ.get("CHARGEFAIR_TERRAFORM_DIR"))
                context = await asyncio.to_thread(self.tick, cloud_enabled, dispatch_available=pending is None)
                if context:
                    pending = context, asyncio.create_task(asyncio.to_thread(self.call, context))
                await asyncio.sleep(1)

        task = asyncio.create_task(run_loop())
        try:
            yield
        finally:
            task.cancel()
            try:
                await task
            except asyncio.CancelledError:
                pass
            self.pause()

    def router(self):
        router = APIRouter(prefix="/api/day/runs")
        router.add_api_route("", self.start, methods=["POST"])
        router.add_api_route("/{run_id}", self.state, methods=["GET"])
        router.add_api_route("/{run_id}/resume", self.resume, methods=["POST"])
        router.add_api_route("/{run_id}/approvals", self.approve, methods=["POST"])
        return router
