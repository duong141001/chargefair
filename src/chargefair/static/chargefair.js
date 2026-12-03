"use strict";

// ChargeFair demo console client.
// Uses relative same-origin /api endpoints, deterministic backend candidate metrics,
// bounded non-overlapping polling, request_id reuse on retries, and stale-response rejection.

const POLL_INTERVAL_MS = 3000;
const SIM_POLL_INTERVAL_MS = 1000;
const MAX_POLL_ERRORS = 5;
const CANDIDATE_IDS = ["equal-share", "earliest-departure"];
const CANDIDATE_LABELS = {
  "equal-share": "Equal-share baseline",
  "earliest-departure": "Earliest-departure candidate",
};

const appState = {
  scenarioId: null,
  data: null,
  epoch: 0,
  inFlightMutation: null,
  inFlightPoll: false,
  pollTimer: null,
  consecutivePollErrors: 0,
  refreshFailed: false,
  banner: null, // { tone: "info"|"warn"|"error"|"success", text: string, retryable?: boolean }
  pendingRetry: null, // { kind, endpoint, payload, payloadKey, requestId }
};

const el = {
  metaScenarioId: document.getElementById("meta-scenario-id"),
  metaVersion: document.getElementById("meta-version"),
  metaCapacity: document.getElementById("meta-capacity"),
  connBadge: document.getElementById("conn-badge"),
  scenarioPhaseTag: document.getElementById("scenario-phase-tag"),
  btnStart: document.getElementById("btn-start"),
  btnDrop: document.getElementById("btn-drop"),
  btnRefresh: document.getElementById("btn-refresh"),
  btnRetry: document.getElementById("btn-retry"),
  btnInfer: document.getElementById("btn-infer"),
  btnApprove: document.getElementById("btn-approve"),
  opBanner: document.getElementById("op-banner"),
  opBannerText: document.getElementById("op-banner-text"),
  capacityProgress: document.getElementById("capacity-progress"),
  capacityBar: document.getElementById("capacity-bar"),
  capacityReadout: document.getElementById("capacity-readout"),
  stationId: document.getElementById("station-id"),
  scenarioClockLabel: document.getElementById("scenario-clock-label"),
  scenarioClock: document.getElementById("scenario-clock"),
  versionDetail: document.getElementById("version-detail"),
  policyText: document.getElementById("policy-text"),
  bayPlanBadge: document.getElementById("bay-plan-badge"),
  bayBusBar: document.getElementById("bay-bus-bar"),
  bayBusLabel: document.getElementById("bay-bus-label"),
  bayBusDisclaimer: document.getElementById("bay-bus-disclaimer"),
  vehicleCountTag: document.getElementById("vehicle-count-tag"),
  vehiclesBody: document.getElementById("vehicles-body"),
  agentValidationTag: document.getElementById("agent-validation-tag"),
  agentBanner: document.getElementById("agent-banner"),
  agentDetail: document.getElementById("agent-detail"),
  agentStatusVal: document.getElementById("agent-status-val"),
  agentValidationVal: document.getElementById("agent-validation-val"),
  agentVersionVal: document.getElementById("agent-version-val"),
  agentCandidateVal: document.getElementById("agent-candidate-val"),
  supportingFactsBox: document.getElementById("supporting-facts-box"),
  supportingFactsText: document.getElementById("supporting-facts-text"),
  explanationBox: document.getElementById("explanation-box"),
  explanationText: document.getElementById("explanation-text"),
  approvalGateHint: document.getElementById("approval-gate-hint"),
  receiptBox: document.getElementById("receipt-box"),
  receiptBadge: document.getElementById("receipt-badge"),
  receiptEmptyText: document.getElementById("receipt-empty-text"),
  receiptDetails: document.getElementById("receipt-details"),
  receiptId: document.getElementById("receipt-id"),
  receiptScenario: document.getElementById("receipt-scenario"),
  receiptVersion: document.getElementById("receipt-version"),
  receiptCandidate: document.getElementById("receipt-candidate"),
  receiptMode: document.getElementById("receipt-mode"),
};

// ---- utilities ----

function createRequestId() {
  if (window.crypto && typeof window.crypto.randomUUID === "function") {
    return window.crypto.randomUUID();
  }
  return `req-${Date.now()}-${Math.random().toString(16).slice(2, 10)}`;
}

function stablePayloadKey(kind, payload) {
  const keys = Object.keys(payload).sort();
  const normalized = {};
  for (const key of keys) normalized[key] = payload[key];
  return `${kind}:${JSON.stringify(normalized)}`;
}

function isFiniteNumber(value) {
  return typeof value === "number" && Number.isFinite(value);
}

function formatNumber(value, digits = 2) {
  if (!isFiniteNumber(value)) return "--";
  const rounded = Number(value.toFixed(digits));
  return Object.is(rounded, -0) ? (0).toFixed(digits) : rounded.toFixed(digits);
}

function formatCompactKw(value) {
  if (!isFiniteNumber(value)) return "--";
  return Math.abs(value - Math.round(value)) < 0.05 ? String(Math.round(value)) : value.toFixed(1);
}

function formatShortId(id) {
  if (typeof id !== "string" || !id) return "--";
  return id.length > 12 ? `${id.slice(0, 8)}…` : id;
}

function formatUtcTimestamp(iso) {
  if (typeof iso !== "string" || !iso) return "--";
  const parsed = Date.parse(iso);
  if (!Number.isFinite(parsed)) return iso;
  const d = new Date(parsed);
  return d.toISOString().replace("T", " ").slice(0, 19) + " UTC";
}

function formatUtcTimeOnly(iso) {
  if (typeof iso !== "string" || !iso) return "--";
  const parsed = Date.parse(iso);
  if (!Number.isFinite(parsed)) return iso;
  return new Date(parsed).toISOString().slice(11, 19) + " UTC";
}

function formatRelativeMinutes(departureIso, eventTimeIso) {
  if (typeof departureIso !== "string" || typeof eventTimeIso !== "string") return "--";
  const dep = Date.parse(departureIso);
  const ref = Date.parse(eventTimeIso);
  if (!Number.isFinite(dep) || !Number.isFinite(ref)) return "--";
  const mins = Math.round((dep - ref) / 60000);
  return `${mins >= 0 ? "+" : ""}${mins} min`;
}

function candidateLabel(id) {
  return CANDIDATE_LABELS[id] || id || "--";
}

function getCandidates(state) {
  return state && state.context && Array.isArray(state.context.candidates) ? state.context.candidates : [];
}

