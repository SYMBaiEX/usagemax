import { convexTest } from "convex-test";
import { expect, test } from "vitest";
import { api, internal } from "./_generated/api";
import schema from "./schema";
import { DAY_MS } from "./lib";

const modules = import.meta.glob("./**/*.ts");
const page = { paginationOpts: { cursor: null, numItems: 20 } };
const identity = (subject: string, role: string) => ({
  subject, role, issuer: "https://api.workos.com/", org_id: "org_notifications",
  tokenIdentifier: "https://api.workos.com/|" + subject,
});
const budget = {
  name: "Operations", currency: "USD", limitMicros: 1_000_000, thresholdPercent: 80, enabled: true,
  basis: "billed" as const, source: "ledger" as const,
};
const preferences = {
  timezone: "UTC", defaultRange: "30d" as const, weekStartsOn: "monday" as const,
  notificationBudgets: true, notificationCoverage: true,
};

async function fixture() {
  const t = convexTest(schema, modules);
  const owner = t.withIdentity(identity("owner", "owner"));
  const creator = t.withIdentity(identity("creator", "finance"));
  await owner.mutation(api.account.ensureProfile, { handle: "notice-fixture" });
  await creator.mutation(api.workspaces.bootstrap, {});
  const { workspace, userId } = await creator.query(api.workspaces.overview, { section: "shell" });
  const budgetId = await creator.mutation(api.budgets.save, budget);
  const charge = () => owner.mutation(api.finance.record, { entries: [{
    externalKey: "new", provider: "test", account: "test", day: new Date().toISOString().slice(0, 10),
    currency: "USD", amountMicros: 2_000_000, kind: "usage", basis: "billed", note: "usage",
  }] });
  const evaluate = () => t.mutation(internal.budgets.evaluateAll, {});
  return { t, owner, creator, workspaceId: workspace.id, userId, budgetId, charge, evaluate };
}

test.each(["deactivated", "demoted", "explicit denial"])("alerts fall back to the owner after loss of access (%s)", async reason => {
  const { t, owner, creator, userId, workspaceId, budgetId, charge, evaluate } = await fixture();
  if (reason === "deactivated") {
    await t.run(async ctx => {
      const member = await ctx.db.query("workspaceMemberships").withIndex("by_userId_and_workspaceId",
        q => q.eq("userId", userId).eq("workspaceId", workspaceId)).unique();
      await ctx.db.patch(member!._id, { status: "deactivated" });
    });
  } else {
    const claims = reason === "demoted" ? identity("creator", "member")
      : { ...identity("creator", "finance"), permissions: [] };
    await t.withIdentity(claims).mutation(api.workspaces.bootstrap, {});
  }
  await charge();
  await evaluate();
  await evaluate();
  await owner.mutation(api.budgets.save, { ...budget, id: budgetId });
  const result = await owner.query(api.personal.notifications, page);
  expect(result.page).toMatchObject([{ kind: "budget", title: "Operations reached 80%" }]);
  const saved = await t.run(ctx => ctx.db.get(budgetId));
  expect(saved).toMatchObject({ observedMicros: 2_000_000, lastNotifiedMonth: new Date().toISOString().slice(0, 7) });
  if (reason !== "deactivated") expect((await creator.query(api.personal.notifications, page)).page).toEqual([]);
});

test("with no eligible recipient, measurement continues and delivery waits for an authorized opt-in", async () => {
  const { t, owner, charge, evaluate, budgetId } = await fixture();
  await charge();
  await t.withIdentity(identity("creator", "member")).mutation(api.workspaces.bootstrap, {});
  await t.withIdentity({ ...identity("owner", "owner"), permissions: [] }).mutation(api.workspaces.bootstrap, {});
  await evaluate();
  const measured = await t.run(ctx => ctx.db.get(budgetId));
  expect(measured?.observedMicros).toBe(2_000_000);
  expect(measured?.lastNotifiedMonth).toBeUndefined();
  await owner.mutation(api.workspaces.bootstrap, {});
  await owner.mutation(api.personal.savePreferences, { ...preferences, notificationBudgets: false });
  await evaluate();
  expect((await owner.query(api.personal.notifications, page)).page).toEqual([]);
  await owner.mutation(api.personal.savePreferences, preferences);
  await evaluate();
  expect((await owner.query(api.personal.notifications, page)).page).toMatchObject([{ kind: "budget" }]);
});

test("a disabled inbox does not stop measurement or redirect a creator's opted-out alert", async () => {
  const { t, owner, creator, charge, evaluate, budgetId } = await fixture();
  await creator.mutation(api.personal.savePreferences, { ...preferences, notificationBudgets: false });
  await charge();
  await evaluate();
  expect((await owner.query(api.personal.notifications, page)).page).toEqual([]);
  expect((await t.run(ctx => ctx.db.get(budgetId)))?.observedMicros).toBe(2_000_000);
  expect((await t.run(ctx => ctx.db.get(budgetId)))?.lastNotifiedMonth).toBeUndefined();
  await creator.mutation(api.personal.savePreferences, preferences);
  await evaluate();
  expect((await creator.query(api.personal.notifications, page)).page).toMatchObject([{ kind: "budget" }]);
});

