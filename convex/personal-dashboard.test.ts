import { convexTest } from "convex-test";
import { expect, test } from "vitest";
import { api } from "./_generated/api";
import type { Doc } from "./_generated/dataModel";
import schema from "./schema";
import { combineDashboard } from "../src/lib/dashboard-period";

const modules = import.meta.glob("./**/*.ts");
const args = { days: 7, endDay: "2026-11-29" } as const;

function identity(handle: string, organization?: string, role = "owner") {
  const subject = `user_${handle}`;
  return {
    subject, issuer: "https://api.workos.com/", tokenIdentifier: `https://api.workos.com/|${subject}`,
    ...(organization ? { org_id: organization, role } : {}),
  };
}

function fixture() {
  const t = convexTest(schema, modules);
  async function profile(handle: string, organization?: string) {
    const session = t.withIdentity(identity(handle, organization));
    await session.mutation(api.account.ensureProfile, { handle });
    const keys = await t.run(async (ctx) => {
      const profile = await ctx.db.query("profiles").withIndex("by_handle", (q) => q.eq("handle", handle)).unique();
      if (!profile) throw new Error("Missing fixture profile");
      return { profileId: profile._id, workspaceId: profile.workspaceId };
    });
    return { session, keys };
  }
  return { t, profile };
}

type DailyUsage = Omit<Doc<"dailyUsage">, "_id" | "_creationTime">;

function dailyUsage(keys: Pick<DailyUsage, "profileId" | "workspaceId">, overrides: Partial<DailyUsage> = {}): DailyUsage {
  return {
    ...keys, day: args.endDay, source: "codex", provider: "openai", model: "gpt-5",
    inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, reasoningTokens: 0,
    totalTokens: 100, costMicros: 0, sessions: 0, requests: 0, errors: 0, updatedAt: 1,
    ...overrides,
  };
}

test("workspace dashboard restricts access and rejects invalid days", async () => {
  const { t, profile } = fixture();
  await expect(t.query(api.personal.dashboard, args)).rejects.toThrow("AUTH_REQUIRED");
  await expect(t.query(api.personal.dashboardHistory, args)).rejects.toThrow("AUTH_REQUIRED");
  await expect(t.query(api.personal.dashboardLatest, { endDay: args.endDay })).rejects.toThrow("AUTH_REQUIRED");
  const { session, keys } = await profile("dashboard-empty");
  const other = await profile("dashboard-other");
  await t.run((ctx) => ctx.db.insert("dailyUsage", dailyUsage(other.keys, { model: "another-profile" })));
  await expect(session.query(api.personal.dashboard, { ...args, endDay: "2026-02-30" })).rejects.toThrow("INVALID_RANGE");
  await expect(session.query(api.personal.dashboardHistory, { ...args, endDay: "2026-02-30" })).rejects.toThrow("INVALID_RANGE");
  await expect(session.query(api.personal.dashboardLatest, { endDay: "bad" })).rejects.toThrow("INVALID_RANGE");
  const result = await session.query(api.personal.dashboard, args);
  const history = await session.query(api.personal.dashboardHistory, args);
  const latest = await session.query(api.personal.dashboardLatest, { endDay: args.endDay });
  expect(combineDashboard(history, latest)).toEqual(result);
  expect(combineDashboard(history, { ...latest, workspaceId: other.keys.workspaceId })).toBeNull();
  expect(result.current).toMatchObject({ totalTokens: 0, costMicros: null, recordedDays: 0, recordedRows: 0, costTrackedRows: 0, truncated: false });
  expect(result.previous.recordedDays).toBe(0);
  expect(result.collection).toEqual({ deviceCount: 0, firstDay: null, lastDay: null });
  expect(result.trend).toHaveLength(7);
  expect(result.models).toEqual([]);
  expect(result.sources).toEqual([]);
  expect(JSON.stringify(result)).not.toContain(keys.profileId);
});