function findCandidate(state, candidateId) {
  if (!candidateId) return null;
  return getCandidates(state).find((c) => c && c.candidate_id === candidateId) || null;
}

function computeTotalUnmet(candidate) {
  if (!candidate || !candidate.unmet_kwh_at_deadlines || typeof candidate.unmet_kwh_at_deadlines !== "object") {
    return null;
  }
  const values = Object.values(candidate.unmet_kwh_at_deadlines);
  if (!values.length || values.some((v) => !isFiniteNumber(v))) return null;
  return values.reduce((sum, v) => sum + v, 0);
}

function hasDropApplied(state) {
  return Boolean(state && state.station && isFiniteNumber(state.station.available_kw) && state.station.available_kw === 60);
}

function hasCurrentApproval(state) {
  return Boolean(
    state &&
    state.approval &&
    state.approval.scenario_id === state.scenario_id &&
    state.approval.input_version === state.input_version &&
    typeof state.approval.approval_id === "string" &&
    state.approval.approval_id.length > 0
  );
}

function evaluateRecommendation(state) {
  if (!state || !state.scenario_id) {
    return { kind: "empty", valid: false, candidate: null, label: "NO SCENARIO ACTIVE" };
  }
  const agent = state.agent || {};
  const status = agent.status || "pending";
  const validation = agent.validation_status || "pending";
  const sourceVersion = agent.source_version;
  const currentVersion = state.input_version;
  const selectedId = agent.selected_candidate_id || null;
  const matched = findCandidate(state, selectedId);

  if (status === "pending") {
    if (!hasDropApplied(state)) {
      return { kind: "pre_drop", valid: false, candidate: null, label: "AWAITING CAPACITY DROP" };
    }
    return { kind: "waiting", valid: false, candidate: null, label: "WAITING FOR VALIDATED RECOMMENDATION" };
  }

  if (status === "error" || validation === "invalid") {
    return { kind: "invalid", valid: false, candidate: null, label: "RECOMMENDATION REJECTED (INVALID)" };
  }

  if (status === "ready") {
    const versionMatches = isFiniteNumber(sourceVersion) && sourceVersion === currentVersion;
    const validationOk = validation === "valid";
    const candidateFeasible = Boolean(matched && matched.feasible === true);
    if (versionMatches && validationOk && candidateFeasible) {
      return {
        kind: "ready",
        valid: true,
        candidate: matched,
        label: `RECOMMENDED: ${candidateLabel(matched.candidate_id).toUpperCase()}`,
      };
    }
    return {
      kind: "stale",
      valid: false,
      candidate: null,
      label: "STALE OR UNVERIFIED RECOMMENDATION",
    };
  }

  return { kind: "invalid", valid: false, candidate: null, label: "UNRECOGNIZED AGENT STATE" };
}

function canApprove(state, rec) {
  return Boolean(
    state &&
    state.scenario_id &&
    hasDropApplied(state) &&
    !appState.inFlightMutation &&
    !appState.refreshFailed &&
    !hasCurrentApproval(state) &&
    rec.valid &&
    rec.candidate
  );
}

function syncScenarioUrl(scenarioId) {
  if (!window.history || typeof window.history.replaceState !== "function" || !window.location) return;
  try {
    const href = window.location.href;
    if (typeof href !== "string" || !href) return;
    const url = new URL(href);
    if (scenarioId) {
      url.searchParams.set("scenario_id", scenarioId);
    } else {
      url.searchParams.delete("scenario_id");
    }
    window.history.replaceState(null, "", url.pathname + url.search + url.hash);
  } catch (_) {
    // Ignore in environments without a parseable location.href
  }
}

function getSimulation(state) {
  return state && state.simulation && typeof state.simulation === "object" ? state.simulation : null;
}

function isSimulationRunning(state) {
  const sim = getSimulation(state);
  return Boolean(sim && sim.status === "running");
}

function shouldPoll() {
  const state = appState.data;
  if (!appState.scenarioId || !state || !state.scenario_id) return false;
  if (appState.inFlightMutation) return false;
  if (document.hidden) return false;
  if (appState.consecutivePollErrors >= MAX_POLL_ERRORS) return false;
  if (isSimulationRunning(state)) return true;
  if (!hasDropApplied(state)) return false;
  if (hasCurrentApproval(state)) return false;
  const agent = state.agent || {};
  return agent.status === "pending";
}

// ---- state transition & stale-response guards ----

function shouldAcceptState(incoming, expectedScenarioId, requestEpoch, authoritative = false) {
  if (requestEpoch !== appState.epoch) return false;
  if (!incoming || typeof incoming !== "object") return false;

  if (incoming.scenario_id == null) {
    return expectedScenarioId == null && appState.scenarioId == null;
  }

  if (expectedScenarioId && incoming.scenario_id !== expectedScenarioId) {
    return false;
  }

  if (appState.scenarioId && incoming.scenario_id !== appState.scenarioId) {
    return false;
  }

  const current = appState.data;
  if (current && current.scenario_id === incoming.scenario_id) {
    if (isFiniteNumber(current.input_version) && isFiniteNumber(incoming.input_version)) {
      if (incoming.input_version < current.input_version) return false;
      if (incoming.input_version === current.input_version) {
        if (isFiniteNumber(current.plan_version) && isFiniteNumber(incoming.plan_version) && incoming.plan_version < current.plan_version) {
          return false;
        }
        if (!authoritative) {
          // Do not let an out-of-order background poll regress a ready/approved/simulation snapshot of the same version.
          if (current.agent && current.agent.status === "ready" && incoming.agent && incoming.agent.status === "pending") {
            return false;
          }
          if (hasCurrentApproval(current) && !hasCurrentApproval(incoming)) {
            return false;
          }
          const curSim = getSimulation(current);
          const incSim = getSimulation(incoming);
          if (curSim && incSim) {
            if (curSim.status === "completed" && incSim.status === "running") return false;
            if (isFiniteNumber(curSim.elapsed_minutes) && isFiniteNumber(incSim.elapsed_minutes) && incSim.elapsed_minutes < curSim.elapsed_minutes) {
              return false;
            }
          }
        }
      }
    }
  }
  return true;
}

function clearScenarioState(banner) {
  stopPolling();
  appState.epoch += 1;
  appState.scenarioId = null;
  appState.data = null;
  appState.refreshFailed = false;
  appState.consecutivePollErrors = 0;
  appState.pendingRetry = null;
  appState.banner = banner || null;
  syncScenarioUrl(null);
  render();
}

