import { createHash } from "node:crypto";
import rateLimiterTest from "@convex-dev/rate-limiter/test";
import { convexTest, type TestConvex } from "convex-test";
import { describe, expect, test } from "vitest";
import { providerUsageUpload, syncProviderUsage } from "../packages/cli/src/provider-usage.js";
import { api } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import schema from "./schema";

const modules = import.meta.glob("./**/*.ts");
const url = "/v2/usage/providers";
const deviceId = "01234567-89ab-4cde-8fab-0123456789ab";
const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const identity = (name: string) => ({ subject: `user_${name}`, issuer: "https://api.workos.com/", name });
const day = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);
const range = { from: day, through: day, paginationOpts: { numItems: 20, cursor: null } };

async function seed(t: TestConvex<typeof schema>, name: string) {
  const session = t.withIdentity(identity(name));
  await session.mutation(api.account.ensureProfile, { handle: `${name}-provider-usage` });
  const { workspace } = await session.query(api.workspaces.overview, {});
  return { session, workspaceId: workspace.id };
}

async function collector(t: TestConvex<typeof schema>, workspaceId: Id<"workspaces">, char: string, owner?: Id<"users">, installation = deviceId) {
  const token = `umx_${char.repeat(64)}`;
  const collectorId = await t.run(async (ctx) => {
    const workspace = (await ctx.db.get("workspaces", workspaceId))!;
    const profile = (await ctx.db.query("profiles").withIndex("by_workspaceId", (q) => q.eq("workspaceId", workspaceId)).unique())!;
    return ctx.db.insert("collectors", {
      workspaceId, profileId: profile._id, ownerUserId: owner ?? workspace.ownerId!, createdAt: Date.now(),
      name: "fixture", keyHash: hash(token), keyPrefix: "umx_fixture", installationIdHash: hash(installation), scopes: ["telemetry:write"],
    });
  });
  return { token, deviceId: installation, collectorId };
}

function post(t: TestConvex<typeof schema>, token: string, payload: unknown, device = deviceId) {
  return t.fetch(url, { method: "POST", headers: { authorization: `Bearer ${token}`, "x-usagemax-device-id": device,
    "content-type": "application/json" }, body: JSON.stringify(payload) });
}