test("organization dashboard follows the selected workspace and requires finance access", async () => {
  const { t, profile } = fixture();
  const organization = "org_dashboard";
  const member = await profile("dashboard-member");
  const company = await profile("dashboard-company", organization);
  await t.run(async (ctx) => {
    await ctx.db.insert("dailyUsage", dailyUsage(member.keys, { totalTokens: 5 }));
    await ctx.db.insert("dailyUsage", dailyUsage(company.keys, { totalTokens: 18 }));
  });
  const companyMember = t.withIdentity(identity("dashboard-member", organization, "member"));
  await companyMember.mutation(api.workspaces.bootstrap, {});
  await expect(companyMember.query(api.personal.dashboard, args)).rejects.toThrow("FORBIDDEN");
  await expect(companyMember.query(api.personal.dashboardHistory, args)).rejects.toThrow("FORBIDDEN");
  await expect(companyMember.query(api.personal.dashboardLatest, { endDay: args.endDay })).rejects.toThrow("FORBIDDEN");
  expect((await member.session.query(api.personal.dashboard, args)).current.totalTokens).toBe(5);
  expect((await company.session.query(api.personal.dashboard, args)).current.totalTokens).toBe(18);
});

test("dashboard separates comparison windows and counts known, unknown, and uncertain spend on the same day", async () => {
  const { t, profile } = fixture();
  const { session, keys } = await profile("dashboard-usage");
  await t.run(async (ctx) => {
    const { profileId } = keys;
    const stats = await ctx.db.query("profileStats").withIndex("by_profileId", (q) => q.eq("profileId", profileId)).unique();
    if (!stats) throw new Error("Missing fixture profile summary");
    await ctx.db.patch(stats._id, { deviceCount: 2, firstDay: "2026-11-21", lastDay: "2026-11-29" });
    await ctx.db.insert("dailyUsage", dailyUsage(keys, { totalTokens: 20, costBasis: "reported", requests: 1 }));
    await ctx.db.insert("dailyUsage", dailyUsage(keys, { source: "devin", provider: "cognition", model: "swe-2.1", totalTokens: 50, costBasis: "unknown" }));
    await ctx.db.insert("dailyUsage", dailyUsage(keys, { source: "devin", provider: "cognition", model: "swe-2.0", totalTokens: 60, costBasis: "unknown", costMicros: 14 }));
    await ctx.db.insert("profileDailyTotals", {
      ...keys, day: args.endDay, totalTokens: 130, outputTokens: 0, costMicros: 14, costBasis: "mixed",
      sessions: 0, requests: 1, errors: 0, updatedAt: 1,
    });
    await ctx.db.insert("dailyUsage", dailyUsage(keys, { day: "2026-11-28", provider: "router", totalTokens: 12, costBasis: "reported" }));
    await ctx.db.insert("profileDailyTotals", {
      ...keys, day: "2026-11-28", totalTokens: 12, outputTokens: 0, costMicros: 0, sessions: 0, requests: 0, errors: 0, updatedAt: 1,
    });
    await ctx.db.insert("dailyUsage", dailyUsage(keys, { day: "2026-11-21", totalTokens: 40, costMicros: 9, costBasis: "estimated", requests: 3 }));
    await ctx.db.insert("dailyUsage", dailyUsage(keys, { day: "2026-11-15", totalTokens: 4_000 }));
    await ctx.db.insert("dailyUsage", dailyUsage(keys, { day: "2026-11-30", totalTokens: 9_000 }));
  });
  const result = await session.query(api.personal.dashboard, args);
  const history = await session.query(api.personal.dashboardHistory, args);
  const latest = await session.query(api.personal.dashboardLatest, { endDay: args.endDay });
  expect(combineDashboard(history, latest)).toEqual(result);
  expect(result.current).toEqual({
    startDay: "2026-11-23", endDay: "2026-11-29", totalTokens: 142, costMicros: 14, requests: 1,
    recordedDays: 2, activeDays: 2, costTrackedDays: 2, recordedRows: 4, costTrackedRows: 3, uncertainCostRows: 1, truncated: false,
  });
  expect(result.previous).toMatchObject({
    startDay: "2026-11-16", endDay: "2026-11-22", totalTokens: 40, costMicros: 9, requests: 3, recordedRows: 1, truncated: false,
  });
  expect(result.trend[0]).toEqual({ day: "2026-11-23", totalTokens: null, costMicros: null, requests: null });
  expect(result.trend[5]).toEqual({ day: "2026-11-28", totalTokens: 12, costMicros: 0, requests: 0 });
  expect(result.models.map((row) => [row.model, row.totalTokens, row.costMicros])).toEqual([
    ["swe-2.0", 60, 14], ["swe-2.1", 50, null], ["gpt-5", 32, 0],
  ]);
  expect(result.models.find((row) => row.model === "gpt-5")?.provider).toBeNull();
  expect(result.sources[0]).toMatchObject({ source: "devin", totalTokens: 110, costMicros: 14, requests: 0 });
  expect([result.modelCount, result.sourceCount, result.breakdownTruncated]).toEqual([3, 2, false]);
  expect(result.collection).toEqual({ deviceCount: 2, firstDay: "2026-11-21", lastDay: "2026-11-29" });
});