function applyConfirmedState(incoming) {
  if (incoming.scenario_id == null) {
    appState.scenarioId = null;
    appState.data = null;
  } else {
    appState.scenarioId = incoming.scenario_id;
    appState.data = incoming;
  }
  appState.refreshFailed = false;
  appState.consecutivePollErrors = 0;
  render();
  scheduleNextPoll();
}

// ---- networking ----

async function readErrorMessage(response) {
  try {
    const text = await response.text();
    if (!text) return `HTTP ${response.status}`;
    const parsed = JSON.parse(text);
    if (parsed && typeof parsed.detail === "string") return parsed.detail;
    return `HTTP ${response.status}`;
  } catch (_) {
    return `HTTP ${response.status}`;
  }
}

async function fetchScenarioState({ pinned = true, background = false } = {}) {
  if (background && (appState.inFlightPoll || appState.inFlightMutation)) return;
  if (background) appState.inFlightPoll = true;

  const targetScenarioId = pinned ? appState.scenarioId : null;
  const reqEpoch = appState.epoch;
  const url = targetScenarioId
    ? `/api/state?scenario_id=${encodeURIComponent(targetScenarioId)}`
    : "/api/state";

  if (!background) {
    setConnState("syncing", "● SYNCING");
  }

  try {
    const res = await fetch(url, { headers: { Accept: "application/json" }, cache: "no-store" });
    if (reqEpoch !== appState.epoch) return;

    if (res.status === 404) {
      clearScenarioState({
        tone: "warn",
        text: "Scenario is no longer available on the server (404). Cleared local view — start a new scenario to continue.",
      });
      return;
    }

    if (!res.ok) {
      const detail = await readErrorMessage(res);
      appState.refreshFailed = true;
      appState.consecutivePollErrors += 1;
      appState.banner = {
        tone: "error",
        text: `Failed to refresh scenario state (${res.status}: ${detail}). Last confirmed state preserved; approval is disabled until refreshed.`,
      };
      render();
      if (background) scheduleNextPoll();
      return;
    }

    const payload = await res.json();
    if (!shouldAcceptState(payload, targetScenarioId, reqEpoch, !background)) return;

    if (!background && appState.banner && appState.banner.tone === "error" && !appState.pendingRetry) {
      appState.banner = null;
    }
    applyConfirmedState(payload);
  } catch (err) {
    if (reqEpoch !== appState.epoch) return;
    appState.refreshFailed = true;
    appState.consecutivePollErrors += 1;
    const stopNote = appState.consecutivePollErrors >= MAX_POLL_ERRORS
      ? " Auto-refresh paused after repeated errors; click Refresh state to retry."
      : "";
    appState.banner = {
      tone: "error",
      text: `Unable to reach local API (${err && err.message ? err.message : "network error"}). Last confirmed state preserved; approval is disabled until refreshed.${stopNote}`,
    };
    render();
    if (background) scheduleNextPoll();
  } finally {
    if (background) appState.inFlightPoll = false;
  }
}

function stopPolling() {
  if (appState.pollTimer !== null) {
    clearTimeout(appState.pollTimer);
    appState.pollTimer = null;
  }
}

function scheduleNextPoll() {
  stopPolling();
  if (!shouldPoll()) return;
  const baseInterval = isSimulationRunning(appState.data) ? SIM_POLL_INTERVAL_MS : POLL_INTERVAL_MS;
  const delay = appState.consecutivePollErrors > 0
    ? Math.min(baseInterval * (appState.consecutivePollErrors + 1), 10000)
    : baseInterval;
  appState.pollTimer = window.setTimeout(async () => {
    appState.pollTimer = null;
    if (!shouldPoll()) return;
    await fetchScenarioState({ pinned: true, background: true });
  }, delay);
}

function getOrCreateMutationRequest(kind, endpoint, payload) {
  const payloadKey = stablePayloadKey(kind, payload);
  if (appState.pendingRetry && appState.pendingRetry.kind === kind && appState.pendingRetry.payloadKey === payloadKey) {
    return appState.pendingRetry;
  }
  return {
    kind,
    endpoint,
    payload,
    payloadKey,
    requestId: createRequestId(),
  };
}

async function runMutation(kind, endpoint, payload, busyText, onSuccess) {
  if (appState.inFlightMutation) return;

  stopPolling();
  const descriptor = getOrCreateMutationRequest(kind, endpoint, payload);
  appState.inFlightMutation = kind;
  appState.epoch += 1;
  const reqEpoch = appState.epoch;
  appState.banner = { tone: "info", text: busyText };
  render();

  const body = Object.assign({ request_id: descriptor.requestId }, descriptor.payload);

  try {
    const res = await fetch(descriptor.endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify(body),
      cache: "no-store",
    });

    if (reqEpoch !== appState.epoch) return;

    if (res.status === 404) {
      appState.inFlightMutation = null;
      clearScenarioState({
        tone: "warn",
        text: "Scenario not found on server (404). Cleared local state — start a new scenario.",
      });
      return;
    }

    if (res.status === 409) {
      const detail = await readErrorMessage(res);
      appState.inFlightMutation = null;
      appState.pendingRetry = null;
      appState.banner = {
        tone: "warn",
        text: `Server conflict (409): ${detail}. Refreshed authoritative state — review carefully before taking another action.`,
      };
      render();
      if (appState.scenarioId) {
        await fetchScenarioState({ pinned: true, background: false });
      }
      return;
    }

    if (!res.ok) {
      const detail = await readErrorMessage(res);
      const retryable = res.status >= 500 || res.status === 429;
      appState.inFlightMutation = null;
      appState.pendingRetry = retryable ? descriptor : null;
      const timeoutHint = res.status === 504
        ? " Cloud inference timed out (504). Click Retry to reuse the same request ID or Refresh state to check for a completed decision."
        : "";
      appState.banner = {
        tone: "error",
        text: res.status === 504
          ? `${detail}.${timeoutHint}`
          : `Action failed (${res.status}): ${detail}.`,
        retryable,
      };
      render();
      scheduleNextPoll();
      return;
    }

    const result = await res.json();
    if (reqEpoch !== appState.epoch) return;
    appState.pendingRetry = null;
    appState.inFlightMutation = null;
    await onSuccess(result);
  } catch (err) {
    if (reqEpoch !== appState.epoch) return;
    appState.inFlightMutation = null;
    appState.pendingRetry = descriptor;
    appState.banner = {
      tone: "error",
      text: `Network error during action: ${err && err.message ? err.message : "request failed"}. Retry will reuse the same request ID.`,
      retryable: true,
    };
    render();
    scheduleNextPoll();
  }
}

// ---- user actions ----

