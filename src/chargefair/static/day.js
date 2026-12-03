"use strict";

// ChargeFair 24h multi-station fleet day dashboard client.
// Uses relative same-origin /api/day endpoints, monotonic revision ordering,
// bounded non-overlapping polling, request_id reuse on retries, and zero client energy/risk math.

const POLL_INTERVAL_MS = 1500;
const MAX_POLL_ERRORS = 5;
const SVG_NS = "http://www.w3.org/2000/svg";
const RULE_LABELS = {
  "equal-share": "Equal-share baseline",
  "earliest-departure": "Earliest-departure candidate",
};

const appState = {
  runId: null,
  data: null,
  selectedStationId: "all",
  siteFilterKey: "",
  siteFilterButtons: new Map(),
  epoch: 0,
  inFlightMutation: null,
  inFlightPoll: false,
  pollTimer: null,
  consecutivePollErrors: 0,
  refreshFailed: false,
  banner: null,
  pendingRetry: null,
};

const el = {
  metaRunId: document.getElementById("meta-run-id"),
  metaSimTime: document.getElementById("meta-sim-time"),
  metaActiveRule: document.getElementById("meta-active-rule"),
  metaVersionRev: document.getElementById("meta-version-rev"),
  metaBudget: document.getElementById("meta-budget"),
  connBadge: document.getElementById("conn-badge"),
  runStatusTag: document.getElementById("run-status-tag"),
  btnStart: document.getElementById("btn-start-day"),
  btnResume: document.getElementById("btn-resume-day"),
  btnRefresh: document.getElementById("btn-refresh-day"),
  btnRetry: document.getElementById("btn-retry"),
  btnApprove: document.getElementById("btn-approve-day"),
  opBanner: document.getElementById("op-banner"),
  opBannerText: document.getElementById("op-banner-text"),
  kpiFleetPower: document.getElementById("kpi-fleet-power"),
  kpiFleetRated: document.getElementById("kpi-fleet-rated"),
  kpiFleetVehicles: document.getElementById("kpi-fleet-vehicles"),
  kpiFleetBreakdown: document.getElementById("kpi-fleet-breakdown"),
  kpiRiskCount: document.getElementById("kpi-risk-count"),
  kpiRiskUnmet: document.getElementById("kpi-risk-unmet"),
  kpiBudgetUsed: document.getElementById("kpi-budget-used"),
  kpiBudgetRemaining: document.getElementById("kpi-budget-remaining"),
  stationsCountTag: document.getElementById("stations-count-tag"),
  siteToolbar: document.getElementById("site-toolbar"),
  siteFilterGroup: document.getElementById("site-filter-group"),
  siteScopeReadout: document.getElementById("site-scope-readout"),
  stationsEmpty: document.getElementById("stations-empty"),
  stationsGrid: document.getElementById("stations-grid"),
  riskMaterialPill: document.getElementById("risk-material-pill"),
  decisionVersionTag: document.getElementById("decision-version-tag"),
  decisionBanner: document.getElementById("decision-banner"),
  decisionDetail: document.getElementById("decision-detail"),
  decStatusVal: document.getElementById("dec-status-val"),
  decVerVal: document.getElementById("dec-ver-val"),
  decCandidateVal: document.getElementById("dec-candidate-val"),
  decAtRiskVal: document.getElementById("dec-at-risk-val"),
  decAffectedSitesVal: document.getElementById("dec-affected-sites-val"),
  explanationBox: document.getElementById("explanation-box"),
  explanationText: document.getElementById("explanation-text"),
  approvalGateHint: document.getElementById("approval-gate-hint"),
  receiptBox: document.getElementById("receipt-box"),
  receiptBadge: document.getElementById("receipt-badge"),
  receiptEmptyText: document.getElementById("receipt-empty-text"),
  receiptDetails: document.getElementById("receipt-details"),
  receiptId: document.getElementById("receipt-id"),
  receiptVersion: document.getElementById("receipt-version"),
  receiptCandidate: document.getElementById("receipt-candidate"),
  receiptMode: document.getElementById("receipt-mode"),
  receiptAffectedSites: document.getElementById("receipt-affected-sites"),
  budgetPill: document.getElementById("budget-pill"),
  budgetNote: document.getElementById("budget-note"),
  historyList: document.getElementById("history-list"),
  summaryStatusTag: document.getElementById("summary-status-tag"),
  summaryEmpty: document.getElementById("summary-empty"),
  summaryContent: document.getElementById("summary-content"),
  sumOnTime: document.getElementById("sum-on-time"),
  sumMissed: document.getElementById("sum-missed"),
  sumDelivered: document.getElementById("sum-delivered"),
  sumUnmet: document.getElementById("sum-unmet"),
  summaryStationBody: document.getElementById("summary-station-body"),
};

// ---- utilities ----

function createRequestId() {
  if (window.crypto && typeof window.crypto.randomUUID === "function") {
    return window.crypto.randomUUID();
  }
  return `day-req-${Date.now()}-${Math.random().toString(16).slice(2, 10)}`;
}

function stablePayloadKey(kind, payload) {
  const keys = Object.keys(payload).sort();
  const norm = {};
  for (const k of keys) norm[k] = payload[k];
  return `${kind}:${JSON.stringify(norm)}`;
}

function isFiniteNumber(v) {
  return typeof v === "number" && Number.isFinite(v);
}

function formatNum(v, digits = 2) {
  if (!isFiniteNumber(v)) return "--";
  const rounded = Number(v.toFixed(digits));
  return Object.is(rounded, -0) ? (0).toFixed(digits) : rounded.toFixed(digits);
}

function formatKw(v) {
  if (!isFiniteNumber(v)) return "--";
  return Math.abs(v - Math.round(v)) < 0.05 ? String(Math.round(v)) : v.toFixed(1);
}

function formatShortId(id) {
  if (typeof id !== "string" || !id) return "--";
  return id.length > 12 ? `${id.slice(0, 8)}…` : id;
}

function formatUtcHm(iso) {
  if (typeof iso !== "string" || !iso) return "--";
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return iso;
  return new Date(ts).toISOString().slice(11, 16);
}

function formatUtcHms(iso) {
  if (typeof iso !== "string" || !iso) return "--";
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return iso;
  return new Date(ts).toISOString().slice(11, 19) + " UTC";
}

function ruleLabel(id) {
  return RULE_LABELS[id] || id || "--";
}

function syncRunUrl(runId) {
  if (!window.history || typeof window.history.replaceState !== "function" || !window.location) return;
  try {
    const href = window.location.href;
    if (typeof href !== "string" || !href) return;
    const url = new URL(href);
    if (runId) {
      url.searchParams.set("run_id", runId);
    } else {
      url.searchParams.delete("run_id");
    }
    window.history.replaceState(null, "", url.pathname + url.search + url.hash);
  } catch (_) {
    // Ignore in environments without a parseable location.href
  }
}

