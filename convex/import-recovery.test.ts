import rateLimiterTest from "@convex-dev/rate-limiter/test";
import { convexTest } from "convex-test";
import { afterEach, expect, test, vi } from "vitest";
import { api, internal } from "./_generated/api";
import { sha256 } from "./lib";
import schema from "./schema";

const modules = import.meta.glob("./**/*.ts");
const day = "2025-01-02";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

async function cursorFixture() {
  vi.useFakeTimers();
  vi.stubEnv("PROVIDER_ENCRYPTION_KEY", "a".repeat(64));
  const t = convexTest(schema, modules);
  rateLimiterTest.register(t);
  const session = t.withIdentity({
    subject: "user_cursor", issuer: "https://api.workos.com/", org_id: "org_cursor", role: "owner",
  });
  await session.mutation(api.account.ensureProfile, { handle: "cursor-import" });
  const { workspace } = await session.query(api.workspaces.overview, {});
  await t.run(ctx => ctx.db.patch(workspace.id, { plan: "enterprise" }));
  await session.action(api.providerActions.connect, {
    name: "Cursor", accountId: "example", credential: "fake", provider: "cursor", startDay: day,
  });
  const read = async () => (await t.run(ctx => ctx.db.query("providerConnections").unique()))!;
  const dispatch = async () => {
    vi.setSystemTime((await read()).nextSyncAt);
    await t.mutation(internal.connections.dispatch, {});
    const row = await read();
    expect(row.syncLeaseId).toBeTruthy();
    return { id: row._id, leaseId: row.syncLeaseId! };
  };
  return { t, read, dispatch };
}

test("Cursor replaces a changing report from page one before recording any charges", async () => {
  const { t, read, dispatch } = await cursorFixture();
  const counts = [2, 3, 2, 2];
  const pages: number[] = [];
  const fetchMock = vi.fn<typeof fetch>(async (_, init) => {
    const page = JSON.parse(String(init?.body)).page;
    pages.push(page);
    return Response.json({
      usageEvents: [{ isChargeable: true, chargedCents: pages.length <= 2 ? "900" : "1.5" }],
      totalUsageEventsCount: counts.shift(),
      pagination: { currentPage: page, hasNextPage: page === 1 },
    });
  });
  vi.stubGlobal("fetch", fetchMock);
  const lease = await dispatch();
  await t.action(internal.providerActions.sync, lease);
  expect(await read()).toMatchObject({ syncPage: 2, syncExpected: 2, syncAmountMicros: 9_000_000 });
  await t.action(internal.providerActions.sync, lease);
  const restarted = await read();
  expect(restarted).toMatchObject({ state: "connected", syncDay: day, syncReportRestarts: 1, lastError: "CURSOR_REPORT_CHANGED_RETRYING" });
  expect(restarted.nextSyncAt).toBeGreaterThanOrEqual(Date.now() + 60_000);
  expect([restarted.syncLeaseId, restarted.syncAmountMicros, restarted.syncPage, restarted.syncSeen, restarted.syncExpected])
    .toEqual([undefined, undefined, undefined, undefined, undefined]);
  expect(await t.run(ctx => ctx.db.query("financialEntries").first())).toBeNull();

  const fresh = await dispatch();
  await t.action(internal.providerActions.sync, lease); // Expired lease does no work.
  await t.action(internal.providerActions.sync, fresh);
  await t.mutation(internal.connections.finish, { ...fresh, day, page: 1, error: "CURSOR_REPORT_CHANGED" });
  expect(await read()).toMatchObject({ syncPage: 2, syncReportRestarts: 1 });
  await t.action(internal.providerActions.sync, fresh);
  expect(pages).toEqual([1, 2, 1, 2]);
  expect((await read()).syncReportRestarts).toBeUndefined();
  expect(await t.run(ctx => ctx.db.query("financialEntries").unique())).toMatchObject({ amountMicros: 30_000 });
});

test("successful intermediate pages cannot renew the Cursor restart budget", async () => {
  const { t, read, dispatch } = await cursorFixture();
  for (let attempt = 0; attempt < 4; attempt++) {
    const lease = await dispatch();
    await t.mutation(internal.connections.finish, {
      ...lease, day, page: 1, seen: 1, expected: 2, costMicros: 100, hasMore: true,
    });
    await t.mutation(internal.connections.finish, {
      ...lease, day, page: 2, seen: 1, expected: 2, costMicros: 100, hasMore: false,
    });
    expect(await read()).toMatchObject({
      state: attempt === 3 ? "error" : "connected", syncReportRestarts: Math.min(3, attempt + 1),
    });
  }
  expect(await t.run(ctx => ctx.db.query("financialEntries").first())).toBeNull();
  expect((await read()).lastSuccessAt).toBeUndefined();
});