test("dashboard does not promote a capped legacy breakdown into exact totals or comparison evidence", async () => {
  const { t, profile } = fixture();
  const { session, keys } = await profile("dashboard-capped");
  await t.run(async (ctx) => {
    for (let index = 0; index < 3_001; index++) {
      await ctx.db.insert("dailyUsage", dailyUsage(keys, { day: "2026-11-28", model: `model-${index}`, totalTokens: 1 }));
    }
    await ctx.db.insert("profileDailyTotals", {
      ...keys, day: "2026-11-28", totalTokens: 3_001, outputTokens: 0, costMicros: 0, costBasis: "unknown",
      sessions: 0, requests: 0, errors: 0, updatedAt: 1,
    });
    await ctx.db.insert("dailyUsage", dailyUsage(keys, { totalTokens: 40 }));
    await ctx.db.insert("dailyUsage", dailyUsage(keys, { day: "2026-11-24", totalTokens: 27 }));
    await ctx.db.insert("dailyUsage", dailyUsage(keys, { day: "2026-11-21", totalTokens: 31 }));
  });
  const result = await session.query(api.personal.dashboard, args);
  const history = await session.query(api.personal.dashboardHistory, args);
  const latest = await session.query(api.personal.dashboardLatest, { endDay: args.endDay });
  expect(history.models).toHaveLength(128);
  expect(combineDashboard(history, latest)).toBeNull();
  expect(result).toMatchObject({ modelCount: 3_000, sourceCount: 1, breakdownTruncated: true });
  expect(result.models).toHaveLength(8);
  expect(result.current).toMatchObject({ totalTokens: 3_041, recordedRows: null, costTrackedRows: null, truncated: true });
  expect(result.trend[1].totalTokens).toBeNull();
  expect(result.trend[6].totalTokens).toBe(40);
  expect(result.previous).toMatchObject({ totalTokens: 31, recordedRows: 1, truncated: false });
});

test("dashboard marks rankings partial when older totals outlive their breakdown rows", async () => {
  const { t, profile } = fixture();
  const { session, keys } = await profile("dashboard-retained");
  await t.run(async (ctx) => {
    await ctx.db.insert("dailyUsage", dailyUsage(keys));
    await ctx.db.insert("profileDailyTotals", {
      ...keys, day: "2026-11-28", totalTokens: 3_000, outputTokens: 0, costMicros: 0,
      sessions: 0, requests: 0, errors: 0, updatedAt: 1,
    });
  });
  const result = await session.query(api.personal.dashboard, args);
  const history = await session.query(api.personal.dashboardHistory, args);
  const latest = await session.query(api.personal.dashboardLatest, { endDay: args.endDay });
  expect(combineDashboard(history, latest)).toEqual(result);
  expect(result.current).toMatchObject({ totalTokens: 3_100, recordedRows: null, truncated: false });
  expect(result).toMatchObject({ modelCount: 1, breakdownTruncated: true });
});