async function handleStartScenario() {
  await runMutation(
    "start",
    "/api/scenario/start",
    {},
    "Starting synthetic three-vehicle scenario…",
    async (result) => {
      if (!result || typeof result.scenario_id !== "string") {
        appState.banner = { tone: "error", text: "Server returned an unexpected start response without scenario_id." };
        render();
        return;
      }
      appState.scenarioId = result.scenario_id;
      appState.data = null;
      syncScenarioUrl(result.scenario_id);
      appState.banner = { tone: "success", text: `Started synthetic scenario ${formatShortId(result.scenario_id)} at 180 kW.` };
      await fetchScenarioState({ pinned: true, background: false });
    }
  );
}

async function handlePowerDrop() {
  if (!appState.scenarioId || !appState.data || hasDropApplied(appState.data)) return;
  await runMutation(
    "drop",
    "/api/scenario/power-drop",
    { scenario_id: appState.scenarioId },
    "Applying simulated capacity drop (180 kW → 60 kW)…",
    async () => {
      appState.banner = {
        tone: "info",
        text: "Capacity drop applied (60 kW). Click Request cloud inference to query the Confluent agent, or wait while polling checks for a validated recommendation.",
      };
      // Always re-read authoritative scenario state after drop (handles replay safely).
      await fetchScenarioState({ pinned: true, background: false });
    }
  );
}

async function handleInfer() {
  const state = appState.data;
  if (!state || !state.scenario_id || !hasDropApplied(state)) return;
  const inputVersion = Number(state.input_version);
  if (!Number.isInteger(inputVersion) || inputVersion < 1) return;
  await runMutation(
    "infer",
    "/api/scenario/infer",
    { scenario_id: state.scenario_id, input_version: inputVersion },
    "Requesting cloud streaming agent inference (may wait up to 90 seconds)…",
    async (result) => {
      if (result && result.agent && result.agent.status === "ready") {
        appState.banner = { tone: "success", text: "Received and validated streaming agent recommendation." };
      } else if (result && result.agent && result.agent.status === "error") {
        appState.banner = { tone: "error", text: "Agent response failed local policy or schema validation." };
      } else {
        appState.banner = { tone: "info", text: "Inference request completed; refreshed scenario state." };
      }
      await fetchScenarioState({ pinned: true, background: false });
    }
  );
}

async function handleApprove() {
  const state = appState.data;
  const rec = evaluateRecommendation(state);
  if (!canApprove(state, rec)) return;
  const inputVersion = Number(state.input_version);
  if (!Number.isInteger(inputVersion) || inputVersion < 1) return;
  await runMutation(
    "approve",
    "/api/approvals",
    {
      scenario_id: state.scenario_id,
      input_version: inputVersion,
      selected_candidate_id: rec.candidate.candidate_id,
    },
    "Recording simulated approval…",
    async (receipt) => {
      const idText = receipt && receipt.approval_id ? ` (${formatShortId(receipt.approval_id)})` : "";
      appState.banner = {
        tone: "success",
        text: `Simulated approval recorded${idText}. No physical charger command was sent.`,
      };
      await fetchScenarioState({ pinned: true, background: false });
    }
  );
}

async function handleRetry() {
  const retry = appState.pendingRetry;
  if (!retry || appState.inFlightMutation) return;
  if (retry.kind === "start") return handleStartScenario();
  if (retry.kind === "drop") return handlePowerDrop();
  if (retry.kind === "infer") return handleInfer();
  if (retry.kind === "approve") return handleApprove();
}

// ---- rendering ----

function setConnState(cls, label) {
  el.connBadge.className = `conn ${cls}`;
  el.connBadge.textContent = label;
}

function summarizeSchedule(schedule) {
  if (!Array.isArray(schedule) || !schedule.length) return [];
  const rows = [];
  for (const step of schedule) {
    if (!step || !isFiniteNumber(step.minute)) continue;
    const alloc = step.allocations_kw && typeof step.allocations_kw === "object" ? step.allocations_kw : {};
    const activeEntries = Object.keys(alloc)
      .sort()
      .map((veh) => [veh, alloc[veh]])
      .filter(([, kw]) => isFiniteNumber(kw) && kw > 0.01);
    const sig = activeEntries.map(([veh, kw]) => `${veh}:${formatCompactKw(kw)}`).join("|") || "IDLE";
    const last = rows[rows.length - 1];
    if (last && last.sig === sig && last.endMin + 1 === step.minute) {
      last.endMin = step.minute;
    } else {
      rows.push({
        startMin: step.minute,
        endMin: step.minute,
        sig,
        entries: activeEntries,
      });
    }
  }
  return rows;
}

function renderBanner() {
  if (!appState.banner) {
    el.opBanner.className = "op-banner hidden";
    el.opBanner.setAttribute("role", "status");
    el.opBannerText.textContent = "";
    el.btnRetry.classList.add("hidden");
    return;
  }
  const tone = appState.banner.tone || "info";
  el.opBanner.className = `op-banner ${tone}`;
  el.opBanner.setAttribute("role", tone === "error" ? "alert" : "status");
  el.opBannerText.textContent = appState.banner.text;
  const showRetry = Boolean(appState.banner.retryable && appState.pendingRetry && !appState.inFlightMutation);
  el.btnRetry.classList.toggle("hidden", !showRetry);
}

