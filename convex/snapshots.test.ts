import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, test, vi } from "vitest";
import rateLimiterTest from "@convex-dev/rate-limiter/test";
import { convexTest, type TestConvex } from "convex-test";

import schema from "./schema";
import { collectorWriter } from "./collectorAccess";
import { api, internal } from "./_generated/api";
import { buildSnapshotPlan } from "../packages/cli/src/core.js";
import { buildSnapshotUploadRequests } from "../packages/cli/src/upload.js";
import { resumeUpload } from "../packages/cli/src/resume.js";
import { requestSnapshot } from "../packages/cli/src/transport.js";

const modules = import.meta.glob("./**/*.ts");
const token = `umx_${"a".repeat(64)}`;
const keyHash = createHash("sha256").update(token).digest("hex");

const counters = (totalTokens: number, costMicros = totalTokens * 10) => ({
  inputTokens: totalTokens,
  outputTokens: 0,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  reasoningTokens: 0,
  unclassifiedTokens: 0,
  totalTokens,
  costMicros,
  requests: 0,
  errors: 0,
});
const rowForCoverage = (model: string, totalTokens: number, now: number) => ({
  provider: "openai",
  model,
  previous: counters(0),
  current: counters(totalTokens),
  costBasis: "estimated" as const,
  contentHash: model,
  lastUsedAt: now,
});

async function seed(t: TestConvex<typeof schema>, now: number) {
  return t.run(async (ctx) => {
    const workspaceId = await ctx.db.insert("workspaces", { slug: "snapshot", name: "Snapshot", plan: "free", isPublic: true, retentionDays: 30, createdAt: now });
    const profileId = await ctx.db.insert("profiles", { workspaceId, handle: "snapshot", displayName: "Snapshot", bio: "", isPublic: true, isVerified: false, verification: "collector", createdAt: now });
    await ctx.db.insert("profileStats", { workspaceId, profileId, totalTokens: 0, totalCostMicros: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, unclassifiedTokens: 0, sessions: 0, activeDays: 0, currentStreakDays: 0, longestStreakDays: 0, deviceCount: 0, topModel: "unknown", updatedAt: now });
    const collectorId = await ctx.db.insert("collectors", { workspaceId, profileId, name: "Snapshot collector", keyHash, keyPrefix: "umx_snap", scopes: ["telemetry:write"], createdAt: now });
    return { workspaceId, profileId, collectorId };
  });
}

