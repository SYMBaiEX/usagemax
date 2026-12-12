import { ConvexError, v } from "convex/values";
import { paginationOptsValidator } from "convex/server";
import { mutation, query, type QueryCtx } from "./_generated/server";
import type { Doc, Id } from "./_generated/dataModel";
import {
  hasWorkspacePermission,
  requireWorkspaceMembership,
  requireWorkspaceAccess,
  audit,
} from "./account";
import {
  cleanText, DASHBOARD_DETAIL_LIMIT, DASHBOARD_GROUP_LIMIT, DASHBOARD_RANK_LIMIT, DASHBOARD_MAX_DAYS,
  largestGaps, rankDashboardGroups, trackedCost,
  DAY_MS, dayFromTimestamp, isValidHistoricalDay, MIN_EVENT_TIME,
} from "./lib";
import { productPolicy } from "./productPolicy";
import { gatewayExportRange, gatewayReceiptExportPage } from "./gatewayReceipts";
import { providerHistoryPage } from "./providerUsage";
import { providerHistoryRange } from "./providerUsageContract";

export const preferences = query({
  args: {},
  handler: async (ctx) => {
    const { user } = await requireWorkspaceMembership(ctx);
    const stored = await ctx.db
      .query("preferences")
      .withIndex("by_userId", (q) => q.eq("userId", user._id))
      .unique();
    return (
      stored ?? {
        timezone: "UTC",
        weekStartsOn: "monday" as const,
        defaultRange: "30d" as const,
        notificationBudgets: true,
        notificationCoverage: true,
      }
    );
  },
});

export const savePreferences = mutation({
  args: {
    timezone: v.string(),
    weekStartsOn: v.union(v.literal("monday"), v.literal("sunday")),
    defaultRange: v.union(
      v.literal("7d"),
      v.literal("30d"),
      v.literal("90d"),
      v.literal("all"),
    ),
    notificationBudgets: v.boolean(),
    notificationCoverage: v.boolean(),
  },
  handler: async (ctx, args) => {
    const { user } = await requireWorkspaceMembership(ctx);
    if (args.timezone.length > 80) throw new ConvexError("INVALID_TIMEZONE");
    try {
      new Intl.DateTimeFormat("en", { timeZone: args.timezone });
    } catch {
      throw new ConvexError("INVALID_TIMEZONE");
    }
    const stored = await ctx.db
      .query("preferences")
      .withIndex("by_userId", (q) => q.eq("userId", user._id))
      .unique();
    if (stored)
      await ctx.db.patch(stored._id, { ...args, updatedAt: Date.now() });
    else
      await ctx.db.insert("preferences", {
        userId: user._id,
        ...args,
        updatedAt: Date.now(),
      });
  },
});

const dailyUsageFilters = v.object({
  startDay: v.string(),
  endDay: v.string(),
  model: v.optional(v.string()),
  source: v.optional(v.string()),
});

async function dailyUsagePage(
  ctx: QueryCtx,
  profileId: Id<"profiles">,
  args: typeof dailyUsageFilters.type & { paginationOpts: typeof paginationOptsValidator.type },
) {
  if (
    args.startDay > args.endDay ||
    !/^\d{4}-\d{2}-\d{2}$/.test(args.startDay) ||
    !/^\d{4}-\d{2}-\d{2}$/.test(args.endDay)
  )
    throw new ConvexError("INVALID_RANGE");
  if (args.model && args.source)
    return await ctx.db
      .query("dailyUsage")
      .withIndex("by_profileId_and_source_and_model_and_day", (q) =>
        q
          .eq("profileId", profileId)
          .eq("source", args.source!)
          .eq("model", args.model!)
          .gte("day", args.startDay)
          .lte("day", args.endDay),
      )
      .order("desc")
      .paginate(args.paginationOpts);
  if (args.model)
    return await ctx.db
      .query("dailyUsage")
      .withIndex("by_profileId_and_model_and_day", (q) =>
        q
          .eq("profileId", profileId)
          .eq("model", args.model!)
          .gte("day", args.startDay)
          .lte("day", args.endDay),
      )
      .order("desc")
      .paginate(args.paginationOpts);
  if (args.source)
    return await ctx.db
      .query("dailyUsage")
      .withIndex("by_profileId_and_source_and_day", (q) =>
        q
          .eq("profileId", profileId)
          .eq("source", args.source!)
          .gte("day", args.startDay)
          .lte("day", args.endDay),
      )
      .order("desc")
      .paginate(args.paginationOpts);
  return await ctx.db
    .query("dailyUsage")
    .withIndex("by_profileId_and_day", (q) =>
      q
        .eq("profileId", profileId)
        .gte("day", args.startDay)
        .lte("day", args.endDay),
    )
    .order("desc")
    .paginate(args.paginationOpts);
}