test.each([7, 30, 90] as const)("the %i-day live slice can refresh without reading closed days", async (days) => {
  const { t, profile } = fixture();
  const { session, keys } = await profile("dashboard-live");
  const window = { days, endDay: args.endDay };
  await t.run(async (ctx) => {
    for (const day of ["2026-11-28", args.endDay]) {
      for (let i = 0; i < 8; i++) {
        await ctx.db.insert("dailyUsage", dailyUsage(keys, { day, model: day + "-" + i, totalTokens: 100 + i }));
      }
      // The ninth-place model in each slice becomes the combined leader.
      await ctx.db.insert("dailyUsage", dailyUsage(keys, { day, model: "combined", totalTokens: 90, costBasis: "reported" }));
    }
  });
  const history = await session.query(api.personal.dashboardHistory, window);
  const latest = await session.query(api.personal.dashboardLatest, { endDay: args.endDay });
  const combined = combineDashboard(history, latest);
  expect(combined).toEqual(await session.query(api.personal.dashboard, window));
  expect(combined?.models[0]).toMatchObject({ model: "combined", totalTokens: 180, costMicros: 0 });
  expect(combined?.trend).toHaveLength(days);
  expect(combineDashboard({ ...history, detailCount: 3_000 - latest.detailCount }, latest)).toEqual(combined);
  expect(combineDashboard({ ...history, detailCount: 3_001 - latest.detailCount }, latest)).toBeNull();

  await t.run((ctx) => ctx.db.insert("dailyUsage", dailyUsage(keys, {
    source: "devin", provider: "cognition", model: "swe-2.1", totalTokens: 400, costMicros: 375, costBasis: "estimated",
  })));
  const live = await session.query(api.personal.dashboardLatest, { endDay: args.endDay });
  expect(await session.query(api.personal.dashboardHistory, window)).toEqual(history);
  expect(combineDashboard(history, live)).toEqual(await session.query(api.personal.dashboard, window));
  expect(live.current).toMatchObject({ costMicros: 375, recordedRows: 10 });
});

test("custom ranges preserve daily boundaries and split query parity", async () => {
  const { t, profile } = fixture();
  const { session, keys } = await profile("dashboard-custom");
  await t.run(async ctx => {
    await ctx.db.insert("dailyUsage", dailyUsage(keys, { costBasis: "reported", inputTokens: 70, outputTokens: 30 }));
    await ctx.db.insert("dailyUsage", dailyUsage(keys, { day: "2026-11-28", costBasis: "estimated", costMicros: 100 }));
  });
  for (const days of [1, 2, 27, 90]) {
    const range = { ...args, days };
    const full = await session.query(api.personal.dashboard, range);
    const history = await session.query(api.personal.dashboardHistory, range);
    const latest = await session.query(api.personal.dashboardLatest, { endDay: args.endDay });
    expect(combineDashboard(history, latest)).toEqual(full);
    expect(full.trend).toHaveLength(days);
    expect(full.previousTrend).toHaveLength(days);
    expect(full.models[0].activeDays).toBe(days === 1 ? 1 : 2);
    if (days === 1) {
      expect(full.current.startDay).toBe(args.endDay);
      expect(full.previous.endDay).toBe("2026-11-28");
      expect(full.previousAnalysis.estimated).toBe(100);
      expect(full.previousGroups.models[0].totalTokens).toBe(100);
    }
  }
  for (const days of [-3, 0, 0.5, 91, 1e9]) {
    await expect(session.query(api.personal.dashboardHistory, { ...args, days })).rejects.toThrow("INVALID_RANGE");
    await expect(session.query(api.personal.dashboard, { ...args, days })).rejects.toThrow("INVALID_RANGE");
  }
});

