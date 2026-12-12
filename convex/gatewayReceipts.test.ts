import rateLimiterTest from "@convex-dev/rate-limiter/test";
import { convexTest, type TestConvex } from "convex-test";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { api, internal } from "./_generated/api";
import { DAY_MS } from "./lib";
import schema from "./schema";

const modules = import.meta.glob("./**/*.ts");
const now = Date.parse("2026-11-21T12:00:00Z");
const day = "2026-11-21";
const path = "/v1/gateway/receipts";
const validationPath = "/v1/gateway/receipt-validation";
const receipt = {
  schemaVersion: 1,
  requestId: "test-request.01",
  revision: 1,
  model: "openai/gpt-fixture",
  provider: "fixture",
  status: "ok",
  startedAt: now - 2_000,
  firstTokenAt: now - 1_000,
  settledAt: now,
  stream: true,
  traceId: "trace-fixture",
  currency: "USD",
  customerChargeNanos: 1000,
  providerCostNanos: null,
  providerCostBasis: "unknown",
  usage: { inputTokens: 4, outputTokens: 3, reasoningTokens: 0, reportedTotalTokens: 7 },
};

describe("private gateway receipts", () => {
  let t: TestConvex<typeof schema>;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(now);
    t = convexTest(schema, modules);
    rateLimiterTest.register(t);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  async function tenant(label: string) {
    const subject = `user_${label}`;
    const issuer = "https://api.workos.com/";
    const session = t.withIdentity({ subject, issuer, tokenIdentifier: `${issuer}|${subject}` });
    await session.mutation(api.account.ensureProfile, { handle: `gateway-${label}` });
    const { workspaceId, projectId, userId } = await t.run(async (ctx) => {
      const profile = await ctx.db.query("profiles")
        .withIndex("by_handle", (q) => q.eq("handle", `gateway-${label}`)).unique();
      if (!profile?.ownerId) throw new Error("Missing fixture profile");
      const projectId = await ctx.db.insert("projects", {
        workspaceId: profile.workspaceId, name: "Gateway fixture", key: "gateway", costCenter: "", createdAt: now,
      });
      return { workspaceId: profile.workspaceId, projectId, userId: profile.ownerId };
    });
    const ingest = await session.action(api.gatewayCredentials.issue, { projectId, name: "Fixture writer", scope: "ingest" });
    const report = await session.action(api.gatewayCredentials.issue, { projectId, name: "Fixture reader", scope: "report" });
    return { session, workspaceId, userId, projectId, ingest, report };
  }

  function write(token: string, receipts: unknown[]) {
    return t.fetch(path, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ receipts }),
    });
  }

  function read(token: string, suffix: string) {
    return t.fetch(path + suffix, { headers: { authorization: `Bearer ${token}` } });
  }

  function validate(token: string, body: string) {
    return t.fetch(validationPath, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body,
    });
  }

  test("the alert queue skips idle projects, coalesces batches and wakes on a revision", async () => {
    const one = await tenant("queue");
    await tenant("no-receipts");
    const schedule = async () => {
      await t.mutation(internal.gatewayOperations.scheduleAlerts, { cursor: null });
      const queued = await t.run(ctx => ctx.db.system.query("_scheduled_functions").collect());
      const count = queued.filter(job => job.name.includes("gatewayOperations:evaluateAlerts") && job.state.kind === "pending").length;
      await t.finishAllScheduledFunctions(vi.runAllTimers);
      return count;
    };
    expect(await schedule()).toBe(0);
    await write(one.ingest.token, [receipt]);
    await write(one.ingest.token, [{ ...receipt, requestId: "second" }]);
    const before = await one.session.query(api.gatewayOperations.workspaceReport, { projectId: one.projectId, from: day, through: day });
    expect(before.alerts.evaluatedAt).toBeNull();
    expect(await schedule()).toBe(1);
    vi.setSystemTime(now + 3_600_001);
    expect(await schedule()).toBe(1);
    expect(await schedule()).toBe(0);
    await write(one.ingest.token, [receipt]); // replay
    expect(await schedule()).toBe(0);
    await write(one.ingest.token, [{ ...receipt, revision: 2 }]);
    expect(await schedule()).toBe(1);
  });

  test("backfills legacy pending bills and open alerts across pages without queuing unused projects", async () => {
    const pending = await tenant("legacy-pending");
    const upload = await write(pending.ingest.token, [{
      ...receipt, status: "error", customerChargeNanos: null, traceId: "a".repeat(32),
      trace: {
        billingStatus: "pending",
        spans: [{ spanId: "1".repeat(16), kind: "request", startedAt: now - 2000, endedAt: now, status: "error" }],
      },
    }]);
    expect(upload.status).toBe(200);
    await t.run(async ctx => {
      const check = await ctx.db.query("gatewayAlertChecks").unique();
      await ctx.db.delete(check!._id);
      for (let i = 0; i < 25; i++) {
        await ctx.db.insert("projects", {
          workspaceId: pending.workspaceId, key: "unused-" + i, name: "Unused", costCenter: "", createdAt: now,
        });
      }
    });
    const open = await tenant("legacy-open");
    await t.run(ctx => ctx.db.insert("gatewayAlertEvents", {
      projectId: open.projectId, workspaceId: open.workspaceId, active: true, openedAt: now, updatedAt: now,
      key: "provider_errors|fixture", rule: "provider_errors", provider: "fixture", samples: 10, observed: 50,
    }));
    vi.setSystemTime(now + 3_700_000);
    const first = await t.mutation(internal.gatewayOperations.backfillAlertChecks, { cursor: null });
    expect(first).toMatchObject({ projectsScanned: 25, checksCreated: 1, isDone: false });
    const second = await t.mutation(internal.gatewayOperations.backfillAlertChecks, { cursor: first.continueCursor });
    expect(second).toMatchObject({ checksCreated: 1, isDone: true });
    await t.mutation(internal.gatewayOperations.scheduleAlerts, { cursor: null });
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    const events = await t.run(ctx => ctx.db.query("gatewayAlertEvents").collect());
    expect(events).toEqual(expect.arrayContaining([
      expect.objectContaining({ projectId: pending.projectId, rule: "billing_pending", active: true }),
      expect.objectContaining({ projectId: open.projectId, rule: "provider_errors", active: false }),
    ]));
    const before = await t.run(ctx => ctx.db.query("gatewayAlertChecks").collect());
    expect(before).toHaveLength(2);
    expect(before.find(check => check.projectId === open.projectId)?.idle).toBe(true);
    for (const cursor of [null, first.continueCursor]) {
      expect(await t.mutation(internal.gatewayOperations.backfillAlertChecks, { cursor }))
        .toMatchObject({ checksCreated: 0, checksIdled: 0 });
    }
    expect(await t.run(ctx => ctx.db.query("gatewayAlertChecks").collect())).toEqual(before);
  });

  test("legacy archived projects go idle and wake on restore, while temporary suspensions stay queued", async () => {
    const owner = await tenant("legacy-archive");
    const { projectId, workspaceId } = owner;
    const check = () => t.run(ctx => ctx.db.query("gatewayAlertChecks").unique());
    await write(owner.ingest.token, [receipt]);
    await t.run(ctx => ctx.db.patch(workspaceId, { accessDisabledAt: now }));
    await t.mutation(internal.gatewayOperations.evaluateAlerts, { projectId, workspaceId });
    expect((await check())?.idle).toBeUndefined();
    await t.run(async ctx => {
      await ctx.db.patch(workspaceId, { accessDisabledAt: undefined });
      await ctx.db.patch(projectId, { archivedAt: now });
    });
    await t.mutation(internal.gatewayOperations.evaluateAlerts, { projectId, workspaceId });
    expect((await check())?.idle).toBe(true);
    const original = (await check())!;
    await t.run(ctx => ctx.db.patch(original._id, { idle: undefined, evaluatedAt: now }));
    expect(await t.mutation(internal.gatewayOperations.backfillAlertChecks, { cursor: null }))
      .toMatchObject({ checksCreated: 0, checksIdled: 1 });
    expect(await check()).toMatchObject({ idle: true, evaluatedAt: now });
    await t.run(ctx => ctx.db.delete(original._id));
    expect(await t.mutation(internal.gatewayOperations.backfillAlertChecks, { cursor: null }))
      .toMatchObject({ checksCreated: 1, checksIdled: 0 });
    expect(await check()).toMatchObject({ idle: true, evaluatedAt: 0 });
    await owner.session.mutation(api.workspaces.saveProject, {
      projectId, key: "gateway", name: "Gateway fixture", costCenter: "", archived: false,
    });
    expect((await check())?.idle).toBeUndefined();
    await t.mutation(internal.gatewayOperations.scheduleAlerts, { cursor: null });
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    expect((await check())?.evaluatedAt).toBe(now);
  });

  test("validates each receipt in order without storing receipts or recording a successful upload", async () => {
    const owner = await tenant("validation");
    const mixed = await validate(owner.ingest.token, JSON.stringify({
      receipts: [receipt, { ...receipt, prompt: "private fixture" }, null, receipt],
    }));
    expect(mixed.status).toBe(200);
    expect(await mixed.json()).toEqual({
      valid: false,
      results: [
        { index: 0, valid: true },
        { index: 1, valid: false, error: "invalid_gateway_receipt" },
        { index: 2, valid: false, error: "invalid_gateway_receipt" },
        { index: 3, valid: true },
      ],
    });

    const valid = await validate(owner.ingest.token, JSON.stringify({ receipts: [receipt] }));
    expect(valid.status).toBe(200);
    expect(await valid.json()).toEqual({ valid: true, results: [{ index: 0, valid: true }] });
    const status = await t.fetch("/v1/gateway/status", { headers: { authorization: `Bearer ${owner.ingest.token}` } });
    expect(await status.json()).toEqual({ ok: true, scope: "ingest", lastSuccessAt: null });
    expect(await owner.session.query(api.gatewayReceipts.get, { projectId: owner.projectId, requestId: receipt.requestId })).toBeNull();

    const upload = await write(owner.ingest.token, [receipt]);
    expect(upload.status).toBe(200);
    expect(await upload.json()).toEqual({ results: [{ requestId: receipt.requestId, revision: 1, status: "accepted" }] });
  });

  test("requires an active ingest key and enforces the receipt validation envelope limits", async () => {
    const owner = await tenant("validation-limits");
    const body = JSON.stringify({ receipts: [receipt] });
    expect((await t.fetch(validationPath, { method: "POST", body })).status).toBe(401);
    expect((await validate("umxg_" + "0".repeat(64), body)).status).toBe(401);
    expect((await validate(owner.report.token, body)).status).toBe(403);
    const unsupported = await t.fetch(validationPath, {
      method: "POST",
      headers: { authorization: `Bearer ${owner.ingest.token}`, "content-type": "text/plain" },
      body,
    });
    expect(unsupported.status).toBe(415);

    for (const malformed of [
      "{",
      JSON.stringify({ receipts: [] }),
      JSON.stringify({ receipts: [receipt], projectId: owner.projectId }),
      JSON.stringify({ receipts: Array.from({ length: 51 }, () => receipt) }),
    ]) {
      const response = await validate(owner.ingest.token, malformed);
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ error: "invalid_gateway_batch" });
    }
    const padded = body.padEnd(65_536, " ");
    expect((await validate(owner.ingest.token, padded)).status).toBe(200);
    expect((await validate(owner.ingest.token, padded + " ")).status).toBe(413);

    await t.run((ctx) => ctx.db.patch("projects", owner.projectId, { archivedAt: now }));
    expect((await validate(owner.ingest.token, body)).status).toBe(401);
  });

  test("exports latest receipt revisions across pages for only the selected project and date range", async () => {
    const owner = await tenant("export-owner");
    const other = await tenant("export-other");
    const previous = now - DAY_MS;
    expect((await write(owner.ingest.token, [
      receipt,
      { ...receipt, requestId: "earlier", firstTokenAt: undefined, startedAt: undefined, settledAt: previous },
      { ...receipt, requestId: "latest", settledAt: now + 1 },
    ])).status).toBe(200);
    expect((await write(owner.ingest.token, [{ ...receipt, revision: 2 }])).status).toBe(200);
    const args = {
      dataset: "gateway-receipts" as const,
      gatewayFilters: { projectId: owner.projectId, from: day, through: day },
      paginationOpts: { numItems: 1, cursor: null },
    };
    const first = await owner.session.query(api.personal.exportPage, args);
    const second = await owner.session.query(api.personal.exportPage, {
      ...args, paginationOpts: { numItems: 1, cursor: first.continueCursor },
    });
    expect(first.page).toMatchObject([{ requestId: "latest", revision: 1 }]);
    expect(second.page).toMatchObject([{ requestId: receipt.requestId, revision: 2 }]);
    await expect(other.session.query(api.personal.exportPage, args)).rejects.toThrow("GATEWAY_PROJECT_NOT_FOUND");
    await expect(t.query(api.personal.exportPage, args)).rejects.toThrow("AUTH_REQUIRED");

    vi.setSystemTime(now + 2 * DAY_MS);
    await t.run((ctx) => ctx.db.patch("workspaces", owner.workspaceId, { retentionDays: 1 }));
    expect((await owner.session.query(api.personal.exportPage, args)).page).toEqual([]);
  });

  test("busy projects still raise provider alerts without clearing incidents on incomplete samples", async () => {
    const { projectId, workspaceId, ingest, session } = await tenant("busy");
    expect((await write(ingest.token, [receipt])).status).toBe(200);
    await t.run(async ctx => {
      const seed = await ctx.db.query("gatewayReceipts").unique();
      if (!seed) throw new Error("Missing fixture receipt");
      await ctx.db.insert("gatewayAlertEvents", {
        workspaceId, projectId, provider: "older", key: "slow_provider|older", rule: "slow_provider",
        active: true, observed: 7000, samples: 8, openedAt: now - 1000, updatedAt: now - 1000,
      });
      for (let index = 0; index < 1000; index++) {
        const requestId = "over-limit-" + index;
        await ctx.db.insert("gatewayReceipts", {
          workspaceId, projectId, requestId, payloadHash: seed.payloadHash, historyAt: now,
          receipt: { ...seed.receipt, requestId, status: "error", trace: {
            billingStatus: "final", spans: [{
              spanId: "1".repeat(16), kind: "provider", provider: "busy", model: seed.receipt.model,
              startedAt: now - 6000, endedAt: now, status: "error", httpStatus: 502, outcome: "http_error",
            }],
          } },
        });
      }
    });
    await t.mutation(internal.gatewayOperations.evaluateAlerts, { projectId, workspaceId });
    const { alerts } = await session.query(api.gatewayOperations.workspaceReport, { projectId, from: day, through: day });
    expect(alerts.truncated).toBe(true);
    expect(alerts.items).toEqual(expect.arrayContaining([
      expect.objectContaining({ rule: "provider_errors", provider: "busy", observed: 100 }),
      expect.objectContaining({ rule: "slow_provider", provider: "busy", observed: 6000 }),
      expect.objectContaining({ rule: "slow_provider", provider: "older" }),
    ]));
    expect(alerts.items.every(row => !row.resolvedAt)).toBe(true);
  });

  test("rejects unsafe spans and reports scoped attempts, costs, and alert lifecycle", async () => {
    const one = await tenant("ops-owner");
    const other = await tenant("ops-other");
    const spanId = "1".repeat(16);
    const trace = {
      billingStatus: "pending",
      spans: [
        { spanId, kind: "request", startedAt: now - 2000, endedAt: now, status: "error" },
        { spanId: "2".repeat(16), parentSpanId: spanId, kind: "provider", startedAt: now - 1950,
          endedAt: now - 100, status: "error", provider: "initial-provider", model: receipt.model,
          httpStatus: 502, outcome: "http_error" },
      ],
    };
    const pending = {
      ...receipt, status: "error", customerChargeNanos: null,
      traceId: "a".repeat(32), trace,
    };
    expect((await write(one.ingest.token, [{ ...pending, trace: { ...trace, spans: [
      trace.spans[0], { ...trace.spans[1], attributes: { content: "private fixture" } },
    ] } }])).status).toBe(400);
    expect((await write(one.ingest.token, [{ ...pending, trace: { ...trace, spans: [
      trace.spans[0], { ...trace.spans[1], parentSpanId: "3".repeat(16) },
    ] } }])).status).toBe(400);

    const rows = Array.from({ length: 5 }, (_, index) => ({
      ...pending, requestId: "ops-" + index, traceId: (index + 1).toString(16).repeat(32),
    }));
    expect((await write(one.ingest.token, rows)).status).toBe(200);
    const opsPath = "/v1/gateway/operations?from=" + day + "&through=" + day;
    const operations = (token: string) => t.fetch(opsPath, { headers: { authorization: `Bearer ${token}` } });
    expect((await operations(one.ingest.token)).status).toBe(403);
    await t.mutation(internal.gatewayOperations.evaluateAlerts, { projectId: one.projectId, workspaceId: one.workspaceId });
    const report = await (await operations(one.report.token)).json();
    expect(report.overall).toMatchObject({
      requests: 5, errors: 5, providerAttempts: 5, pendingBilling: 5, chargeCovered: 0, costCovered: 0,
      firstToken: { p50: 1000, p95: 1000, p99: 1000, samples: 5 },
    });
    expect(report.providers).toEqual(expect.arrayContaining([
      expect.objectContaining({ key: "initial-provider", requests: 0, providerErrors: 5, chargeCovered: 0 }),
      expect.objectContaining({ key: "fixture", requests: 5, providerErrors: 0, chargeCovered: 0 }),
    ]));
    expect(report.alerts.items).toEqual(expect.arrayContaining([
      expect.objectContaining({ rule: "provider_errors", provider: "initial-provider", observed: 100 }),
      expect.objectContaining({ rule: "billing_pending", provider: "fixture", observed: 5 }),
    ]));
    expect((await (await operations(other.report.token)).json()).overall.requests).toBe(0);
    expect((await read(other.report.token, "/ops-0")).status).toBe(404);

    const hourLater = now + 3_700_000;
    vi.setSystemTime(hourLater);
    await t.mutation(internal.gatewayOperations.evaluateAlerts, { projectId: one.projectId, workspaceId: one.workspaceId });
    const aged = await (await operations(one.report.token)).json();
    expect(aged.alerts.items.find((item: { rule: string }) => item.rule === "billing_pending").resolvedAt).toBeUndefined();
    const corrected = rows.map((row) => ({
      ...row, revision: 2, status: "ok", customerChargeNanos: 1000, providerCostNanos: 800,
      providerCostBasis: "invoice_confirmed", trace: { ...trace, billingStatus: "final" },
    }));
    expect((await write(one.ingest.token, [{ ...corrected[0], customerChargeNanos: 0 }])).status).toBe(200);
    const partial = await (await operations(one.report.token)).json();
    const partialCharges = { requests: 5, chargeCovered: 1, customerChargeNanos: "0" };
    expect(partial.overall).toMatchObject(partialCharges);
    expect(partial.daily).toMatchObject([partialCharges]);
    expect(partial.providers).toEqual(expect.arrayContaining([expect.objectContaining({ key: "fixture", ...partialCharges })]));
    expect(partial.models).toMatchObject([partialCharges]);

    expect((await write(one.ingest.token, [{ ...corrected[0], revision: 3 }, ...corrected.slice(1)])).status).toBe(200);
    await t.mutation(internal.gatewayOperations.evaluateAlerts, { projectId: one.projectId, workspaceId: one.workspaceId });
    const resolved = await (await operations(one.report.token)).json();
    expect(resolved.overall).toMatchObject({ requests: 5, pendingBilling: 0,
      invoiceConfirmed: 5, chargeCovered: 5, costCovered: 5, customerChargeNanos: "5000", coveredMarginNanos: "1000" });
    expect(resolved.alerts.items.find((item: { rule: string }) => item.rule === "billing_pending").resolvedAt).toBe(hourLater);
  });

  test("returns independent results for replay, conflict, late revisions, and stale delivery", async () => {
    const one = await tenant("one");
    expect(one.ingest.token).toMatch(/^umxg_[a-f0-9]{64}$/);
    const first = await write(one.ingest.token, [receipt]);
    expect(first.status).toBe(200);
    expect(await first.json()).toEqual({ results: [{ requestId: receipt.requestId, revision: 1, status: "accepted" }] });
    const corrected = { ...receipt, revision: 3, customerChargeNanos: 42, providerCostNanos: 0, providerCostBasis: "provider_reported" };
    vi.setSystemTime(now + DAY_MS / 2);
    const batch = await write(one.ingest.token, [
      { ...receipt, usage: { reportedTotalTokens: 7, reasoningTokens: 0, outputTokens: 3, inputTokens: 4 } },
      { ...receipt, stream: false },
      { ...corrected, settledAt: now + DAY_MS / 2 },
      corrected,
      { ...receipt, revision: 2 },
    ]);
    expect(batch.status).toBe(200);
    expect((await batch.json()).results.map((result: { status: string }) => result.status))
      .toEqual(["replay", "conflict", "conflict", "accepted", "stale"]);
    expect(await (await read(one.report.token, `?from=${day}&through=${day}`)).json())
      .toEqual({ receipts: [corrected], truncated: false });
    expect(await (await read(one.report.token, "?from=2026-11-22&through=2026-11-22")).json())
      .toEqual({ receipts: [], truncated: false });
    expect(await (await read(one.report.token, "/" + receipt.requestId)).json()).toEqual({ receipt: corrected });
    expect(await one.session.query(api.gatewayReceipts.get, { projectId: one.projectId, requestId: receipt.requestId })).toEqual(corrected);
    expect(await one.session.query(api.gatewayReceipts.list, { projectId: one.projectId, from: day, through: day }))
      .toEqual({ receipts: [corrected], truncated: false });

    const publicProfile = await t.query(api.public.profile, { handle: "gateway-one" });
    expect(publicProfile).toBeNull();
    const wireStatus = await t.fetch("/v1/gateway/status", { headers: { authorization: `Bearer ${one.ingest.token}` } });
    expect(await wireStatus.json()).toEqual({ ok: true, scope: "ingest", lastSuccessAt: now + DAY_MS / 2 });
  });

  test("gateway history pages past fifty tied settlements without exposing full receipts or other workspaces", async () => {
    const owner = await tenant("paginated");
    const other = await tenant("isolated");
    const rows = Array.from({ length: 51 }, (_, index) => ({ ...receipt, requestId: "row-" + index }));
    expect((await write(owner.ingest.token, rows.slice(0, 50))).status).toBe(200);
    expect((await write(owner.ingest.token, rows.slice(50))).status).toBe(200);
    const filters = { projectId: owner.projectId, from: day, through: day, paginationOpts: { numItems: 50, cursor: null } };
    const first = await owner.session.query(api.gatewayReceipts.history, filters);
    expect(first.isDone).toBe(false);
    expect(first.page).toHaveLength(50);
    expect(Object.keys(first.page[0]).sort()).toEqual(["model", "provider", "requestId", "settledAt", "status"]);
    const next = { ...filters, paginationOpts: { numItems: 50, cursor: first.continueCursor } };
    const second = await owner.session.query(api.gatewayReceipts.history, next);
    expect(second.isDone).toBe(true);
    expect(new Set([...first.page, ...second.page].map(row => row.requestId)).size).toBe(51);
    await expect(other.session.query(api.gatewayReceipts.history, next)).rejects.toThrow("GATEWAY_PROJECT_NOT_FOUND");
    await expect(owner.session.query(api.gatewayReceipts.history, { ...filters, from: "2026-10-21" }))
      .rejects.toThrow("INVALID_GATEWAY_RANGE");
    await t.run(ctx => ctx.db.patch(owner.workspaceId, { retentionDays: 1 }));
    vi.setSystemTime(now + DAY_MS + 1);
    // The calendar range overlaps retention, but the first page is already expired.
    expect(await owner.session.query(api.gatewayReceipts.history, filters)).toMatchObject({ page: [], isDone: true });
  });

  test("isolates tenant projects, scopes, credentials, and exposes audited lifecycle operations", async () => {
    const one = await tenant("one");
    const two = await tenant("two");
    expect((await write(one.ingest.token, [receipt])).status).toBe(200);
    expect((await read(two.report.token, "/" + receipt.requestId)).status).toBe(404);
    expect((await read(one.ingest.token, "/" + receipt.requestId)).status).toBe(403);
    expect((await write(one.report.token, [receipt])).status).toBe(403);
    expect((await read("umxg_" + "0".repeat(64), "/" + receipt.requestId)).status).toBe(401);
    await expect(two.session.query(api.gatewayReceipts.get, { projectId: one.projectId, requestId: receipt.requestId }))
      .rejects.toThrow("GATEWAY_PROJECT_NOT_FOUND");
    await expect(two.session.action(api.gatewayCredentials.issue, { projectId: one.projectId, name: "wrong", scope: "report" }))
      .rejects.toThrow("GATEWAY_PROJECT_NOT_FOUND");
    await expect(two.session.mutation(api.gatewayCredentials.revoke, { credentialId: one.ingest.credentialId }))
      .rejects.toThrow("GATEWAY_CREDENTIAL_NOT_FOUND");
    await expect(t.query(api.gatewayCredentials.list, { projectId: one.projectId })).rejects.toThrow("AUTH_REQUIRED");

    const rotated = await one.session.action(api.gatewayCredentials.rotate, { credentialId: one.ingest.credentialId });
    expect(rotated.credentialId).toBe(one.ingest.credentialId);
    expect(rotated.token).not.toBe(one.ingest.token);
    expect((await write(one.ingest.token, [receipt])).status).toBe(401);
    expect((await write(rotated.token, [receipt])).status).toBe(200);
    expect(await one.session.mutation(api.gatewayCredentials.revoke, { credentialId: rotated.credentialId })).toEqual({ ok: true });
    expect((await write(rotated.token, [receipt])).status).toBe(401);
    const list = await one.session.query(api.gatewayCredentials.list, { projectId: one.projectId });
    expect(list.credentials).toHaveLength(2);
    expect(JSON.stringify(list)).not.toContain(rotated.token);
    expect(JSON.stringify(list)).not.toContain("keyHash");
    const audit = await t.run((ctx) => ctx.db.query("auditEvents")
      .withIndex("by_workspaceId_and_createdAt", (q) => q.eq("workspaceId", one.workspaceId)).take(10));
    expect(audit.map((row) => row.action)).toEqual(expect.arrayContaining([
      "gateway.credential_issued", "gateway.credential_rotated", "gateway.credential_revoked",
    ]));
  });

  test("honors workspace permissions independently for credential management and finance reads", async () => {
    const one = await tenant("one");
    const two = await tenant("two");
    const organization = "org_fixture";
    const issuer = "https://api.workos.com/";
    await t.run(async (ctx) => {
      await ctx.db.patch("workspaces", one.workspaceId, { workosOrganizationId: organization });
      await ctx.db.insert("workspaceMemberships", {
        workspaceId: one.workspaceId, userId: two.userId, role: "viewer", status: "active", source: "workos",
        createdAt: now, updatedAt: now, lastSyncedAt: now,
      });
    });
    const session = (permissions: string[]) => t.withIdentity({
      subject: "user_two", issuer, tokenIdentifier: `${issuer}|user_two`, org_id: organization, permissions,
    });
    const manager = session(["collectors:manage"]);
    const finance = session(["finance:read"]);
    const paginationOpts = { cursor: null, numItems: 1 };
    expect((await manager.query(api.gatewayCredentials.projects, { paginationOpts })).page)
      .toMatchObject([{ _id: one.projectId, name: "Gateway fixture", key: "gateway" }]);
    expect((await finance.query(api.gatewayCredentials.projects, { paginationOpts })).isDone).toBe(true);
    expect(await manager.query(api.gatewayCredentials.project, { projectId: one.projectId })).toMatchObject({ _id: one.projectId });
    expect(await manager.query(api.gatewayCredentials.project, { projectId: two.projectId })).toBeNull();
    expect(await manager.query(api.gatewayCredentials.project, { projectId: "invalid" })).toBeNull();
    await expect(session([]).query(api.gatewayCredentials.projects, { paginationOpts })).rejects.toThrow("FORBIDDEN");
    await expect(manager.action(api.gatewayCredentials.issue, { projectId: one.projectId, name: "Unauthorized reports", scope: "report" }))
      .rejects.toThrow("FORBIDDEN");
    await expect(manager.query(api.gatewayReceipts.list, { projectId: one.projectId, from: day, through: day })).rejects.toThrow("FORBIDDEN");
    await expect(manager.query(api.gatewayReceipts.history, { projectId: one.projectId, from: day, through: day, paginationOpts })).rejects.toThrow("FORBIDDEN");
    await expect(finance.query(api.gatewayCredentials.list, { projectId: one.projectId })).rejects.toThrow("FORBIDDEN");
    const managerKey = await manager.action(api.gatewayCredentials.issue, { projectId: one.projectId, name: "Authorized writer", scope: "ingest" });
    expect((await write(managerKey.token, [receipt])).status).toBe(200);
    expect((await manager.query(api.gatewayCredentials.list, { projectId: one.projectId })).credentials.every((key) => key.scope === "ingest")).toBe(true);
    expect(await finance.query(api.gatewayReceipts.get, { projectId: one.projectId, requestId: receipt.requestId })).toEqual(receipt);
  });

  test("rejects extra content, noninteger values, unsafe identifiers, and malformed batches before applying them", async () => {
    const one = await tenant("one");
    for (const malformed of [
      { ...receipt, prompt: "private" },
      { ...receipt, usage: { ...receipt.usage, unclassifiedTokens: -1 } },
      { ...receipt, requestId: "fixture/request" },
      { ...receipt, customerChargeNanos: 0.5 },
      { ...receipt, startedAt: receipt.settledAt + 1 },
      { ...receipt, workspaceId: one.workspaceId },
    ]) {
      const rejected = await write(one.ingest.token, [receipt, malformed]);
      expect(rejected.status).toBe(400);
      expect(await rejected.json()).toEqual({ error: "invalid_gateway_batch" });
    }
    expect((await write(one.ingest.token, Array.from({ length: 51 }, () => receipt))).status).toBe(400);
    const oversized = await t.fetch(path, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${one.ingest.token}` }, body: " ".repeat(65_537) });
    expect(oversized.status).toBe(413);
    expect((await read(one.report.token, "?from=2026-10-21&through=2026-11-21")).status).toBe(400);
    expect((await read(one.report.token, `?from=${day}&through=${day}&limit=101`)).status).toBe(400);
    expect((await read(one.report.token, `?from=${day}&through=${day}&limit=1&limit=2`)).status).toBe(400);
    expect(await (await read(one.report.token, `?from=${day}&through=${day}`)).json()).toEqual({ receipts: [], truncated: false });
  });

  test("enforces workspace retention, blocks inactive credentials, and erases gateway data with the workspace", async () => {
    const one = await tenant("one");
    expect((await write(one.ingest.token, [receipt])).status).toBe(200);
    await t.run(async (ctx) => {
      await ctx.db.patch("workspaces", one.workspaceId, { retentionDays: 1 });
    });
    vi.setSystemTime(now + 2 * DAY_MS);
    const stale = await write(one.ingest.token, [{ ...receipt, revision: 2, settledAt: now + 2 * DAY_MS }]);
    expect((await stale.json()).results[0].status).toBe("stale");
    expect((await read(one.report.token, "/" + receipt.requestId)).status).toBe(404);
    expect(await (await read(one.report.token, `?from=${day}&through=${day}`)).json()).toEqual({ receipts: [], truncated: false });
    expect(await one.session.query(api.gatewayReceipts.get, { projectId: one.projectId, requestId: receipt.requestId })).toBeNull();
    expect((await one.session.query(api.gatewayReceipts.history, {
      projectId: one.projectId, from: day, through: day, paginationOpts: { numItems: 50, cursor: null },
    })).page).toEqual([]);
    expect(await t.mutation(internal.retention.trim, { workspaceId: one.workspaceId })).toMatchObject({ gatewayReceiptsRemoved: 1 });
    expect((await write(one.ingest.token, [{ ...receipt, requestId: "fresh", settledAt: now + 2 * DAY_MS }])).status).toBe(200);
    await t.run(async (ctx) => {
      await ctx.db.patch("projects", one.projectId, { archivedAt: Date.now() });
    });
    expect((await read(one.report.token, "/fresh")).status).toBe(401);
    await t.run(async (ctx) => {
      await ctx.db.patch("projects", one.projectId, { archivedAt: undefined });
    });
    expect((await read(one.report.token, "/fresh")).status).toBe(200);

    const requestId = await t.run((ctx) => ctx.db.insert("accountDeletionRequests", {
      workspaceId: one.workspaceId, userId: one.userId, requestedAt: Date.now(), scheduledFor: Date.now(), stage: "productData",
    }));
    expect((await read(one.report.token, "/fresh")).status).toBe(401);
    expect((await write(one.ingest.token, [receipt])).status).toBe(401);
    await t.mutation(internal.account.processAccountDeletion, { requestId });
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    const remaining = await t.run(async (ctx) => ({
      credentials: await ctx.db.query("gatewayCredentials").withIndex("by_workspaceId", (q) => q.eq("workspaceId", one.workspaceId)).take(1),
      receipts: await ctx.db.query("gatewayReceipts").withIndex("by_workspaceId_and_historyAt", (q) => q.eq("workspaceId", one.workspaceId)).take(1),
    }));
    expect(remaining).toEqual({ credentials: [], receipts: [] });
  });
});