export const usage = query({
  args: { ...dailyUsageFilters.fields, paginationOpts: paginationOptsValidator },
  handler: async (ctx, args) => {
    const { profile } = await requireWorkspaceAccess(ctx, "finance:read");
    return dailyUsagePage(ctx, profile._id, args);
  },
});

export const summary = query({
  args: {},
  handler: async (ctx) => {
    const { profile, workspace } = await requireWorkspaceAccess(
      ctx,
      "finance:read",
    );
    const stats = await ctx.db
      .query("profileStats")
      .withIndex("by_profileId", (q) => q.eq("profileId", profile._id))
      .unique();
    const models = await ctx.db
      .query("modelTotals")
      .withIndex("by_profileId_and_totalTokens", (q) =>
        q.eq("profileId", profile._id),
      )
      .order("desc")
      .take(101);
    return {
      stats,
      models: models.slice(0, 100),
      moreModels: models.length > 100,
      personal: !workspace.workosOrganizationId,
    };
  },
});

const dashboardNumber = v.union(v.number(), v.null());
const dashboardUsage = v.object({
  totalTokens: v.number(),
  costMicros: dashboardNumber,
  requests: v.number(),
});
const dashboardDay = v.object({
  day: v.string(),
  totalTokens: dashboardNumber,
  costMicros: dashboardNumber,
  requests: dashboardNumber,
  partialCost: v.optional(v.boolean()),
});
const dashboardPeriod = dashboardUsage.extend({
  startDay: v.string(),
  endDay: v.string(),
  activeDays: v.number(),
  recordedDays: v.number(),
  costTrackedDays: v.number(),
  recordedRows: dashboardNumber,
  costTrackedRows: dashboardNumber,
  uncertainCostRows: dashboardNumber,
  truncated: v.boolean(),
});
const group = dashboardUsage.extend({ activeDays: v.number(), partialCost: v.boolean(), pricedCost: v.number() });
const dashboardModel = group.extend({ model: v.string(), provider: v.union(v.string(), v.null()) });
const dashboardSource = group.extend({ source: v.string() });

const breakdown = v.object({
  models: v.array(dashboardModel), sources: v.array(dashboardSource),
  modelCount: v.number(), sourceCount: v.number(),
});
const analysis = v.object({
  input: v.number(), output: v.number(), reasoning: v.number(), cacheRead: v.number(),
  cacheWrite: v.number(), other: v.number(), errors: v.number(),
  pricedTokens: v.number(), pricedCost: v.number(),
  reported: v.number(), estimated: v.number(), equivalent: v.number(), uncertain: v.number(),
  gaps: v.array(v.object({
    day: v.string(), source: v.string(), model: v.string(), provider: v.string(),
    totalTokens: v.number(), missing: v.boolean(),
  })),
});

// Derive the mix, unit cost and links to pricing gaps from the bounded
// detail rows already used to rank models. No new scans or subscriptions.
function analyze(rows: Doc<"dailyUsage">[]): typeof analysis.type {
  const totals: typeof analysis.type = {
    input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0, other: 0, errors: 0,
    pricedTokens: 0, pricedCost: 0, reported: 0, estimated: 0, equivalent: 0, uncertain: 0, gaps: [],
  };
  for (const row of rows) {
    const { day, model, provider, source, totalTokens, costBasis, costMicros } = row;
    const { inputTokens, outputTokens, reasoningTokens, cacheReadTokens, cacheWriteTokens = 0 } = row;
    const classified = inputTokens + outputTokens + reasoningTokens + cacheReadTokens + cacheWriteTokens;
    // Legacy inclusive token counts may overlap. Never invent a split.
    if (classified + (row.unclassifiedTokens ?? 0) > totalTokens) totals.other += totalTokens;
    else {
      totals.input += inputTokens;
      totals.output += outputTokens;
      totals.reasoning += reasoningTokens;
      totals.cacheRead += cacheReadTokens;
      totals.cacheWrite += cacheWriteTokens;
      totals.other += totalTokens - classified;
    }
    totals.errors += row.errors;
    const missing = trackedCost(row) === null;
    if (missing || !costBasis || costBasis === "unknown" || costBasis === "mixed") {
      totals.uncertain += costMicros;
      totals.gaps.push({ day, source, model, provider, totalTokens, missing });
    } else {
      if (totalTokens > 0) {
        totals.pricedTokens += totalTokens;
        totals.pricedCost += costMicros;
      }
      totals[costBasis === "api-equivalent" ? "equivalent" : costBasis] += costMicros;
    }
  }
  totals.gaps = largestGaps(totals.gaps);
  return totals;
}