function renderHeaderAndStation(state, rec) {
  if (!state || !state.scenario_id) {
    el.metaScenarioId.textContent = "--";
    el.metaScenarioId.removeAttribute("title");
    el.metaVersion.textContent = "--";
    el.metaCapacity.textContent = "--";
    el.metaCapacity.className = "meta-value cap-value";
    el.scenarioPhaseTag.textContent = "NOT STARTED";
    el.stationId.textContent = "--";
    el.scenarioClockLabel.textContent = "Scenario Clock (Paused UTC)";
    el.scenarioClock.textContent = "--";
    el.versionDetail.textContent = "--";
    el.policyText.textContent = "Start a synthetic scenario to load station capacity, vehicles, and candidate schedules.";
    el.capacityBar.style.width = "0%";
    el.capacityProgress.classList.remove("dropped");
    el.capacityProgress.setAttribute("aria-valuenow", "0");
    el.capacityReadout.textContent = "-- kW";
    if (appState.inFlightMutation) {
      setConnState("syncing", "● WORKING");
    } else if (appState.refreshFailed) {
      setConnState("error", "● API ERROR");
    } else {
      setConnState("idle", "● IDLE");
    }
    return;
  }

  const kw = state.station && isFiniteNumber(state.station.available_kw) ? state.station.available_kw : null;
  const dropped = hasDropApplied(state);

  el.metaScenarioId.textContent = formatShortId(state.scenario_id);
  el.metaScenarioId.title = state.scenario_id;
  el.metaVersion.textContent = isFiniteNumber(state.input_version) ? `v${state.input_version}` : "--";
  el.metaCapacity.textContent = kw !== null ? `${formatCompactKw(kw)} kW` : "--";
  el.metaCapacity.className = `meta-value cap-value ${dropped ? "cap-dropped" : "cap-normal"}`;
  el.scenarioPhaseTag.textContent = dropped ? "DROP APPLIED (60 kW)" : "ACTIVE (180 kW)";

  el.stationId.textContent = state.station && state.station.station_id ? state.station.station_id : "--";
  const eventTime = state.context && state.context.event_time ? state.context.event_time : state.updated_at;
  const sim = getSimulation(state);
  if (sim && sim.status === "running") {
    el.scenarioClockLabel.textContent = "Simulation Clock (30× UTC)";
    el.scenarioClock.textContent = formatUtcTimestamp(sim.clock_at || eventTime);
  } else if (sim && sim.status === "completed") {
    el.scenarioClockLabel.textContent = "Simulation Clock (Completed UTC)";
    el.scenarioClock.textContent = formatUtcTimestamp(sim.clock_at || eventTime);
  } else {
    el.scenarioClockLabel.textContent = "Scenario Clock (Paused UTC)";
    el.scenarioClock.textContent = formatUtcTimestamp(eventTime);
  }
  el.versionDetail.textContent = `input v${state.input_version ?? "--"} · plan v${state.plan_version ?? "--"} · source v${state.source_version ?? "--"}`;
  el.policyText.textContent = (state.context && state.context.policy_text) || "--";

  const pct = kw !== null ? Math.max(0, Math.min(100, (kw / 180) * 100)) : 0;
  el.capacityBar.style.width = `${pct}%`;
  el.capacityProgress.classList.toggle("dropped", dropped);
  el.capacityProgress.setAttribute("aria-valuenow", kw !== null ? String(Math.round(kw)) : "0");
  el.capacityReadout.textContent = kw !== null ? `${formatCompactKw(kw)} kW` : "-- kW";

  if (appState.inFlightMutation) {
    setConnState("syncing", "● WORKING");
  } else if (appState.refreshFailed) {
    setConnState("error", "● REFRESH ERROR");
  } else if (sim && sim.status === "running") {
    setConnState("syncing", "● SIM RUNNING");
  } else if (sim && sim.status === "completed") {
    setConnState("ready", "● SIM COMPLETE");
  } else if (hasCurrentApproval(state)) {
    setConnState("ready", "● APPROVED");
  } else if (rec.kind === "ready") {
    setConnState("ready", "● VALIDATED");
  } else if (rec.kind === "waiting") {
    setConnState("waiting", "● POLLING");
  } else if (rec.kind === "invalid" || rec.kind === "stale") {
    setConnState("error", "● REJECTED");
  } else {
    setConnState("idle", "● ACTIVE");
  }
}

function renderVehicles(state) {
  const vehicles = state && Array.isArray(state.vehicles) ? state.vehicles : [];
  el.vehicleCountTag.textContent = `${vehicles.length} VEHICLE${vehicles.length === 1 ? "" : "S"}`;
  el.vehiclesBody.textContent = "";

  if (!vehicles.length) {
    const tr = document.createElement("tr");
    tr.className = "empty-row";
    const td = document.createElement("td");
    td.colSpan = 5;
    td.textContent = "No active scenario. Start a synthetic three-vehicle scenario to inspect departure needs.";
    tr.appendChild(td);
    el.vehiclesBody.appendChild(tr);
    return;
  }

  const eventTime = state.context && state.context.event_time ? state.context.event_time : state.updated_at;
  for (const v of vehicles) {
    const tr = document.createElement("tr");

    const tdId = document.createElement("td");
    const badge = document.createElement("span");
    badge.className = "veh-badge mono";
    badge.textContent = v.vehicle_id || "--";
    tdId.appendChild(badge);

    const tdNeed = document.createElement("td");
    tdNeed.className = "mono";
    tdNeed.textContent = isFiniteNumber(v.remaining_kwh) ? `${formatNumber(v.remaining_kwh, 1)} kWh` : "--";

    const tdRate = document.createElement("td");
    tdRate.className = "mono";
    tdRate.textContent = isFiniteNumber(v.max_charge_kw) ? `${formatCompactKw(v.max_charge_kw)} kW` : "--";

    const tdOffset = document.createElement("td");
    tdOffset.className = "mono";
    tdOffset.textContent = formatRelativeMinutes(v.departure_at, eventTime);

    const tdDeadline = document.createElement("td");
    tdDeadline.className = "mono";
    tdDeadline.textContent = formatUtcTimeOnly(v.departure_at);

    tr.append(tdId, tdNeed, tdRate, tdOffset, tdDeadline);
    el.vehiclesBody.appendChild(tr);
  }
}