function getDecisionCandidates(decision) {
  return decision && Array.isArray(decision.candidates) ? decision.candidates : [];
}

function findDecisionCandidate(decision, id) {
  if (!decision || !id) return null;
  return getDecisionCandidates(decision).find((c) => c && c.candidate_id === id) || null;
}

function sumUnmetMap(map) {
  if (!map || typeof map !== "object") return null;
  const vals = Object.values(map);
  if (!vals.length || vals.some((v) => !isFiniteNumber(v))) return null;
  return vals.reduce((acc, v) => acc + v, 0);
}

function isApprovedDecisionActive(state) {
  const dec = state && state.decision;
  if (!state || !dec || dec.status !== "approved") return false;
  if (state.status === "completed") return false;
  if (!dec.selected_candidate_id || state.active_rule_id !== dec.selected_candidate_id) {
    return false;
  }
  const hist = Array.isArray(state.history) ? state.history : [];
  const approvalId = dec.approval && dec.approval.approval_id ? dec.approval.approval_id : null;
  for (let i = hist.length - 1; i >= 0; i -= 1) {
    const h = hist[i];
    if (!h) continue;
    const sameApproval = Boolean(approvalId && h.approval_id === approvalId);
    const sameVersion = Boolean(isFiniteNumber(dec.input_version) && h.input_version === dec.input_version);
    if (h.event === "baseline_fallback" && (sameApproval || sameVersion || !approvalId)) {
      return false;
    }
    if (h.event === "applied" && (sameApproval || sameVersion)) {
      return true;
    }
  }
  return true;
}

function evaluateDecision(state) {
  if (!state || !state.run_id) {
    return { kind: "empty", approvable: false, candidate: null, label: "NO ACTIVE DAY RUN" };
  }
  const dec = state.decision;
  if (!dec || typeof dec !== "object") {
    return { kind: "none", approvable: false, candidate: null, label: "NO ACTIVE AI DECISION · BASELINE RUNNING" };
  }
  const status = dec.status || "unknown";
  const versionMatches = isFiniteNumber(dec.input_version) && dec.input_version === state.input_version;
  const matched = findDecisionCandidate(dec, dec.selected_candidate_id);

  if (status === "queued") return { kind: "queued", approvable: false, candidate: null, label: "RISK EVENT QUEUED FOR AI" };
  if (status === "in_flight") return { kind: "in_flight", approvable: false, candidate: null, label: "CLOUD AI INFERENCE IN FLIGHT" };
  if (status === "budget_exhausted") return { kind: "budget_exhausted", approvable: false, candidate: null, label: "AI BUDGET EXHAUSTED (6 / 6) · BASELINE ACTIVE" };
  if (status === "invalid") return { kind: "invalid", approvable: false, candidate: null, label: "AI DECISION REJECTED (INVALID)" };
  if (status === "timeout") return { kind: "timeout", approvable: false, candidate: null, label: "CLOUD INFERENCE TIMED OUT" };
  if (status === "failed") return { kind: "failed", approvable: false, candidate: null, label: "CLOUD INFERENCE FAILED" };
  if (status === "stale") return { kind: "stale", approvable: false, candidate: null, label: "RECOMMENDATION STALE (SUPERSEDED)" };
  if (status === "approved") {
    if (isApprovedDecisionActive(state)) {
      return {
        kind: "approved",
        approvable: false,
        candidate: matched,
        label: `APPROVED & ACTIVE: ${ruleLabel(dec.selected_candidate_id).toUpperCase()}`,
      };
    }
    const activeText = state.active_rule_id ? ruleLabel(state.active_rule_id).toUpperCase() : "BASELINE";
    return {
      kind: "approved_historical",
      approvable: false,
      candidate: matched,
      label: `HISTORICAL APPROVAL (v${dec.input_version ?? "--"}) · ACTIVE RULE: ${activeText}`,
    };
  }
  if (status === "ready") {
    if (versionMatches && matched && matched.feasible === true && !dec.approval) {
      return {
        kind: "ready",
        approvable: true,
        candidate: matched,
        label: `READY FOR APPROVAL: ${ruleLabel(matched.candidate_id).toUpperCase()}`,
      };
    }
    return { kind: "stale", approvable: false, candidate: null, label: "STALE OR UNVERIFIED RECOMMENDATION" };
  }
  return { kind: "failed", approvable: false, candidate: null, label: `DECISION STATUS: ${String(status).toUpperCase()}` };
}

function canApproveDay(state, evalDec) {
  return Boolean(
    state &&
    state.run_id &&
    state.status !== "completed" &&
    !appState.inFlightMutation &&
    !appState.refreshFailed &&
    evalDec.approvable &&
    evalDec.candidate
  );
}

function shouldPoll() {
  const s = appState.data;
  if (!appState.runId || !s || !s.run_id) return false;
  if (appState.inFlightMutation) return false;
  if (document.hidden) return false;
  if (appState.consecutivePollErrors >= MAX_POLL_ERRORS) return false;
  if (s.status === "running") return true;
  if (s.status !== "completed" && s.decision && (s.decision.status === "queued" || s.decision.status === "in_flight")) {
    return true;
  }
  return false;
}

// ---- monotonic revision & run guards ----

function shouldAcceptSnapshot(incoming, expectedRunId, requestEpoch) {
  if (requestEpoch !== appState.epoch) return false;
  if (!incoming || typeof incoming !== "object" || typeof incoming.run_id !== "string") return false;
  if (expectedRunId && incoming.run_id !== expectedRunId) return false;
  if (appState.runId && incoming.run_id !== appState.runId) return false;

  const current = appState.data;
  if (current && current.run_id === incoming.run_id) {
    if (isFiniteNumber(current.revision) && isFiniteNumber(incoming.revision) && incoming.revision < current.revision) {
      return false;
    }
    if (isFiniteNumber(current.input_version) && isFiniteNumber(incoming.input_version) && incoming.input_version < current.input_version) {
      return false;
    }
  }
  return true;
}

function stationLabelMap(state) {
  const map = new Map();
  const stations = state && Array.isArray(state.stations) ? state.stations : [];
  for (const st of stations) {
    if (st && typeof st.station_id === "string") {
      const loc = typeof st.location_name === "string" && st.location_name.trim() ? st.location_name.trim() : st.station_id;
      map.set(st.station_id, loc);
    }
  }
  return map;
}

function formatAffectedSites(ids, labelMap) {
  if (!Array.isArray(ids) || !ids.length) return "Not site-specific";
  return ids.map((id) => {
    const name = labelMap.get(id);
    return name && name !== id ? `${name} (${id})` : String(id);
  }).join(", ");
}

function clearRunState(banner) {
  stopPolling();
  appState.epoch += 1;
  appState.runId = null;
  appState.data = null;
  appState.selectedStationId = "all";
  appState.refreshFailed = false;
  appState.consecutivePollErrors = 0;
  appState.pendingRetry = null;
  appState.banner = banner || null;
  syncRunUrl(null);
  render();
}