type DashboardUsage = typeof dashboardUsage.type;
type DashboardPeriod = typeof dashboardPeriod.type;
type DashboardDay = typeof dashboardDay.type;
type UsageRow = Pick<Doc<"dailyUsage">, "costBasis" | "costMicros" | "totalTokens" | "requests">;

function trackedUsage(row: UsageRow): DashboardUsage {
  return { totalTokens: row.totalTokens, costMicros: trackedCost(row), requests: row.requests };
}

function emptyDashboardUsage(): DashboardUsage {
  return { totalTokens: 0, costMicros: null, requests: 0 };
}

function addDashboardUsage(total: DashboardUsage, usage: DashboardUsage) {
  total.totalTokens += usage.totalTokens;
  total.requests += usage.requests;
  if (usage.costMicros !== null) total.costMicros = (total.costMicros ?? 0) + usage.costMicros;
}

function rollupDashboardPeriod(
  end: number,
  days: number,
  totals: Doc<"profileDailyTotals">[],
  detail: Doc<"dailyUsage">[],
) {
  const start = end - (days - 1) * DAY_MS;
  const detailCutoff = detail[DASHBOARD_DETAIL_LIMIT]?.day;
  const rows = detail.slice(0, DASHBOARD_DETAIL_LIMIT);
  const byDay = new Map(totals.map((row) => [row.day, row]));
  const detailByDay = new Map<string, DashboardUsage>();
  const uncertainDays = new Set<string>();
  let costTrackedRows = 0;
  let uncertainCostRows = 0;
  for (const row of rows) {
    const usage = trackedUsage(row);
    const daily = detailByDay.get(row.day) ?? emptyDashboardUsage();
    addDashboardUsage(daily, usage);
    detailByDay.set(row.day, daily);
    if (usage.costMicros === null || !row.costBasis || row.costBasis === "unknown" || row.costBasis === "mixed") uncertainDays.add(row.day);
    if (usage.costMicros !== null) {
      costTrackedRows++;
      if (!row.costBasis || row.costBasis === "unknown" || row.costBasis === "mixed") uncertainCostRows++;
    }
  }

  const period: DashboardPeriod = {
    ...emptyDashboardUsage(),
    startDay: dayFromTimestamp(start),
    endDay: dayFromTimestamp(end),
    activeDays: 0,
    recordedDays: 0,
    costTrackedDays: 0,
    recordedRows: null,
    costTrackedRows: null,
    uncertainCostRows: null,
    truncated: false,
  };
  let completeEvidence = detailCutoff === undefined;
  const trend: DashboardDay[] = [];
  for (let offset = 0; offset < days; offset++) {
    const day = dayFromTimestamp(start + offset * DAY_MS);
    const total = byDay.get(day);
    // The next unread row can only affect its own day and earlier days in the descending scan.
    const completeDay = detailCutoff === undefined || day > detailCutoff;
    const detailed = completeDay ? detailByDay.get(day) : undefined;
    const usage = total ? trackedUsage(total) : detailed;
    if (!total && !completeDay) period.truncated = true;
    const reconciled = !total || Boolean(detailed && total.totalTokens === detailed.totalTokens
      && total.requests === detailed.requests && total.costMicros === (detailed.costMicros ?? 0));
    if (usage && total?.costMicros === 0 && detailed && reconciled) usage.costMicros = detailed.costMicros;
    const partial = !reconciled || uncertainDays.has(day);
    trend.push(usage ? { day, ...usage, ...(partial ? { partialCost: true } : {}) }
      : { day, totalTokens: null, costMicros: null, requests: null });
    if (!usage) continue;
    addDashboardUsage(period, usage);
    period.recordedDays++;
    if (usage.costMicros !== null) period.costTrackedDays++;
    if (usage.totalTokens > 0 || usage.requests > 0 || (usage.costMicros ?? 0) > 0) period.activeDays++;
    if (!reconciled) completeEvidence = false;
  }
  if (completeEvidence) {
    period.recordedRows = rows.length;
    period.costTrackedRows = costTrackedRows;
    period.uncertainCostRows = uncertainCostRows;
  }
  return { period, trend, rows };
}

