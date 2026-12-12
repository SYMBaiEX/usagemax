import { ConvexError, v } from "convex/values";
import { action, internalMutation } from "./_generated/server";
import { internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { DAY_MS, cleanText, isValidHistoricalDay, sha256, trailingDayCutoff } from "./lib";

const DEVICE_BATCH_SIZE = 100;

const importedDayValidator = v.object({
  day: v.string(),
  model: v.string(),
  outputTokens: v.number(),
  totalTokens: v.number(),
  costMicros: v.number(),
});

const importedModelValidator = v.object({
  model: v.string(),
  totalTokens: v.number(),
  outputTokens: v.number(),
  costMicros: v.number(),
  lastUsedAt: v.number(),
});

const importedDailyTotalValidator = v.object({
  day: v.string(),
  outputTokens: v.number(),
  totalTokens: v.number(),
  costMicros: v.number(),
});

const importedDimensionValidator = v.object({
  day: v.string(),
  key: v.string(),
  keyHash: v.optional(v.string()),
  outputTokens: v.number(),
  totalTokens: v.number(),
  costMicros: v.number(),
});

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function number(value: unknown) {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

async function responseRecord(response: Response | null) {
  if (!response?.ok) return null;
  try {
    return record(await response.json());
  } catch {
    return null;
  }
}

function dimensionRows(root: Record<string, unknown> | null, now: number) {
  const values = Array.isArray(root?.days) ? root.days : [];
  return values.flatMap((value) => {
    const row = record(value);
    const day = typeof row?.date === "string" ? row.date : "";
    const key = cleanText(row?.key, "", 120);
    if (!key || !isValidHistoricalDay(day, now)) return [];
    const totalTokens = Math.max(0, Math.round(number(row?.totalTokens)));
    return [{
      day,
      key,
      outputTokens: Math.min(totalTokens, Math.max(0, Math.round(number(row?.outputTokens)))),
      totalTokens,
      costMicros: Math.max(0, Math.round(number(row?.costUsd) * 1_000_000)),
    }];
  });
}

function reconcileRoundedCosts<T extends { costMicros: number }>(rows: T[], expectedTotal: number) {
  if (rows.length === 0) return rows;
  const residual = expectedTotal - rows.reduce((sum, row) => sum + row.costMicros, 0);
  if (Math.abs(residual) > rows.length) return rows;
  const largestIndex = rows.reduce(
    (largest, row, index) => row.costMicros > rows[largest]!.costMicros ? index : largest,
    0,
  );
  if (rows[largestIndex]!.costMicros + residual < 0) return rows;
  return rows.map((row, index) => index === largestIndex
    ? { ...row, costMicros: row.costMicros + residual }
    : row);
}

function providerFor(model: string) {
  const value = model.toLowerCase();
  if (value.includes("claude")) return "anthropic";
  if (value.includes("gpt") || value.includes("codex")) return "openai";
  if (value.includes("gemini")) return "google";
  if (value.includes("deepseek")) return "deepseek";
  if (value.includes("qwen")) return "alibaba";
  return "unknown";
}

function streaks(days: string[]) {
  const sorted = [...new Set(days)].sort();
  let longest = 0;
  let currentRun = 0;
  let previous = 0;
  for (const day of sorted) {
    const timestamp = Date.parse(`${day}T00:00:00.000Z`);
    currentRun = previous && timestamp - previous === DAY_MS ? currentRun + 1 : 1;
    longest = Math.max(longest, currentRun);
    previous = timestamp;
  }
  const today = new Date().toISOString().slice(0, 10);
  const yesterday = new Date(Date.now() - DAY_MS).toISOString().slice(0, 10);
  const last = sorted.at(-1);
  return { longest, current: last === today || last === yesterday ? currentRun : 0 };
}

export const begin = internalMutation({
  args: {
    handle: v.string(),
    displayName: v.string(),
    avatarUrl: v.optional(v.string()),
    sourceUrl: v.string(),
    collectorKeyHash: v.string(),
    collectorKeyPrefix: v.string(),
    now: v.number(),
  },
  handler: async (ctx, args) => {
    const workspaceSlug = args.handle;
    let workspace = await ctx.db.query("workspaces").withIndex("by_slug", (q) => q.eq("slug", workspaceSlug)).unique();
    if (!workspace) {
      const id = await ctx.db.insert("workspaces", {
        slug: workspaceSlug,
        name: `${args.displayName}'s workspace`,
        plan: "free",
        isPublic: true,
        retentionDays: 30,
        createdAt: args.now,
      });
      workspace = await ctx.db.get(id);
    }
    if (!workspace) throw new ConvexError("WORKSPACE_CREATE_FAILED");

    let profile = await ctx.db.query("profiles").withIndex("by_handle", (q) => q.eq("handle", args.handle)).unique();
    if (!profile) {
      const id = await ctx.db.insert("profiles", {
        workspaceId: workspace._id,
        handle: args.handle,
        displayName: args.displayName,
        bio: "Building at the edge of human and agent throughput.",
        avatarUrl: args.avatarUrl,
        isPublic: true,
        isVerified: false,
        verification: "imported",
        sourceUrl: args.sourceUrl,
        importedAt: args.now,
        createdAt: args.now,
      });
      profile = await ctx.db.get(id);
    } else {
      await ctx.db.patch(profile._id, {
        displayName: args.displayName,
        avatarUrl: args.avatarUrl,
        sourceUrl: args.sourceUrl,
        importedAt: args.now,
      });
    }
    if (!profile) throw new ConvexError("PROFILE_CREATE_FAILED");

    const collector = await ctx.db.query("collectors").withIndex("by_keyHash", (q) => q.eq("keyHash", args.collectorKeyHash)).unique();
    if (!collector) {
      await ctx.db.insert("collectors", {
        workspaceId: workspace._id,
        profileId: profile._id,
        name: "UsageMax owner collector",
        keyHash: args.collectorKeyHash,
        keyPrefix: args.collectorKeyPrefix,
        scopes: ["telemetry:write", "outcomes:write"],
        createdAt: args.now,
      });
    }
    return { workspaceId: workspace._id, profileId: profile._id };
  },
});

export const applyDays = internalMutation({
  args: {
    workspaceId: v.id("workspaces"),
    profileId: v.id("profiles"),
    rows: v.array(importedDayValidator),
    now: v.number(),
  },
  handler: async (ctx, args) => {
    for (const row of args.rows) {
      const source = "tokenmaxxing-import";
      const prior = await ctx.db
        .query("dailyUsage")
        .withIndex("by_profileId_and_day_and_source_and_model", (q) =>
          q.eq("profileId", args.profileId).eq("day", row.day).eq("source", source).eq("model", row.model),
        )
        .unique();
      const value = {
        workspaceId: args.workspaceId,
        profileId: args.profileId,
        day: row.day,
        source,
        provider: providerFor(row.model),
        model: row.model,
        inputTokens: 0,
        outputTokens: row.outputTokens,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        reasoningTokens: 0,
        unclassifiedTokens: Math.max(0, row.totalTokens - row.outputTokens),
        totalTokens: row.totalTokens,
        costMicros: row.costMicros,
        costBasis: "api-equivalent" as const,
        sessions: 0,
        requests: 0,
        errors: 0,
        updatedAt: args.now,
      };
      if (prior) await ctx.db.replace(prior._id, value);
      else await ctx.db.insert("dailyUsage", value);
    }
    return args.rows.length;
  },
});

export const pruneStaleImportedDays = internalMutation({
  args: { profileId: v.id("profiles"), now: v.number() },
  handler: async (ctx, args) => {
    const rows = await ctx.db
      .query("dailyUsage")
      .withIndex("by_profileId_and_source_and_updatedAt", (q) =>
        q.eq("profileId", args.profileId).eq("source", "tokenmaxxing-import").lt("updatedAt", args.now),
      )
      .take(200);
    for (const row of rows) await ctx.db.delete(row._id);
    return rows.length;
  },
});

export const registerDevices = internalMutation({
  args: {
    workspaceId: v.id("workspaces"),
    profileId: v.id("profiles"),
    deviceHashes: v.array(v.string()),
    conflictingLabels: v.optional(v.array(v.string())),
    now: v.number(),
  },
  returns: v.array(v.object({ deviceHash: v.string(), publicLabel: v.string() })),
  handler: async (ctx, args) => {
    if (args.deviceHashes.length > DEVICE_BATCH_SIZE || (args.conflictingLabels?.length ?? 0) > DEVICE_BATCH_SIZE) {
      throw new ConvexError("IMPORT_DEVICE_BATCH_LIMIT");
    }
    const conflicts = new Set(args.conflictingLabels);
    const labels: Array<{ deviceHash: string; publicLabel: string }> = [];
    for (const deviceHash of new Set(args.deviceHashes)) {
      // Earlier imports could repeat an existing hash after the first 100.
      // Keep the original public alias and never expose the source identifier.
      const prior = await ctx.db.query("profileDevices")
        .withIndex("by_profileId_and_deviceHash", q => q.eq("profileId", args.profileId).eq("deviceHash", deviceHash))
        .first();
      const publicLabel = prior && !conflicts.has(prior.publicLabel)
        ? prior.publicLabel
        : `Device ${crypto.randomUUID().slice(0, 18)}`;
      if (prior) {
        await ctx.db.patch(prior._id, { lastSeenAt: Math.max(args.now, prior.lastSeenAt), publicLabel });
        labels.push({ deviceHash, publicLabel });
        continue;
      }
      await ctx.db.insert("profileDevices", {
        workspaceId: args.workspaceId,
        profileId: args.profileId,
        deviceHash,
        publicLabel,
        firstSeenAt: args.now,
        lastSeenAt: args.now,
      });
      labels.push({ deviceHash, publicLabel });
    }
    return labels;
  },
});

export const applyDimensions = internalMutation({
  args: {
    workspaceId: v.id("workspaces"),
    profileId: v.id("profiles"),
    dimension: v.union(v.literal("source"), v.literal("device")),
    rows: v.array(importedDimensionValidator),
    now: v.number(),
  },
  handler: async (ctx, args) => {
    const origin = `tokenmaxxing-import:${args.dimension}`;
    for (const row of args.rows) {
      const prior = await ctx.db
        .query("dailyDimensions")
        .withIndex("by_profileId_and_dimension_and_day_and_key", (q) =>
          q.eq("profileId", args.profileId).eq("dimension", args.dimension).eq("day", row.day).eq("key", row.key),
        )
        .unique();
      const value = {
        workspaceId: args.workspaceId,
        profileId: args.profileId,
        day: row.day,
        dimension: args.dimension,
        key: row.key,
        keyHash: row.keyHash,
        origin,
        outputTokens: row.outputTokens,
        unclassifiedTokens: Math.max(0, row.totalTokens - row.outputTokens),
        totalTokens: row.totalTokens,
        costMicros: row.costMicros,
        costBasis: "api-equivalent" as const,
        sessions: 0,
        updatedAt: args.now,
      };
      if (prior) await ctx.db.replace(prior._id, value);
      else await ctx.db.insert("dailyDimensions", value);
    }
    return args.rows.length;
  },
});

export const pruneStaleImportedDimensions = internalMutation({
  args: {
    profileId: v.id("profiles"),
    dimension: v.union(v.literal("source"), v.literal("device")),
    now: v.number(),
  },
  handler: async (ctx, args) => {
    const rows = await ctx.db
      .query("dailyDimensions")
      .withIndex("by_profileId_and_origin_and_updatedAt", (q) =>
        q.eq("profileId", args.profileId).eq("origin", `tokenmaxxing-import:${args.dimension}`).lt("updatedAt", args.now),
      )
      .take(200);
    for (const row of rows) await ctx.db.delete(row._id);
    return rows.length;
  },
});

export const applyDailyTotals = internalMutation({
  args: {
    workspaceId: v.id("workspaces"),
    profileId: v.id("profiles"),
    rows: v.array(importedDailyTotalValidator),
    now: v.number(),
  },
  handler: async (ctx, args) => {
    for (const row of args.rows) {
      const prior = await ctx.db
        .query("profileDailyTotals")
        .withIndex("by_profileId_and_day", (q) => q.eq("profileId", args.profileId).eq("day", row.day))
        .unique();
      const value = {
        workspaceId: args.workspaceId,
        profileId: args.profileId,
        day: row.day,
        totalTokens: row.totalTokens,
        outputTokens: row.outputTokens,
        unclassifiedTokens: Math.max(0, row.totalTokens - row.outputTokens),
        costMicros: row.costMicros,
        costBasis: "api-equivalent" as const,
        sessions: 0,
        requests: 0,
        errors: 0,
        updatedAt: args.now,
      };
      if (prior) await ctx.db.replace(prior._id, value);
      else await ctx.db.insert("profileDailyTotals", value);
    }
    return args.rows.length;
  },
});

export const pruneStaleDailyTotals = internalMutation({
  args: { profileId: v.id("profiles"), now: v.number() },
  handler: async (ctx, args) => {
    const rows = await ctx.db
      .query("profileDailyTotals")
      .withIndex("by_profileId_and_updatedAt", (q) => q.eq("profileId", args.profileId).lt("updatedAt", args.now))
      .take(200);
    for (const row of rows) await ctx.db.delete(row._id);
    return rows.length;
  },
});

export const finish = internalMutation({
  args: {
    workspaceId: v.id("workspaces"),
    profileId: v.id("profiles"),
    models: v.array(importedModelValidator),
    totalTokens: v.number(),
    totalCostMicros: v.number(),
    outputTokens: v.number(),
    sessions: v.number(),
    activeDays: v.number(),
    currentStreakDays: v.number(),
    longestStreakDays: v.number(),
    deviceCount: v.number(),
    sources: v.array(v.string()),
    topModel: v.string(),
    firstDay: v.optional(v.string()),
    lastDay: v.optional(v.string()),
    leaderboardRank: v.optional(v.number()),
    peakDay: v.optional(v.string()),
    peakDayCostMicros: v.optional(v.number()),
    avgCostPerActiveDayMicros: v.optional(v.number()),
    syncStatus: v.union(v.literal("healthy"), v.literal("degraded")),
    syncErrorCode: v.optional(v.string()),
    pricingVersion: v.string(),
    windows: v.object({
      sevenTokens: v.number(),
      sevenCostMicros: v.number(),
      thirtyTokens: v.number(),
      thirtyCostMicros: v.number(),
    }),
    now: v.number(),
  },
  handler: async (ctx, args) => {
    const existingModels = await ctx.db
      .query("modelTotals")
      .withIndex("by_profileId_and_totalTokens", (q) => q.eq("profileId", args.profileId))
      .take(5001);
    if (existingModels.length > 5000) throw new ConvexError("IMPORT_MODEL_LIMIT_EXCEEDED");
    for (const model of existingModels) await ctx.db.delete(model._id);
    for (const model of args.models) {
      const value = {
        workspaceId: args.workspaceId,
        profileId: args.profileId,
        provider: providerFor(model.model),
        model: model.model,
        totalTokens: model.totalTokens,
        inputTokens: 0,
        outputTokens: model.outputTokens,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        reasoningTokens: 0,
        unclassifiedTokens: Math.max(0, model.totalTokens - model.outputTokens),
        costMicros: model.costMicros,
        costBasis: "api-equivalent" as const,
        requests: 0,
        errors: 0,
        lastUsedAt: model.lastUsedAt,
      };
      await ctx.db.insert("modelTotals", value);
    }

    const priorStats = await ctx.db.query("profileStats").withIndex("by_profileId", (q) => q.eq("profileId", args.profileId)).unique();
    const stats = {
      workspaceId: args.workspaceId,
      profileId: args.profileId,
      totalTokens: args.totalTokens,
      totalCostMicros: args.totalCostMicros,
      inputTokens: 0,
      outputTokens: args.outputTokens,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      reasoningTokens: 0,
      unclassifiedTokens: Math.max(0, args.totalTokens - args.outputTokens),
      costBasis: "api-equivalent" as const,
      costSource: "tokenmaxxing-api/ccusage-derived",
      sources: args.sources,
      sessions: args.sessions,
      activeDays: args.activeDays,
      currentStreakDays: args.currentStreakDays,
      longestStreakDays: args.longestStreakDays,
      deviceCount: args.deviceCount,
      topModel: args.topModel,
      firstDay: args.firstDay,
      lastDay: args.lastDay,
      lastEventAt: args.lastDay ? Date.parse(`${args.lastDay}T23:59:59.999Z`) : undefined,
      leaderboardRank: args.leaderboardRank,
      peakDay: args.peakDay,
      peakDayCostMicros: args.peakDayCostMicros,
      avgCostPerActiveDayMicros: args.avgCostPerActiveDayMicros,
      lastSyncAt: args.now,
      syncStatus: args.syncStatus,
      syncErrorCode: args.syncErrorCode,
      pricingVersion: args.pricingVersion,
      updatedAt: args.now,
    };
    if (priorStats) await ctx.db.replace(priorStats._id, stats);
    else await ctx.db.insert("profileStats", stats);

    const profile = await ctx.db.get(args.profileId);
    if (!profile) throw new ConvexError("PROFILE_NOT_FOUND");
    const periods = [
      { period: "7d" as const, tokens: args.windows.sevenTokens, spend: args.windows.sevenCostMicros },
      { period: "30d" as const, tokens: args.windows.thirtyTokens, spend: args.windows.thirtyCostMicros },
      { period: "all" as const, tokens: args.totalTokens, spend: args.totalCostMicros },
    ];
    for (const period of periods) {
      for (const metric of ["tokens", "spend"] as const) {
        const prior = await ctx.db
          .query("leaderboardEntries")
          .withIndex("by_profileId_and_period_and_metric", (q) => q.eq("profileId", args.profileId).eq("period", period.period).eq("metric", metric))
          .unique();
        const value = {
          workspaceId: args.workspaceId,
          profileId: args.profileId,
          handle: profile.handle,
          displayName: profile.displayName,
          avatarUrl: profile.avatarUrl,
          verification: profile.verification,
          period: period.period,
          metric,
          score: metric === "tokens" ? period.tokens : period.spend,
          totalTokens: args.totalTokens,
          totalCostMicros: args.totalCostMicros,
          costBasis: "api-equivalent" as const,
          sessions: args.sessions,
          activeDays: args.activeDays,
          lastEventAt: args.lastDay ? Date.parse(`${args.lastDay}T23:59:59.999Z`) : undefined,
          isPublic: profile.isPublic,
          updatedAt: args.now,
        };
        if (prior) await ctx.db.replace(prior._id, value);
        else await ctx.db.insert("leaderboardEntries", value);
      }
    }

    const network = await ctx.db.query("networkStats").withIndex("by_key", (q) => q.eq("key", "global")).unique();
    const networkValue = {
      key: "global",
      totalTokens: (network?.totalTokens ?? 0) + args.totalTokens - (priorStats?.totalTokens ?? 0),
      totalCostMicros: (network?.totalCostMicros ?? 0) + args.totalCostMicros - (priorStats?.totalCostMicros ?? 0),
      totalSessions: (network?.totalSessions ?? 0) + args.sessions - (priorStats?.sessions ?? 0),
      profiles: (network?.profiles ?? 0) + (priorStats ? 0 : 1),
      activeAgents: network?.activeAgents ?? 0,
      eventsToday: network?.eventsToday ?? 0,
      updatedAt: args.now,
    };
    if (network) await ctx.db.replace(network._id, networkValue);
    else await ctx.db.insert("networkStats", networkValue);
    return { profileId: args.profileId };
  },
});

export const importTokenMaxxing = action({
  args: { secret: v.string(), handle: v.string(), collectorToken: v.string() },
  handler: async (ctx, args): Promise<{ importedRows: number; importedDimensions: number; skippedRows: number; profileId: Id<"profiles"> }> => {
    if (process.env.USAGEMAX_ENABLE_RETIRED_IMPORT !== "true") {
      throw new ConvexError("TOKENMAXXING_IMPORT_RETIRED");
    }
    if (!process.env.USAGEMAX_IMPORT_SECRET || args.secret !== process.env.USAGEMAX_IMPORT_SECRET) {
      throw new ConvexError("INVALID_IMPORT_SECRET");
    }
    if (args.collectorToken.length < 32) throw new ConvexError("COLLECTOR_TOKEN_TOO_SHORT");
    const handle = cleanText(args.handle, "", 39).toLowerCase();
    if (!/^[a-z0-9-]+$/.test(handle)) throw new ConvexError("INVALID_HANDLE");
    const [profileResponse, dailyResponse, sourceResponse, deviceResponse] = await Promise.all([
      fetch(`https://api.tokenmaxxing.sh/profiles/${encodeURIComponent(handle)}`),
      fetch(`https://api.tokenmaxxing.sh/profiles/${encodeURIComponent(handle)}/daily?since=2024-01-01`),
      fetch(`https://api.tokenmaxxing.sh/profiles/${encodeURIComponent(handle)}/daily?since=2024-01-01&groupBy=source`).catch(() => null),
      fetch(`https://api.tokenmaxxing.sh/profiles/${encodeURIComponent(handle)}/daily?since=2024-01-01&groupBy=device`).catch(() => null),
    ]);
    if (!profileResponse.ok || !dailyResponse.ok) throw new ConvexError("IMPORT_SOURCE_UNAVAILABLE");
    const [profileRoot, dailyRoot, sourceRoot, deviceRoot] = await Promise.all([
      responseRecord(profileResponse),
      responseRecord(dailyResponse),
      responseRecord(sourceResponse),
      responseRecord(deviceResponse),
    ]);
    const user = record(profileRoot?.user);
    const sourceStats = record(profileRoot?.stats);
    const rawDays = Array.isArray(dailyRoot?.days) ? dailyRoot.days : [];
    if (!user || !sourceStats) throw new ConvexError("IMPORT_SOURCE_INVALID");

    const now = Date.now();
    let rows = rawDays.flatMap((value) => {
      const row = record(value);
      const day = typeof row?.date === "string" ? row.date : "";
      const model = cleanText(row?.key, "unknown", 120);
      if (!isValidHistoricalDay(day, now)) return [];
      const totalTokens = Math.max(0, Math.round(number(row?.totalTokens)));
      return [{
        day,
        model,
        outputTokens: Math.min(totalTokens, Math.max(0, Math.round(number(row?.outputTokens)))),
        totalTokens,
        costMicros: Math.max(0, Math.round(number(row?.costUsd) * 1_000_000)),
      }];
    });
    if (number(sourceStats.totalTokens) > 0 && rows.length === 0) {
      throw new ConvexError("IMPORT_SOURCE_DAILY_EMPTY");
    }
    const reportedTotalTokens = Math.max(0, Math.round(number(sourceStats.totalTokens)));
    const reportedTotalCostMicros = Math.max(0, Math.round(number(sourceStats.totalSpendUsd) * 1_000_000));
    const roundedRowCostMicros = rows.reduce((sum, row) => sum + row.costMicros, 0);
    const costRoundingResidual = reportedTotalCostMicros - roundedRowCostMicros;
    if (rows.length > 0 && Math.abs(costRoundingResidual) <= rows.length) {
      const largestIndex = rows.reduce(
        (largest, row, index) => row.costMicros > rows[largest]!.costMicros ? index : largest,
        0,
      );
      if (rows[largestIndex]!.costMicros + costRoundingResidual >= 0) {
        rows = rows.map((row, index) => index === largestIndex
          ? { ...row, costMicros: row.costMicros + costRoundingResidual }
          : row);
      }
    }
    const collectorKeyHash = await sha256(args.collectorToken);
    const ids: { workspaceId: Id<"workspaces">; profileId: Id<"profiles"> } = await ctx.runMutation(internal.imports.begin, {
      handle,
      displayName: cleanText(user.name, handle, 80),
      avatarUrl: typeof user.avatarUrl === "string" ? user.avatarUrl : undefined,
      sourceUrl: `https://tokenmaxxing.sh/${handle}`,
      collectorKeyHash,
      collectorKeyPrefix: args.collectorToken.slice(0, 10),
      now,
    });
    for (let index = 0; index < rows.length; index += 200) {
      await ctx.runMutation(internal.imports.applyDays, {
        ...ids,
        rows: rows.slice(index, index + 200),
        now,
      });
    }
    while (await ctx.runMutation(internal.imports.pruneStaleImportedDays, { profileId: ids.profileId, now })) {
      // TokenMaxxing daily reports are authoritative. Remove model rows that
      // disappeared from a corrected backfill before rebuilding projections.
    }

    const rawSourceRows = reconcileRoundedCosts(dimensionRows(sourceRoot, now), reportedTotalCostMicros);
    const rawDeviceRows = reconcileRoundedCosts(dimensionRows(deviceRoot, now), reportedTotalCostMicros);
    const sourceAvailable = Boolean(sourceResponse?.ok && Array.isArray(sourceRoot?.days));
    const deviceAvailable = Boolean(deviceResponse?.ok && Array.isArray(deviceRoot?.days));
    const sourceRows = rawSourceRows.map((row) => ({ ...row, key: cleanText(row.key, "unknown", 60) }));
    const deviceKeys = [...new Set(rawDeviceRows.map(row => row.key))];
    const hashes = new Map<string, string>();
    const labels = new Map<string, string>();
    const usedLabels = new Set<string>();
    for (let index = 0; index < deviceKeys.length; index += DEVICE_BATCH_SIZE) {
      // Hash each distinct key once, even if it appears on thousands of days.
      const keys = deviceKeys.slice(index, index + DEVICE_BATCH_SIZE);
      const deviceHashes = await Promise.all(keys.map(key =>
        sha256(`${process.env.USAGEMAX_IMPORT_SECRET}\u0000device\u0000${handle}\u0000${key}`)));
      keys.forEach((key, i) => hashes.set(key, deviceHashes[i]));
      const registered = await ctx.runMutation(internal.imports.registerDevices, { ...ids, deviceHashes, now });
      const duplicates: Array<{ deviceHash: string; publicLabel: string }> = [];
      for (const device of registered) {
        if (usedLabels.has(device.publicLabel)) {
          duplicates.push(device);
          continue;
        }
        labels.set(device.deviceHash, device.publicLabel);
        usedLabels.add(device.publicLabel);
      }
      if (duplicates.length) {
        // The old numeric allocator reused labels beyond its first page. Repair
        // only conflicting aliases before a day/key upsert can overwrite data.
        const repaired = await ctx.runMutation(internal.imports.registerDevices, {
          ...ids, now, deviceHashes: duplicates.map(d => d.deviceHash), conflictingLabels: duplicates.map(d => d.publicLabel),
        });
        for (const device of repaired) {
          if (usedLabels.has(device.publicLabel)) throw new ConvexError("IMPORT_DUPLICATE_DEVICE_LABEL");
          labels.set(device.deviceHash, device.publicLabel);
          usedLabels.add(device.publicLabel);
        }
      }
    }
    const deviceRows = rawDeviceRows.map(row => {
      const keyHash = hashes.get(row.key);
      const key = keyHash && labels.get(keyHash);
      if (!key || !keyHash) throw new ConvexError("IMPORT_DEVICE_LABEL_MISSING");
      return { ...row, keyHash, key };
    });
    for (const [dimension, available, dimensionValues] of [
      ["source", sourceAvailable, sourceRows],
      ["device", deviceAvailable, deviceRows],
    ] as const) {
      if (!available) continue;
      for (let index = 0; index < dimensionValues.length; index += 200) {
        await ctx.runMutation(internal.imports.applyDimensions, {
          ...ids,
          dimension,
          rows: dimensionValues.slice(index, index + 200),
          now,
        });
      }
      while (await ctx.runMutation(internal.imports.pruneStaleImportedDimensions, {
        profileId: ids.profileId,
        dimension,
        now,
      })) {
        // Each dimension is authoritative only when that source endpoint succeeds.
      }
    }

    const modelMap = new Map<string, { model: string; totalTokens: number; outputTokens: number; costMicros: number; lastUsedAt: number }>();
    const dayMap = new Map<string, { day: string; totalTokens: number; outputTokens: number; costMicros: number }>();
    for (const row of rows) {
      const model = modelMap.get(row.model) ?? { model: row.model, totalTokens: 0, outputTokens: 0, costMicros: 0, lastUsedAt: 0 };
      model.totalTokens += row.totalTokens;
      model.outputTokens += row.outputTokens;
      model.costMicros += row.costMicros;
      model.lastUsedAt = Math.max(model.lastUsedAt, Date.parse(`${row.day}T12:00:00.000Z`));
      modelMap.set(row.model, model);
      const day = dayMap.get(row.day) ?? { day: row.day, totalTokens: 0, outputTokens: 0, costMicros: 0 };
      day.totalTokens += row.totalTokens;
      day.outputTokens += row.outputTokens;
      day.costMicros += row.costMicros;
      dayMap.set(row.day, day);
    }
    const summedTokens = rows.reduce((sum, row) => sum + row.totalTokens, 0);
    const summedCostMicros = rows.reduce((sum, row) => sum + row.costMicros, 0);
    const totalTokens = reportedTotalTokens || summedTokens;
    const totalCostMicros = reportedTotalCostMicros || summedCostMicros;
    const outputTokens = rows.reduce((sum, row) => sum + row.outputTokens, 0);
    const validDays = [...new Set(rows.map((row) => row.day))].sort();
    const streak = streaks(validDays);
    const sevenCutoff = trailingDayCutoff(now, 7);
    const thirtyCutoff = trailingDayCutoff(now, 30);
    const sourceTopModel = record(sourceStats.topModel);
    const sourcePeakDay = record(sourceStats.peakDay);
    const topModel = cleanText(
      sourceTopModel?.model,
      [...modelMap.values()].sort((a, b) => b.costMicros - a.costMicros)[0]?.model ?? "unknown",
      120,
    );
    const sourceFirstDay = typeof sourceStats.firstDate === "string" && isValidHistoricalDay(sourceStats.firstDate, now)
      ? sourceStats.firstDate
      : validDays[0];
    const sourceLastDay = typeof sourceStats.lastDate === "string" && isValidHistoricalDay(sourceStats.lastDate, now)
      ? sourceStats.lastDate
      : validDays.at(-1);
    const importedSources = Array.isArray(sourceStats.sources)
      ? sourceStats.sources.flatMap((source) => typeof source === "string" ? [cleanText(source, "", 60)] : []).filter(Boolean)
      : [];
    const dailyTotals = [...dayMap.values()].sort((a, b) => a.day.localeCompare(b.day));
    for (let index = 0; index < dailyTotals.length; index += 200) {
      await ctx.runMutation(internal.imports.applyDailyTotals, {
        ...ids,
        rows: dailyTotals.slice(index, index + 200),
        now,
      });
    }
    while (await ctx.runMutation(internal.imports.pruneStaleDailyTotals, { profileId: ids.profileId, now })) {
      // Keep authoritative daily projections bounded to the current import.
    }
    const syncErrors = [
      !sourceAvailable ? "source_breakdown_unavailable" : "",
      !deviceAvailable ? "device_breakdown_unavailable" : "",
    ].filter(Boolean);
    const peakDay = typeof sourcePeakDay?.date === "string" && isValidHistoricalDay(sourcePeakDay.date, now)
      ? sourcePeakDay.date
      : undefined;
    const leaderboardRank = Math.max(0, Math.round(number(sourceStats.leaderboardRank))) || undefined;
    await ctx.runMutation(internal.imports.finish, {
      ...ids,
      models: [...modelMap.values()],
      totalTokens,
      totalCostMicros,
      outputTokens,
      sessions: Math.max(0, Math.round(number(sourceStats.sessionCount))),
      activeDays: Math.max(0, Math.round(number(sourceStats.activeDays))) || validDays.length,
      currentStreakDays: Math.max(0, Math.round(number(sourceStats.currentStreakDays))) || streak.current,
      longestStreakDays: Math.max(0, Math.round(number(sourceStats.longestStreakDays))) || streak.longest,
      deviceCount: Math.max(1, deviceKeys.length, Math.round(number(sourceStats.deviceCount))),
      sources: [...new Set(importedSources)].sort(),
      topModel,
      firstDay: sourceFirstDay,
      lastDay: sourceLastDay,
      leaderboardRank,
      peakDay,
      peakDayCostMicros: peakDay ? Math.max(0, Math.round(number(sourcePeakDay?.spendUsd) * 1_000_000)) : undefined,
      avgCostPerActiveDayMicros: Math.max(0, Math.round(number(sourceStats.avgSpendPerActiveDay) * 1_000_000)),
      syncStatus: syncErrors.length ? "degraded" : "healthy",
      syncErrorCode: syncErrors.join(",") || undefined,
      pricingVersion: "tokenmaxxing:v0.6.0;ccusage:^20.0.19",
      windows: {
        sevenTokens: rows.filter((row) => row.day >= sevenCutoff).reduce((sum, row) => sum + row.totalTokens, 0),
        sevenCostMicros: rows.filter((row) => row.day >= sevenCutoff).reduce((sum, row) => sum + row.costMicros, 0),
        thirtyTokens: rows.filter((row) => row.day >= thirtyCutoff).reduce((sum, row) => sum + row.totalTokens, 0),
        thirtyCostMicros: rows.filter((row) => row.day >= thirtyCutoff).reduce((sum, row) => sum + row.costMicros, 0),
      },
      now,
    });
    return {
      importedRows: rows.length,
      importedDimensions: sourceRows.length + deviceRows.length,
      skippedRows: rawDays.length - rows.length,
      profileId: ids.profileId,
    };
  },
});