describe("provider usage sync", () => {
  test("CLI aggregates reach the linked workspace without changing token totals", async () => {
    const t = convexTest(schema, modules);
    rateLimiterTest.register(t);
    const { session, workspaceId } = await seed(t, "owner");
    const other = await seed(t, "other");
    const config = await collector(t, workspaceId, "a");
    const now = Date.now();
    const sync = async (report: Parameters<typeof providerUsageUpload>[0]) => syncProviderUsage(
      "https://usagemax.com/api/v2/usage/snapshots", config, providerUsageUpload(report, "engineering", now),
      (endpoint, init) => {
        expect(new URL(String(endpoint)).pathname).toBe(`/api${url}`);
        expect(JSON.parse(String(init?.body))).not.toHaveProperty("providerCredential");
        return t.fetch(url, init);
      },
    );
    await expect(sync({ provider: "devin", scope: "organization-sessions-by-created-date", days: [{ day, acus: 2.5, onDemandUsd: 1 }] })).resolves.toEqual({ received: 1, changed: 1 });
    await expect(sync({ provider: "cursor", days: [{ day, eventsWithTokens: 1, inputTokens: 2, outputTokens: 3, cacheReadTokens: 4, cacheWriteTokens: 5,
      chargedCents: 50 }] })).resolves.toEqual({ received: 1, changed: 1 });
    await expect(sync({ provider: "windsurf", billingStrategy: "CREDITS", days: [{ day, promptCredits: 7, flexCredits: 3 }] })).resolves.toEqual({ received: 1, changed: 1 });

    const history = await session.query(api.providerUsage.history, range);
    expect(history.page.map(({ report, meters }) => [report, meters])).toEqual(expect.arrayContaining([
      ["devin-sessions", { acus: 2.5, chargeMicros: 1_000_000 }],
      ["cursor-team", { tokens: 14, chargeMicros: 500_000 }],
      ["windsurf-analytics", { promptCredits: 7, flexCredits: 3 }],
    ]));
    expect(history.page).toHaveLength(3);
    expect(await t.run((ctx) => ctx.db.get("collectors", config.collectorId))).toMatchObject({
      lastSeenAt: expect.any(Number), lastSuccessAt: expect.any(Number),
    });
    const first = await session.query(api.providerUsage.history, { ...range, paginationOpts: { numItems: 2, cursor: null } });
    const second = await session.query(api.providerUsage.history, { ...range, paginationOpts: { numItems: 2, cursor: first.continueCursor } });
    expect(new Set([...first.page, ...second.page].map((row) => row.id)).size).toBe(3);
    expect((await session.query(api.personal.summary, {})).stats?.totalTokens ?? 0).toBe(0);
    expect((await other.session.query(api.providerUsage.history, range)).page).toEqual([]);
    await expect(t.query(api.providerUsage.history, range)).rejects.toThrow("AUTH_REQUIRED");

    const exportArgs = {
      dataset: "provider-usage" as const,
      providerRange: { from: day, through: day },
      paginationOpts: { numItems: 2, cursor: null },
    };
    const exported = await session.query(api.personal.exportPage, exportArgs);
    const remaining = await session.query(api.personal.exportPage, {
      ...exportArgs, paginationOpts: { numItems: 2, cursor: exported.continueCursor },
    });
    expect([...exported.page, ...remaining.page]).toEqual(history.page);
    expect((await other.session.query(api.personal.exportPage, exportArgs)).page).toEqual([]);
    await expect(session.query(api.personal.exportPage, {
      ...exportArgs, providerRange: { from: "2026-02-30", through: day },
    })).rejects.toThrow("INVALID_RANGE");
  });

  test("refreshes work across a user's installations and reject stale corrections or another owner", async () => {
    const t = convexTest(schema, modules);
    rateLimiterTest.register(t);
    const { session, workspaceId } = await seed(t, "owner");
    const contributor = await seed(t, "contributor");
    const first = await collector(t, workspaceId, "a");
    const second = await collector(t, workspaceId, "b", undefined, "01234567-89ab-4cde-8fab-0123456789ad");
    const user = await t.run(async (ctx) => (await ctx.db.get("workspaces", contributor.workspaceId))!.ownerId!);
    const unrelated = await collector(t, workspaceId, "c", user);
    const earlier = Date.now() - 10_000;
    const data = (acus: number, observedAt = earlier) => ({ report: "devin-consumption", account: "engineering", observedAt, days: [{ day, meters: { acus } }] });
    expect(await (await post(t, first.token, data(4))).json()).toEqual({ ok: true, received: 1, changed: 1 });
    expect(await (await post(t, first.token, data(4))).json()).toMatchObject({ changed: 0 });
    expect((await post(t, first.token, data(5))).status).toBe(409);
    expect((await post(t, unrelated.token, data(10, earlier + 1))).status).toBe(409);
    expect(await (await post(t, second.token, data(2.25, earlier + 1), second.deviceId)).json()).toMatchObject({ changed: 1 });
    expect(await (await post(t, first.token, data(4))).json()).toMatchObject({ changed: 0 });
    expect((await session.query(api.providerUsage.history, range)).page).toMatchObject([{ report: "devin-consumption", meters: { acus: 2.25 } }]);
  });

  test("rejects unlinked devices, revoked credentials, mixed units, and extra fields", async () => {
    const t = convexTest(schema, modules);
    rateLimiterTest.register(t);
    const { session, workspaceId } = await seed(t, "owner");
    const config = await collector(t, workspaceId, "a");
    const payload = { report: "windsurf-analytics", account: "research", observedAt: Date.now(), days: [{ day, meters: { acus: 1.25 } }] };
    expect((await post(t, "fake", payload)).status).toBe(401);
    expect((await post(t, config.token, payload, "01234567-89ab-4cde-8fab-0123456789ac")).status).toBe(409);
    expect((await post(t, config.token, { ...payload, days: [{ day, meters: { acus: 1, tokens: 200 } }] })).status).toBe(400);
    expect((await post(t, config.token, { ...payload, providerCredential: "secret-fixture" })).status).toBe(400);
    expect((await post(t, config.token, { ...payload, days: [{ day, meters: { acus: 1, prompts: 5 } }] })).status).toBe(400);
    await t.run((ctx) => ctx.db.patch("collectors", config.collectorId, { revokedAt: Date.now() }));
    expect((await post(t, config.token, payload)).status).toBe(401);
    expect((await session.query(api.providerUsage.history, range)).page).toEqual([]);
  });
});