function applySnapshot(incoming) {
  appState.runId = incoming.run_id;
  appState.data = incoming;
  appState.refreshFailed = false;
  appState.consecutivePollErrors = 0;
  render();
  scheduleNextPoll();
}

// ---- networking ----

async function readErrorPayload(res) {
  const fallback = `HTTP ${res.status}`;
  try {
    const text = await res.text();
    if (!text) return { text: fallback, detailObj: null };
    const parsed = JSON.parse(text);
    if (parsed && typeof parsed.detail === "string") {
      return { text: parsed.detail, detailObj: null };
    }
    if (parsed && parsed.detail && typeof parsed.detail === "object") {
      const msg = typeof parsed.detail.message === "string" && parsed.detail.message.trim()
        ? parsed.detail.message.trim()
        : fallback;
      return { text: msg, detailObj: parsed.detail };
    }
    return { text: fallback, detailObj: null };
  } catch (_) {
    return { text: fallback, detailObj: null };
  }
}

async function readErrorDetail(res) {
  const { text } = await readErrorPayload(res);
  return text;
}

async function fetchRunState({ background = false } = {}) {
  if (!appState.runId) return;
  if (background && (appState.inFlightPoll || appState.inFlightMutation)) return;
  if (background) appState.inFlightPoll = true;

  const targetId = appState.runId;
  const reqEpoch = appState.epoch;
  const url = `/api/day/runs/${encodeURIComponent(targetId)}`;

  try {
    const res = await fetch(url, { headers: { Accept: "application/json" }, cache: "no-store" });
    if (reqEpoch !== appState.epoch) return;

    if (res.status === 404) {
      clearRunState({
        tone: "warn",
        text: "Day run not found on server (404) or day API endpoint is not yet mounted. Cleared local run view.",
      });
      return;
    }

    if (!res.ok) {
      const detail = await readErrorDetail(res);
      appState.refreshFailed = true;
      appState.consecutivePollErrors += 1;
      appState.banner = {
        tone: "error",
        text: `Failed to read day run (${res.status}: ${detail}). Last confirmed snapshot preserved; approval disabled until refreshed.`,
      };
      render();
      if (background) scheduleNextPoll();
      return;
    }

    const payload = await res.json();
    if (!shouldAcceptSnapshot(payload, targetId, reqEpoch)) return;

    if (!background && appState.banner && appState.banner.tone === "error" && !appState.pendingRetry) {
      appState.banner = null;
    }
    applySnapshot(payload);
  } catch (err) {
    if (reqEpoch !== appState.epoch) return;
    appState.refreshFailed = true;
    appState.consecutivePollErrors += 1;
    const stopNote = appState.consecutivePollErrors >= MAX_POLL_ERRORS
      ? " Auto-refresh paused after repeated errors; click Refresh state to retry."
      : "";
    appState.banner = {
      tone: "error",
      text: `Unable to reach day API (${err && err.message ? err.message : "network error"}). Last confirmed state preserved; approval disabled.${stopNote}`,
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
  const delay = appState.consecutivePollErrors > 0
    ? Math.min(POLL_INTERVAL_MS * (appState.consecutivePollErrors + 1), 10000)
    : POLL_INTERVAL_MS;
  appState.pollTimer = window.setTimeout(async () => {
    appState.pollTimer = null;
    if (!shouldPoll()) return;
    await fetchRunState({ background: true });
  }, delay);
}

function getOrCreateMutation(kind, endpoint, payload) {
  const payloadKey = stablePayloadKey(kind, payload);
  if (appState.pendingRetry && appState.pendingRetry.kind === kind && appState.pendingRetry.payloadKey === payloadKey) {
    return appState.pendingRetry;
  }
  return { kind, endpoint, payload, payloadKey, requestId: createRequestId() };
}

async function runMutation(kind, endpoint, payload, busyText, onSuccess) {
  if (appState.inFlightMutation) return;

  stopPolling();
  const desc = getOrCreateMutation(kind, endpoint, payload);
  appState.inFlightMutation = kind;
  appState.epoch += 1;
  const reqEpoch = appState.epoch;
  appState.banner = { tone: "info", text: busyText };
  render();

  const body = Object.assign({ request_id: desc.requestId }, desc.payload);

  try {
    const res = await fetch(desc.endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify(body),
      cache: "no-store",
    });
    if (reqEpoch !== appState.epoch) return;

    if (res.status === 404) {
      const detail = await readErrorDetail(res);
      appState.inFlightMutation = null;
      appState.pendingRetry = null;
      if (kind === "start") {
        appState.banner = { tone: "error", text: `Day API unavailable (404): ${detail}.` };
        render();
      } else {
        clearRunState({ tone: "warn", text: `Day run not found (404): ${detail}. Cleared local view.` });
      }
      return;
    }

    if (res.status === 409) {
      const { text: detailText, detailObj } = await readErrorPayload(res);
      appState.inFlightMutation = null;
      appState.pendingRetry = null;

      if (
        kind === "start" &&
        detailObj &&
        detailObj.code === "day_run_exists" &&
        typeof detailObj.run_id === "string" &&
        detailObj.run_id.trim()
      ) {
        const adoptedId = detailObj.run_id.trim();
        appState.runId = adoptedId;
        appState.data = null;
        appState.siteFilterKey = "";
        appState.siteFilterButtons.clear();
        syncRunUrl(adoptedId);
        const statusHint = detailObj.status === "paused"
          ? " Attached to existing paused run — click Resume paused run when ready."
          : " Attached to existing active day run.";
        appState.banner = {
          tone: "info",
          text: `${detailText}.${statusHint}`,
        };
        render();
        await fetchRunState({ background: false });
        return;
      }

      appState.banner = {
        tone: "warn",
        text: `Server conflict (409): ${detailText}. Refreshed authoritative state — review before acting.`,
      };
      render();
      if (appState.runId) {
        await fetchRunState({ background: false });
      }
      return;
    }

    if (!res.ok) {
      const detail = await readErrorDetail(res);
      const retryable = res.status >= 500 || res.status === 429;
      appState.inFlightMutation = null;
      appState.pendingRetry = retryable ? desc : null;
      appState.banner = {
        tone: "error",
        text: `Action failed (${res.status}): ${detail}.`,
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
    appState.pendingRetry = desc;
    appState.banner = {
      tone: "error",
      text: `Network error: ${err && err.message ? err.message : "request failed"}. Retry reuses the same request ID.`,
      retryable: true,
    };
    render();
    scheduleNextPoll();
  }
}

// ---- actions ----

async function handleStartDay() {
  await runMutation(
    "start",
    "/api/day/runs",
    {},
    "Starting 24-hour synthetic day run…",
    async (res) => {
      if (!res || typeof res.run_id !== "string") {
        appState.banner = { tone: "error", text: "Unexpected server response: missing run_id." };
        render();
        return;
      }
      appState.runId = res.run_id;
      appState.data = null;
      syncRunUrl(res.run_id);
      appState.banner = { tone: "success", text: `Started synthetic 24h day run ${formatShortId(res.run_id)}.` };
      await fetchRunState({ background: false });
    }
  );
}

async function handleResumeDay() {
  const s = appState.data;
  if (!appState.runId || !s || s.status !== "paused") return;
  await runMutation(
    "resume",
    `/api/day/runs/${encodeURIComponent(appState.runId)}/resume`,
    {},
    "Resuming paused day run from persisted cursor…",
    async () => {
      appState.banner = { tone: "success", text: "Day run resumed from persisted cursor." };
      await fetchRunState({ background: false });
    }
  );
}

async function handleApproveDay() {
  const s = appState.data;
  const evalDec = evaluateDecision(s);
  if (!canApproveDay(s, evalDec)) return;
  const version = Number(s.input_version);
  if (!Number.isInteger(version) || version < 1) return;
  await runMutation(
    "approve",
    `/api/day/runs/${encodeURIComponent(s.run_id)}/approvals`,
    {
      input_version: version,
      selected_candidate_id: evalDec.candidate.candidate_id,
    },
    "Recording simulated rule approval…",
    async (receipt) => {
      const idStr = receipt && receipt.approval_id ? ` (${formatShortId(receipt.approval_id)})` : "";
      appState.banner = { tone: "success", text: `Approved simulated rule${idStr}. No physical chargers were controlled.` };
      await fetchRunState({ background: false });
    }
  );
}

async function handleRetry() {
  const retry = appState.pendingRetry;
  if (!retry || appState.inFlightMutation) return;
  if (retry.kind === "start") return handleStartDay();
  if (retry.kind === "resume") return handleResumeDay();
  if (retry.kind === "approve") return handleApproveDay();
}

// ---- SVG helper (original inline car silhouette via DOM API) ----

function createVehicleSvg(vehId, statusLabel) {
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("class", "ev-mini");
  svg.setAttribute("viewBox", "0 0 64 28");
  svg.setAttribute("role", "img");
  svg.setAttribute("aria-label", `Synthetic vehicle ${vehId} (${statusLabel})`);

  const title = document.createElementNS(SVG_NS, "title");
  title.textContent = `Vehicle ${vehId}`;
  svg.appendChild(title);

  const body = document.createElementNS(SVG_NS, "path");
  body.setAttribute("class", "car-body");
  body.setAttribute("d", "M6 20V13l7-6h26l8 5h9a4 4 0 0 1 4 4v4a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2Z");
  svg.appendChild(body);

  const w1 = document.createElementNS(SVG_NS, "circle");
  w1.setAttribute("class", "car-wheel");
  w1.setAttribute("cx", "18");
  w1.setAttribute("cy", "22");
  w1.setAttribute("r", "4");
  svg.appendChild(w1);

  const w2 = document.createElementNS(SVG_NS, "circle");
  w2.setAttribute("class", "car-wheel");
  w2.setAttribute("cx", "46");
  w2.setAttribute("cy", "22");
  w2.setAttribute("r", "4");
  svg.appendChild(w2);

  return svg;
}

// ---- rendering ----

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

function renderTopAndOverview(s) {
  if (!s || !s.run_id) {
    el.metaRunId.textContent = "--";
    el.metaRunId.removeAttribute("title");
    el.metaSimTime.textContent = "--";
    el.metaActiveRule.textContent = "--";
    el.metaVersionRev.textContent = "--";
    el.metaBudget.textContent = "-- / 6";
    el.connBadge.className = `conn ${appState.refreshFailed ? "error" : "idle"}`;
    el.connBadge.textContent = appState.inFlightMutation ? "● WORKING" : (appState.refreshFailed ? "● API ERROR" : "● NOT STARTED");
    el.runStatusTag.textContent = "NO ACTIVE RUN";

    el.kpiFleetPower.textContent = "-- / -- kW";
    el.kpiFleetRated.textContent = "Rated: -- kW";
    el.kpiFleetVehicles.textContent = "-- present";
    el.kpiFleetBreakdown.textContent = "Scheduled: -- · Departed: --";
    el.kpiRiskCount.textContent = "-- at risk";
    el.kpiRiskUnmet.textContent = "Forecast unmet: -- kWh";
    el.kpiBudgetUsed.textContent = "-- / 6";
    el.kpiBudgetRemaining.textContent = "Remaining: --";
    return;
  }

  const budget = s.budget || {};
  const limit = isFiniteNumber(budget.limit) ? budget.limit : 6;
  const used = isFiniteNumber(budget.used) ? budget.used : null;
  const remaining = isFiniteNumber(budget.remaining) ? budget.remaining : null;

  el.metaRunId.textContent = formatShortId(s.run_id);
  el.metaRunId.title = s.run_id;
  el.metaSimTime.textContent = formatUtcHms(s.sim_time);
  el.metaActiveRule.textContent = s.active_rule_id || "--";
  el.metaVersionRev.textContent = `v${s.input_version ?? "--"} / r${s.revision ?? "--"}`;
  el.metaBudget.textContent = `${used !== null ? used : "--"} / ${limit}`;

  const status = s.status || "paused";
  el.runStatusTag.textContent = `STATUS: ${String(status).toUpperCase()}`;
  if (appState.inFlightMutation) {
    el.connBadge.className = "conn running";
    el.connBadge.textContent = "● WORKING";
  } else if (appState.refreshFailed) {
    el.connBadge.className = "conn error";
    el.connBadge.textContent = "● REFRESH ERROR";
  } else if (status === "running") {
    el.connBadge.className = "conn running";
    el.connBadge.textContent = "● RUNNING";
  } else if (status === "completed") {
    el.connBadge.className = "conn completed";
    el.connBadge.textContent = "● COMPLETED";
  } else {
    el.connBadge.className = "conn paused";
    el.connBadge.textContent = "● PAUSED";
  }

  // Fleet aggregates strictly summing authoritative stations[] fields
  const stations = Array.isArray(s.stations) ? s.stations : [];
  let sumAlloc = 0;
  let sumAvail = 0;
  let sumRated = 0;
  let hasPower = stations.length > 0;
  for (const st of stations) {
    if (!st || !isFiniteNumber(st.allocated_kw) || !isFiniteNumber(st.available_kw) || !isFiniteNumber(st.rated_kw)) {
      hasPower = false;
      break;
    }
    sumAlloc += st.allocated_kw;
    sumAvail += st.available_kw;
    sumRated += st.rated_kw;
  }
  el.kpiFleetPower.textContent = hasPower ? `${formatKw(sumAlloc)} / ${formatKw(sumAvail)} kW` : "-- / -- kW";
  el.kpiFleetRated.textContent = hasPower ? `Rated cap: ${formatKw(sumRated)} kW` : "Rated: -- kW";

  const vehicles = Array.isArray(s.vehicles) ? s.vehicles : [];
  let present = 0;
  let charging = 0;
  let scheduled = 0;
  let departed = 0;
  for (const v of vehicles) {
    if (!v) continue;
    if (v.status === "present") {
      present += 1;
      if (status === "running" && isFiniteNumber(v.charging_kw) && v.charging_kw > 0.01) charging += 1;
    } else if (v.status === "scheduled") {
      scheduled += 1;
    } else if (v.status === "departed") {
      departed += 1;
    }
  }
  el.kpiFleetVehicles.textContent = `${present} present (${charging} charging)`;
  el.kpiFleetBreakdown.textContent = `Scheduled: ${scheduled} · Departed: ${departed}`;

  const risk = s.risk || {};
  const atRiskIds = Array.isArray(risk.at_risk_vehicle_ids) ? risk.at_risk_vehicle_ids : null;
  el.kpiRiskCount.textContent = atRiskIds !== null ? `${atRiskIds.length} at risk` : "-- at risk";
  el.kpiRiskCount.className = `mono ${atRiskIds && atRiskIds.length > 0 ? "metric-warn" : "metric-good"}`;
  el.kpiRiskUnmet.textContent = isFiniteNumber(risk.forecast_unmet_kwh)
    ? `Forecast unmet: ${formatNum(risk.forecast_unmet_kwh, 2)} kWh`
    : "Forecast unmet: -- kWh";

  el.kpiBudgetUsed.textContent = `${used !== null ? used : "--"} / ${limit}`;
  el.kpiBudgetUsed.className = `mono ${budget.exhausted ? "metric-bad" : ""}`;
  el.kpiBudgetRemaining.textContent = budget.exhausted
    ? "Budget exhausted"
    : `Remaining: ${remaining !== null ? remaining : "--"}`;
}

function syncSiteFilterControls(stations, labelMap) {
  el.siteToolbar.classList.remove("hidden");
  const filterOptions = [{ id: "all", label: "All locations" }].concat(
    stations.map((st) => ({ id: st.station_id, label: labelMap.get(st.station_id) || st.station_id }))
  );
  const nextKey = filterOptions.map((o) => o.id).join("\0");

  if (nextKey !== appState.siteFilterKey) {
    el.siteFilterGroup.textContent = "";
    appState.siteFilterButtons.clear();
    for (const opt of filterOptions) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "site-btn";
      btn.dataset.stationId = opt.id;
      btn.setAttribute("aria-pressed", appState.selectedStationId === opt.id ? "true" : "false");
      btn.textContent = opt.label;
      btn.addEventListener("click", () => {
        appState.selectedStationId = opt.id;
        renderStationsAndVehicles(appState.data);
      });
      el.siteFilterGroup.appendChild(btn);
      appState.siteFilterButtons.set(opt.id, btn);
    }
    appState.siteFilterKey = nextKey;
    return;
  }

  // Preserve existing button DOM nodes across polls so pointer clicks and focus are never lost.
  for (const opt of filterOptions) {
    const btn = appState.siteFilterButtons.get(opt.id);
    if (!btn) continue;
    const pressed = appState.selectedStationId === opt.id ? "true" : "false";
    if (btn.getAttribute("aria-pressed") !== pressed) {
      btn.setAttribute("aria-pressed", pressed);
    }
    if (btn.textContent !== opt.label) {
      btn.textContent = opt.label;
    }
  }
}

function renderStationsAndVehicles(s) {
  const stations = s && Array.isArray(s.stations) ? s.stations : [];
  const vehicles = s && Array.isArray(s.vehicles) ? s.vehicles : [];
  const labelMap = stationLabelMap(s);
  el.stationsCountTag.textContent = `${stations.length} LOCATIONS · ${vehicles.length} VEHICLES`;

  if (!s || !s.run_id || !stations.length) {
    appState.selectedStationId = "all";
    appState.siteFilterKey = "";
    appState.siteFilterButtons.clear();
    el.siteToolbar.classList.add("hidden");
    el.siteFilterGroup.textContent = "";
    el.stationsEmpty.classList.remove("hidden");
    el.stationsGrid.classList.add("hidden");
    el.stationsGrid.textContent = "";
    return;
  }

  if (appState.selectedStationId !== "all" && !stations.some((st) => st && st.station_id === appState.selectedStationId)) {
    appState.selectedStationId = "all";
  }

  syncSiteFilterControls(stations, labelMap);

  const visibleStations = appState.selectedStationId === "all"
    ? stations
    : stations.filter((st) => st && st.station_id === appState.selectedStationId);

  let scopeAlloc = 0;
  let scopeAvail = 0;
  let scopeRated = 0;
  let scopeValid = visibleStations.length > 0;
  for (const st of visibleStations) {
    if (!isFiniteNumber(st.allocated_kw) || !isFiniteNumber(st.available_kw) || !isFiniteNumber(st.rated_kw)) {
      scopeValid = false;
      break;
    }
    scopeAlloc += st.allocated_kw;
    scopeAvail += st.available_kw;
    scopeRated += st.rated_kw;
  }
  const scopePrefix = appState.selectedStationId === "all"
    ? `All ${stations.length} locations`
    : (labelMap.get(appState.selectedStationId) || appState.selectedStationId);
  el.siteScopeReadout.textContent = scopeValid
    ? `${scopePrefix} · Allocated ${formatKw(scopeAlloc)} / ${formatKw(scopeAvail)} kW (Rated ${formatKw(scopeRated)} kW)`
    : scopePrefix;

  el.stationsEmpty.classList.add("hidden");
  el.stationsGrid.classList.remove("hidden");
  el.stationsGrid.classList.toggle("single-site", visibleStations.length === 1);
  el.stationsGrid.textContent = "";

  const atRiskSet = new Set((s.risk && Array.isArray(s.risk.at_risk_vehicle_ids)) ? s.risk.at_risk_vehicle_ids : []);
  const dec = s.decision && typeof s.decision === "object" ? s.decision : null;
  const activePendingAffect = Boolean(
    dec &&
    isFiniteNumber(dec.input_version) &&
    dec.input_version === s.input_version &&
    (dec.status === "queued" || dec.status === "in_flight" || dec.status === "ready")
  );
  const activeDecisionAffect = activePendingAffect || isApprovedDecisionActive(s);
  const affectedSiteSet = new Set(
    (activeDecisionAffect && Array.isArray(dec.affected_station_ids)) ? dec.affected_station_ids : []
  );
  const runRunning = s.status === "running";

  for (const st of visibleStations) {
    const stVehicles = vehicles.filter((v) => v && v.station_id === st.station_id);
    const rated = isFiniteNumber(st.rated_kw) ? st.rated_kw : null;
    const avail = isFiniteNumber(st.available_kw) ? st.available_kw : null;
    const alloc = isFiniteNumber(st.allocated_kw) ? st.allocated_kw : null;
    const isOutage = avail !== null && avail <= 0.01;
    const isDerated = !isOutage && avail !== null && rated !== null && avail < rated - 0.01;
    const isAiAffected = affectedSiteSet.has(st.station_id);
    const locName = labelMap.get(st.station_id) || st.station_id;

    const card = document.createElement("article");
    card.className = `station-card${isOutage ? " is-outage" : (isDerated ? " is-derated" : "")}`;

    const head = document.createElement("div");
    head.className = "station-head";
    const name = document.createElement("span");
    name.className = "station-name";
    name.textContent = locName;
    if (locName !== st.station_id) {
      const idSub = document.createElement("span");
      idSub.className = "station-id-sub mono";
      idSub.textContent = `(${st.station_id})`;
      name.appendChild(idSub);
    }

    const badges = document.createElement("div");
    badges.className = "badge-group";
    if (isAiAffected) {
      const aiPill = document.createElement("span");
      aiPill.className = "pill pill-selected";
      aiPill.textContent = "AI AFFECTED";
      badges.appendChild(aiPill);
    }
    const statePill = document.createElement("span");
    if (isOutage) {
      statePill.className = "pill pill-bad";
      statePill.textContent = "OUTAGE · 0 kW";
    } else if (isDerated) {
      statePill.className = "pill pill-warn";
      statePill.textContent = "DERATED";
    } else {
      statePill.className = "pill pill-ok";
      statePill.textContent = "NOMINAL";
    }
    badges.appendChild(statePill);
    head.append(name, badges);

    const pLine = document.createElement("div");
    pLine.className = "station-power-line mono";
    const pStrong = document.createElement("strong");
    pStrong.textContent = `Allocated ${formatKw(alloc)} / ${formatKw(avail)} kW`;
    const pRated = document.createElement("span");
    pRated.textContent = `Rated ${formatKw(rated)} kW`;
    pLine.append(pStrong, pRated);

    const bar = document.createElement("div");
    bar.className = "sbar";
    bar.setAttribute("aria-hidden", "true");
    const availBar = document.createElement("div");
    availBar.className = "sbar-avail";
    availBar.style.width = rated && rated > 0 && avail !== null ? `${Math.max(0, Math.min(100, (avail / rated) * 100))}%` : "0%";
    const allocBar = document.createElement("div");
    allocBar.className = "sbar-alloc";
    allocBar.style.width = rated && rated > 0 && alloc !== null ? `${Math.max(0, Math.min(100, (alloc / rated) * 100))}%` : "0%";
    bar.append(availBar, allocBar);

    const vGrid = document.createElement("div");
    vGrid.className = "veh-grid";

    for (const v of stVehicles) {
      const chargingKw = isFiniteNumber(v.charging_kw) ? v.charging_kw : 0;
      const activeCharging = runRunning && v.status === "present" && chargingKw > 0.01;
      const rem = isFiniteNumber(v.remaining_kwh) ? v.remaining_kwh : null;

      let vClass = "veh-scheduled";
      let statusLabel = "SCHEDULED";
      if (v.status === "departed") {
        if (rem !== null && rem > 1e-6) {
          vClass = "veh-unmet";
          statusLabel = "DEPARTED · UNMET";
        } else {
          vClass = "veh-departed";
          statusLabel = "DEPARTED";
        }
      } else if (v.status === "present") {
        if (activeCharging) {
          vClass = "veh-charging";
          statusLabel = "CHARGING";
        } else if (rem !== null && rem <= 1e-6) {
          vClass = "veh-departed";
          statusLabel = "NEEDS MET";
        } else {
          vClass = "veh-queued";
          statusLabel = runRunning ? "QUEUED" : "PRESENT";
        }
      }

      const vCard = document.createElement("div");
      vCard.className = `veh-card ${vClass}`;

      const vTop = document.createElement("div");
      vTop.className = "veh-top";
      const vIdWrap = document.createElement("span");
      vIdWrap.className = "veh-id-wrap mono";
      vIdWrap.append(createVehicleSvg(v.vehicle_id || "?", statusLabel));
      const vIdText = document.createElement("span");
      vIdText.textContent = v.vehicle_id || "--";
      vIdWrap.appendChild(vIdText);

      const vPill = document.createElement("span");
      vPill.className = "veh-status-pill mono";
      vPill.textContent = statusLabel;
      vTop.append(vIdWrap, vPill);

      const stats = document.createElement("div");
      stats.className = "veh-stats mono";
      const dispRate = activeCharging ? formatKw(chargingKw) : "0";
      stats.textContent = `${dispRate} kW · ${formatNum(v.delivered_kwh, 1)} / ${formatNum(v.required_kwh, 1)} kWh`;

      const sub = document.createElement("div");
      sub.className = "veh-sub mono";
      sub.textContent = `Rem ${formatNum(v.remaining_kwh, 1)} kWh · ${formatUtcHm(v.arrival_at)}–${formatUtcHm(v.departure_at)}`;

      vCard.append(vTop, stats, sub);
      if (v.status !== "departed" && atRiskSet.has(v.vehicle_id)) {
        const riskTag = document.createElement("span");
        riskTag.className = "veh-risk-tag mono";
        riskTag.textContent = "▲ FORECAST AT RISK";
        vCard.appendChild(riskTag);
      }

      vGrid.appendChild(vCard);
    }

    card.append(head, pLine, bar, vGrid);
    el.stationsGrid.appendChild(card);
  }
}

function renderDecisionCandidates(s, evalDec) {
  const dec = s && s.decision ? s.decision : null;
  for (const cid of ["equal-share", "earliest-departure"]) {
    const box = document.getElementById(`cand-${cid}`);
    const badge = document.getElementById(`cand-${cid}-badge`);
    const metrics = document.getElementById(`cand-${cid}-metrics`);
    const cand = findDecisionCandidate(dec, cid);
    const isSelected = Boolean(evalDec.candidate && evalDec.candidate.candidate_id === cid);
    const isHistoricalSelection = isSelected && evalDec.kind === "approved_historical";

    box.classList.toggle("is-selected", isSelected && !isHistoricalSelection);
    if (!cand) {
      badge.className = "pill pill-muted";
      badge.textContent = "--";
      metrics.textContent = "No forecast candidates loaded.";
      continue;
    }

    if (isHistoricalSelection) {
      badge.className = "pill pill-muted";
      badge.textContent = "HISTORICAL APPROVAL";
    } else if (isSelected) {
      badge.className = "pill pill-selected";
      badge.textContent = "SELECTED";
    } else if (cand.feasible === true) {
      badge.className = "pill pill-ok";
      badge.textContent = "FEASIBLE";
    } else if (cand.feasible === false) {
      badge.className = "pill pill-bad";
      badge.textContent = "INFEASIBLE";
    } else {
      badge.className = "pill pill-muted";
      badge.textContent = "--";
    }

    const unmetTotal = sumUnmetMap(cand.unmet_kwh_at_deadlines);
    const impactedCount = cand.unmet_kwh_at_deadlines && typeof cand.unmet_kwh_at_deadlines === "object"
      ? Object.values(cand.unmet_kwh_at_deadlines).filter((v) => isFiniteNumber(v) && v > 1e-6).length
      : null;
    const onTimeStr = isFiniteNumber(cand.on_time_count) ? `${cand.on_time_count} on-time` : "-- on-time";
    const unmetStr = unmetTotal !== null ? `${formatNum(unmetTotal, 2)} kWh forecast unmet` : "-- kWh unmet";
    const impStr = impactedCount !== null ? `${impactedCount} impacted` : "-- impacted";
    metrics.textContent = `${onTimeStr} · ${unmetStr} · ${impStr}`;
  }
}

function renderAiAndHistory(s, evalDec) {
  const dec = s && s.decision ? s.decision : null;
  const risk = s && s.risk ? s.risk : null;
  const budget = s && s.budget ? s.budget : null;

  if (!s || !s.run_id) {
    el.riskMaterialPill.className = "pill pill-muted";
    el.riskMaterialPill.textContent = "RISK: --";
    el.decisionVersionTag.textContent = "DECISION VER: --";
  } else {
    const material = Boolean(risk && risk.material);
    el.riskMaterialPill.className = `pill ${material ? "pill-warn" : "pill-ok"}`;
    el.riskMaterialPill.textContent = material ? "MATERIAL RISK (FORECAST)" : "NO MATERIAL RISK";
    el.decisionVersionTag.textContent = `DECISION VER: ${dec && isFiniteNumber(dec.input_version) ? `v${dec.input_version}` : "--"}`;
  }

  const toneMap = {
    empty: "state-idle",
    none: "state-idle",
    queued: "state-waiting",
    in_flight: "state-waiting",
    ready: "state-ready",
    approved: "state-ready",
    approved_historical: "state-idle",
    invalid: "state-error",
    timeout: "state-error",
    failed: "state-error",
    stale: "state-error",
    budget_exhausted: "state-error",
  };
  el.decisionBanner.className = `decision-banner ${toneMap[evalDec.kind] || "state-idle"}`;
  el.decisionBanner.textContent = evalDec.label;

  const detailMap = {
    empty: "Start a run to monitor deterministic risk triggers and event-driven Confluent agent recommendations.",
    none: "Operating on deterministic baseline rule. AI is only triggered when a capacity drop creates material forecast risk.",
    queued: "A material capacity drop queued an immutable context snapshot for the Confluent agent.",
    in_flight: "Waiting for a real Confluent streaming agent response. Baseline continues uninterrupted.",
    ready: "Validated against current input_version, feasibility, and policy ranking. Review forecast metrics before approving.",
    approved: "Approved rule matches active_rule_id and is currently applied in simulation.",
    approved_historical: `Active operating rule is ${ruleLabel(s && s.active_rule_id)} (${(s && s.active_rule_id) || "--"}). The v${(dec && dec.input_version) ?? "--"} approval for ${ruleLabel(dec && dec.selected_candidate_id)} is retained below as a historical receipt after fallback or run completion.`,
    invalid: "Agent response failed schema, feasibility, or policy validation. Baseline continues; approval locked.",
    timeout: "Cloud agent request timed out; the reserved call slot was consumed conservatively. Baseline continues.",
    failed: "Cloud agent request failed. Baseline continues; no recommendation was fabricated.",
    stale: "Decision version no longer matches current input_version or constraints. Approval remains locked.",
    budget_exhausted: "All 6 AI call reservations have been spent for this run. Deterministic baseline continues without fabricating recommendations.",
  };
  el.decisionDetail.textContent = detailMap[evalDec.kind] || "Inspect current decision state.";

  const labelMap = stationLabelMap(s);
  el.decStatusVal.textContent = dec ? (dec.status || "--") : (s ? "none" : "--");
  el.decVerVal.textContent = s
    ? `${dec && isFiniteNumber(dec.input_version) ? `v${dec.input_version}` : "--"} / v${s.input_version ?? "--"}`
    : "--";
  el.decCandidateVal.textContent = dec && dec.selected_candidate_id ? dec.selected_candidate_id : "--";
  const atRisk = risk && Array.isArray(risk.at_risk_vehicle_ids) ? risk.at_risk_vehicle_ids : null;
  el.decAtRiskVal.textContent = atRisk === null ? "--" : (atRisk.length ? atRisk.join(", ") : "None");
  el.decAffectedSitesVal.textContent = dec ? formatAffectedSites(dec.affected_station_ids, labelMap) : "--";

  renderDecisionCandidates(s, evalDec);

  // Plain-text explanation only (never HTML or raw response)
  if (dec && (dec.status === "ready" || dec.status === "approved") && typeof dec.explanation === "string" && dec.explanation.trim()) {
    el.explanationText.textContent = dec.explanation.trim();
    el.explanationBox.classList.remove("hidden");
  } else {
    el.explanationBox.classList.add("hidden");
    el.explanationText.textContent = "";
  }

  // Controls
  const approveEnabled = canApproveDay(s, evalDec);
  el.btnStart.disabled = Boolean(appState.inFlightMutation);
  el.btnResume.disabled = Boolean(!s || s.status !== "paused" || appState.inFlightMutation);
  el.btnRefresh.disabled = Boolean(!appState.runId || appState.inFlightMutation);
  el.btnApprove.disabled = !approveEnabled;

  if (evalDec.kind === "approved_historical") {
    el.approvalGateHint.textContent = `Retained historical receipt from v${(dec && dec.input_version) ?? "--"}; current active rule is ${ruleLabel(s && s.active_rule_id)}. Approval unlocks only when a new current-version recommendation is ready.`;
  } else if (dec && dec.approval) {
    el.approvalGateHint.textContent = "This decision version is approved and currently active in simulation.";
  } else if (appState.refreshFailed) {
    el.approvalGateHint.textContent = "Approval disabled while state refresh has an error. Click Refresh state first.";
  } else if (approveEnabled) {
    el.approvalGateHint.textContent = "Current-version recommendation is validated and feasible. You may approve in simulation.";
  } else {
    el.approvalGateHint.textContent = "Approval unlocks only for a current-version, feasible, policy-validated ready recommendation.";
  }

  // Receipt
  const receipt = dec && dec.approval ? dec.approval : null;
  if (receipt && receipt.approval_id) {
    const isHistoricalReceipt = evalDec.kind === "approved_historical";
    el.receiptBox.className = isHistoricalReceipt ? "receipt-box" : "receipt-box approved";
    el.receiptBadge.className = isHistoricalReceipt ? "pill pill-muted" : "pill pill-ok";
    el.receiptBadge.textContent = isHistoricalReceipt
      ? (receipt.simulated === true ? "HISTORICAL · SIMULATED" : "HISTORICAL")
      : (receipt.simulated === true ? "ACTIVE · SIMULATED" : "RECORDED");
    el.receiptEmptyText.classList.add("hidden");
    el.receiptDetails.classList.remove("hidden");
    el.receiptId.textContent = receipt.approval_id;
    el.receiptVersion.textContent = isFiniteNumber(receipt.input_version) ? `v${receipt.input_version}` : "--";
    el.receiptCandidate.textContent = receipt.selected_candidate_id || "--";
    el.receiptMode.textContent = receipt.simulated === true ? "simulated: true" : String(receipt.simulated);
    el.receiptAffectedSites.textContent = formatAffectedSites(receipt.affected_station_ids, labelMap);
  } else {
    el.receiptBox.className = "receipt-box empty";
    el.receiptBadge.className = "pill pill-muted";
    el.receiptBadge.textContent = "NONE";
    el.receiptEmptyText.classList.remove("hidden");
    el.receiptDetails.classList.add("hidden");
  }

  // Budget & History
  const limit = budget && isFiniteNumber(budget.limit) ? budget.limit : 6;
  const used = budget && isFiniteNumber(budget.used) ? budget.used : 0;
  el.budgetPill.textContent = `${used} / ${limit} USED`;
  el.budgetPill.className = `pill mono ${budget && budget.exhausted ? "pill-bad" : "pill-muted"}`;

  el.historyList.textContent = "";
  const hist = s && Array.isArray(s.history) ? s.history : [];
  if (!hist.length) {
    const li = document.createElement("li");
    li.className = "history-empty";
    li.textContent = "No decision events recorded yet.";
    el.historyList.appendChild(li);
  } else {
    for (const item of [...hist].reverse()) {
      const li = document.createElement("li");
      const tSpan = document.createElement("span");
      tSpan.className = "hist-time mono";
      tSpan.textContent = `${formatUtcHm(item.at)} · v${item.input_version ?? "--"}`;

      const evSpan = document.createElement("span");
      evSpan.className = "hist-event mono";
      evSpan.textContent = item.event || "event";

      const mSpan = document.createElement("span");
      mSpan.className = "hist-meta mono";
      const parts = [];
      if (item.selected_candidate_id) parts.push(item.selected_candidate_id);
      if (Array.isArray(item.affected_station_ids) && item.affected_station_ids.length) {
        parts.push(item.affected_station_ids.map((id) => labelMap.get(id) || id).join("+"));
      }
      if (item.approval_id) parts.push(`ap:${formatShortId(item.approval_id)}`);
      mSpan.textContent = parts.join(" · ") || "--";

      li.append(tSpan, evSpan, mSpan);
      el.historyList.appendChild(li);
    }
  }
}

function renderSummary(s) {
  const sum = s && s.summary && typeof s.summary === "object" ? s.summary : null;
  if (!sum) {
    el.summaryStatusTag.textContent = s && s.status === "completed" ? "SUMMARY UNAVAILABLE" : "PENDING COMPLETION";
    el.summaryEmpty.classList.remove("hidden");
    el.summaryContent.classList.add("hidden");
    return;
  }

  el.summaryStatusTag.textContent = "COMPLETED · ACTUAL TOTALS";
  el.summaryEmpty.classList.add("hidden");
  el.summaryContent.classList.remove("hidden");

  el.sumOnTime.textContent = isFiniteNumber(sum.on_time_count) ? String(sum.on_time_count) : "--";
  el.sumMissed.textContent = isFiniteNumber(sum.missed_count) ? String(sum.missed_count) : "--";
  el.sumMissed.className = `mono ${isFiniteNumber(sum.missed_count) && sum.missed_count > 0 ? "metric-bad" : "metric-good"}`;
  el.sumDelivered.textContent = isFiniteNumber(sum.delivered_kwh) ? `${formatNum(sum.delivered_kwh, 2)} kWh` : "-- kWh";
  el.sumUnmet.textContent = isFiniteNumber(sum.unmet_kwh_at_departure) ? `${formatNum(sum.unmet_kwh_at_departure, 2)} kWh` : "-- kWh";
  el.sumUnmet.className = `mono ${isFiniteNumber(sum.unmet_kwh_at_departure) && sum.unmet_kwh_at_departure > 1e-6 ? "metric-bad" : "metric-good"}`;

  el.summaryStationBody.textContent = "";
  const labelMap = stationLabelMap(s);
  const byStation = sum.by_station && typeof sum.by_station === "object" ? sum.by_station : {};
  const keys = Object.keys(byStation).sort();
  for (const k of keys) {
    const row = byStation[k] || {};
    const tr = document.createElement("tr");
    const loc = labelMap.get(k);
    const stationDisplay = loc && loc !== k ? `${loc} (${k})` : k;
    const cells = [
      stationDisplay,
      isFiniteNumber(row.on_time_count) ? String(row.on_time_count) : "--",
      isFiniteNumber(row.missed_count) ? String(row.missed_count) : "--",
      isFiniteNumber(row.delivered_kwh) ? formatNum(row.delivered_kwh, 2) : "--",
      isFiniteNumber(row.unmet_kwh_at_departure) ? formatNum(row.unmet_kwh_at_departure, 2) : "--",
    ];
    for (const val of cells) {
      const td = document.createElement("td");
      td.className = "mono";
      td.textContent = val;
      tr.appendChild(td);
    }
    el.summaryStationBody.appendChild(tr);
  }
}

function render() {
  const s = appState.data;
  const evalDec = evaluateDecision(s);
  renderBanner();
  renderTopAndOverview(s);
  renderStationsAndVehicles(s);
  renderAiAndHistory(s, evalDec);
  renderSummary(s);
}

// ---- wiring ----

el.btnStart.addEventListener("click", handleStartDay);
el.btnResume.addEventListener("click", handleResumeDay);
el.btnRefresh.addEventListener("click", () => {
  appState.consecutivePollErrors = 0;
  return fetchRunState({ background: false });
});
el.btnRetry.addEventListener("click", handleRetry);
el.btnApprove.addEventListener("click", handleApproveDay);

document.addEventListener("visibilitychange", () => {
  if (document.hidden) {
    stopPolling();
  } else if (shouldPoll()) {
    fetchRunState({ background: true });
  }
});

window.addEventListener("pagehide", stopPolling);

render();
const initialRunParam = (window.location && typeof window.location.search === "string")
  ? new URLSearchParams(window.location.search).get("run_id")
  : null;
if (initialRunParam && initialRunParam.trim()) {
  appState.runId = initialRunParam.trim();
  fetchRunState({ background: false });
}