test("losing finance read hides old budget notices while preserving other notices and cursors", async () => {
  const { t, creator, workspaceId, userId, charge, evaluate } = await fixture();
  await charge();
  await evaluate();
  const [original] = (await creator.query(api.personal.notifications, page)).page;
  for (const kind of ["system", "coverage"] as const) {
    await t.run(ctx => ctx.db.insert("notifications", {
      workspaceId, userId, kind, dedupeKey: kind, title: kind, detail: kind, createdAt: original.createdAt - 1000,
    }));
  }
  // A fresh caller can lose finance read before the cron sees a membership update.
  const limited = t.withIdentity({ ...identity("creator", "finance"), permissions: [] });
  const first = await limited.query(api.personal.notifications, { paginationOpts: { cursor: null, numItems: 1 } });
  expect(first.page).toEqual([]);
  expect(first.isDone).toBe(false);
  const second = await limited.query(api.personal.notifications, { paginationOpts: { cursor: first.continueCursor, numItems: 5 } });
  expect(second.page.map(row => row.kind).sort()).toEqual(["coverage", "system"]);
  await expect(limited.mutation(api.personal.readNotification, { id: original._id })).rejects.toThrow("NOTIFICATION_NOT_FOUND");
  for (const row of second.page) await limited.mutation(api.personal.readNotification, { id: row._id });
  expect((await limited.query(api.personal.notifications, page)).page.every(row => row.readAt)).toBe(true);
  expect((await t.run(ctx => ctx.db.get(original._id)))?.readAt).toBeUndefined();
});

test("attempted first sync alerts once after 48h, honors mute and revocation, and resets on success", async () => {
  const { t, owner } = await fixture();
  const now = Date.now();
  const device = await owner.action(api.account.createCollector, { name: "Offline" });
  const patch = (values: { createdAt?: number; lastFailureAt?: number; lastSuccessAt?: number; revokedAt?: number }) =>
    t.run(ctx => ctx.db.patch(device.collectorId, values));
  const check = async () => {
    await t.mutation(internal.coverageAlerts.check, {});
    return (await owner.query(api.personal.notifications, page)).page;
  };
  await patch({ createdAt: now - 4 * DAY_MS });
  expect(await check()).toEqual([]);
  await patch({ createdAt: now - DAY_MS, lastFailureAt: now });
  expect(await check()).toEqual([]);
  await patch({ createdAt: now - 4 * DAY_MS });
  await owner.mutation(api.personal.savePreferences, { ...preferences, notificationCoverage: false });
  expect(await check()).toEqual([]);
  await owner.mutation(api.personal.savePreferences, preferences);
  expect(await check()).toMatchObject([{ kind: "coverage", title: "Offline has not completed its first sync" }]);
  await patch({ lastFailureAt: now + 1 });
  expect(await check()).toHaveLength(1);
  await patch({ lastSuccessAt: now - 3 * DAY_MS });
  expect(await check()).toHaveLength(2);
  await patch({ revokedAt: now, lastSuccessAt: now - 2 * DAY_MS });
  expect(await check()).toHaveLength(2);
});

test("overview isolates personal devices, unread alerts and enabled budget previews by access", async () => {
  const { t, owner, creator, userId, workspaceId, charge, evaluate } = await fixture();
  await charge();
  await evaluate();
  const full = await creator.query(api.personal.overviewUpdates, {});
  expect(full.budgets).toMatchObject([{ name: "Operations", observedMicros: 2_000_000 }]);
  expect(full.notices).toMatchObject([{ kind: "budget" }]);
  expect((await owner.query(api.personal.overviewUpdates, {})).notices).toHaveLength(0);
  await owner.action(api.account.createCollector, { name: "Owner only" });
  const member = t.withIdentity(identity("creator", "member"));
  await member.mutation(api.workspaces.bootstrap, {});
  const device = await member.action(api.account.createCollector, { name: "My computer" });
  await t.run(async ctx => {
    await ctx.db.patch(device.collectorId, { lastFailureAt: Date.now() });
    for (let i = 0; i < 6; i++) await ctx.db.insert("notifications", {
      workspaceId, userId, kind: i % 2 ? "system" : "coverage", dedupeKey: "test-" + i,
      title: "Notice " + i, detail: "Private detail", createdAt: i, readAt: i === 5 ? 10 : undefined,
    });
  });
  const limited = await member.query(api.personal.overviewUpdates, {});
  expect(limited.budgets).toEqual([]);
  expect(limited.devices).toEqual([{ id: device.collectorId, name: "My computer", failed: true }]);
  expect(limited.notices.map(row => row.title)).toEqual(["Notice 4", "Notice 3", "Notice 2"]);
  expect(JSON.stringify(limited)).not.toContain("Private detail");
  await member.mutation(api.personal.readNotification, { id: limited.notices[0].id });
  await t.run(ctx => ctx.db.patch(device.collectorId, { revokedAt: Date.now() }));
  const refreshed = await member.query(api.personal.overviewUpdates, {});
  expect(refreshed.devices).toEqual([]);
  expect(refreshed.notices.map(row => row.title)).toEqual(["Notice 3", "Notice 2", "Notice 1"]);
});
