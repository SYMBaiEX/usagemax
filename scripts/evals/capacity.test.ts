// @vitest-environment node

import { randomUUID } from "node:crypto";
import type { ConvexClient } from "convex/browser";
import { getFunctionName, type FunctionReference } from "convex/server";
import { describe, expect, test, vi } from "vitest";
import { LOCAL, provisionLocal } from "./capacity-local.mjs";
import { preview, runCampaign, stagingTarget, validateCollectors, workload } from "./capacity.mjs";

const env = {
  USAGEMAX_LOADTEST_URL: "https://stage.example.test/api/v2/usage/snapshots",
  USAGEMAX_LOADTEST_ALLOWED_ORIGIN: "https://stage.example.test",
  USAGEMAX_LOADTEST_CONVEX_URL: "https://synthetic-stage-123.convex.cloud",
  USAGEMAX_LOADTEST_ALLOWED_CONVEX_ORIGIN: "https://synthetic-stage-123.convex.cloud",
  USAGEMAX_LOADTEST_CONFIRM: "staging",
  USAGEMAX_LOADTEST_MODE: "mixed",
  USAGEMAX_LOADTEST_REQUESTS: "2",
  USAGEMAX_LOADTEST_SPREAD_SECONDS: "0",
};
const plan = workload(env);
const target = stagingTarget(env, plan);
const collectors = [
  { token: "umx_" + "a".repeat(64), deviceId: randomUUID(), profile: "test-team", viewerToken: "mock.viewer.jwt" },
  { token: "umx_" + "b".repeat(64), deviceId: randomUUID(), profile: "test-team" },
];