function dashboardBreakdowns(rows: Doc<"dailyUsage">[], limit: number) {
  const models = new Map<string, typeof dashboardModel.type>();
  const modelDays = new Map<string, string>();
  const sourceDays = new Map<string, string>();
  const sources = new Map<string, typeof dashboardSource.type>();
  for (const row of rows) {
    const model = models.get(row.model) ?? { model: row.model, provider: row.provider, ...emptyDashboardUsage(), activeDays: 0, partialCost: false, pricedCost: 0 };
    if (model.provider !== row.provider) model.provider = null;
    const source = sources.get(row.source) ?? { source: row.source, ...emptyDashboardUsage(), activeDays: 0, partialCost: false, pricedCost: 0 };
    const usage = trackedUsage(row);
    // The index returns consecutive rows for each UTC day.
    if (modelDays.get(row.model) !== row.day) model.activeDays++;
    if (sourceDays.get(row.source) !== row.day) source.activeDays++;
    modelDays.set(row.model, row.day);
    sourceDays.set(row.source, row.day);
    if (usage.costMicros === null || !row.costBasis || row.costBasis === "unknown" || row.costBasis === "mixed") {
      model.partialCost = source.partialCost = true;
    } else if (row.totalTokens > 0) {
      model.pricedCost += usage.costMicros;
      source.pricedCost += usage.costMicros;
    }
    addDashboardUsage(model, usage);
    addDashboardUsage(source, usage);
    models.set(row.model, model);
    sources.set(row.source, source);
  }
  return {
    models: rankDashboardGroups(models, limit), sources: rankDashboardGroups(sources, limit),
    modelCount: models.size, sourceCount: sources.size,
  };
}

const dashboardArgs = { days: v.number(), endDay: v.string() };
const comparison = {
  previous: dashboardPeriod, previousTrend: v.array(dashboardDay),
  previousGroups: breakdown, previousAnalysis: analysis,
};
const dashboardCollection = v.object({
  deviceCount: v.number(),
  lastSyncAt: v.optional(v.number()),
  firstDay: v.union(v.string(), v.null()),
  lastDay: v.union(v.string(), v.null()),
});
const dashboardRange = breakdown.extend({
  current: dashboardPeriod,
  trend: v.array(dashboardDay),
  analysis,
});

function dashboardEnd(endDay: string, days = 1) {
  if (!Number.isInteger(days) || days < 1 || days > DASHBOARD_MAX_DAYS) throw new ConvexError("INVALID_RANGE");
  const end = Date.parse(`${endDay}T00:00:00.000Z`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(endDay) || !Number.isFinite(end) || end < MIN_EVENT_TIME || dayFromTimestamp(end) !== endDay) {
    throw new ConvexError("INVALID_RANGE");
  }
  return end;
}

async function readDashboardPeriod(ctx: QueryCtx, profileId: Id<"profiles">, end: number, days: number) {
  const startDay = dayFromTimestamp(end - (days - 1) * DAY_MS);
  const endDay = dayFromTimestamp(end);
  if (days === 0) return { ...rollupDashboardPeriod(end, 0, [], []), detailCount: 0 };
  const [totals, detail] = await Promise.all([
    ctx.db.query("profileDailyTotals").withIndex("by_profileId_and_day", (q) =>
      q.eq("profileId", profileId).gte("day", startDay).lte("day", endDay)).take(days),
    ctx.db.query("dailyUsage").withIndex("by_profileId_and_day", (q) =>
      q.eq("profileId", profileId).gte("day", startDay).lte("day", endDay))
      .order("desc").take(DASHBOARD_DETAIL_LIMIT + 1),
  ]);
  return { ...rollupDashboardPeriod(end, days, totals, detail), detailCount: detail.length };
}