function renderCandidateCard(candidateId, state, rec) {
  const card = document.getElementById(`card-${candidateId}`);
  const feasibleEl = document.getElementById(`cand-${candidateId}-feasible`);
  const selectedEl = document.getElementById(`cand-${candidateId}-selected`);
  const onTimeEl = document.getElementById(`cand-${candidateId}-ontime`);
  const unmetEl = document.getElementById(`cand-${candidateId}-unmet`);
  const impactedEl = document.getElementById(`cand-${candidateId}-impacted`);
  const shortfallsEl = document.getElementById(`cand-${candidateId}-shortfalls`);
  const scheduleEl = document.getElementById(`cand-${candidateId}-schedule`);

  const cand = findCandidate(state, candidateId);
  const totalVehicles = state && Array.isArray(state.vehicles) ? state.vehicles.length : null;
  const isSelected = Boolean(rec.valid && rec.candidate && rec.candidate.candidate_id === candidateId);

  card.classList.toggle("is-selected", isSelected);
  selectedEl.classList.toggle("hidden", !isSelected);

  if (!cand) {
    feasibleEl.textContent = "--";
    feasibleEl.className = "pill pill-muted";
    onTimeEl.textContent = "--";
    onTimeEl.className = "kpi-value mono";
    unmetEl.textContent = "--";
    unmetEl.className = "kpi-value mono";
    impactedEl.textContent = "--";
    impactedEl.className = "kpi-value mono";
    shortfallsEl.textContent = "";
    const span = document.createElement("span");
    span.className = "muted-text";
    span.textContent = "Awaiting candidate calculation.";
    shortfallsEl.appendChild(span);
    scheduleEl.textContent = "";
    const li = document.createElement("li");
    li.className = "schedule-empty";
    li.textContent = "No schedule loaded.";
    scheduleEl.appendChild(li);
    return;
  }

  if (cand.feasible === true) {
    feasibleEl.textContent = "FEASIBLE";
    feasibleEl.className = "pill pill-ok";
  } else if (cand.feasible === false) {
    feasibleEl.textContent = "INFEASIBLE";
    feasibleEl.className = "pill pill-bad";
  } else {
    feasibleEl.textContent = "--";
    feasibleEl.className = "pill pill-muted";
  }

  const onTime = isFiniteNumber(cand.on_time_count) ? cand.on_time_count : null;
  onTimeEl.textContent = onTime !== null && totalVehicles !== null
    ? `${onTime} / ${totalVehicles}`
    : (onTime !== null ? String(onTime) : "--");
  onTimeEl.className = `kpi-value mono ${
    onTime !== null && totalVehicles !== null
      ? (onTime === totalVehicles ? "metric-good" : "metric-warn")
      : ""
  }`;

  const totalUnmet = computeTotalUnmet(cand);
  unmetEl.textContent = totalUnmet !== null ? `${formatNumber(totalUnmet, 2)} kWh` : "--";
  unmetEl.className = `kpi-value mono ${
    totalUnmet !== null ? (totalUnmet <= 1e-6 ? "metric-good" : "metric-bad") : ""
  }`;

  const impacted = Array.isArray(cand.impacted_vehicle_ids) ? cand.impacted_vehicle_ids : null;
  impactedEl.textContent = impacted === null ? "--" : (impacted.length ? impacted.join(", ") : "None");
  impactedEl.className = `kpi-value mono ${
    impacted !== null ? (impacted.length === 0 ? "metric-good" : "metric-bad") : ""
  }`;

  // Per-vehicle deadline shortfalls
  shortfallsEl.textContent = "";
  const unmetMap = cand.unmet_kwh_at_deadlines && typeof cand.unmet_kwh_at_deadlines === "object"
    ? cand.unmet_kwh_at_deadlines
    : null;
  const vehKeys = unmetMap ? Object.keys(unmetMap).sort() : [];
  if (!vehKeys.length) {
    const span = document.createElement("span");
    span.className = "muted-text";
    span.textContent = "No shortfall data.";
    shortfallsEl.appendChild(span);
  } else {
    for (const key of vehKeys) {
      const val = unmetMap[key];
      const chip = document.createElement("span");
      const hasUnmet = isFiniteNumber(val) && val > 1e-6;
      chip.className = `shortfall-chip mono ${hasUnmet ? "has-unmet" : "met"}`;
      chip.textContent = `${key}: ${isFiniteNumber(val) ? `${formatNumber(val, 2)} kWh unmet` : "--"}`;
      shortfallsEl.appendChild(chip);
    }
  }

  // Schedule intervals derived directly from planner schedule[]
  scheduleEl.textContent = "";
  const windows = summarizeSchedule(cand.schedule);
  if (!windows.length) {
    const li = document.createElement("li");
    li.className = "schedule-empty";
    li.textContent = "No allocation steps.";
    scheduleEl.appendChild(li);
  } else {
    for (const w of windows) {
      const li = document.createElement("li");
      const winSpan = document.createElement("span");
      winSpan.className = "sched-window mono";
      winSpan.textContent = w.startMin === w.endMin ? `Min ${w.startMin}` : `Min ${w.startMin}–${w.endMin}`;

      const allocSpan = document.createElement("span");
      allocSpan.className = "sched-alloc mono";
      allocSpan.textContent = w.entries.length
        ? w.entries.map(([veh, kw]) => `${veh} ${formatCompactKw(kw)} kW`).join(" · ")
        : "Idle (0 kW)";

      li.append(winSpan, allocSpan);
      scheduleEl.appendChild(li);
    }
  }
}

