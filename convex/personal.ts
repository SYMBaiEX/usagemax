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
  cleanText, DASHBOARD_DETAIL_LIMIT, DASHBOARD_RANK_LIMIT,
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

const dashboardGroupLimit = 128;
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
const dashboardModel = dashboardUsage.extend({ model: v.string(), provider: v.union(v.string(), v.null()) });
const dashboardSource = dashboardUsage.extend({ source: v.string() });

type DashboardUsage = typeof dashboardUsage.type;
type DashboardPeriod = typeof dashboardPeriod.type;
type DashboardDay = typeof dashboardDay.type;
type UsageRow = Pick<Doc<"dailyUsage">, "costBasis" | "costMicros" | "totalTokens" | "requests">;

function trackedUsage(row: UsageRow): DashboardUsage {
  const { costBasis, costMicros, totalTokens, requests } = row;
  return {
    totalTokens,
    costMicros: costMicros > 0 || (costBasis && costBasis !== "unknown") ? costMicros : null,
    requests,
  };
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
  let costTrackedRows = 0;
  let uncertainCostRows = 0;
  for (const row of rows) {
    const usage = trackedUsage(row);
    const daily = detailByDay.get(row.day) ?? emptyDashboardUsage();
    addDashboardUsage(daily, usage);
    detailByDay.set(row.day, daily);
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
    if (total && usage?.costMicros === null && detailed?.costMicros === 0) {
      // Old daily rollups can lack basis even when the underlying rows report a zero.
      usage.costMicros = 0;
    }
    trend.push(usage ? { day, ...usage } : { day, totalTokens: null, costMicros: null, requests: null });
    if (!usage) continue;
    addDashboardUsage(period, usage);
    period.recordedDays++;
    if (usage.costMicros !== null) period.costTrackedDays++;
    if (usage.totalTokens > 0 || usage.requests > 0 || (usage.costMicros ?? 0) > 0) period.activeDays++;
    if (total && (!detailed || total.totalTokens !== detailed.totalTokens || total.requests !== detailed.requests
      || total.costMicros !== (detailed.costMicros ?? 0))) completeEvidence = false;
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
  const sources = new Map<string, typeof dashboardSource.type>();
  for (const row of rows) {
    const model = models.get(row.model) ?? { model: row.model, provider: row.provider, ...emptyDashboardUsage() };
    if (model.provider !== row.provider) model.provider = null;
    const source = sources.get(row.source) ?? { source: row.source, ...emptyDashboardUsage() };
    const usage = trackedUsage(row);
    addDashboardUsage(model, usage);
    addDashboardUsage(source, usage);
    models.set(row.model, model);
    sources.set(row.source, source);
  }
  const rank = <Value extends DashboardUsage>(groups: Map<string, Value>) => [...groups]
    .sort(([leftKey, left], [rightKey, right]) => right.totalTokens - left.totalTokens || leftKey.localeCompare(rightKey))
    .slice(0, limit)
    .map(([, value]) => value);
  return { models: rank(models), sources: rank(sources), modelCount: models.size, sourceCount: sources.size };
}

const dashboardArgs = { days: v.union(v.literal(7), v.literal(30), v.literal(90)), endDay: v.string() };
const dashboardCollection = v.object({
  deviceCount: v.number(),
  firstDay: v.union(v.string(), v.null()),
  lastDay: v.union(v.string(), v.null()),
});
const dashboardRange = v.object({
  current: dashboardPeriod,
  trend: v.array(dashboardDay),
  models: v.array(dashboardModel),
  sources: v.array(dashboardSource),
  modelCount: v.number(),
  sourceCount: v.number(),
});

function dashboardEnd(endDay: string) {
  const end = Date.parse(`${endDay}T00:00:00.000Z`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(endDay) || !Number.isFinite(end) || end < MIN_EVENT_TIME || dayFromTimestamp(end) !== endDay) {
    throw new ConvexError("INVALID_RANGE");
  }
  return end;
}

async function readDashboardPeriod(ctx: QueryCtx, profileId: Id<"profiles">, end: number, days: number) {
  const startDay = dayFromTimestamp(end - (days - 1) * DAY_MS);
  const endDay = dayFromTimestamp(end);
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
    firstDay: stats?.firstDay ?? null,
    lastDay: stats?.lastDay ?? null,
  };
}

// The comparison and closed days stay reactive to corrections and historical
// imports. Neither range includes the live day or depends on profileStats.
const dashboardSlice = dashboardRange.extend({ workspaceId: v.id("workspaces"), detailCount: v.number() });

export const dashboardHistory = query({
  args: dashboardArgs,
  returns: dashboardSlice.extend({ previous: dashboardPeriod }),
  handler: async (ctx, { days, endDay }) => {
    const { profile } = await requireWorkspaceAccess(ctx, "finance:read");
    const end = dashboardEnd(endDay);
    const [history, previous] = await Promise.all([
      readDashboardPeriod(ctx, profile._id, end - DAY_MS, days - 1),
      readDashboardPeriod(ctx, profile._id, end - days * DAY_MS, days),
    ]);
    return {
      workspaceId: profile.workspaceId, detailCount: history.detailCount,
      current: history.period, previous: previous.period, trend: history.trend,
      ...dashboardBreakdowns(history.rows, dashboardGroupLimit),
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
      ...dashboardBreakdowns(latest.rows, dashboardGroupLimit),
    };
  },
});

// Retain the single transaction for older clients and high-cardinality windows
// where a bounded set of groups cannot determine the combined ranking.
export const dashboard = query({
  args: dashboardArgs,
  returns: dashboardRange.extend({
    previous: dashboardPeriod, breakdownTruncated: v.boolean(), collection: dashboardCollection,
  }),
  handler: async (ctx, { days, endDay }) => {
    const { profile } = await requireWorkspaceAccess(ctx, "finance:read");
    const end = dashboardEnd(endDay);
    const [current, previous, collection] = await Promise.all([
      readDashboardPeriod(ctx, profile._id, end, days),
      readDashboardPeriod(ctx, profile._id, end - days * DAY_MS, days),
      readCollection(ctx, profile._id),
    ]);
    return {
      current: current.period, previous: previous.period, trend: current.trend, collection,
      ...dashboardBreakdowns(current.rows, DASHBOARD_RANK_LIMIT),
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
    if ((args.model?.length ?? 0) > 100 || (args.source?.length ?? 0) > 80)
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

export const notifications = query({
  args: { paginationOpts: paginationOptsValidator },
  handler: async (ctx, args) => {
    const { workspace, user } = await requireWorkspaceMembership(ctx);
    return await ctx.db
      .query("notifications")
      .withIndex("by_workspaceId_and_userId_and_createdAt", (q) =>
        q.eq("workspaceId", workspace._id).eq("userId", user._id),
      )
      .order("desc")
      .paginate(args.paginationOpts);
  },
});

export const readNotification = mutation({
  args: { id: v.id("notifications") },
  handler: async (ctx, args) => {
    const { workspace, user } = await requireWorkspaceMembership(ctx);
    const row = await ctx.db.get(args.id);
    if (row?.workspaceId !== workspace._id || row.userId !== user._id)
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