async function readCollection(ctx: QueryCtx, profileId: Id<"profiles">) {
  const stats = await ctx.db.query("profileStats").withIndex("by_profileId", (q) => q.eq("profileId", profileId)).unique();
  return {
    deviceCount: stats?.deviceCount ?? 0,
    ...(stats?.lastSyncAt !== undefined ? { lastSyncAt: stats.lastSyncAt } : {}),
    firstDay: stats?.firstDay ?? null,
    lastDay: stats?.lastDay ?? null,
  };
}

// The comparison and closed days stay reactive to corrections and historical
// imports. Neither range includes the live day or depends on profileStats.
const dashboardSlice = dashboardRange.extend({ workspaceId: v.id("workspaces"), detailCount: v.number() });

export const dashboardHistory = query({
  args: dashboardArgs,
  returns: dashboardSlice.extend(comparison),
  handler: async (ctx, { days, endDay }) => {
    const { profile } = await requireWorkspaceAccess(ctx, "finance:read");
    const end = dashboardEnd(endDay, days);
    const [history, previous] = await Promise.all([
      readDashboardPeriod(ctx, profile._id, end - DAY_MS, days - 1),
      readDashboardPeriod(ctx, profile._id, end - days * DAY_MS, days),
    ]);
    return {
      workspaceId: profile.workspaceId, detailCount: history.detailCount,
      current: history.period, previous: previous.period, previousTrend: previous.trend,
      previousGroups: dashboardBreakdowns(previous.rows, DASHBOARD_RANK_LIMIT),
      previousAnalysis: analyze(previous.rows), trend: history.trend,
      analysis: analyze(history.rows), ...dashboardBreakdowns(history.rows, DASHBOARD_GROUP_LIMIT),
    };
  },
});

export const dashboardLatest = query({
  args: { endDay: v.string() },
  returns: dashboardSlice.extend({ collection: dashboardCollection }),
  handler: async (ctx, { endDay }) => {
    const { profile } = await requireWorkspaceAccess(ctx, "finance:read");
    const end = dashboardEnd(endDay);
    const [latest, collection] = await Promise.all([
      readDashboardPeriod(ctx, profile._id, end, 1),
      readCollection(ctx, profile._id),
    ]);
    return {
      workspaceId: profile.workspaceId, detailCount: latest.detailCount,
      current: latest.period, trend: latest.trend, collection,
      analysis: analyze(latest.rows), ...dashboardBreakdowns(latest.rows, DASHBOARD_GROUP_LIMIT),
    };
  },
});

// Retain the single transaction for older clients and high-cardinality windows
// where a bounded set of groups cannot determine the combined ranking.
export const dashboard = query({
  args: dashboardArgs,
  returns: dashboardRange.extend({
    ...comparison, breakdownTruncated: v.boolean(), collection: dashboardCollection,
  }),
  handler: async (ctx, { days, endDay }) => {
    const { profile } = await requireWorkspaceAccess(ctx, "finance:read");
    const end = dashboardEnd(endDay, days);
    const [current, previous, collection] = await Promise.all([
      readDashboardPeriod(ctx, profile._id, end, days),
      readDashboardPeriod(ctx, profile._id, end - days * DAY_MS, days),
      readCollection(ctx, profile._id),
    ]);
    return {
      current: current.period, previous: previous.period, previousTrend: previous.trend,
      previousGroups: dashboardBreakdowns(previous.rows, DASHBOARD_RANK_LIMIT),
      previousAnalysis: analyze(previous.rows), trend: current.trend, collection,
      analysis: analyze(current.rows), ...dashboardBreakdowns(current.rows, DASHBOARD_RANK_LIMIT),
      breakdownTruncated: current.period.recordedRows === null,
    };
  },
});

export const savedViews = query({
  args: {},
  handler: async (ctx) => {
    const { workspace, user } = await requireWorkspaceMembership(ctx);
    return await ctx.db
      .query("savedViews")
      .withIndex("by_workspaceId_and_userId", (q) =>
        q.eq("workspaceId", workspace._id).eq("userId", user._id),
      )
      .take(30);
  },
});