describe("authoritative collector snapshots", () => {
  let t: TestConvex<typeof schema>;

  beforeEach(() => {
    t = convexTest(schema, modules);
    rateLimiterTest.register(t);
  });

  test("backfills proven estimates across projections and preserves reported charges and old collector retries", async () => {
    vi.useFakeTimers();
    const now = Date.parse("2026-11-22T12:00:00Z");
    vi.setSystemTime(now);
    try {
      const { profileId } = await seed(t, now);
      const day = "2026-11-20";
      const historicalRows = [
        { ...rowForCoverage("gpt-6.2-sol", 1000, now), current: counters(1000, 0), costBasis: "unknown" as const },
        { ...rowForCoverage("gpt-6.1-sol", 1000, now), current: counters(1000, 4000) },
        { ...rowForCoverage("grok-4.7", 1000, now), provider: "xai", current: counters(1000, 2640) },
        { ...rowForCoverage("gpt-6.2-astra", 1000, now), current: counters(1000, 6000), costBasis: "reported" as const },
        { ...rowForCoverage("gpt-6.1-terra", 300_000, now), current: counters(300_000, 0), costBasis: "unknown" as const },
      ];
      const sync = async (runId: string, rows: typeof historicalRows, pricingVersion: string, revision: number, source = "codex") => {
        await t.mutation(internal.snapshots.beginRun, { keyHash, runId, mode: "incremental", sourceCount: 1,
          partitionCount: 1, inventoryComplete: true, inventoryErrors: 0, inventoryTruncated: false, now });
        await t.mutation(internal.snapshots.commitPartition, { keyHash, runId, partitionId: runId, payloadHash: runId,
          revision, source, day, complete: false, rows, now, pricingVersion });
        await t.mutation(internal.snapshots.completeRun, { keyHash, runId, now });
      };
      await sync("historical-price", historicalRows, "unreviewed-fixture", 1);
      await t.run(async (ctx) => {
        const rows = await ctx.db.query("collectorUsageSnapshots").withIndex("by_profileId_and_day",
          (q) => q.eq("profileId", profileId).eq("day", day)).take(10);
        for (const row of rows) await ctx.db.patch(row._id, { pricingVersion: row.model === "gpt-6.1-sol"
          ? "ccusage@20.0.51:live-with-bundled-fallback:direct-v1" : "ccusage@20.0.20" });
      });
      const preview = await t.mutation(internal.pricingBackfill.preview, { cursor: null });
      expect(preview).toMatchObject({ scanned: 5, corrected: 3, protectedReported: 1, insufficientEvidence: 1, missingProjection: 0 });
      expect((await t.query(api.public.profile, { handle: "snapshot" }))?.stats?.totalCostMicros).toBe(12640);

      await t.mutation(internal.pricingBackfill.start, {});
      await t.finishAllScheduledFunctions(vi.runAllTimers);
      expect(await t.query(internal.pricingBackfill.status, {})).toMatchObject({ status: "complete", corrected: 3, protectedReported: 1 });
      expect((await t.query(api.public.profile, { handle: "snapshot" }))?.stats).toMatchObject({ totalCostMicros: 12_000, totalTokens: 304_000 });

      await t.run(async (ctx) => {
        const rows = await ctx.db.query("collectorUsageSnapshots").withIndex("by_profileId_and_day",
          (q) => q.eq("profileId", profileId).eq("day", day)).take(10);
        expect(rows.find((row) => row.model === "gpt-6.2-astra")?.costMicros).toBe(6000);
        expect(rows.find((row) => row.model === "gpt-6.2-sol")?.priceCorrection?.originalCostMicros).toBe(0);
        expect(rows.find((row) => row.model === "gpt-6.1-sol")).toMatchObject({
          costMicros: 2000, costBasis: "api-equivalent", priceCorrection: { originalCostMicros: 4000 },
        });
        expect(rows.find((row) => row.model === "grok-4.7")?.priceCorrection?.originalCostMicros).toBe(2640);
        const profileDay = await ctx.db.query("profileDailyTotals").withIndex("by_profileId_and_day",
          (q) => q.eq("profileId", profileId).eq("day", day)).unique();
        expect(profileDay?.costMicros).toBe(12_000);
        const leaderboard = await ctx.db.query("leaderboardEntries").withIndex("by_profileId_and_period_and_metric",
          (q) => q.eq("profileId", profileId).eq("period", "all").eq("metric", "spend")).unique();
        expect(leaderboard?.score).toBe(12_000);
        expect((await ctx.db.query("networkCounterShards").first())?.totalCostMicros).toBe(12_000);
      });

      const oldReplay = historicalRows.map((row) => row.costBasis === "reported"
        ? { ...row, current: counters(1000, 9000), costBasis: "estimated" as const }
        : row);
      await sync("pricing-old-replay", oldReplay, "ccusage@20.0.20", 2);
      await t.mutation(internal.pricingBackfill.start, {});
      expect((await t.query(api.public.profile, { handle: "snapshot" }))?.stats?.totalCostMicros).toBe(12_000);
      expect(await t.query(internal.pricingBackfill.status, {})).toMatchObject({ status: "complete", corrected: 3 });

      await sync("new-claude-price", [{ ...rowForCoverage("claude-haiku-5-5", 1000, now), provider: "anthropic",
        current: counters(1000, 0), costBasis: "unknown" }], "ccusage@20.1.2:live-with-bundled-fallback:direct-v1", 3, "claude");
      expect((await t.query(api.public.profile, { handle: "snapshot" }))?.stats?.totalCostMicros).toBe(12_100);
    } finally {
      vi.useRealTimers();
    }
  });

  test("continues a historical pricing sweep across pages without counting retries", async () => {
    vi.useFakeTimers();
    const now = Date.parse("2026-11-22T12:00:00Z");
    vi.setSystemTime(now);
    try {
      const owner = await seed(t, now);
      await t.run(async (ctx) => {
        for (let i = 0; i < 51; i++) {
          await ctx.db.insert("collectorUsageSnapshots", { ...owner, source: "other", day: "2026-11-20",
            provider: "other", model: "model-" + i, ...counters(1), costBasis: "reported",
            contentHash: String(i), revision: 1, lastUsedAt: now, updatedAt: now });
        }
      });
      await t.mutation(internal.pricingBackfill.start, {});
      await t.mutation(internal.pricingBackfill.start, {});
      await t.finishAllScheduledFunctions(vi.runAllTimers);
      expect(await t.query(internal.pricingBackfill.status, {})).toMatchObject({
        status: "complete", scanned: 51, corrected: 0, protectedReported: 51,
      });
    } finally {
      vi.useRealTimers();
    }
  });

  test("older Devin uploads can add tokens and cost without erasing verified requests", async () => {
    const now = Date.parse("2026-11-29T12:00:00Z");
    await seed(t, now);
    const sync = async (revision: number, inputTokens: number, requests: number, certified = false) => {
      const run = { keyHash, runId: `request-ids-${revision}`, now: now + revision };
      await t.mutation(internal.snapshots.beginRun, { ...run, mode: "full", sourceCount: 1, partitionCount: 1,
        inventoryComplete: true, inventoryErrors: 0, inventoryTruncated: false, parserCoverageCertified: certified });
      await t.mutation(internal.snapshots.commitPartition, { ...run, partitionId: run.runId, payloadHash: run.runId, revision,
        source: "devin", day: "2026-11-28", complete: certified, pricingVersion: "ccusage@20.1.2:live-with-bundled-fallback:direct-v1",
        rows: [{ ...rowForCoverage("swe-2.1", inputTokens, now), provider: "cognition", costBasis: "unknown",
          current: { ...counters(inputTokens, 0), requests } }] });
      await t.mutation(internal.snapshots.completeRun, run);
      return t.run(ctx => ctx.db.query("dailyUsage").unique());
    };
    const initial = await sync(1, 50, 2);
    expect(initial).toMatchObject({ totalTokens: 50, requests: 2, costBasis: "estimated" });
    const legacy = await sync(2, 110, 0);
    expect(legacy).toMatchObject({ totalTokens: 110, requests: 2 });
    expect(legacy!.costMicros).toBeGreaterThan(initial!.costMicros);
    expect(await sync(3, 120, 1)).toMatchObject({ totalTokens: 120, requests: 2 });
    expect(await sync(4, 40, 1)).toMatchObject({ totalTokens: 120, requests: 2 });
    expect(await t.run(ctx => ctx.db.query("collectorUsageSnapshots").unique())).toMatchObject({ totalTokens: 120, requests: 2 });
    expect(await sync(5, 120, 1, true)).toMatchObject({ totalTokens: 120, requests: 1 });
  });

  test("estimates saved and incremental Devin snapshots without changing token counts or reported charges", async () => {
    vi.useFakeTimers();
    const now = Date.parse("2026-11-29T12:00:00Z");
    vi.setSystemTime(now);
    try {
      const { profileId } = await seed(t, now);
      const day = "2026-11-28";
      const pricingVersion = "ccusage@20.1.2:live-with-bundled-fallback:direct-v1";
      const devinRow = (model: string, inputTokens: number, costBasis: "unknown" | "reported" = "unknown", costMicros = 0) => ({
        ...rowForCoverage(model, 0, now),
        provider: "cognition",
        costBasis,
        current: {
          ...counters(inputTokens + 120, costMicros),
          inputTokens, outputTokens: 20, cacheReadTokens: 100,
        },
      });
      const swe20 = devinRow("swe-2.0", 10);
      const swe21 = devinRow("swe-2.1", 10);
      const unsupported = devinRow("swe-2.1-test", 10);
      const flash = devinRow("swe-2.0-flash", 10, "reported", 42);
      const sync = async (revision: number, rows: (typeof swe20)[], version = pricingVersion) => {
        const runId = `devin-pricing-${revision}`;
        await t.mutation(internal.snapshots.beginRun, { keyHash, runId, mode: "incremental", sourceCount: 1,
          partitionCount: 1, inventoryComplete: true, inventoryErrors: 0, inventoryTruncated: false, now });
        await t.mutation(internal.snapshots.commitPartition, { keyHash, runId, partitionId: runId, payloadHash: runId,
          revision, source: "devin", day, complete: false, rows, now, pricingVersion: version });
        await t.mutation(internal.snapshots.completeRun, { keyHash, runId, now });
      };
      const dailyRows = async () => t.run(async (ctx) => ctx.db.query("dailyUsage").withIndex("by_profileId_and_day",
        (q) => q.eq("profileId", profileId).eq("day", day)).take(5));

      // Simulate snapshots saved by an older server that accepted the same collector version.
      await sync(1, [swe20, swe21, unsupported, flash], "unreviewed-fixture");
      await t.run(async (ctx) => {
        const rows = await ctx.db.query("collectorUsageSnapshots").withIndex("by_profileId_and_day",
          (q) => q.eq("profileId", profileId).eq("day", day)).take(5);
        for (const row of rows) await ctx.db.patch(row._id, { pricingVersion });
      });
      expect((await dailyRows()).find((row) => row.model === swe20.model)).toMatchObject({ costBasis: "unknown" });

      const swe21Next = devinRow("swe-2.1", 20);
      await sync(2, [swe21Next]);
      expect((await dailyRows()).find((row) => row.model === swe21.model)).toMatchObject({
        totalTokens: 140, costMicros: 260, costBasis: "estimated",
      });
      expect(await t.mutation(internal.pricingBackfill.preview, { cursor: null })).toMatchObject({
        scanned: 4, corrected: 1, protectedReported: 1, insufficientEvidence: 1, unchanged: 1,
      });
      await t.mutation(internal.pricingBackfill.start, {});
      await t.finishAllScheduledFunctions(vi.runAllTimers);
      expect(await t.query(internal.pricingBackfill.status, {})).toMatchObject({ status: "complete", corrected: 1 });
      expect(await dailyRows()).toEqual(expect.arrayContaining([
        expect.objectContaining({ model: swe20.model, totalTokens: 130, costMicros: 360, costBasis: "estimated" }),
        expect.objectContaining({ model: unsupported.model, totalTokens: 130, costMicros: 0, costBasis: "unknown" }),
        expect.objectContaining({ model: flash.model, totalTokens: 130, costMicros: 42, costBasis: "reported" }),
      ]));

      await sync(3, [devinRow("swe-2.0", 20), swe21Next]);
      await sync(4, [devinRow("swe-2.0", 20), swe21Next]);
      expect((await t.query(api.public.profile, { handle: "snapshot" }))?.stats).toMatchObject({
        totalTokens: 540, totalCostMicros: 692,
      });
    } finally {
      vi.useRealTimers();
    }
  });

  test("recovers a stale price from the indexed queue once across projections without a collector replay", async () => {
    vi.useFakeTimers();
    const now = Date.parse("2026-12-12T12:00:00Z");
    vi.setSystemTime(now);
    try {
      await seed(t, now);
      const catalog = { provider: "cognition" as const, revision: "a".repeat(64),
        models: [{ model: "swe-2.5", standard: { input: 3, output: 9, cacheRead: 0.1 } }] };
      await t.mutation(internal.officialPricing.recordObservation, { ...catalog, observedAt: now - 5 * 86_400_000 });
      const runId = "stale-price";
      await t.mutation(internal.snapshots.beginRun, { keyHash, runId, mode: "incremental", sourceCount: 1,
        partitionCount: 1, inventoryComplete: true, inventoryErrors: 0, inventoryTruncated: false, now });
      await t.mutation(internal.snapshots.commitPartition, { keyHash, runId, partitionId: runId, payloadHash: runId,
        revision: 1, source: "devin", day: "2026-12-12", complete: false, now,
        pricingVersion: "ccusage@21.0.0:bundled:direct-v1", rows: [
          { ...rowForCoverage("swe-2.5-high", 100, now), provider: "cognition", costBasis: "unknown", current: counters(100, 0) },
          { ...rowForCoverage("swe-2.5-flash", 50, now), provider: "cognition", costBasis: "reported", current: counters(50, 0) },
        ] });
      await t.mutation(internal.snapshots.completeRun, { keyHash, runId, now });
      await t.finishAllScheduledFunctions(vi.runAllTimers);
      const pending = () => t.run(ctx => ctx.db.query("collectorUsageSnapshots")
        .withIndex("by_pricingRetryAt", q => q.gt("pricingRetryAt", 0)).take(2));
      expect(await pending()).toMatchObject([{ costMicros: 0, pricingRetryAttempts: 0 }]);
      const retry = () => t.mutation(internal.pricingBackfill.retryMissing, {});
      vi.setSystemTime(now + 3_600_000);
      expect(await retry()).toBe(0);
      expect(await pending()).toMatchObject([{ costMicros: 0, pricingRetryAttempts: 1 }]);
      await t.mutation(internal.officialPricing.recordObservation, { ...catalog, observedAt: Date.now() });
      vi.setSystemTime(now + 3 * 3_600_000);
      expect(await retry()).toBe(1);
      expect(await retry()).toBe(0);
      await t.finishAllScheduledFunctions(vi.runAllTimers);
      expect(await pending()).toEqual([]);
      await t.run(async ctx => {
        expect(await ctx.db.query("profileStats").unique()).toMatchObject({ totalTokens: 150, totalCostMicros: 300 });
        expect(await ctx.db.query("networkCounterShards").unique()).toMatchObject({ totalTokens: 150, totalCostMicros: 300 });
        expect(await ctx.db.query("profileDailyTotals").unique()).toMatchObject({ totalTokens: 150, costMicros: 300 });
        expect(await ctx.db.query("dailyDimensions").take(3)).toMatchObject([{ costMicros: 300 }, { costMicros: 300 }]);
        for (const table of ["dailyUsage", "modelTotals", "collectorUsageSnapshots"] as const) {
          const rows = await ctx.db.query(table).take(2);
          expect(rows.find(r => r.model === "swe-2.5-high")).toMatchObject({ costMicros: 300, costBasis: "estimated" });
          expect(rows.find(r => r.model === "swe-2.5-flash")).toMatchObject({ costMicros: 0, costBasis: "reported" });
        }
      });
    } finally {
      vi.useRealTimers();
    }
  });

  test("an explicit tier conflict restores the parser amount and an older replay cannot override it", async () => {
    vi.useFakeTimers();
    const now = Date.parse("2026-12-12T12:00:00Z");
    vi.setSystemTime(now);
    try {
      await seed(t, now);
      await t.mutation(internal.officialPricing.recordObservation, {
        provider: "openai", revision: "c".repeat(64), observedAt: now - 86_400_000,
        models: [{ model: "gpt-test", standard: { input: 3, output: 10, cacheRead: null } }],
      });
      const sync = async (revision: number, suffix: string) => {
        const runId = "tier-" + revision;
        await t.mutation(internal.snapshots.beginRun, { keyHash, runId, mode: "incremental", sourceCount: 1,
          partitionCount: 1, inventoryComplete: true, inventoryErrors: 0, inventoryTruncated: false, now });
        await t.mutation(internal.snapshots.commitPartition, { keyHash, runId, partitionId: runId, payloadHash: runId,
          revision, source: "codex", day: "2026-12-12", complete: false, now,
          pricingVersion: "ccusage@20.1.3:bundled:direct-v1" + suffix,
          rows: [{ ...rowForCoverage("gpt-test", 100, now), current: counters(100, 150) }] });
        await t.mutation(internal.snapshots.completeRun, { keyHash, runId, now });
        await t.finishAllScheduledFunctions(vi.runAllTimers);
        return t.run(ctx => ctx.db.query("collectorUsageSnapshots").unique());
      };
      expect(await sync(1, "")).toMatchObject({ costBasis: "api-equivalent", costMicros: 300 });
      expect(await sync(2, ":tier-unverified")).toMatchObject({ costBasis: "estimated", costMicros: 150 });
      expect(await sync(3, "")).toMatchObject({ costBasis: "estimated", costMicros: 150 });
      expect(await t.run(ctx => ctx.db.query("profileStats").unique())).toMatchObject({ totalTokens: 100, totalCostMicros: 150 });
    } finally {
      vi.useRealTimers();
    }
  });

  test("qualified supplemental routes fill only missing costs, preserving reported zero and parser estimates", async () => {
    vi.useFakeTimers();
    const now = Date.parse("2026-12-12T12:00:00Z");
    vi.setSystemTime(now);
    try {
      await seed(t, now);
      await t.mutation(internal.officialPricing.recordObservation, {
        provider: "deepseek", revision: "b".repeat(64), observedAt: now - 86_400_000,
        models: ["a", "b", "c", "d"].map(model => ({ model, standard: { input: 4, output: 9, cacheRead: null } })),
      });
      const runId = "supplemental";
      await t.mutation(internal.snapshots.beginRun, { keyHash, runId, mode: "incremental", sourceCount: 1,
        partitionCount: 1, inventoryComplete: true, inventoryErrors: 0, inventoryTruncated: false, now });
      await t.mutation(internal.snapshots.commitPartition, { keyHash, runId, partitionId: runId, payloadHash: runId,
        revision: 1, source: "opencode", day: "2026-12-12", complete: false, now,
        pricingVersion: "ccusage@20.2.0:bundled:direct-v1",
        rows: ["deepseek/a", "deepseek/b", "deepseek/c", "d", "another/a"].map((model, index) => ({
          ...rowForCoverage(model, 100, now), provider: "deepseek", current: counters(100, index === 1 ? 42 : 0),
          costBasis: index === 1 ? "estimated" : index === 2 ? "reported" : "unknown",
        } as const)),
      });
      await t.mutation(internal.snapshots.completeRun, { keyHash, runId, now });
      await t.finishAllScheduledFunctions(vi.runAllTimers);
      const rows = await t.run(ctx => ctx.db.query("collectorUsageSnapshots").take(5));
      expect(rows.find(r => r.model === "deepseek/a")).toMatchObject({
        costMicros: 400, costBasis: "estimated", priceCorrection: { rateCardVersion: expect.stringMatching(/^models-dev-v1:deepseek:/) },
      });
      expect(rows.find(r => r.model === "deepseek/b")).toMatchObject({ costMicros: 42, costBasis: "estimated" });
      expect(rows.find(r => r.model === "deepseek/c")).toMatchObject({ costMicros: 0, costBasis: "reported" });
      expect(rows.filter(r => r.costBasis === "unknown").map(r => r.model).sort()).toEqual(["another/a", "d"]);
    } finally {
      vi.useRealTimers();
    }
  });

  test("actual CLI chunk bytes are accepted through the HTTP contract before noon", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-09-14T06:00:00Z"));
    try {
      await seed(t, Date.now());
      const plan = buildSnapshotPlan({ daily: [{ agent: "codex", period: "2026-09-14", modelBreakdowns: Array.from({ length: 101 }, (_, i) => ({ modelName: `gpt-test-${i}`, inputTokens: 1 })) }] }, {}, { bootstrap: true, full: true, complete: false, runId: "wire", revision: Date.now() });
      const post = (payload: unknown) => t.fetch("/v2/usage/snapshots", { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json", "x-usagemax-device-id": "01234567-89ab-4cde-8fab-0123456789ab" }, body: JSON.stringify(payload) });
      const started = await post({ operation: "begin", runId: "wire", mode: "full", partitionCount: plan.partitions.length, sourceCount: 1, inventoryComplete: false, inventoryErrors: 0, inventoryTruncated: false });
      expect(started.status).toBe(202);
      expect(started.headers.get("location")).toBe("https://usagemax.com/api/v2/usage/snapshots/wire");
      expect(await started.json()).toMatchObject({ ok: true, runId: "wire", statusUrl: "https://usagemax.com/api/v2/usage/snapshots/wire" });
      const committed = await post({ operation: "partitions", runId: "wire", partitions: plan.partitions });
      expect(await committed.json()).toMatchObject({ ok: true });
      expect((await post({ operation: "complete", runId: "wire" })).status).toBe(200);
      expect((await t.query(api.public.profile, { handle: "snapshot" }))?.stats?.totalTokens).toBe(101);
    } finally { vi.useRealTimers(); }
  });

  test("an interrupted CLI sync resumes through Convex HTTP with both Devin models priced exactly once", async () => {
    const checkpointDirectory = await mkdtemp(join(tmpdir(), "umx-http-sync-"));
    try {
      const now = Date.now();
      await seed(t, now);
      const runId = "devin-resume";
      const daily = [{ agent: "devin", period: "2026-11-28", modelBreakdowns: ["swe-2.0", "swe-2.1"].map(modelName =>
        ({ modelName, inputTokens: 100, outputTokens: 20, cost: 0 })) }];
      const plan = buildSnapshotPlan({ daily }, {}, {
        runId, complete: false, pricingVersion: "ccusage@20.1.2:live-with-bundled-fallback:direct-v1", revision: now,
      });
      const { requests } = buildSnapshotUploadRequests({
        runId, begin: { runId, mode: "incremental", partitionCount: plan.partitions.length, sourceCount: 1,
          inventoryComplete: true, inventoryErrors: 0, inventoryTruncated: false },
        partitions: plan.partitions,
        sessions: [{ source: "devin", sessionKey: "a".repeat(64) }],
      });
      let disk = JSON.stringify({ token, deviceId: "01234567-89ab-4cde-8fab-0123456789ab", snapshots: {},
        pendingSync: { version: 1, runId, cursor: 0, requests, checkpoint: { snapshots: plan.nextSnapshots } } });
      const sent: string[] = [];
      const path = "/v2/usage/snapshots";
      const upload = () => resumeUpload(JSON.parse(disk), {
        checkpointDirectory,
        save: async (config: unknown) => { disk = JSON.stringify(config); },
        request: (config: unknown, operation: string, payload: unknown) => requestSnapshot(path, config, operation, payload, {
          attempts: 1,
          fetchImpl: async (endpoint, init) => {
            sent.push(String(init?.body));
            const response = await t.fetch(String(endpoint), init);
            if (sent.length === 3 && response.ok) throw new Error("connection lost after commit");
            return response;
          },
        }),
      });
      await expect(upload()).rejects.toThrow("resume saved run devin-resume");
      expect(JSON.parse(disk).snapshots).toEqual({});
      await expect(upload()).resolves.toMatchObject({ uploadMetrics: { operationsAcknowledged: 2 } });
      expect(sent.map(body => JSON.parse(body).operation)).toEqual(["begin", "sessions", "partitions", "partitions", "complete"]);
      expect(sent[2]).toEqual(sent[3]);
      expect(JSON.parse(disk)).not.toHaveProperty("pendingSync");
      const stats = await t.run(ctx => ctx.db.query("profileStats").unique());
      expect(stats).toMatchObject({ totalTokens: 240, sessions: 1 });
      const rows = await t.run(ctx => ctx.db.query("dailyUsage").take(3));
      expect(rows.map(row => row.model).sort()).toEqual(["swe-2.0", "swe-2.1"]);
      for (const row of rows) {
        expect(row).toMatchObject({ totalTokens: 120, costBasis: "estimated" });
        expect(row.costMicros).toBeGreaterThan(0);
      }
      expect(stats?.totalCostMicros).toBe(rows.reduce((sum, row) => sum + row.costMicros, 0));
      expect(buildSnapshotPlan({ daily }, JSON.parse(disk).snapshots, { complete: false }).partitions).toHaveLength(0);
    } finally {
      await rm(checkpointDirectory, { recursive: true, force: true });
    }
  });

  test("HTTP snapshot endpoint accepts bounded session and partition batches", async () => {
    const now = Date.UTC(2026, 8, 14, 12);
    await seed(t, now);
    const post = (payload: unknown) => t.fetch("/v2/usage/snapshots", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json", "x-usagemax-device-id": "01234567-89ab-4cde-8fab-0123456789ab" },
      body: JSON.stringify(payload),
    });
    const sessions = Array.from({ length: 250 }, (_, index) => ({ source: "codex", sessionKey: index.toString(16).padStart(64, "0") }));
    await post({ operation: "begin", runId: "sessions-250", mode: "incremental", partitionCount: 0, sourceCount: 1, inventoryComplete: true, inventoryErrors: 0, inventoryTruncated: false });
    const accepted = await post({ operation: "sessions", runId: "sessions-250", sessions });
    expect(accepted.status).toBe(202);
    expect(await accepted.json()).toMatchObject({ ok: true, accepted: 250, duplicates: 0 });
    expect((await post({ operation: "sessions", runId: "sessions-250", sessions: [...sessions, sessions[0]] })).status).toBe(400);
    expect((await post({ operation: "complete", runId: "sessions-250" })).status).toBe(200);

    const report = { daily: Array.from({ length: 20 }, (_, index) => ({
      agent: "codex",
      period: `2026-09-${String(index + 1).padStart(2, "0")}`,
      modelBreakdowns: [{ modelName: "gpt-test", inputTokens: 1 }],
    })) };
    const plan = buildSnapshotPlan(report, {}, { full: true, complete: false, runId: "partitions-20", revision: now });
    expect(plan.partitions).toHaveLength(20);
    await post({ operation: "begin", runId: "partitions-20", mode: "full", partitionCount: 20, sourceCount: 1, inventoryComplete: false, inventoryErrors: 0, inventoryTruncated: false });
    const committed = await post({ operation: "partitions", runId: "partitions-20", partitions: plan.partitions });
    expect(committed.status).toBe(202);
    expect(await committed.json()).toMatchObject({ ok: true, replays: 0 });
    expect((await post({ operation: "partitions", runId: "partitions-20", partitions: [...plan.partitions, plan.partitions[0]] })).status).toBe(400);
    expect((await post({ operation: "complete", runId: "partitions-20" })).status).toBe(200);
  });

  test("HTTP rejects truncated identities, invalid date ranges and malformed session batches before writes", async () => {
    await seed(t, Date.now());
    const post = (payload: unknown) => t.fetch("/v2/usage/snapshots", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json", "x-usagemax-device-id": "01234567-89ab-4cde-8fab-0123456789ab" },
      body: JSON.stringify(payload),
    });
    const begin = { operation: "begin", runId: "guard", mode: "full", partitionCount: 1, sourceCount: 1,
      inventoryComplete: true, inventoryErrors: 0, inventoryTruncated: false, parserCoverageCertified: true };
    for (const invalid of [{ runId: "x".repeat(81) }, { runId: "guard/pre" }, { coverageStartDay: "2026-02-31" },
      { coverageStartDay: "2026-03-01", coverageEndDay: "2026-02-28" }]) {
      expect((await post({ ...begin, ...invalid })).status).toBe(400);
    }
    expect(await t.run(ctx => ctx.db.query("snapshotRuns").first())).toBeNull();
    expect((await post(begin)).status).toBe(202);
    expect((await post(begin)).status).toBe(200);
    expect((await post({ ...begin, partitionCount: 2 })).status).toBe(409);
    for (const sessions of [null, {}, [{ source: "codex", sessionKey: "a".repeat(65) }]]) {
      expect((await post({ operation: "sessions", runId: "guard", sessions })).status).toBe(400);
    }
    const plan = buildSnapshotPlan({ daily: [{ agent: "codex", period: "2026-09-14",
      modelBreakdowns: [{ modelName: "gpt-test", inputTokens: 1 }] }] }, {}, { full: true, complete: false, runId: "guard" });
    // A certified manifest with an incomplete partition is a permanent client error.
    expect((await post({ operation: "partitions", runId: "guard", partitions: plan.partitions })).status).toBe(400);
    expect(await t.run(ctx => ctx.db.query("snapshotReceipts").first())).toBeNull();
    expect(await t.run(ctx => ctx.db.query("collectorSessions").first())).toBeNull();
  });

  test("retries only an exhausted write conflict and only once for the entire request", async () => {
    vi.useFakeTimers();
    try {
      const write = collectorWriter();
      const permanent = vi.fn().mockRejectedValue(new Error("IDEMPOTENCY_CONFLICT"));
      await expect(write(permanent)).rejects.toThrow("IDEMPOTENCY_CONFLICT");
      expect(permanent).toHaveBeenCalledTimes(1);
      const temporary = vi.fn()
        .mockRejectedValueOnce(new Error('Documents read from or written to the "profileStats" table changed while this mutation was being run and on every subsequent retry.'))
        .mockResolvedValueOnce({ changedRows: 1 })
        .mockRejectedValue(new Error("OptimisticConcurrencyControlFailure"));
      const pending = write(temporary);
      await vi.runAllTimersAsync();
      expect(await pending).toEqual({ changedRows: 1 });
      await expect(write(temporary)).rejects.toThrow("OptimisticConcurrencyControlFailure");
      expect(temporary).toHaveBeenCalledTimes(3);
    } finally { vi.useRealTimers(); }
  });

  test("batches 20 certified days with one set of shared updates, no empty cleanups, and safe mixed replays", async () => {
    const now = Date.UTC(2026, 8, 20, 12);
    await seed(t, now);
    const runId = "history";
    const partitions = Array.from({ length: 20 }, (_, i) => ({
      source: i % 2 ? "codex" : "other",
      day: `2026-09-${String(i + 1).padStart(2, "0")}`,
      partitionId: `part-${i}`, payloadHash: `hash-${i}`,
      revision: 1, chunkIndex: 0, chunkCount: 1, complete: true,
      rows: Array.from({ length: 5 }, (_, j) => ({
        ...rowForCoverage(`test-${j}`, 1, now), current: { ...counters(1), requests: 1 },
      })),
    }));
    const args = { keyHash, runId, now };
    await t.mutation(internal.snapshots.beginRun, {
      ...args, mode: "full", sourceCount: 2, partitionCount: 20, inventoryComplete: true,
      inventoryErrors: 0, inventoryTruncated: false, parserCoverageCertified: true,
    });
    const measured = await t.run(async ctx => {
      const result = await ctx.runMutation(internal.snapshots.commitPartitionBatch, { ...args, partitions });
      return { result, metrics: await ctx.meta.getTransactionMetrics() };
    });
    expect(measured.result).toEqual({ replays: 0, changedRows: 100, correctionRows: 0 });
    expect(measured.metrics.functionsScheduled.used).toBe(0);
    expect(measured.metrics.documentsWritten.used).toBeLessThan(420);
    expect(await t.run(ctx => ctx.db.query("snapshotChunkGroups").first())).toBeNull();
    expect(await t.run(ctx => ctx.db.query("networkCounterShards").unique())).toMatchObject({
      totalTokens: 100, totalCostMicros: 1000, eventsToday: 5,
    });
    expect((await t.query(api.public.profile, { handle: "snapshot" }))?.stats).toMatchObject({
      activeDays: 20, sources: ["codex", "other"], totalTokens: 100, totalCostMicros: 1000, deviceCount: 1,
    });
    await expect(t.mutation(internal.snapshots.commitPartitionBatch, {
      ...args, partitions: [{ ...partitions[0], partitionId: "changed-id" }],
    })).rejects.toThrow("SNAPSHOT_CHUNK_OUT_OF_ORDER");
    await expect(t.mutation(internal.snapshots.commitPartitionBatch, {
      ...args, partitions: [partitions[0], { ...partitions[1], payloadHash: "conflict" }],
    })).rejects.toThrow("IDEMPOTENCY_CONFLICT");
    await t.mutation(internal.snapshots.completeRun, args);
    const replay = await t.run(async ctx => {
      const result = await ctx.runMutation(internal.snapshots.commitPartitionBatch, { ...args, partitions });
      return { result, metrics: await ctx.meta.getTransactionMetrics() };
    });
    expect(replay.result).toEqual({ replays: 20, changedRows: 100, correctionRows: 0 });
    expect(replay.metrics.documentsWritten.used).toBe(0);

    const next = { ...args, runId: "history-corrections", now: now + 1 };
    await t.mutation(internal.snapshots.beginRun, {
      ...next, mode: "full", sourceCount: 2, partitionCount: 2, inventoryComplete: true,
      inventoryErrors: 0, inventoryTruncated: false, parserCoverageCertified: true,
    });
    const corrections = partitions.slice(-2).map(p => ({
      ...p, partitionId: `correct-${p.partitionId}`, payloadHash: `correct-${p.payloadHash}`,
      revision: 2, rows: p.rows.map(row => ({ ...row, current: counters(0) })),
    }));
    await t.mutation(internal.snapshots.commitPartition, { ...next, ...corrections[0] });
    const mixed = await t.mutation(internal.snapshots.commitPartitionBatch, {
      ...next, partitions: [...corrections, corrections[1]],
    });
    expect(mixed).toEqual({ replays: 2, changedRows: 15, correctionRows: 15 });
    expect(await t.mutation(internal.snapshots.completeRun, next)).toMatchObject({ changedRows: 10, correctionRows: 10 });
    expect(await t.run(ctx => ctx.db.query("networkCounterShards").unique())).toMatchObject({
      totalTokens: 90, totalCostMicros: 900, eventsToday: 0,
    });
    expect((await t.query(api.public.profile, { handle: "snapshot" }))?.stats).toMatchObject({
      activeDays: 18, totalTokens: 90, totalCostMicros: 900, longestStreakDays: 18, currentStreakDays: 0,
    });
  });

  test("rejects over-budget and invalid batches atomically", async () => {
    const now = Date.UTC(2026, 8, 20, 12);
    await seed(t, now);
    const args = { keyHash, runId: "invalid", now };
    await t.mutation(internal.snapshots.beginRun, {
      ...args, mode: "full", sourceCount: 1, partitionCount: 2, inventoryComplete: true,
      inventoryErrors: 0, inventoryTruncated: false,
    });
    const first = {
      source: "test", day: "2026-09-20", partitionId: "one", payloadHash: "one",
      revision: 1, chunkIndex: 0, chunkCount: 1, complete: false, rows: [rowForCoverage("one", 10, now)],
    };
    const second = { ...first, day: "2026-09-19", partitionId: "two", payloadHash: "two" };
    await expect(t.mutation(internal.snapshots.commitPartitionBatch, {
      ...args, partitions: [first, { ...second, rows: Array(100).fill(first.rows[0]) }],
    })).rejects.toThrow("INVALID_SNAPSHOT_BATCH");
    await expect(t.mutation(internal.snapshots.commitPartitionBatch, {
      ...args, partitions: [first, { ...second, rows: [...first.rows, ...first.rows] }],
    })).rejects.toThrow("DUPLICATE_SNAPSHOT_ROW");
    expect(await t.run(ctx => ctx.db.query("snapshotReceipts").first())).toBeNull();
    expect(await t.run(ctx => ctx.db.query("dailyUsage").first())).toBeNull();
    expect(await t.run(ctx => ctx.db.query("snapshotRuns").unique())).toMatchObject({ acceptedPartitions: 0 });
  });

  test("enforces manifest slots and revision identity while admitting exact partition retries", async () => {
    const now = Date.UTC(2026, 8, 20, 12);
    await seed(t, now);
    const args = { keyHash, runId: "bounded", now };
    await t.mutation(internal.snapshots.beginRun, {
      ...args, mode: "full", sourceCount: 1, partitionCount: 1, inventoryComplete: true,
      inventoryErrors: 0, inventoryTruncated: false,
    });
    const first = {
      source: "test", day: "2026-09-20", partitionId: "one", payloadHash: "one",
      revision: 1, chunkIndex: 0, chunkCount: 1, complete: false, rows: [rowForCoverage("one", 10, now)],
    };
    const second = { ...first, day: "2026-09-19", partitionId: "two", payloadHash: "two" };
    await expect(t.mutation(internal.snapshots.commitPartitionBatch, {
      ...args, partitions: [first, second],
    })).rejects.toThrow("SNAPSHOT_MANIFEST_CONFLICT");
    await expect(t.mutation(internal.snapshots.commitPartitionBatch, {
      ...args, partitions: [first, { ...first, revision: 2 }],
    })).rejects.toThrow("IDEMPOTENCY_CONFLICT");
    expect(await t.run(ctx => ctx.db.query("snapshotReceipts").first())).toBeNull();
    expect(await t.run(ctx => ctx.db.query("dailyUsage").first())).toBeNull();
    expect(await t.run(ctx => ctx.db.query("snapshotRuns").unique())).toMatchObject({ acceptedPartitions: 0 });
    expect(await t.mutation(internal.snapshots.commitPartitionBatch, {
      ...args, partitions: [first, first],
    })).toMatchObject({ replays: 1 });
    await expect(t.mutation(internal.snapshots.commitPartition, { ...args, ...second })).rejects.toThrow("SNAPSHOT_MANIFEST_CONFLICT");
    await expect(t.mutation(internal.snapshots.commitPartition, { ...args, ...first, revision: 2 })).rejects.toThrow("IDEMPOTENCY_CONFLICT");
    expect(await t.mutation(internal.snapshots.completeRun, args)).toMatchObject({ changedRows: 1 });
    await expect(t.mutation(internal.snapshots.commitPartition, { ...args, ...second })).rejects.toThrow("SNAPSHOT_RUN_CLOSED");
    expect(await t.run(ctx => ctx.db.query("profileStats").unique())).toMatchObject({ totalTokens: 10 });
  });

  test("replays only matching manifests and never reuses another run's partition receipt", async () => {
    const now = Date.UTC(2026, 8, 20, 12);
    await seed(t, now);
    const begin = { keyHash, runId: "bound", mode: "full" as const, sourceCount: 1, partitionCount: 1,
      inventoryComplete: true, inventoryErrors: 0, inventoryTruncated: false, now };
    await t.mutation(internal.snapshots.beginRun, begin);
    for (const change of [{ mode: "archives" as const }, { sourceCount: 2 }, { partitionCount: 0 },
      { requestedBaselineMode: "adopt-current" as const }, { parserCoverageCertified: true }, { coverageStartDay: "2026-09-01" },
      { inventoryComplete: false }, { inventoryErrors: 1 }, { inventoryTruncated: true }]) {
      await expect(t.mutation(internal.snapshots.beginRun, { ...begin, ...change })).rejects.toThrow("SNAPSHOT_MANIFEST_CONFLICT");
    }
    const part = { keyHash, runId: begin.runId, source: "test", day: "2026-09-20", partitionId: "fixed", payloadHash: "fixed",
      revision: 1, complete: false, rows: [rowForCoverage("one", 10, now)], now };
    await t.mutation(internal.snapshots.commitPartition, part);
    await t.mutation(internal.snapshots.completeRun, { keyHash, runId: begin.runId, now });
    expect(await t.mutation(internal.snapshots.beginRun, { ...begin, now: now + 1, requestedBaselineMode: "apply" }))
      .toMatchObject({ replay: true, status: "complete", acceptedPartitions: 1 });
    const next = { ...begin, runId: "another", requestedBaselineMode: "adopt-current" as const, now: now + 2 };
    expect(await t.mutation(internal.snapshots.beginRun, next)).toMatchObject({ baselineMode: "apply" });
    expect(await t.mutation(internal.snapshots.beginRun, next)).toMatchObject({ replay: true });
    await expect(t.mutation(internal.snapshots.commitPartition, { ...part, runId: next.runId })).rejects.toThrow("IDEMPOTENCY_CONFLICT");
    expect(await t.run(ctx => ctx.db.query("profileStats").unique())).toMatchObject({ totalTokens: 10 });
    // Pre-upgrade receipts and manifests must still acknowledge their original callers.
    await t.run(async ctx => {
      const receipt = await ctx.db.query("snapshotReceipts").unique();
      await ctx.db.patch(receipt!._id, { runId: undefined });
      const run = await ctx.db.query("snapshotRuns").first();
      await ctx.db.patch(run!._id, { requestedBaselineMode: undefined, parserCoverageCertified: undefined });
    });
    expect(await t.mutation(internal.snapshots.beginRun, begin)).toMatchObject({ replay: true });
    expect(await t.mutation(internal.snapshots.commitPartition, part)).toMatchObject({ replay: true });
  });

  test("impossible chunk counts, duplicate models and singleton bypasses cannot consume manifest slots", async () => {
    const now = Date.UTC(2026, 8, 20, 12);
    await seed(t, now);
    const args = { keyHash, runId: "slots", now };
    await t.mutation(internal.snapshots.beginRun, { ...args, mode: "full", sourceCount: 1, partitionCount: 2,
      inventoryComplete: true, inventoryErrors: 0, inventoryTruncated: false });
    const first = { ...args, source: "test", day: "2026-09-20", partitionId: "one", payloadHash: "one",
      revision: 1, complete: false, rows: [rowForCoverage("one", 10, now)] };
    await expect(t.mutation(internal.snapshots.commitPartition, { ...first, chunkIndex: 0, chunkCount: 3 })).rejects.toThrow("SNAPSHOT_MANIFEST_CONFLICT");
    await t.mutation(internal.snapshots.commitPartition, { ...first, chunkIndex: 0, chunkCount: 2 });
    const second = { ...first, partitionId: "two", payloadHash: "two" };
    await expect(t.mutation(internal.snapshots.commitPartition, second)).rejects.toThrow("SNAPSHOT_CHUNK_OUT_OF_ORDER");
    await expect(t.mutation(internal.snapshots.commitPartition, { ...second, chunkIndex: 1, chunkCount: 2 })).rejects.toThrow("DUPLICATE_SNAPSHOT_ROW");
    await t.mutation(internal.snapshots.commitPartition, { ...second, chunkIndex: 1, chunkCount: 2, rows: [rowForCoverage("two", 20, now)] });
    expect(await t.mutation(internal.snapshots.completeRun, args)).toMatchObject({ changedRows: 2 });
    expect(await t.run(ctx => ctx.db.query("profileStats").unique())).toMatchObject({ totalTokens: 30 });
  });

  test("late cleanup and telemetry preserve today's counter and the latest sync after midnight", async () => {
    vi.useFakeTimers();
    try {
      const now = Date.parse("2026-09-14T23:59:59Z");
      vi.setSystemTime(now);
      const { collectorId } = await seed(t, now);
      const begin = {
        keyHash, mode: "full" as const, sourceCount: 1, partitionCount: 1, inventoryComplete: true,
        inventoryErrors: 0, inventoryTruncated: false, parserCoverageCertified: true, now,
      };
      const chunk = { keyHash, source: "test", day: "2026-09-14", complete: true, chunkIndex: 0, chunkCount: 1, now };
      await t.mutation(internal.snapshots.beginRun, { ...begin, runId: "old" });
      await t.mutation(internal.snapshots.commitPartition, {
        ...chunk, runId: "old", partitionId: "old", payloadHash: "old", revision: 1,
        rows: [{ ...rowForCoverage("old", 5, now), current: { ...counters(5), requests: 1 } }],
      });
      await t.mutation(internal.snapshots.completeRun, { keyHash, runId: "old", now });
      await t.mutation(internal.snapshots.beginRun, { ...begin, runId: "prune" });
      await t.mutation(internal.snapshots.commitPartition, {
        ...chunk, runId: "prune", partitionId: "prune", payloadHash: "prune", revision: 2, rows: [],
      });
      await expect(t.mutation(internal.snapshots.completeRun, { keyHash, runId: "prune", now })).rejects.toThrow("SNAPSHOT_RUN_INCOMPLETE");

      // Advance the shard before yesterday's scheduled correction gets to run.
      const tomorrow = now + 2000;
      vi.setSystemTime(tomorrow);
      await t.mutation(internal.snapshots.beginRun, { ...begin, runId: "new", now: tomorrow });
      await t.mutation(internal.snapshots.commitPartition, {
        ...chunk, day: "2026-09-15", runId: "new", partitionId: "new", payloadHash: "new", revision: 3,
        pricingVersion: "new-price", now: tomorrow,
        rows: [{ ...rowForCoverage("new", 20, tomorrow), current: { ...counters(20), requests: 7 } }],
      });
      await t.mutation(internal.snapshots.completeRun, { keyHash, runId: "new", now: tomorrow });
      const today = { eventsDay: "2026-09-15", eventsToday: 7, updatedAt: tomorrow };
      const network = () => t.run(ctx => ctx.db.query("networkCounterShards").unique());
      expect(await network()).toMatchObject({ ...today, totalTokens: 25 });
      await t.finishAllScheduledFunctions(vi.runAllTimers);
      expect(await network()).toMatchObject({ ...today, totalTokens: 20 });
      expect(await t.run(ctx => ctx.db.query("profileStats").unique())).toMatchObject({
        totalTokens: 20, lastSyncAt: tomorrow, pricingVersion: "new-price",
      });
      expect(await t.mutation(internal.snapshots.completeRun, { keyHash, runId: "prune", now })).toMatchObject({
        changedRows: 1, correctionRows: 1,
      });
      expect(await t.run(ctx => ctx.db.get(collectorId))).toMatchObject({ lastSyncRunId: "new", lastSyncPhase: "complete" });
      expect(await t.run(ctx => ctx.db.query("profileStats").unique())).toMatchObject({
        lastSyncAt: tomorrow, snapshotSummaryDay: today.eventsDay,
      });

      await t.mutation(internal.telemetry.commitBatch, {
        keyHash, batchId: "delayed", payloadHash: "delayed", receivedAt: now,
        events: [{
          eventKey: "event", eventHash: "hash", eventType: "model_request", source: "terminal", provider: "openai",
          model: "telemetry", inputTokens: 3, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0,
          reasoningTokens: 0, totalTokens: 3, costMicros: 30, costBasis: "reported", status: "ok",
          occurredAt: now, schemaVersion: 1, completeness: "reported",
        }],
      });
      expect(await network()).toMatchObject({ ...today, totalTokens: 23 });
      expect(await t.run(ctx => ctx.db.query("profileStats").unique())).toMatchObject({ lastSyncAt: tomorrow, totalTokens: 23 });
      expect(await t.run(ctx => ctx.db.get(collectorId))).toMatchObject({ lastSeenAt: tomorrow, lastSuccessAt: tomorrow });
    } finally { vi.useRealTimers(); }
  });

  test("same-day completions read only the rolling window and historical corrections invalidate the shortcut", async () => {
    const now = Date.UTC(2026, 8, 20, 12);
    const { profileId, workspaceId } = await seed(t, now);
    await t.run(async ctx => {
      const stats = await ctx.db.query("profileStats").unique();
      await ctx.db.patch(stats!._id, { totalTokens: 90, inputTokens: 90, totalCostMicros: 900, activeDays: 90 });
      for (let i = 1; i <= 90; i++) {
        const day = new Date(now - i * 86_400_000).toISOString().slice(0, 10);
        await ctx.db.insert("profileDailyTotals", {
          profileId, workspaceId, day, totalTokens: 1, costMicros: 10, requests: 0, errors: 0,
          sessions: 0, outputTokens: 0, updatedAt: now,
        });
      }
    });
    const sync = async (revision: number, day: string, amount: number) => {
      const args = { keyHash, runId: `same-day-${revision}`, now: now + revision };
      await t.mutation(internal.snapshots.beginRun, {
        ...args, mode: "full", sourceCount: 1, partitionCount: 1, inventoryComplete: true,
        inventoryErrors: 0, inventoryTruncated: false, parserCoverageCertified: true,
      });
      await t.mutation(internal.snapshots.commitPartition, {
        ...args, partitionId: args.runId, payloadHash: args.runId,
        revision, source: "test", day, complete: true, rows: [rowForCoverage("test", amount, now)],
      });
      return await t.run(async ctx => {
        await ctx.runMutation(internal.snapshots.completeRun, args);
        return await ctx.meta.getTransactionMetrics();
      });
    };
    const full = await sync(1, "2026-09-20", 1);
    const fast = await sync(2, "2026-09-20", 2);
    const unchanged = await sync(3, "2026-09-20", 2);
    expect(full.documentsRead.used).toBeGreaterThanOrEqual(91);
    expect(fast.documentsRead.used).toBeLessThan(60);
    expect(unchanged.documentsWritten.used).toBeLessThanOrEqual(fast.documentsWritten.used - 6);
    const stats = async () => (await t.query(api.public.profile, { handle: "snapshot" }))?.stats;
    expect(await stats()).toMatchObject({ activeDays: 91, currentStreakDays: 91, longestStreakDays: 91,
      peakDay: "2026-09-20", peakDayCostMicros: 20 });
    const corrected = await sync(4, "2026-09-20", 1);
    expect(corrected.documentsRead.used).toBeGreaterThanOrEqual(91);
    expect(await stats()).toMatchObject({ peakDay: "2026-06-22", peakDayCostMicros: 10 });
    await sync(5, "2026-06-21", 10);
    expect(await stats()).toMatchObject({ activeDays: 92, currentStreakDays: 92, longestStreakDays: 92,
      peakDay: "2026-06-21", peakDayCostMicros: 100, firstDay: "2026-06-21" });
    expect(await t.run(ctx => ctx.db.query("leaderboardEntries")
      .withIndex("by_profileId_and_period_and_metric", q =>
        q.eq("profileId", profileId).eq("period", "30d").eq("metric", "tokens")).unique())).toMatchObject({ score: 30 });
  });

  test("snapshot status is read-only, installation-bound, and does not bind an advanced key", async () => {
    const now = Date.UTC(2026, 8, 14, 12);
    await seed(t, now);
    const installationId = "01234567-89ab-4cde-8fab-0123456789ab";
    const installationIdHash = createHash("sha256").update(installationId).digest("hex");

    expect(await t.query(internal.snapshots.inspectRun, { keyHash, installationIdHash, runId: "not-started" })).toBeNull();
    expect(await t.run(async (ctx) => (await ctx.db.query("collectors").filter((q) => q.eq(q.field("keyHash"), keyHash)).unique())?.installationIdHash ?? null)).toBeNull();

    await t.mutation(internal.snapshots.beginRun, {
      keyHash,
      installationIdHash,
      runId: "status-run",
      mode: "full",
      sourceCount: 1,
      partitionCount: 2,
      inventoryComplete: true,
      inventoryErrors: 0,
      inventoryTruncated: false,
      now,
    });
    expect(await t.query(internal.snapshots.inspectRun, { keyHash, installationIdHash, runId: "status-run" })).toMatchObject({
      runId: "status-run",
      status: "uploading",
      sourceCount: 1,
      partitionCount: 2,
      acceptedPartitions: 0,
    });
    await expect(t.query(internal.snapshots.inspectRun, { keyHash, installationIdHash: "different-installation-hash", runId: "status-run" })).rejects.toThrow("DEVICE_ID_MISMATCH");
  });

  test("applies downward corrections and keeps provider identity", async () => {
    const now = Date.UTC(2026, 8, 14, 12);
    await seed(t, now);
    await t.mutation(internal.snapshots.beginRun, { keyHash, runId: "run-1", mode: "full", sourceCount: 1, partitionCount: 1, inventoryComplete: true, inventoryErrors: 0, inventoryTruncated: false, parserCoverageCertified: true, coverageStartDay: "2026-09-14", coverageEndDay: "2026-09-14", now });
    await t.mutation(internal.snapshots.commitPartition, {
      keyHash,
      runId: "run-1",
      partitionId: "run-1:codex:2026-09-14",
      payloadHash: "payload-1",
      revision: 1,
      source: "codex",
      day: "2026-09-14",
      complete: true,
      pricingVersion: "ccusage@test",
      rows: [
        { provider: "openai", model: "shared-model", previous: counters(0), current: counters(100), costBasis: "estimated", contentHash: "one", lastUsedAt: now },
        { provider: "openrouter", model: "shared-model", previous: counters(0), current: counters(50), costBasis: "estimated", contentHash: "two", lastUsedAt: now },
      ],
      now,
    });
    await t.mutation(internal.snapshots.completeRun, { keyHash, runId: "run-1", now });

    await t.mutation(internal.snapshots.beginRun, { keyHash, runId: "run-2", mode: "full", sourceCount: 1, partitionCount: 1, inventoryComplete: true, inventoryErrors: 0, inventoryTruncated: false, parserCoverageCertified: true, coverageStartDay: "2026-09-14", coverageEndDay: "2026-09-14", now: now + 1 });
    const correction = await t.mutation(internal.snapshots.commitPartition, {
      keyHash,
      runId: "run-2",
      partitionId: "run-2:codex:2026-09-14",
      payloadHash: "payload-2",
      revision: 2,
      source: "codex",
      day: "2026-09-14",
      complete: true,
      pricingVersion: "ccusage@test",
      rows: [{ provider: "openai", model: "shared-model", previous: counters(100), current: counters(80), costBasis: "estimated", contentHash: "three", lastUsedAt: now }],
      now: now + 1,
    });
    expect(correction.correctionRows).toBe(2);
    await t.mutation(internal.snapshots.completeRun, { keyHash, runId: "run-2", now: now + 1 });

    const profile = await t.query(api.public.profile, { handle: "snapshot" });
    expect(profile?.stats?.totalTokens).toBe(80);
    expect(profile?.models).toEqual([expect.objectContaining({ provider: "openai", model: "shared-model", totalTokens: 80 })]);
    const stored = await t.run(async (ctx) => ctx.db.query("collectorUsageSnapshots").collect());
    expect(stored).toHaveLength(1);
    expect(stored[0]).toMatchObject({ provider: "openai", totalTokens: 80 });
  });

  test("coalesces 250 repeated session identities per source and retains the full activity window", async () => {
    const now = Date.UTC(2026, 8, 14, 12);
    await seed(t, now);
    const args = { keyHash, runId: "duplicate-sessions", now };
    await t.mutation(internal.snapshots.beginRun, { ...args, mode: "incremental", sourceCount: 2,
      partitionCount: 0, inventoryComplete: true, inventoryErrors: 0, inventoryTruncated: false });
    const sessions = Array.from({ length: 250 }, (_, i) => ({
      source: i === 249 ? "codex" : "claude", sessionKey: "a".repeat(64), firstActivityAt: now - i, lastActivityAt: now + i,
    }));
    const measured = await t.run(async ctx => {
      const result = await ctx.runMutation(internal.snapshots.commitSessions, { ...args, sessions });
      return { result, metrics: await ctx.meta.getTransactionMetrics() };
    });
    expect(measured.result).toEqual({ accepted: 2, duplicates: 248 });
    expect(measured.metrics.documentsWritten.used).toBeLessThan(10);
    expect(await t.mutation(internal.snapshots.commitSessions, { ...args, sessions: sessions.reverse() })).toMatchObject({ accepted: 0, duplicates: 250 });
    const saved = await t.run(ctx => ctx.db.query("collectorSessions").take(3));
    expect(saved).toHaveLength(2);
    expect(saved.find(s => s.source === "claude")).toMatchObject({ firstActivityAt: now - 248, lastActivityAt: now + 248 });
    expect(await t.run(ctx => ctx.db.query("networkCounterShards").unique())).toMatchObject({ totalSessions: 2 });
    await t.mutation(internal.snapshots.beginRun, { ...args, runId: "current", mode: "incremental", sourceCount: 1,
      partitionCount: 0, inventoryComplete: true, inventoryErrors: 0, inventoryTruncated: false, now: now + 1 });
    const late = { ...args, failureCode: "old_failure", now: now + 2 };
    expect(await t.mutation(internal.snapshots.failRun, late)).toEqual({ recorded: true });
    expect(await t.mutation(internal.snapshots.failRun, late)).toEqual({ recorded: false });
    expect(await t.run(ctx => ctx.db.query("collectors").unique())).toMatchObject({ lastSyncRunId: "current", lastSyncPhase: "uploading" });
  });

  test("counts opaque sessions once and replays partitions safely", async () => {
    const now = Date.UTC(2026, 8, 14, 12);
    await seed(t, now);
    await t.mutation(internal.snapshots.beginRun, { keyHash, runId: "session-run", mode: "incremental", sourceCount: 1, partitionCount: 1, inventoryComplete: true, inventoryErrors: 0, inventoryTruncated: false, now });
    const sessionArgs = { keyHash, runId: "session-run", sessions: [{ source: "claude", sessionKey: "a".repeat(64), lastActivityAt: now }], now };
    expect(await t.mutation(internal.snapshots.commitSessions, sessionArgs)).toMatchObject({ accepted: 1 });
    expect(await t.mutation(internal.snapshots.commitSessions, sessionArgs)).toMatchObject({ accepted: 0, duplicates: 1 });
    const partitionArgs = { keyHash, runId: "session-run", partitionId: "session-run:partition", payloadHash: "same", revision: 1, source: "claude", day: "2026-09-14", complete: true, rows: [{ provider: "anthropic", model: "claude-test", previous: counters(0), current: counters(20), costBasis: "estimated" as const, contentHash: "hash", lastUsedAt: now }], now };
    expect(await t.mutation(internal.snapshots.commitPartition, partitionArgs)).toMatchObject({ replay: false, changedRows: 1 });
    expect(await t.mutation(internal.snapshots.commitPartition, partitionArgs)).toMatchObject({ replay: true, changedRows: 1 });
    await t.mutation(internal.snapshots.completeRun, { keyHash, runId: "session-run", now });
    expect(await t.mutation(internal.snapshots.commitSessions, sessionArgs)).toMatchObject({ accepted: 0, duplicates: 1 });
    expect(await t.mutation(internal.snapshots.commitPartition, partitionArgs)).toMatchObject({ replay: true, changedRows: 1 });
    await expect(t.mutation(internal.snapshots.commitSessions, {
      ...sessionArgs, sessions: [{ ...sessionArgs.sessions[0], lastActivityAt: now + 1 }],
    })).rejects.toThrow("SNAPSHOT_RUN_CLOSED");
    await expect(t.mutation(internal.snapshots.commitSessions, {
      ...sessionArgs, sessions: [{ ...sessionArgs.sessions[0], sessionKey: "b".repeat(64) }],
    })).rejects.toThrow("SNAPSHOT_RUN_CLOSED");
    expect(await t.run(ctx => ctx.db.query("collectorSessions").unique())).toMatchObject({ lastActivityAt: now });
    expect(await t.run(ctx => ctx.db.query("networkCounterShards").unique())).toMatchObject({ totalSessions: 1 });
    const profile = await t.query(api.public.profile, { handle: "snapshot" });
    expect(profile?.stats).toMatchObject({ sessions: 1, totalTokens: 20 });
  });

  test("adopts a legacy local baseline once without double-counting imported totals", async () => {
    const now = Date.UTC(2026, 8, 14, 12);
    const { profileId, collectorId } = await seed(t, now);
    await t.run(async (ctx) => {
      const stats = await ctx.db.query("profileStats").filter((q) => q.eq(q.field("profileId"), profileId)).unique();
      if (!stats) throw new Error("missing stats");
      await ctx.db.patch(stats._id, { totalTokens: 80, inputTokens: 80 });
    });
    const begun = await t.mutation(internal.snapshots.beginRun, {
      keyHash,
      runId: "legacy-baseline",
      mode: "full",
      requestedBaselineMode: "adopt-current",
      sourceCount: 1,
      partitionCount: 1,
      inventoryComplete: true,
      inventoryErrors: 0,
      inventoryTruncated: false,
      now,
    });
    expect(begun).toMatchObject({ baselineMode: "adopt-current" });
    const committed = await t.mutation(internal.snapshots.commitPartition, {
      keyHash,
      runId: "legacy-baseline",
      partitionId: "legacy-baseline:codex:2026-09-14",
      payloadHash: "legacy-payload",
      revision: 1,
      source: "codex",
      day: "2026-09-14",
      complete: true,
      rows: [{ provider: "openai", model: "gpt-test", previous: counters(100), current: counters(80), costBasis: "estimated", contentHash: "legacy", lastUsedAt: now }],
      now,
    });
    expect(committed).toMatchObject({ changedRows: 0, correctionRows: 0 });
    await t.mutation(internal.snapshots.completeRun, { keyHash, runId: "legacy-baseline", now });
    const state = await t.run(async (ctx) => ({
      collector: await ctx.db.get(collectorId),
      snapshots: await ctx.db.query("collectorUsageSnapshots").collect(),
      stats: await ctx.db.query("profileStats").filter((q) => q.eq(q.field("profileId"), profileId)).unique(),
    }));
    expect(state.collector).toMatchObject({ snapshotBaselineMode: "legacy_adopted", snapshotBaselineEstablishedAt: now });
    expect(state.snapshots).toEqual([expect.objectContaining({ totalTokens: 80 })]);
    expect(state.stats?.totalTokens).toBe(80);
    await t.mutation(internal.snapshots.beginRun, { keyHash, runId: "after-adoption", requestedBaselineMode: "adopt-current", mode: "full", sourceCount: 1, partitionCount: 1, inventoryComplete: true, inventoryErrors: 0, inventoryTruncated: false, now: now + 1 });
    await t.mutation(internal.snapshots.commitPartition, { keyHash, runId: "after-adoption", partitionId: "after-adoption:p", payloadHash: "after", revision: 2, source: "codex", day: "2026-09-14", complete: true, rows: [{ provider: "openai", model: "gpt-test", previous: counters(80), current: counters(100), costBasis: "estimated", contentHash: "after", lastUsedAt: now }], now: now + 1 });
    expect((await t.query(api.public.profile, { handle: "snapshot" }))?.stats?.totalTokens).toBe(100);
  });

  test("incomplete scans cannot decrease explicit rows or erase omitted models", async () => {
    const now = Date.UTC(2026, 8, 14, 12);
    await seed(t, now);
    const begin = { keyHash, mode: "full" as const, sourceCount: 1, partitionCount: 1, inventoryErrors: 0, inventoryTruncated: false, parserCoverageCertified: true, now };
    const row = (model: string, count: number) => ({ provider: "openai", model, previous: counters(0), current: counters(count), costBasis: "estimated" as const, contentHash: model, lastUsedAt: now });
    const part = { keyHash, revision: 1, source: "codex", day: "2026-09-14", complete: true, now };
    await t.mutation(internal.snapshots.beginRun, { ...begin, runId: "safe-one", inventoryComplete: true });
    await t.mutation(internal.snapshots.commitPartition, { ...part, runId: "safe-one", partitionId: "safe-one", payloadHash: "one", rows: [row("a", 100), row("b", 20)] });
    await t.mutation(internal.snapshots.completeRun, { keyHash, runId: "safe-one", now });
    await t.mutation(internal.snapshots.beginRun, { ...begin, runId: "safe-two", inventoryComplete: false });
    await t.mutation(internal.snapshots.commitPartition, { ...part, revision: 2, runId: "safe-two", partitionId: "safe-two", payloadHash: "two", rows: [row("a", 0)] });
    expect((await t.query(api.public.profile, { handle: "snapshot" }))?.stats?.totalTokens).toBe(120);
    expect(await t.run(ctx => ctx.db.query("collectorUsageSnapshots").collect())).toHaveLength(2);
  });

  test("inventory success without parser certification cannot correct or delete prior totals", async () => {
    const now = Date.UTC(2026, 8, 14, 12);
    const { collectorId } = await seed(t, now);
    const begin = { keyHash, mode: "full" as const, sourceCount: 1, partitionCount: 1, inventoryComplete: true, inventoryErrors: 0, inventoryTruncated: false, now };
    await t.mutation(internal.snapshots.beginRun, { ...begin, runId: "certified", parserCoverageCertified: true });
    await t.mutation(internal.snapshots.commitPartition, {
      keyHash, runId: "certified", partitionId: "certified:p", payloadHash: "certified", revision: 1,
      source: "codex", day: "2026-09-14", complete: true, rows: [rowForCoverage("kept", 100, now), rowForCoverage("also-kept", 20, now)], now,
    });
    await t.mutation(internal.snapshots.completeRun, { keyHash, runId: "certified", now });

    await t.mutation(internal.snapshots.beginRun, { ...begin, runId: "unverified", parserCoverageCertified: false, now: now + 1 });
    const correction = await t.mutation(internal.snapshots.commitPartition, {
      keyHash, runId: "unverified", partitionId: "unverified:p", payloadHash: "unverified", revision: 2,
      source: "codex", day: "2026-09-14", complete: true, rows: [rowForCoverage("kept", 80, now + 1)], now: now + 1,
    });
    expect(correction).toMatchObject({ correctionRows: 0 });
    const completed = await t.mutation(internal.snapshots.completeRun, { keyHash, runId: "unverified", now: now + 1 });
    expect(completed).toMatchObject({ coverageStatus: "unverified" });
    expect((await t.query(api.public.profile, { handle: "snapshot" }))?.stats?.totalTokens).toBe(120);
    expect(await t.run(ctx => ctx.db.query("collectorUsageSnapshots").collect())).toHaveLength(2);
    expect(await t.run(ctx => ctx.db.get(collectorId))).toMatchObject({ coverageStatus: "unverified", parserCoverageCertified: false });
  });

  test.each(["enterprise", "personal"])("%s multi-writer refreshes coalesce without delaying accounting totals", async kind => {
    vi.useFakeTimers();
    try {
      const now = Date.now();
      const { workspaceId } = await seed(t, now);
      if (kind === "enterprise") {
        await t.run(ctx => ctx.db.patch(workspaceId, { workosOrganizationId: "org-summary", plan: "enterprise" }));
      } else {
        await t.run(async ctx => {
          const stats = await ctx.db.query("profileStats").unique();
          await ctx.db.patch(stats!._id, { deviceCount: 2 });
          await ctx.db.insert("profileDevices", {
            workspaceId, profileId: stats!.profileId, deviceHash: "other", publicLabel: "Another device",
            firstSeenAt: now, lastSeenAt: now,
          });
        });
      }
      // This fixture collector is service-owned; no interactive member is claimed.
      for (let i = 1; i <= 3; i++) {
        await t.mutation(internal.snapshots.beginRun, { keyHash, runId: `summary-${i}`, mode: "full", sourceCount: 1, partitionCount: 1, inventoryComplete: true, inventoryErrors: 0, inventoryTruncated: false, now });
        await t.mutation(internal.snapshots.commitPartition, { keyHash, runId: `summary-${i}`, partitionId: `summary-${i}`, payloadHash: `sum-${i}`, source: "codex", day: "2026-09-14", revision: i, complete: true, rows: [{ provider: "openai", model: "gpt-test", previous: counters(i - 1), current: counters(i), costBasis: "estimated", contentHash: `h${i}`, lastUsedAt: now }], now });
        await t.mutation(internal.snapshots.completeRun, { keyHash, runId: `summary-${i}`, now });
      }
      expect((await t.query(api.public.profile, { handle: "snapshot" }))?.stats).toMatchObject({ totalTokens: 3, summaryScheduledAt: now });
      const scheduled = await t.run(ctx => ctx.db.system.query("_scheduled_functions").collect());
      expect(scheduled.filter(row => row.name === "snapshots:refreshSummary")).toHaveLength(1);
      await t.finishAllScheduledFunctions(vi.runAllTimers);
      const stats = (await t.query(api.public.profile, { handle: "snapshot" }))?.stats;
      expect(stats?.summaryScheduledAt).toBeUndefined();
      expect(stats?.topModel).toBe("gpt-test");
    } finally { vi.useRealTimers(); }
  });

  test("chunks preserve sibling models, block premature completion and clean omissions in bounded pages", async () => {
    vi.useFakeTimers();
    try {
      const now = Date.UTC(2026, 8, 14, 12);
      await seed(t, now);
      const rows = Array.from({ length: 201 }, (_, i) => ({ provider: "openai", model: `m${i}`, previous: counters(0), current: counters(1), costBasis: "estimated" as const, contentHash: `h${i}`, lastUsedAt: now }));
      const begin = { keyHash, mode: "full" as const, sourceCount: 1, inventoryComplete: true, inventoryErrors: 0, inventoryTruncated: false, parserCoverageCertified: true, now };
      await t.mutation(internal.snapshots.beginRun, { ...begin, runId: "chunks", partitionCount: 3 });
      const part = { keyHash, runId: "chunks", revision: 1, source: "codex", day: "2026-09-14", complete: true, chunkCount: 3, now };
      await expect(t.mutation(internal.snapshots.commitPartition, { ...part, chunkIndex: 1, partitionId: "bad-order", payloadHash: "bad", rows: rows.slice(100, 200) })).rejects.toThrow("SNAPSHOT_CHUNK_OUT_OF_ORDER");
      for (let i = 0; i < 3; i++) {
        const args = { ...part, chunkIndex: i, partitionId: `chunk${i}`, payloadHash: `hash${i}`, rows: rows.slice(i * 100, (i + 1) * 100) };
        await t.mutation(internal.snapshots.commitPartition, args);
        expect(await t.mutation(internal.snapshots.commitPartition, args)).toMatchObject({ replay: true });
      }
      await expect(t.mutation(internal.snapshots.completeRun, { keyHash, runId: "chunks", now })).rejects.toThrow("SNAPSHOT_RUN_INCOMPLETE");
      await t.finishAllScheduledFunctions(vi.runAllTimers);
      await t.mutation(internal.snapshots.completeRun, { keyHash, runId: "chunks", now });
      expect((await t.query(api.public.profile, { handle: "snapshot" }))?.stats?.totalTokens).toBe(201);
      await t.mutation(internal.snapshots.beginRun, { ...begin, runId: "prune", partitionCount: 1 });
      await t.mutation(internal.snapshots.commitPartition, { ...part, runId: "prune", revision: 2, chunkIndex: 0, chunkCount: 1, partitionId: "prune", payloadHash: "prune", rows: rows.slice(0, 1) });
      await t.finishAllScheduledFunctions(vi.runAllTimers);
      await t.mutation(internal.snapshots.completeRun, { keyHash, runId: "prune", now });
      expect((await t.query(api.public.profile, { handle: "snapshot" }))?.stats?.totalTokens).toBe(1);
      expect(await t.run(ctx => ctx.db.query("collectorUsageSnapshots").collect())).toHaveLength(1);
    } finally { vi.useRealTimers(); }
  });

  test("does not permit a second adopt request to suppress real deltas", async () => {
    const now = Date.UTC(2026, 8, 14, 12);
    const { profileId } = await seed(t, now);
    await t.mutation(internal.snapshots.beginRun, { keyHash, runId: "native-one", mode: "full", requestedBaselineMode: "apply", sourceCount: 1, partitionCount: 1, inventoryComplete: true, inventoryErrors: 0, inventoryTruncated: false, now });
    await t.mutation(internal.snapshots.commitPartition, { keyHash, runId: "native-one", partitionId: "native-one:p", payloadHash: "one", revision: 1, source: "codex", day: "2026-09-14", complete: true, rows: [{ provider: "openai", model: "gpt-test", previous: counters(0), current: counters(20), costBasis: "estimated", contentHash: "one", lastUsedAt: now }], now });
    await t.mutation(internal.snapshots.completeRun, { keyHash, runId: "native-one", now });
    const begun = await t.mutation(internal.snapshots.beginRun, { keyHash, runId: "native-two", mode: "full", requestedBaselineMode: "adopt-current", sourceCount: 1, partitionCount: 1, inventoryComplete: true, inventoryErrors: 0, inventoryTruncated: false, now: now + 1 });
    expect(begun).toMatchObject({ baselineMode: "apply" });
    await t.mutation(internal.snapshots.commitPartition, { keyHash, runId: "native-two", partitionId: "native-two:p", payloadHash: "two", revision: 2, source: "codex", day: "2026-09-14", complete: true, rows: [{ provider: "openai", model: "gpt-test", previous: counters(20), current: counters(30), costBasis: "estimated", contentHash: "two", lastUsedAt: now + 1 }], now: now + 1 });
    await t.mutation(internal.snapshots.completeRun, { keyHash, runId: "native-two", now: now + 1 });
    const stats = await t.run(async (ctx) => ctx.db.query("profileStats").filter((q) => q.eq(q.field("profileId"), profileId)).unique());
    expect(stats?.totalTokens).toBe(30);
  });

  test("does not establish an interrupted legacy baseline until completion", async () => {
    const now = Date.UTC(2026, 8, 14, 12);
    const { collectorId } = await seed(t, now);
    await t.mutation(internal.snapshots.beginRun, { keyHash, runId: "legacy-interrupted", mode: "full", requestedBaselineMode: "adopt-current", sourceCount: 1, partitionCount: 2, inventoryComplete: true, inventoryErrors: 0, inventoryTruncated: false, now });
    await t.mutation(internal.snapshots.commitPartition, { keyHash, runId: "legacy-interrupted", partitionId: "legacy-interrupted:p", payloadHash: "one", revision: 1, source: "codex", day: "2026-09-14", complete: true, rows: [{ provider: "openai", model: "gpt-test", previous: counters(50), current: counters(40), costBasis: "estimated", contentHash: "one", lastUsedAt: now }], now });
    await t.mutation(internal.snapshots.failRun, { keyHash, runId: "legacy-interrupted", failureCode: "network_interrupted", now: now + 1 });
    const retry = await t.mutation(internal.snapshots.beginRun, { keyHash, runId: "legacy-retry", mode: "full", requestedBaselineMode: "adopt-current", sourceCount: 1, partitionCount: 1, inventoryComplete: true, inventoryErrors: 0, inventoryTruncated: false, now: now + 2 });
    expect(retry).toMatchObject({ baselineMode: "adopt-current" });
    const collector = await t.run(async (ctx) => ctx.db.get(collectorId));
    expect(collector?.snapshotBaselineMode).toBeUndefined();
    expect(collector?.snapshotBaselineEstablishedAt).toBeUndefined();
  });

  test("allows a failed first run to change baseline mode before completion", async () => {
    const now = Date.UTC(2026, 8, 14, 12);
    const { collectorId } = await seed(t, now);
    await t.mutation(internal.snapshots.beginRun, { keyHash, runId: "rewind", mode: "full", requestedBaselineMode: "apply", sourceCount: 1, partitionCount: 0, inventoryComplete: false, inventoryErrors: 1, inventoryTruncated: false, now });
    await t.mutation(internal.snapshots.failRun, { keyHash, runId: "rewind", failureCode: "legacy_bootstrap_rewound", now: now + 1 });
    const retry = await t.mutation(internal.snapshots.beginRun, { keyHash, runId: "legacy-retry", mode: "full", requestedBaselineMode: "adopt-current", sourceCount: 1, partitionCount: 0, inventoryComplete: true, inventoryErrors: 0, inventoryTruncated: false, now: now + 2 });
    expect(retry).toMatchObject({ baselineMode: "adopt-current" });
    const collector = await t.run(async (ctx) => ctx.db.get(collectorId));
    expect(collector?.snapshotBaselineMode).toBeUndefined();
    expect(collector?.snapshotBaselineEstablishedAt).toBeUndefined();
  });

  test("adopts over partial retry snapshots without replaying their stale delta", async () => {
    const now = Date.UTC(2026, 8, 14, 12);
    const { profileId } = await seed(t, now);
    await t.run(async (ctx) => {
      const stats = await ctx.db.query("profileStats").filter((q) => q.eq(q.field("profileId"), profileId)).unique();
      if (!stats) throw new Error("missing stats");
      await ctx.db.patch(stats._id, { totalTokens: 80, inputTokens: 80 });
    });
    await t.mutation(internal.snapshots.beginRun, { keyHash, runId: "partial-legacy", mode: "full", requestedBaselineMode: "adopt-current", sourceCount: 1, partitionCount: 2, inventoryComplete: true, inventoryErrors: 0, inventoryTruncated: false, now });
    await t.mutation(internal.snapshots.commitPartition, { keyHash, runId: "partial-legacy", partitionId: "partial-legacy:p", payloadHash: "one", revision: 1, source: "codex", day: "2026-09-14", complete: true, rows: [{ provider: "openai", model: "gpt-test", previous: counters(100), current: counters(80), costBasis: "estimated", contentHash: "one", lastUsedAt: now }], now });
    await t.mutation(internal.snapshots.failRun, { keyHash, runId: "partial-legacy", failureCode: "network_interrupted", now: now + 1 });
    await t.mutation(internal.snapshots.beginRun, { keyHash, runId: "partial-retry", mode: "full", requestedBaselineMode: "adopt-current", sourceCount: 1, partitionCount: 1, inventoryComplete: true, inventoryErrors: 0, inventoryTruncated: false, now: now + 2 });
    const committed = await t.mutation(internal.snapshots.commitPartition, { keyHash, runId: "partial-retry", partitionId: "partial-retry:p", payloadHash: "two", revision: 2, source: "codex", day: "2026-09-14", complete: true, rows: [{ provider: "openai", model: "gpt-test", previous: counters(100), current: counters(90), costBasis: "estimated", contentHash: "two", lastUsedAt: now + 2 }], now: now + 2 });
    expect(committed).toMatchObject({ changedRows: 0, correctionRows: 0 });
    const state = await t.run(async (ctx) => ({
      stats: await ctx.db.query("profileStats").filter((q) => q.eq(q.field("profileId"), profileId)).unique(),
      snapshot: await ctx.db.query("collectorUsageSnapshots").first(),
    }));
    expect(state.stats?.totalTokens).toBe(80);
    expect(state.snapshot?.totalTokens).toBe(90);
  });
});