describe("capacity controls", () => {
  test("counts the real CLI batches before opening a connection", () => {
    expect(preview(workload({}))).toMatchObject({ scenarios: 20, plannedHttpRequests: 100, snapshotChunks: 40 });
    expect(preview(workload({ ...env, USAGEMAX_LOADTEST_REQUESTS: "1000" }))).toMatchObject({
      imports: 50, snapshotChunks: 14450, rows: 14450, plannedHttpRequests: 5650, withinHttpBudget: false,
    });
    expect(preview(workload({ USAGEMAX_LOADTEST_REQUESTS: "1000" }, true))).toMatchObject({
      profiles: 910, viewers: 20, imports: 100, snapshotChunks: 2300, plannedHttpRequests: 7820, withinHttpBudget: false,
    });
    expect(preview(workload({ USAGEMAX_LOADTEST_REQUESTS: "1000", USAGEMAX_LOADTEST_LOCAL_MIXED: "1" }, true))).toMatchObject({
      profiles: 910, viewers: 20, imports: 50, snapshotChunks: 14450, rows: 14450, plannedHttpRequests: 7470,
    });
  });

  test("limits users, rows, workers, requests and time before any traffic", async () => {
    expect(() => workload({ ...env, USAGEMAX_LOADTEST_CONCURRENCY: "51" })).toThrow("CONCURRENCY");
    expect(() => workload({ USAGEMAX_LOADTEST_CONCURRENCY: "26" })).toThrow("CONCURRENCY");
    expect(() => workload({ ...env, USAGEMAX_LOADTEST_REQUESTS: "5000" })).toThrow("model rows");
    expect(() => workload({ ...env, USAGEMAX_LOADTEST_SPREAD_SECONDS: "-1" })).toThrow("SPREAD_SECONDS");
    const fetchImpl = vi.fn<typeof fetch>();
    await expect(runCampaign({ ...plan, httpBudget: 4 }, target, collectors, { fetchImpl })).rejects.toThrow("HTTP_BUDGET");
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  test("won't target production, unexpected paths, unpinned origins or mixed deployments", () => {
    for (const origin of ["https://usagemax.com", "https://www.usagemax.com.", "https://rapid-rhinoceros-943.convex.site",
      "https://other-stage-123.convex.site", "http://stage.example.test", "https://user@stage.example.test"]) {
      expect(() => stagingTarget({
        ...env, USAGEMAX_LOADTEST_URL: origin + "/api/v2/usage/snapshots", USAGEMAX_LOADTEST_ALLOWED_ORIGIN: origin,
      }, plan)).toThrow();
    }
    expect(() => stagingTarget({ ...env, USAGEMAX_LOADTEST_CONFIRM: "" }, plan)).toThrow();
    expect(() => stagingTarget({ ...env, USAGEMAX_LOADTEST_URL: env.USAGEMAX_LOADTEST_URL + "?bad" }, plan)).toThrow();
    expect(() => stagingTarget({ ...env, USAGEMAX_LOADTEST_ALLOWED_CONVEX_ORIGIN: "" }, plan)).toThrow();
    expect(() => stagingTarget({ ...env, USAGEMAX_LOADTEST_ALLOWED_ORIGIN: "" }, plan)).toThrow();
    expect(target.status).toBe("https://stage.example.test/api/v1/devices/status");
  });

  test("requires isolated local provisioning and refuses hosted credentials", async () => {
    const local = workload({}, true);
    const localEnv = {
      CONVEX_SELF_HOSTED_ADMIN_KEY: "fake-local-key", CONVEX_SELF_HOSTED_URL: LOCAL.convex,
      USAGEMAX_LOADTEST_CONFIRM: "disposable-loopback",
    };
    await expect(provisionLocal(env, local)).rejects.toThrow("disposable-loopback");
    await expect(provisionLocal({ ...localEnv, CONVEX_DEPLOY_KEY: "unrelated" }, local)).rejects.toThrow("disposable-loopback");
    await expect(provisionLocal({ ...localEnv, CONVEX_SELF_HOSTED_URL: target.convex }, local)).rejects.toThrow("disposable-loopback");
  });

  test("retries only a definitive local signup conflict, never token issuance", async () => {
    const forecast = preview(workload({ USAGEMAX_LOADTEST_REQUESTS: "1", USAGEMAX_LOADTEST_ATTEMPTS: "3" }, true));
    const mock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ code: "OptimisticConcurrencyControlFailure" }, { status: 500 }))
      .mockImplementation(async (_, init) => {
        const { path, args } = JSON.parse(String(init?.body));
        const value = path === "account:ensureProfile" ? { created: true, handle: args[0].handle } : { token: collectors[0].token };
        return Response.json({ status: "success", value });
      });
    vi.stubGlobal("fetch", mock);
    try {
      const local = await provisionLocal({
        CONVEX_SELF_HOSTED_ADMIN_KEY: "fake-local-key", CONVEX_SELF_HOSTED_URL: LOCAL.convex,
        USAGEMAX_LOADTEST_CONFIRM: "disposable-loopback",
      }, forecast);
      expect(local.signupRetries).toBe(1);
      expect(local.requests()).toBe(3);
      expect(mock.mock.calls.map(([url]) => url)).toEqual(["mutation", "mutation", "action"].map(op => LOCAL.convex + "/api/" + op));
      expect(mock.mock.calls.every(([, init]) => init?.redirect === "error")).toBe(true);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  test("requires every mixed device be unique and covered by a viewer", () => {
    expect(() => validateCollectors([collectors[0], collectors[0]], plan)).toThrow("distinct");
    expect(() => validateCollectors([collectors[0], { ...collectors[1], profile: "missing" }], plan)).toThrow("viewer");
    expect(validateCollectors(collectors, plan)).toEqual([collectors[0]]);
  });
});

describe("synthetic capacity campaign", () => {
  test("measures real 90-day CLI batches, verifies both live slices and rejects incorrect costs", async () => {
    for (const errorMicros of [0, 1]) {
      type Snapshot = { current: { totalTokens: number; costMicros: number } };
      const subscriptions = new Map<string, (snapshot: Snapshot) => void>();
      const close = vi.fn().mockResolvedValue(undefined);
      const connect = () => ({
        setAuth: vi.fn(), close, query: async () => ({ profile: { handle: "test-team" } }),
        onUpdate(ref: FunctionReference<"query">, _: unknown, handler: (snapshot: Snapshot) => void) {
          subscriptions.set(getFunctionName(ref), handler);
          handler({ current: { totalTokens: 71, costMicros: 999 } });
        },
      }) as unknown as ConvexClient;
      let chunks = 0;
      const runs = new Map<string, number>();
      const replies = vi.fn<typeof fetch>(async (_, options) => {
        if (options?.redirect !== "error") return Response.json({}, { status: 400 });
        if (options.method === "GET") return Response.json({ ingestAuthorized: true, profileHandle: "test-team" });
        const body = JSON.parse(String(options.body));
        if (body.operation === "begin") runs.set(body.runId, body.partitionCount);
        if (body.operation === "partitions") {
          if (body.partitions.length > 20) return Response.json({}, { status: 400 });
          chunks += body.partitions.length;
          if (chunks === 271) {
            subscriptions.get("personal:dashboardLatest")!({ current: { totalTokens: 71 + 4001, costMicros: 999 + 4000 } });
            subscriptions.get("personal:dashboardHistory")!({ current: { totalTokens: 71 + 267000, costMicros: 999 + 267000 + errorMicros } });
          }
        }
        return Response.json({ ok: true, replays: 0, replay: false, correctionRows: 0, changedRows: runs.get(body.runId) });
      });
      const result = await runCampaign(plan, target, collectors, { fetchImpl: replies, connect, settleMs: 200 });
      expect(result).toMatchObject({
        completed: 2, failed: 0, viewers: 1, largestCompletedProfile: 2, historyLatencyMs: { count: 1 },
        expectedAddedTokensForSuccessfulScenarios: 271001, networkRequestsSent: 23,
        accountingVerified: !errorMicros, abortReason: errorMicros ? "accounting_mismatch" : null,
      });
      expect(close).toHaveBeenCalledOnce();
      expect(JSON.stringify(result)).not.toMatch(/umx_|mock\.viewer|test-team/);
    }
  });

  test("fails closed before uploads if the actual collector profile differs", async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockImplementation(async () =>
      Response.json({ ingestAuthorized: true, profileHandle: "wrong" }));
    const result = await runCampaign(plan, target, collectors, { fetchImpl });
    expect(fetchImpl.mock.calls.every(([, init]) => init?.method === "GET")).toBe(true);
    expect(result).toMatchObject({ completed: 0, skipped: 2, abortReason: "collector_preflight_failed", accountingVerified: false });
  });

  test("reports recoveries from lost responses while respecting the total attempt budget", async () => {
    const run = workload({ USAGEMAX_LOADTEST_REQUESTS: "1", USAGEMAX_LOADTEST_ATTEMPTS: "2", USAGEMAX_LOADTEST_HTTP_BUDGET: "6" });
    const mock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ ok: true }))
      .mockResolvedValueOnce(Response.json({}, { status: 500 }))
      .mockImplementation(async () => Response.json({ ok: true, changedRows: 101, correctionRows: 0, replays: 2, replay: true }));
    const failedReceipt = await runCampaign(run, target, collectors, { fetchImpl: mock });
    // A replayed response to a fresh completion remains a receipt mismatch.
    expect(failedReceipt).toMatchObject({ firstAttemptErrors: 1, retries: 1, failed: 1, abortReason: "receipt_mismatch" });
    const limited = await runCampaign({ ...run, httpBudget: 5 }, target, collectors, {
      fetchImpl: async () => Response.json({}, { status: 500 }),
    });
    expect(limited).toMatchObject({ networkRequestsSent: 1, firstAttemptErrors: 1, retries: 0, abortReason: "http_budget" });
  });

  test("doesn't amplify throttling or accept false replay receipts", async () => {
    const single = workload({ USAGEMAX_LOADTEST_CONCURRENCY: "1" });
    const limited = await runCampaign(single, target, collectors, { fetchImpl: async () => new Response("", { status: 429 }) });
    expect(limited).toMatchObject({ networkRequestsSent: 1, failed: 1, skipped: 19, abortReason: "http_429" });
    const bad = await runCampaign(single, target, collectors, { fetchImpl: async () => Response.json({ ok: true, replays: 0 }) });
    expect(bad).toMatchObject({ networkRequestsSent: 3, failed: 1, skipped: 19, abortReason: "receipt_mismatch" });
  });
});