export const saveView = mutation({
  args: {
    name: v.string(),
    startDay: v.string(),
    endDay: v.string(),
    model: v.optional(v.string()),
    source: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const { workspace, user } = await requireWorkspaceMembership(ctx);
    if (
      !isValidHistoricalDay(args.startDay) ||
      !isValidHistoricalDay(args.endDay) ||
      args.startDay > args.endDay
    )
      throw new ConvexError("INVALID_RANGE");
    if ((args.model?.length ?? 0) > 200 || (args.source?.length ?? 0) > 80)
      throw new ConvexError("INVALID_FILTER");
    const name = cleanText(args.name, "", 60);
    if (!name) throw new ConvexError("NAME_REQUIRED");
    const rows = await ctx.db
      .query("savedViews")
      .withIndex("by_workspaceId_and_userId", (q) =>
        q.eq("workspaceId", workspace._id).eq("userId", user._id),
      )
      .take(31);
    if (rows.length >= productPolicy(workspace.plan).savedViews)
      throw new ConvexError("SAVED_VIEW_LIMIT");
    return await ctx.db.insert("savedViews", {
      workspaceId: workspace._id,
      userId: user._id,
      ...args,
      name,
      createdAt: Date.now(),
    });
  },
});

export const removeView = mutation({
  args: { id: v.id("savedViews") },
  handler: async (ctx, args) => {
    const { workspace, user } = await requireWorkspaceMembership(ctx);
    const row = await ctx.db.get(args.id);
    if (row?.workspaceId !== workspace._id || row.userId !== user._id)
      throw new ConvexError("VIEW_NOT_FOUND");
    await ctx.db.delete(row._id);
  },
});

// Separate from the usage subscriptions so daily uploads don't trigger
// reads of the inbox or budgets. Never hydrate a finance panel for a member.
export const overviewUpdates = query({
  args: {},
  returns: v.object({
    notices: v.array(v.object({
      id: v.id("notifications"), title: v.string(), createdAt: v.number(),
      kind: v.union(v.literal("system"), v.literal("coverage"), v.literal("budget")),
    })),
    devices: v.array(v.object({
      id: v.id("collectors"), name: v.string(), syncedAt: v.optional(v.number()), failed: v.boolean(),
    })),
    budgets: v.array(v.object({
      id: v.id("budgets"), name: v.string(), currency: v.string(), limitMicros: v.number(),
      source: v.string(), thresholdPercent: v.number(), month: v.optional(v.string()), observedMicros: v.optional(v.number()),
    })),
  }),
  handler: async ctx => {
    const access = await requireWorkspaceMembership(ctx);
    const { workspace, user, reference } = access;
    const finance = hasWorkspacePermission(access, reference, "finance:read");
    const kinds: Doc<"notifications">["kind"][] = ["system", "coverage"];
    if (finance) kinds.push("budget");
    const [inbox, devices, budgets] = await Promise.all([
      Promise.all(kinds.map(kind => ctx.db.query("notifications")
        .withIndex("by_workspace_user_read_kind_time", q => q.eq("workspaceId", workspace._id)
          .eq("userId", user._id).eq("readAt", undefined).eq("kind", kind))
        .order("desc").take(3))),
      !finance && hasWorkspacePermission(access, reference, "collectors:self")
        ? ctx.db.query("collectors").withIndex("by_workspaceId_and_ownerUserId_and_revokedAt",
          q => q.eq("workspaceId", workspace._id).eq("ownerUserId", user._id).eq("revokedAt", undefined))
          .order("desc").take(5) : [],
      finance ? ctx.db.query("budgets").withIndex("by_workspaceId_and_enabled",
        q => q.eq("workspaceId", workspace._id).eq("enabled", true)).order("desc").take(3) : [],
    ]);
    return {
      notices: inbox.flat().sort((a, b) => b.createdAt - a.createdAt).slice(0, 3)
        .map(({ _id, title, kind, createdAt }) => ({ id: _id, title, kind, createdAt })),
      devices: devices.map(({ _id, name, lastSuccessAt, lastFailureAt }) => ({
        id: _id, name, syncedAt: lastSuccessAt, failed: (lastFailureAt ?? 0) > (lastSuccessAt ?? 0),
      })),
      budgets: budgets.map(({ _id, name, currency, limitMicros, source, basis, thresholdPercent, lastEvaluatedMonth, observedMicros }) => ({
        id: _id, name, currency, limitMicros, source: source === "tracked" ? "Tracked" : basis + " ledger",
        thresholdPercent, month: lastEvaluatedMonth, observedMicros,
      })),
    };
  },
});