function renderRecommendationAndApproval(state, rec) {
  const agent = (state && state.agent) || {};
  const currentVersion = state && isFiniteNumber(state.input_version) ? state.input_version : null;
  const sourceVersion = isFiniteNumber(agent.source_version) ? agent.source_version : null;

  el.agentValidationTag.textContent = `VALIDATION: ${(agent.validation_status || "--").toUpperCase()}`;
  el.agentStatusVal.textContent = state ? (agent.status || "--") : "--";
  el.agentValidationVal.textContent = state ? (agent.validation_status || "--") : "--";
  el.agentVersionVal.textContent = state
    ? `${sourceVersion !== null ? `v${sourceVersion}` : "--"} / ${currentVersion !== null ? `v${currentVersion}` : "--"}`
    : "--";
  el.agentCandidateVal.textContent = rec.valid && rec.candidate
    ? `${rec.candidate.candidate_id} (${candidateLabel(rec.candidate.candidate_id)})`
    : (agent.selected_candidate_id ? `${agent.selected_candidate_id} (unverified)` : "--");

  const bannerToneMap = {
    empty: "state-idle",
    pre_drop: "state-idle",
    waiting: "state-waiting",
    ready: "state-ready",
    invalid: "state-error",
    stale: "state-error",
  };
  el.agentBanner.className = `agent-banner ${bannerToneMap[rec.kind] || "state-idle"}`;
  el.agentBanner.textContent = rec.label;

  if (rec.kind === "empty") {
    el.agentDetail.textContent = "Start a scenario and apply the capacity drop to evaluate candidate schedules.";
  } else if (rec.kind === "pre_drop") {
    el.agentDetail.textContent = "Station is currently at 180 kW. Apply the simulated capacity drop to 60 kW to request a constrained dispatch recommendation.";
  } else if (rec.kind === "waiting") {
    el.agentDetail.textContent = "No validated recommendation has arrived for the current version yet. Waiting does not indicate inference success.";
  } else if (rec.kind === "invalid") {
    el.agentDetail.textContent = "The backend rejected the recommendation during schema, feasibility, or policy validation. Approval remains locked.";
  } else if (rec.kind === "stale") {
    el.agentDetail.textContent = "The recommendation does not match the current scenario version or a feasible candidate in this context. Approval remains locked.";
  } else if (rec.kind === "ready") {
    el.agentDetail.textContent = "Validated against current scenario version, feasibility, and dispatch policy. Review deterministic planner facts before approving.";
  }

  // Supporting deterministic facts strictly from matching candidate
  if (rec.valid && rec.candidate) {
    const totalVehicles = Array.isArray(state.vehicles) ? state.vehicles.length : null;
    const totalUnmet = computeTotalUnmet(rec.candidate);
    const impacted = Array.isArray(rec.candidate.impacted_vehicle_ids) ? rec.candidate.impacted_vehicle_ids : [];
    const onTimeText = isFiniteNumber(rec.candidate.on_time_count) && totalVehicles !== null
      ? `${rec.candidate.on_time_count} of ${totalVehicles} on-time departures`
      : "on-time count unavailable";
    const unmetText = totalUnmet !== null ? `${formatNumber(totalUnmet, 2)} kWh total unmet at deadlines` : "unmet energy unavailable";
    const impactedText = impacted.length ? `impacted vehicles: ${impacted.join(", ")}` : "impacted vehicles: none";
    el.supportingFactsText.textContent = `${candidateLabel(rec.candidate.candidate_id)} (${rec.candidate.candidate_id}) — feasible: true · ${onTimeText} · ${unmetText} · ${impactedText}.`;
    el.supportingFactsBox.classList.remove("hidden");
  } else {
    el.supportingFactsBox.classList.add("hidden");
    el.supportingFactsText.textContent = "";
  }

  // Agent explanation: render plain text only via textContent, excluding raw payload fields.
  if (rec.valid && typeof agent.explanation === "string" && agent.explanation.trim()) {
    el.explanationText.textContent = agent.explanation.trim();
    el.explanationBox.classList.remove("hidden");
  } else {
    el.explanationBox.classList.add("hidden");
    el.explanationText.textContent = "";
  }

  // Approval gate hint & button states
  const approved = hasCurrentApproval(state);
  const approveEnabled = canApprove(state, rec);
  const inferEnabled = Boolean(
    state &&
    state.scenario_id &&
    hasDropApplied(state) &&
    !approved &&
    !rec.valid &&
    !appState.inFlightMutation
  );

  el.btnStart.disabled = Boolean(appState.inFlightMutation);
  el.btnDrop.disabled = Boolean(!state || !state.scenario_id || hasDropApplied(state) || appState.inFlightMutation);
  el.btnRefresh.disabled = Boolean(appState.inFlightMutation);
  el.btnInfer.disabled = !inferEnabled;
  el.btnApprove.disabled = !approveEnabled;

  if (approved) {
    el.approvalGateHint.textContent = "This scenario version is already approved in simulation. Start a new scenario to run another test.";
  } else if (appState.refreshFailed) {
    el.approvalGateHint.textContent = "Approval is disabled because the latest state refresh failed. Click Refresh state to recheck.";
  } else if (approveEnabled) {
    el.approvalGateHint.textContent = "Current recommendation is validated and feasible. You may record a simulated local approval.";
  } else if (state && hasDropApplied(state)) {
    el.approvalGateHint.textContent = "Approval stays disabled until a current, valid, policy-compliant recommendation arrives for this version.";
  } else {
    el.approvalGateHint.textContent = "Approval unlocks only after a capacity drop and a current, policy-validated, feasible recommendation.";
  }

  // Receipt display
  if (approved) {
    const r = state.approval;
    el.receiptBox.className = "receipt-box approved";
    el.receiptBadge.textContent = r.simulated === true ? "SIMULATED" : "RECORDED";
    el.receiptBadge.className = "pill pill-ok";
    el.receiptEmptyText.classList.add("hidden");
    el.receiptDetails.classList.remove("hidden");
    el.receiptId.textContent = r.approval_id || "--";
    el.receiptScenario.textContent = r.scenario_id || "--";
    el.receiptVersion.textContent = isFiniteNumber(r.input_version) ? `v${r.input_version}` : "--";
    el.receiptCandidate.textContent = r.selected_candidate_id || "--";
    el.receiptMode.textContent = r.simulated === true ? "simulated: true" : String(r.simulated);
  } else {
    el.receiptBox.className = "receipt-box empty";
    el.receiptBadge.textContent = "NONE";
    el.receiptBadge.className = "pill pill-muted";
    el.receiptEmptyText.classList.remove("hidden");
    el.receiptDetails.classList.add("hidden");
  }
}

