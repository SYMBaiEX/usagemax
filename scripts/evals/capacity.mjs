import { createHash, randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { ConvexClient } from "convex/browser";
import { makeFunctionReference } from "convex/server";
import { buildSnapshotPlan } from "../../packages/cli/src/core.js";
import { requestCollectorStatus, requestSnapshot, requestTelemetrySmokeTest } from "../../packages/cli/src/transport.js";
import { buildSnapshotUploadRequests } from "../../packages/cli/src/upload.js";

import { localProfiles } from "./capacity-local.mjs";

const DAY = 86_400_000;
const MAX_VIEWERS = 50;
const STAGE_ERROR = "Require a dedicated HTTPS staging endpoint, matching ALLOWED_ORIGIN and CONFIRM=staging.";
const PRODUCTION = /(^|\.)(usagemax\.com|usagemax\.vercel\.app|rapid-rhinoceros-943\.convex\.(site|cloud))\.?$/i;

export function workload(env, local = false) {
  const integer = (name, fallback, min, max) => {
    const n = Number(env["USAGEMAX_LOADTEST_" + name] ?? fallback);
    if (!Number.isInteger(n) || n < min || n > max) throw new Error(`${name} must be ${min}–${max}.`);
    return n;
  };
  const attempts = integer("ATTEMPTS", 1, 1, 3);
  const mode = env.USAGEMAX_LOADTEST_MODE ?? (local ? "local" : "snapshots");
  if (local) {
    if (mode !== "local") throw new Error("Do not mix staging modes with --local.");
    const scenarios = integer("REQUESTS", 20, 1, 1000);
    const profiles = new Set(localProfiles(scenarios)).size;
    const localMixed = integer("LOCAL_MIXED", 0, 0, 1) === 1;
    const imports = localMixed ? Math.ceil(scenarios / 20) : Math.floor(scenarios / 10);
    return {
      mode, attempts, scenarios, concurrency: integer("CONCURRENCY", 2, 1, 50),
      localMixed, imports, rows: scenarios + imports * (localMixed ? 269 : 13),
      spreadSeconds: integer("SPREAD_SECONDS", 0, 0, 1800),
      httpBudget: integer("HTTP_BUDGET", 250, 1, 10_000),
      localHttpRequests: scenarios + profiles * 2, profiles, viewers: Math.min(20, profiles),
      legacyDashboard: env.USAGEMAX_LOADTEST_LEGACY_DASHBOARD === "1",
    };
  }
  if (!["mixed", "snapshots", "telemetry"].includes(mode)) throw new Error("Unknown workload mode.");
  const mixed = mode === "mixed";
  const scenarios = integer("REQUESTS", 20, 1, 5000);
  const concurrency = integer("CONCURRENCY", 2, 1, mixed ? 50 : 25);
  const spreadSeconds = integer("SPREAD_SECONDS", mixed ? 900 : 0, 0, 1800);
  const imports = mixed ? integer("IMPORTS", Math.ceil(scenarios / 20), 0, scenarios) : 0;
  // Three sources per day for 90 days, including the latest day.
  const rows = mixed ? imports * 270 + scenarios - imports : mode === "snapshots" ? scenarios * 101 : 0;
  if (mixed && rows > 20_000) throw new Error("Mixed workloads are limited to 20,000 synthetic model rows.");
  const httpBudget = integer("HTTP_BUDGET", 250, 1, 25_000);
  return { mode, attempts, scenarios, concurrency, spreadSeconds, imports, rows, httpBudget };
}

export function stagingTarget(env, plan) {
  let endpoint;
  try { endpoint = new URL(env.USAGEMAX_LOADTEST_URL); } catch { throw new Error(STAGE_ERROR); }
  const path = plan.mode === "telemetry" ? "/v1/telemetry/llm" : "/v2/usage/snapshots";
  if (endpoint.protocol !== "https:" || endpoint.username || endpoint.password || endpoint.search || endpoint.hash
    || PRODUCTION.test(endpoint.hostname) || endpoint.hostname.endsWith(".")
    || ![path, "/api" + path].includes(endpoint.pathname) || env.USAGEMAX_LOADTEST_CONFIRM !== "staging"
    || env.USAGEMAX_LOADTEST_ALLOWED_ORIGIN !== endpoint.origin) throw new Error(STAGE_ERROR);
  const convex = env.USAGEMAX_LOADTEST_CONVEX_URL;
  if (plan.mode === "mixed" && (!/^https:\/\/[a-z0-9-]+\.convex\.cloud$/.test(convex ?? "")
    || convex !== env.USAGEMAX_LOADTEST_ALLOWED_CONVEX_ORIGIN || PRODUCTION.test(new URL(convex).hostname)
    || (endpoint.hostname.endsWith(".convex.site") && endpoint.hostname !== new URL(convex).hostname.replace(/\.cloud$/, ".site")))) {
    throw new Error("Mixed runs require a matching staging CONVEX_URL and ALLOWED_CONVEX_ORIGIN.");
  }
  return { endpoint: endpoint.href, convex, status: endpoint.href.replace(/v2\/usage\/snapshots$/, "v1/devices/status") };
}

export function validateCollectors(collectors, plan) {
  if (!Array.isArray(collectors) || !collectors.length || collectors.length > 5000
    || collectors.some(c => !/^umx_[a-f0-9]{64}$/.test(c?.token ?? "")
      || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(c?.deviceId ?? ""))) {
    throw new Error("Supply dedicated staging token and installation UUID pairs.");
  }
  if (plan.mode !== "mixed") return [];
  const viewers = collectors.filter(c => c.viewerToken);
  const profiles = new Set(viewers.map(c => c.profile));
  if (collectors.length !== plan.scenarios || new Set(collectors.map(c => c.token)).size !== collectors.length
    || new Set(collectors.map(c => c.deviceId.toLowerCase())).size !== collectors.length) {
    throw new Error("Mixed mode requires a distinct collector and device for every scenario.");
  }
  if (viewers.length > MAX_VIEWERS || viewers.some(c => !/^[\w-]+\.[\w-]+\.[\w-]+$/.test(c.viewerToken))
    || collectors.some(c => !/^[a-z0-9-]{1,39}$/.test(c.profile ?? "") || !profiles.has(c.profile))) {
    throw new Error("Supply a staging dashboard viewer JWT for every profile, up to 50 viewers total.");
  }
  return viewers;
}

// Use the real CLI chunking, manifest hashes and upload journal. A unique source
// per campaign avoids overwriting earlier runs while contending within a profile.
function scenario(plan, campaign, index, now) {
  const runId = campaign + ":" + index;
  if (plan.mode === "telemetry") return { runId, operations: [{ operation: "telemetry" }], rows: 0, tokens: 0, cost: 0, chunks: 0 };
  const local = plan.mode === "local" && !plan.localMixed;
  const wide = plan.mode === "snapshots";
  const replay = wide || local;
  const history = local ? index % 10 === 9 : index < plan.imports;
  const sourceCount = history && !local ? 3 : 1;
  const source = "loadtest-" + campaign + (wide ? "-" + index : "");
  const daily = Array.from({ length: history ? (local ? 14 : 90) : 1 }, (_, day) => ({
    period: new Date(now - day * DAY).toISOString().slice(0, 10),
    agents: Array.from({ length: sourceCount }, (_, s) => ({
      agent: source + "-" + s,
      modelBreakdowns: Array.from({ length: wide ? 101 : 1 }, (_, model) => ({
        modelName: "synthetic-" + model, inputTokens: wide ? 1 : local ? 10 : 1000 + index, cost: wide ? 0 : 0.001,
      })),
    })),
  }));
  const full = history || replay;
  const { partitions } = buildSnapshotPlan({ daily }, {}, { full, bootstrap: full, complete: true, runId, revision: now + index });
  const begin = {
    runId, mode: full ? "full" : "incremental", partitionCount: partitions.length, sourceCount,
    inventoryComplete: true, inventoryErrors: 0, inventoryTruncated: false,
  };
  const sessions = replay ? [] : [{ source: source + "-0", sessionKey: createHash("sha256").update(runId).digest("hex") }];
  const { requests } = buildSnapshotUploadRequests({ runId, begin, sessions, partitions });
  const operations = requests.flatMap(r => replay && r.operation !== "begin" ? [r, { ...r, replay: true }] : [r]);
  const rows = partitions.flatMap(p => p.rows);
  return {
    runId, operations, rows: rows.length, chunks: partitions.length,
    tokens: rows.reduce((n, r) => n + r.current.totalTokens, 0),
    cost: rows.reduce((n, r) => n + r.current.costMicros, 0),
  };
}

export function preview(plan) {
  // Build one real upload of each distinct shape without retaining 1,000 journals.
  const shapes = plan.mode === "local" && !plan.localMixed ? [[9, plan.imports], [0, plan.scenarios - plan.imports]]
    : [[0, plan.imports], [plan.imports, plan.scenarios - plan.imports]];
  const preflight = plan.mode === "mixed" ? plan.scenarios : 0;
  let plannedHttpRequests = preflight + (plan.localHttpRequests ?? 0), chunks = 0;
  for (const [index, count] of shapes) {
    if (!count) continue;
    const sample = scenario(plan, randomUUID(), index, Date.now());
    plannedHttpRequests += sample.operations.length * count;
    chunks += sample.chunks * count;
  }
  return {
    ...plan, plannedHttpRequests, collectorPreflightRequests: preflight, snapshotChunks: chunks,
    withinHttpBudget: plannedHttpRequests <= plan.httpBudget,
    retryBudget: plan.attempts > 1 ? Math.max(0, plan.httpBudget - plannedHttpRequests) : 0,
    ...(plan.mode === "snapshots" ? { modelsPerSnapshot: 101 } : {}),
    ...(plan.mode === "mixed" ? { requiredCollectors: plan.scenarios, viewerLimit: MAX_VIEWERS, subscriptionsPerViewer: 2 } : {}),
  };
}

function percentiles(values) {
  values.sort((a, b) => a - b);
  const p = q => values[Math.ceil(values.length * q) - 1] ?? null;
  return { count: values.length, p50: p(0.5), p95: p(0.95), p99: p(0.99), max: p(1) };
}

function observeDashboard(client, config, endDay, stop, local, legacy) {
  const started = Date.now();
  const state = { profile: config.profile, updates: 0, bytes: 0, observed: {}, started };
  const observe = async () => {
    if (local) local.authenticate(client, config.profile);
    else {
      client.setAuth(async () => config.viewerToken);
      const session = await client.query(makeFunctionReference("account:session"), {});
      if (session?.profile?.handle !== state.profile) throw new Error("Viewer profile mismatch");
    }
    const queries = legacy ? ["dashboard"] : ["dashboardLatest", "dashboardHistory"];
    await Promise.all(queries.map(name => new Promise(resolve => {
      const args = name === "dashboardLatest" ? { endDay } : { endDay, days: local?.days ?? 90 };
      client.onUpdate(makeFunctionReference("personal:" + name), args, result => {
        const value = result?.current;
        if (!Number.isSafeInteger(value?.totalTokens) || !Number.isSafeInteger(value.costMicros ?? 0) || value.truncated) {
          stop("incomplete_dashboard");
          return;
        }
        state.updates++;
        state.bytes += Buffer.byteLength(JSON.stringify(result));
        state.observed[name] = { tokens: value.totalTokens, cost: value.costMicros ?? 0 };
        state.lastUpdate = Date.now();
        resolve();
      }, () => stop("dashboard_error"));
    })));
    state.initialMs = Date.now() - started;
    state.baseline = dashboardTotal(state);
  };
  void observe().catch(() => stop("viewer_preflight_failed"));
  return state;
}

function dashboardTotal({ observed }) {
  if (observed.dashboard) return observed.dashboard;
  const { dashboardLatest: latest, dashboardHistory: history } = observed;
  return { tokens: latest.tokens + history.tokens, cost: latest.cost + history.cost };
}

function matches(viewer, expected) {
  if (!viewer.baseline || !expected) return false;
  const current = dashboardTotal(viewer);
  return current.tokens - viewer.baseline.tokens === expected.tokens && current.cost - viewer.baseline.cost === expected.cost;
}

export async function runCampaign(plan, target, collectors, {
  local = null,
  fetchImpl = fetch,
  connect = url => new ConvexClient(url, { expectAuth: !local, logger: false }),
  settleMs = 15_000,
} = {}) {
  const forecast = preview(plan);
  if (!forecast.withinHttpBudget) throw new Error("Planned requests exceed HTTP_BUDGET. Review --dry-run first.");
  const viewers = local ? local.viewers : validateCollectors(collectors, plan);
  const clients = [], dashboards = [], latencies = [], durations = [], delays = [];
  const byOperation = new Map(), statuses = new Map(), expected = new Map();
  const campaign = randomUUID(), now = Date.now();
  const endDay = new Date(now).toISOString().slice(0, 10);
  const histories = [], incremental = [];
  let verifiedProfiles;
  let sent = 0, completed = 0, failed = 0, uploadBytes = 0, downloadBytes = 0, addedTokens = 0;
  const signupRetries = local?.signupRetries ?? 0;
  let retries = 0, firstAttemptErrors = 0;
  let abortReason = null, started = now, ended = now;
  const controller = new AbortController();
  function stop(reason) {
    abortReason ??= reason;
    controller.abort();
  }
  const deadline = setTimeout(() => stop("timeout"), 180_000 + plan.spreadSeconds * 1000);
  const measured = (operation, attempt = { count: 0 }) => async (url, options) => {
    const retry = attempt.count++ > 0;
    if (abortReason || (retry && retries + signupRetries >= forecast.retryBudget)
      || sent + signupRetries >= plan.httpBudget - (plan.localHttpRequests ?? 0)) {
      stop("http_budget");
      throw new Error("Stopped");
    }
    if (retry) retries++;
    sent++;
    const start = Date.now();
    uploadBytes += Buffer.byteLength(options.body ?? "");
    let status = "network_error";
    try {
      const signal = AbortSignal.any([controller.signal, options.signal]);
      const response = await fetchImpl(url, { ...options, redirect: "error", signal });
      status = response.status;
      if ([401, 403, 429].includes(status)) stop("http_" + status);
      const body = await response.arrayBuffer();
      downloadBytes += body.byteLength;
      return new Response(body, { status, headers: response.headers });
    } finally {
      if (!retry && !(status >= 200 && status < 300)) firstAttemptErrors++;
      statuses.set(status, (statuses.get(status) ?? 0) + 1);
      const elapsed = Date.now() - start;
      latencies.push(elapsed);
      if (!byOperation.has(operation)) byOperation.set(operation, []);
      byOperation.get(operation).push(elapsed);
    }
  };
  async function pool(task) {
    let next = 0;
    async function worker() {
      while (!abortReason && next < plan.scenarios) await task(next++);
    }
    await Promise.all(Array.from({ length: plan.concurrency }, worker));
  }
  async function waitUntil(check) {
    const until = Date.now() + settleMs;
    while (!abortReason && !check() && Date.now() < until) await sleep(50);
    return !abortReason && check();
  }
  try {
    if (viewers.length) {
      if (!local) await pool(async index => {
        const config = collectors[index];
        const response = await requestCollectorStatus(target.status, config, { fetchImpl: measured("preflight") }).catch(() => null);
        if (!response?.body?.ingestAuthorized || response.httpStatus !== 200 || response.body.profileHandle !== config.profile) {
          stop("collector_preflight_failed");
        }
      });
      for (const viewer of viewers) {
        if (abortReason) break;
        const client = connect(target.convex);
        clients.push(client);
        dashboards.push(observeDashboard(client, viewer, endDay, stop, local, plan.legacyDashboard));
      }
      if (!await waitUntil(() => dashboards.every(v => v.baseline))) stop("viewer_timeout");
    }
    started = Date.now();
    await pool(async index => {
      const due = started + Math.floor(index * plan.spreadSeconds * 1000 / plan.scenarios);
      if (due > Date.now()) await sleep(due - Date.now(), undefined, { signal: controller.signal }).catch(() => {});
      if (abortReason) return;
      const config = collectors[index % collectors.length], start = Date.now();
      delays.push(Math.max(0, start - due));
      const job = scenario(plan, campaign, index, now);
      try {
        for (const { operation, payload, replay } of job.operations) {
          if (operation === "telemetry") {
            const result = await requestTelemetrySmokeTest(target.endpoint, config, { fetchImpl: measured(operation), eventId: job.runId });
            if (!result.ok) throw new Error("Telemetry rejected");
            continue;
          }
          const attempt = { count: 0 };
          const result = await requestSnapshot(target.endpoint, config, operation, payload, {
            fetchImpl: measured(operation, attempt), attempts: plan.attempts,
            sleep: ms => sleep(ms, undefined, { signal: controller.signal }),
          });
          // A retry can observe any already committed prefix of a lost response.
          const fresh = !replay && attempt.count === 1;
          if ((operation === "partitions" && (!Number.isInteger(result.replays) || result.replays < 0
            || result.replays > payload.partitions.length || (replay && result.replays !== payload.partitions.length)
            || (fresh && result.replays !== 0)))
            || (operation === "complete" && (result.changedRows !== job.rows || result.correctionRows !== 0
              || typeof result.replay !== "boolean" || (replay && !result.replay) || (fresh && result.replay)))) {
            stop("receipt_mismatch");
            throw new Error("Receipt mismatch");
          }
        }
        const total = expected.get(config.profile) ?? { tokens: 0, cost: 0, devices: 0 };
        total.tokens += job.tokens;
        total.cost += job.cost;
        total.devices++;
        total.completedAt = Date.now();
        expected.set(config.profile, total);
        addedTokens += job.tokens;
        completed++;
      } catch {
        if (++failed >= 5) stop("failure_limit");
      } finally {
        const ms = Date.now() - start;
        durations.push(ms);
        if (viewers.length) (job.rows > 1 ? histories : incremental).push(ms);
      }
    });
    ended = Date.now();
    if (viewers.length && !failed && !await waitUntil(() => dashboards.every(v => matches(v, expected.get(v.profile))))) {
      stop("accounting_mismatch");
    }
    if (local && !abortReason && !failed) {
      verifiedProfiles = await local.verify(expected, endDay);
      if (verifiedProfiles !== expected.size) stop("profile_mismatch");
    }
  } finally {
    clearTimeout(deadline);
    await Promise.allSettled(clients.map(c => c.close()));
  }
  const verified = dashboards.filter(v => matches(v, expected.get(v.profile)));
  const durationMs = ended - started;
  return {
    ...forecast, campaign, collectors: collectors.length, completed, failed, skipped: plan.scenarios - completed - failed,
    abortReason, firstAttemptErrors, retries, signupRetries, durationMs, elapsedIncludingPreflightMs: Date.now() - now,
    completedPerSecond: durationMs ? completed * 1000 / durationMs : null,
    networkRequestsSent: sent + (local?.requests() ?? 0), verifiedProfiles, statuses: Object.fromEntries(statuses), uploadBytes, downloadBytes,
    httpLatencyMs: percentiles(latencies), scenarioLatencyMs: percentiles(durations), launchDelayMs: percentiles(delays),
    operationLatencyMs: Object.fromEntries(Array.from(byOperation, ([name, values]) => [name, percentiles(values)])),
    expectedAddedTokensForSuccessfulScenarios: addedTokens,
    accountingVerified: Boolean(!abortReason && !failed && viewers.length && verified.length === viewers.length),
    ...(viewers.length ? {
      historyLatencyMs: percentiles(histories), incrementalLatencyMs: percentiles(incremental),
      profiles: new Set(collectors.map(c => c.profile)).size,
      largestCompletedProfile: Math.max(0, ...Array.from(expected.values(), t => t.devices)),
      viewers: viewers.length, reconciledViewers: verified.length,
      dashboardUpdates: dashboards.reduce((n, v) => n + v.updates, 0),
      dashboardPayloadBytes: dashboards.reduce((n, v) => n + v.bytes, 0),
      dashboardReadyMs: percentiles(dashboards.filter(v => v.baseline).map(v => v.initialMs)),
      finalConvergenceMs: percentiles(verified.map(v => Math.max(0, v.lastUpdate - expected.get(v.profile).completedAt))),
    } : {}),
  };
}