export const notifications = query({
  args: { paginationOpts: paginationOptsValidator },
  handler: async (ctx, args) => {
    const access = await requireWorkspaceMembership(ctx);
    const { workspace, user, reference } = access;
    const page = await ctx.db
      .query("notifications")
      .withIndex("by_workspaceId_and_userId_and_createdAt", (q) =>
        q.eq("workspaceId", workspace._id).eq("userId", user._id),
      )
      .order("desc")
      .paginate(args.paginationOpts);
    // Bound reads to one indexed page even if every notice on it is hidden.
    return hasWorkspacePermission(access, reference, "finance:read")
      ? page
      : { ...page, page: page.page.filter(row => row.kind !== "budget") };
  },
});

export const readNotification = mutation({
  args: { id: v.id("notifications") },
  handler: async (ctx, args) => {
    const access = await requireWorkspaceMembership(ctx);
    const { workspace, user, reference } = access;
    const row = await ctx.db.get(args.id);
    if (row?.workspaceId !== workspace._id || row.userId !== user._id
      || (row.kind === "budget" && !hasWorkspacePermission(access, reference, "finance:read")))
      throw new ConvexError("NOTIFICATION_NOT_FOUND");
    if (!row.readAt) await ctx.db.patch(row._id, { readAt: Date.now() });
  },
});

const exportDataset = v.union(
  v.literal("daily"),
  v.literal("models"),
  v.literal("ledger"),
  v.literal("audit"),
  v.literal("telemetry"),
  v.literal("agents"),
  v.literal("outcomes"),
  v.literal("provider-usage"),
  v.literal("gateway-receipts"),
);

export const beginExport = mutation({
  args: {
    dataset: exportDataset,
    expectedWorkspaceId: v.optional(v.id("workspaces")),
  },
  handler: async (ctx, args) => {
    const { workspace, user } = await requireWorkspaceAccess(
      ctx,
      "data:export",
    );
    if (args.expectedWorkspaceId && args.expectedWorkspaceId !== workspace._id)
      throw new ConvexError("EXPORT_WORKSPACE_CHANGED_RESTART");
    await audit(
      ctx,
      workspace._id,
      user._id,
      "export.started",
      "workspace",
      workspace._id,
      `Started paginated export: ${cleanText(args.dataset, "data", 40)}`,
    );
  },
});