test("attributes disjoint tokens and priced spend without losing free usage or inventing prices", async () => {
  const { t, profile } = fixture();
  const { session, keys } = await profile("dashboard-mix");
  await t.run(async ctx => {
    for (const row of [
      { inputTokens: 20, outputTokens: 10, cacheReadTokens: 40, cacheWriteTokens: 8, reasoningTokens: 20,
        costBasis: "api-equivalent", costMicros: 81, errors: 1 },
      { model: "unattributed", costBasis: "estimated", totalTokens: 3 },
      { model: "unknown", costBasis: "reported", totalTokens: 2 },
      { model: "overlap", inputTokens: 100, cacheReadTokens: 40, costBasis: "mixed", costMicros: 100 },
      { model: "cost-only", totalTokens: 0, costBasis: "reported", costMicros: 50 },
      { day: "2026-11-28", model: "a", totalTokens: 8 },
      { day: "2026-11-28", model: "b", totalTokens: 11 },
      { day: "2026-11-28", model: "c", totalTokens: 80 },
    ] as const) await ctx.db.insert("dailyUsage", dailyUsage(keys, row));
  });
  const result = await session.query(api.personal.dashboard, args);
  expect(result.current).toMatchObject({ costTrackedRows: 4, uncertainCostRows: 1, costMicros: 231 });
  expect(result.analysis).toMatchObject({
    input: 20, output: 10, reasoning: 20, cacheRead: 40, cacheWrite: 8, other: 206, errors: 1,
    pricedTokens: 102, pricedCost: 81, equivalent: 81, reported: 50, estimated: 0, uncertain: 100,
  });
  expect(result.analysis.gaps.map(gap => gap.model)).toEqual(["overlap", "c", "b", "a"]);
  expect(result.trend.at(-1)?.partialCost).toBe(true);
  expect(result.models.find(m => m.model === "unattributed")?.costMicros).toBeNull();
  expect(result.models.find(m => m.model === "unknown")?.costMicros).toBe(0);
  expect(combineDashboard(await session.query(api.personal.dashboardHistory, args),
    await session.query(api.personal.dashboardLatest, { endDay: args.endDay }))).toEqual(result);
});

test("a low-volume cost leader survives bounded ranking and cost-only rows do not inflate token rates", async () => {
  const { t, profile } = fixture();
  const { session, keys } = await profile("dashboard-leaders");
  await t.run(async ctx => {
    for (let index = 0; index < 128; index++) {
      await ctx.db.insert("dailyUsage", dailyUsage(keys, {
        day: "2026-11-28", model: "common-" + index, totalTokens: 2_000_000, costBasis: "reported", costMicros: 100,
      }));
    }
    await ctx.db.insert("dailyUsage", dailyUsage(keys, {
      model: "rare", totalTokens: 1_000_000, costBasis: "reported", costMicros: 1_000_000,
    }));
    await ctx.db.insert("dailyUsage", dailyUsage(keys, {
      model: "rare", source: "telemetry", totalTokens: 0, costBasis: "reported", costMicros: 2_000_000,
    }));
  });
  const result = await session.query(api.personal.dashboard, args);
  expect(result.modelCount).toBe(129);
  expect(result.models.length).toBeLessThanOrEqual(16);
  expect(result.models.find(row => row.model === "rare")).toMatchObject({
    costMicros: 3_000_000, pricedCost: 1_000_000, totalTokens: 1_000_000,
  });
  expect(combineDashboard(await session.query(api.personal.dashboardHistory, args),
    await session.query(api.personal.dashboardLatest, { endDay: args.endDay }))).toEqual(result);
});