function renderFleetBays(state) {
  const sim = getSimulation(state);
  const kw = state && state.station && isFiniteNumber(state.station.available_kw) ? state.station.available_kw : null;
  const stationId = state && state.station && state.station.station_id ? state.station.station_id.toUpperCase() : "STATION";
  const dropped = hasDropApplied(state);

  if (!state || !state.scenario_id) {
    el.bayPlanBadge.textContent = "SIMULATION: NOT STARTED";
    el.bayPlanBadge.className = "pill pill-muted";
    el.bayBusLabel.textContent = "STATION · ALLOCATED -- / -- kW";
    el.bayBusBar.className = "bus-bar-wrap";
    el.bayBusDisclaimer.textContent = "Accelerated 30× synthetic simulation · not live physical chargers";

    for (const vehId of ["A", "B", "C"]) {
      const card = document.getElementById(`bay-card-${vehId}`);
      const statusEl = document.getElementById(`bay-status-${vehId}`);
      const flowEl = document.getElementById(`bay-flow-${vehId}`);
      const metaEl = document.getElementById(`bay-meta-${vehId}`);
      if (!card || !statusEl || !flowEl || !metaEl) continue;
      card.className = "bay-card bay-standby";
      statusEl.textContent = "STANDBY";
      flowEl.textContent = "0 kW";
      metaEl.textContent = "Start scenario to load server vehicle state.";
    }
    return;
  }

  const simStatus = sim && typeof sim.status === "string" ? sim.status : "paused";
  const simVehicles = sim && Array.isArray(sim.vehicles) ? sim.vehicles : [];
  const simById = new Map(simVehicles.map((v) => [v.vehicle_id, v]));
  const vehiclesById = new Map((Array.isArray(state.vehicles) ? state.vehicles : []).map((v) => [v.vehicle_id, v]));

  // Aggregate allocated kW strictly from server-authoritative simulation.vehicles[].charging_kw.
  let allocatedKw = 0;
  if (simStatus === "running") {
    for (const sv of simVehicles) {
      if (sv && !sv.departed && isFiniteNumber(sv.charging_kw) && sv.charging_kw > 0) {
        allocatedKw += sv.charging_kw;
      }
    }
  }
  const availText = kw !== null ? formatCompactKw(kw) : "--";
  const allocText = kw !== null ? formatCompactKw(allocatedKw) : "--";
  const elapsedText = sim && isFiniteNumber(sim.elapsed_minutes) ? `+${formatNumber(sim.elapsed_minutes, 1)} min` : "+0.0 min";
  const clockText = sim && sim.clock_at ? formatUtcTimeOnly(sim.clock_at) : "--";

  if (simStatus === "running") {
    el.bayPlanBadge.textContent = `SIMULATION RUNNING (30×) · ${elapsedText}`;
    el.bayPlanBadge.className = "pill pill-ok";
    el.bayBusLabel.textContent = `${stationId} · ALLOCATED ${allocText} / ${availText} kW · ${elapsedText} (${clockText})`;
    el.bayBusBar.className = "bus-bar-wrap bus-running";
    el.bayBusDisclaimer.textContent = "Server-projected 30× accelerated synthetic simulation · not live physical chargers";
  } else if (simStatus === "completed") {
    el.bayPlanBadge.textContent = `SIMULATION COMPLETED · ${elapsedText}`;
    el.bayPlanBadge.className = "pill pill-ok";
    el.bayBusLabel.textContent = `${stationId} · ALLOCATED 0 / ${availText} kW · ${elapsedText} (${clockText})`;
    el.bayBusBar.className = "bus-bar-wrap bus-completed";
    el.bayBusDisclaimer.textContent = "Accelerated 30× synthetic simulation completed (0 kW active) · not live physical chargers";
  } else {
    el.bayPlanBadge.textContent = hasCurrentApproval(state) ? "SIMULATION PAUSED (LEGACY RECEIPT)" : "SIMULATION PAUSED";
    el.bayPlanBadge.className = "pill pill-muted";
    el.bayBusLabel.textContent = `${stationId} · ALLOCATED 0 / ${availText} kW · PAUSED`;
    el.bayBusBar.className = `bus-bar-wrap ${dropped ? "bus-dropped" : "bus-normal"}`;
    el.bayBusDisclaimer.textContent = hasCurrentApproval(state)
      ? "Pre-existing receipt remains paused (0 kW active) · accelerated 30× synthetic simulation, not live physical chargers"
      : "Simulation paused until a newly approved plan runs (0 kW active) · not live physical chargers";
  }

  for (const vehId of ["A", "B", "C"]) {
    const card = document.getElementById(`bay-card-${vehId}`);
    const statusEl = document.getElementById(`bay-status-${vehId}`);
    const flowEl = document.getElementById(`bay-flow-${vehId}`);
    const metaEl = document.getElementById(`bay-meta-${vehId}`);
    if (!card || !statusEl || !flowEl || !metaEl) continue;

    const sv = simById.get(vehId);
    const baseV = vehiclesById.get(vehId);
    if (!sv && !baseV) {
      card.className = "bay-card bay-standby";
      statusEl.textContent = "STANDBY";
      flowEl.textContent = "0 kW";
      metaEl.textContent = "Vehicle not present in current scenario.";
      continue;
    }

    const delivered = sv && isFiniteNumber(sv.delivered_kwh) ? sv.delivered_kwh : null;
    const remaining = sv && isFiniteNumber(sv.remaining_kwh)
      ? sv.remaining_kwh
      : (baseV && isFiniteNumber(baseV.remaining_kwh) ? baseV.remaining_kwh : null);
    const rawChargingKw = sv && isFiniteNumber(sv.charging_kw) ? sv.charging_kw : 0;
    const departed = Boolean(sv && sv.departed === true);
    const activeChargingKw = simStatus === "running" && !departed && rawChargingKw > 0.01 ? rawChargingKw : 0;

    let stateClass = "bay-standby";
    let statusText = "PAUSED";
    let flowText = "0 kW";

    if (simStatus === "running" && activeChargingKw > 0.01) {
      stateClass = "bay-planned";
      statusText = "CHARGING";
      flowText = `${formatCompactKw(activeChargingKw)} kW`;
    } else if (departed || simStatus === "completed") {
      if (remaining !== null && remaining > 1e-6) {
        stateClass = "bay-shortfall";
        statusText = "DEPARTED · UNMET";
      } else {
        stateClass = "bay-departed";
        statusText = "DEPARTED";
      }
      flowText = "0 kW";
    } else if (simStatus === "running") {
      if (remaining !== null && remaining <= 1e-6) {
        stateClass = "bay-met";
        statusText = "NEEDS MET";
      } else {
        stateClass = "bay-queued";
        statusText = "QUEUED";
      }
      flowText = "0 kW";
    } else {
      // Paused: never show active charging visuals.
      if (remaining !== null && remaining <= 1e-6) {
        stateClass = "bay-met";
        statusText = "NEEDS MET";
      } else {
        stateClass = "bay-standby";
        statusText = "PAUSED";
      }
      flowText = "0 kW";
    }

    card.className = `bay-card ${stateClass}`;
    statusEl.textContent = statusText;
    flowEl.textContent = flowText;

    const rateText = `${formatCompactKw(activeChargingKw)} kW`;
    const delText = delivered !== null ? `${formatNumber(delivered, 2)} kWh` : "--";
    const remText = remaining !== null ? `${formatNumber(remaining, 2)} kWh` : "--";
    metaEl.textContent = `Rate ${rateText} · Delivered ${delText} · Remaining ${remText}${departed ? " · Departed" : ""}`;
  }
}

function render() {
  const state = appState.data;
  const rec = evaluateRecommendation(state);
  renderBanner();
  renderHeaderAndStation(state, rec);
  renderFleetBays(state);
  renderVehicles(state);
  for (const id of CANDIDATE_IDS) {
    renderCandidateCard(id, state, rec);
  }
  renderRecommendationAndApproval(state, rec);
}

// ---- wiring ----

el.btnStart.addEventListener("click", handleStartScenario);
el.btnDrop.addEventListener("click", handlePowerDrop);
el.btnRefresh.addEventListener("click", () => {
  appState.consecutivePollErrors = 0;
  return fetchScenarioState({ pinned: Boolean(appState.scenarioId), background: false });
});
el.btnRetry.addEventListener("click", handleRetry);
el.btnInfer.addEventListener("click", handleInfer);
el.btnApprove.addEventListener("click", handleApprove);

document.addEventListener("visibilitychange", () => {
  if (document.hidden) {
    stopPolling();
  } else if (shouldPoll()) {
    fetchScenarioState({ pinned: true, background: true });
  }
});

window.addEventListener("pagehide", stopPolling);

// Initial render + load pinned ?scenario_id= query param (if supplied) or latest persisted state
render();
const initialScenarioParam = (window.location && typeof window.location.search === "string")
  ? new URLSearchParams(window.location.search).get("scenario_id")
  : null;
if (initialScenarioParam && initialScenarioParam.trim()) {
  appState.scenarioId = initialScenarioParam.trim();
  fetchScenarioState({ pinned: true, background: false });
} else {
  fetchScenarioState({ pinned: false, background: false });
}