export const exportPage = query({
  args: {
    expectedWorkspaceId: v.optional(v.id("workspaces")),
    dailyFilters: v.optional(dailyUsageFilters),
    providerRange: v.optional(providerHistoryRange),
    gatewayFilters: v.optional(gatewayExportRange),
    dataset: exportDataset,
    paginationOpts: paginationOptsValidator,
  },
  handler: async (ctx, args) => {
    const access = await requireWorkspaceAccess(ctx, "data:export");
    const { profile, workspace, reference } = access;
    if (args.expectedWorkspaceId && args.expectedWorkspaceId !== workspace._id)
      throw new ConvexError("EXPORT_WORKSPACE_CHANGED_RESTART");
    if (args.dataset === "audit") {
      if (!hasWorkspacePermission(access, reference, "audit:read")) throw new ConvexError("FORBIDDEN");
      return await ctx.db
        .query("auditEvents")
        .withIndex("by_workspaceId_and_createdAt", (q) =>
          q.eq("workspaceId", workspace._id),
        )
        .paginate(args.paginationOpts);
    }
    if (!hasWorkspacePermission(access, reference, "finance:read")) throw new ConvexError("FORBIDDEN");
    if (args.dataset === "provider-usage")
      return providerHistoryPage(ctx, workspace._id, args.paginationOpts, args.providerRange);
    if (args.dataset === "gateway-receipts") {
      if (!args.gatewayFilters) throw new ConvexError("INVALID_GATEWAY_RANGE");
      return gatewayReceiptExportPage(ctx, workspace, args.gatewayFilters, args.paginationOpts);
    }
    if (args.dataset === "ledger")
      return await ctx.db
        .query("financialEntries")
        .withIndex("by_workspaceId_and_day", (q) =>
          q.eq("workspaceId", workspace._id),
        )
        .paginate(args.paginationOpts);
    if (args.dataset === "models")
      return await ctx.db
        .query("modelTotals")
        .withIndex("by_profileId_and_totalTokens", (q) =>
          q.eq("profileId", profile._id),
        )
        .paginate(args.paginationOpts);
    if (args.dataset === "telemetry") {
      const result = await ctx.db
        .query("telemetryEvents")
        .withIndex("by_profileId_and_occurredAt", (q) =>
          q.eq("profileId", profile._id),
        )
        .order("desc")
        .paginate(args.paginationOpts);
      return {
        ...result,
        page: result.page.map((event) => ({
          eventKey: event.eventKey,
          logicalRequestId: event.logicalRequestId,
          sessionId: event.sessionId,
          agentExternalId: event.agentExternalId,
          parentAgentExternalId: event.parentAgentExternalId,
          agentName: event.agentName,
          eventType: event.eventType,
          source: event.source,
          provider: event.provider,
          requestedModel: event.requestedModel,
          model: event.model,
          inputTokens: event.inputTokens,
          outputTokens: event.outputTokens,
          cacheReadTokens: event.cacheReadTokens,
          cacheWriteTokens: event.cacheWriteTokens,
          reasoningTokens: event.reasoningTokens,
          totalTokens: event.totalTokens,
          costMicros: event.costMicros,
          costBasis: event.costBasis,
          pricingSource: event.pricingSource,
          pricingVersion: event.pricingVersion,
          modality: event.modality,
          serviceTier: event.serviceTier,
          region: event.region,
          currency: event.currency,
          projectId: event.projectId,
          costCenter: event.costCenter,
          accountingMode: event.accountingMode,
          latencyMs: event.latencyMs,
          timeToFirstTokenMs: event.timeToFirstTokenMs,
          status: event.status,
          state: event.state,
          task: event.task,
          traceId: event.traceId,
          spanId: event.spanId,
          occurredAt: event.occurredAt,
          receivedAt: event.receivedAt,
          schemaVersion: event.schemaVersion,
          completeness: event.completeness,
        })),
      };
    }
    if (args.dataset === "agents") {
      const result = await ctx.db
        .query("agentLiveStats")
        .withIndex("by_profileId_and_updatedAt", (q) =>
          q.eq("profileId", profile._id),
        )
        .order("desc")
        .paginate(args.paginationOpts);
      return {
        ...result,
        page: result.page.map((agent) => ({
          externalId: agent.externalId,
          parentExternalId: agent.parentExternalId,
          name: agent.name,
          model: agent.model,
          state: agent.state,
          task: agent.task,
          tokensPerSecond: agent.tokensPerSecond,
          totalTokens: agent.totalTokens,
          toolCalls: agent.toolCalls,
          errorCount: agent.errorCount,
          sessionStartedAt: agent.sessionStartedAt,
          updatedAt: agent.updatedAt,
          expiresAt: agent.expiresAt,
          traceId: agent.traceId,
        })),
      };
    }
    if (args.dataset === "outcomes") {
      const result = await ctx.db
        .query("outcomes")
        .withIndex("by_profileId_and_occurredAt", (q) =>
          q.eq("profileId", profile._id),
        )
        .order("desc")
        .paginate(args.paginationOpts);
      return {
        ...result,
        page: result.page.map((outcome) => ({
          eventKey: outcome.eventKey,
          logicalRequestId: outcome.logicalRequestId,
          outcome: outcome.outcome,
          occurredAt: outcome.occurredAt,
          createdAt: outcome.createdAt,
        })),
      };
    }
    if (args.dailyFilters)
      return dailyUsagePage(ctx, profile._id, { ...args.dailyFilters, paginationOpts: args.paginationOpts });
    return await ctx.db
      .query("dailyUsage")
      .withIndex("by_profileId_and_day", (q) => q.eq("profileId", profile._id))
      .paginate(args.paginationOpts);
  },
});