test("an active Cursor day that keeps growing is retried after UTC midnight", async () => {
  const { t, read, dispatch } = await cursorFixture();
  const id = (await read())._id;
  await t.run(ctx => ctx.db.patch(id, {
    syncDay: day, nextSyncAt: Date.parse(day + "T12:00:00Z"), syncReportRestarts: 3,
  }));
  const lease = await dispatch();
  await t.mutation(internal.connections.finish, { ...lease, day, page: 1, error: "CURSOR_REPORT_CHANGED" });
  const deferred = await read();
  expect(deferred).toMatchObject({ state: "connected", syncDay: day, lastError: "CURSOR_REPORT_WAITING_FOR_DAY_END" });
  expect(deferred.syncReportRestarts).toBeUndefined();
  expect(deferred.nextSyncAt).toBeGreaterThanOrEqual(Date.parse("2025-01-03T00:01:00Z"));
  expect(deferred.nextSyncAt).toBeLessThan(Date.parse("2025-01-03T00:06:00Z"));
  expect(await t.run(ctx => ctx.db.query("financialEntries").first())).toBeNull();
  const fresh = await dispatch();
  await t.mutation(internal.connections.finish, {
    ...fresh, day, page: 1, seen: 2, expected: 2, costMicros: 300, hasMore: false,
  });
  expect(await t.run(ctx => ctx.db.query("financialEntries").unique())).toMatchObject({ day, amountMicros: 300 });
});

test("retired import batches all devices and preserves stable, distinct labels on a reordered replay", async () => {
  const t = convexTest(schema, modules);
  const args = { handle: "large-import", secret: "test-secret", collectorToken: "a".repeat(64) };
  vi.stubEnv("USAGEMAX_ENABLE_RETIRED_IMPORT", "true");
  vi.stubEnv("USAGEMAX_IMPORT_SECRET", args.secret);
  const devices = Array.from({ length: 205 }, (_, i) => ({ key: "private-" + i, date: day, totalTokens: 1 }));
  vi.stubGlobal("fetch", vi.fn<typeof fetch>(async url => {
    const target = new URL(String(url));
    if (target.searchParams.get("groupBy") === "device") return Response.json({ days: devices });
    if (target.searchParams.get("groupBy") === "source") return Response.json({ days: [] });
    if (target.pathname.endsWith("/daily")) return Response.json({ days: [{ key: "model", date: day, totalTokens: 205 }] });
    return Response.json({ user: { name: "Importer" }, stats: { totalTokens: 205 } });
  }));
  const ids = await t.mutation(internal.imports.begin, {
    handle: args.handle, displayName: "Importer", sourceUrl: "test", collectorKeyHash: await sha256(args.collectorToken),
    collectorKeyPrefix: "a", now: Date.now(),
  });
  const hash = (key: string) => sha256(`${args.secret}\u0000device\u0000${args.handle}\u0000${key}`);
  // A prior truncated registry may have assigned the same number in separate batches.
  const prior = await Promise.all([devices[0], devices[204]].map(device => hash(device.key)));
  await t.run(async ctx => {
    for (const deviceHash of prior) await ctx.db.insert("profileDevices", {
      ...ids, deviceHash, publicLabel: "Device 101", firstSeenAt: 1, lastSeenAt: 1,
    });
  });
  await expect(t.mutation(internal.imports.registerDevices, {
    ...ids, deviceHashes: Array(101).fill("too-many"), now: Date.now(),
  })).rejects.toThrow("IMPORT_DEVICE_BATCH_LIMIT");
  const run = async () => {
    expect(await t.action(api.imports.importTokenMaxxing, args)).toMatchObject({ importedDimensions: 205 });
    const dimensions = await t.run(ctx => ctx.db.query("dailyDimensions").collect());
    expect(dimensions).toHaveLength(205);
    expect(new Set(dimensions.map(r => r.key)).size).toBe(205);
    expect(JSON.stringify(dimensions)).not.toContain("private-");
    expect(await t.run(ctx => ctx.db.query("profileStats").first())).toMatchObject({ deviceCount: 205 });
    expect(await t.run(ctx => ctx.db.query("profileDevices").collect())).toHaveLength(205);
    return new Map(dimensions.map(r => [r.keyHash, r.key]));
  };
  const labels = await run();
  expect(labels.get(prior[0])).toBe("Device 101");
  devices.reverse();
  expect(await run()).toEqual(labels);
});
