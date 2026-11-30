import { paginationOptsValidator, paginationResultValidator, type PaginationOptions } from "convex/server";
import { ConvexError, v } from "convex/values";
import type { Id } from "./_generated/dataModel";
import { internalMutation, query, type QueryCtx } from "./_generated/server";
import { requireWorkspaceAccess } from "./account";
import { assertCollectorMembership } from "./collectorAccess";
import { dayFromTimestamp, isValidHistoricalDay } from "./lib";
import { MAX_PROVIDER_DAYS, providerHistoryRange, providerMeters, providerReport, providerUsageUpload, validProviderHistoryRange, validProviderMeters } from "./providerUsageContract";
import { enforceCollectorRateLimit } from "./rateLimits";

export const upload = internalMutation({
  args: { ...providerUsageUpload.fields, keyHash: v.string(), installationIdHash: v.string(), now: v.number() },
  returns: v.object({ ok: v.literal(true), received: v.number(), changed: v.number() }),
  handler: async (ctx, { keyHash, installationIdHash, report, account, observedAt, days, now }) => {
    const collector = await ctx.db.query("collectors").withIndex("by_keyHash", (q) => q.eq("keyHash", keyHash)).unique();
    if (!collector || collector.revokedAt || !collector.ownerUserId || !collector.scopes.includes("telemetry:write")) {
      throw new ConvexError("INVALID_COLLECTOR");
    }
    await assertCollectorMembership(ctx, collector);
    if (collector.installationIdHash !== installationIdHash) throw new ConvexError("DEVICE_ID_MISMATCH");
    await enforceCollectorRateLimit(ctx, String(collector._id), days.length);

    if (!/^[a-z0-9][a-z0-9-]{0,39}$/.test(account) || !Number.isSafeInteger(observedAt)
      || observedAt < now - 60 * 60_000 || observedAt > now + 5 * 60_000 || days.length > MAX_PROVIDER_DAYS) {
      throw new ConvexError("INVALID_PROVIDER_USAGE");
    }
    const today = dayFromTimestamp(now);
    const dateKeys = new Set<string>();
    for (const { day, meters } of days) {
      if (!isValidHistoricalDay(day, now) || day > today || dateKeys.has(day) || !validProviderMeters(report, meters)) {
        throw new ConvexError("INVALID_PROVIDER_USAGE");
      }
      dateKeys.add(day);
    }
    if (!days.length) return { ok: true as const, received: 0, changed: 0 };

    const { workspaceId, ownerUserId } = collector;
    const existingFeed = await ctx.db.query("providerMeterFeeds").withIndex("by_workspaceId_and_report_and_account", (q) =>
      q.eq("workspaceId", workspaceId).eq("report", report).eq("account", account)).unique();
    if (existingFeed && existingFeed.ownerUserId !== ownerUserId) throw new ConvexError("PROVIDER_FEED_OWNED");
    const feedId = existingFeed?._id ?? await ctx.db.insert("providerMeterFeeds", { workspaceId, ownerUserId, report, account });
    let changed = 0;
    for (const { day, meters } of days) {
      const prior = await ctx.db.query("providerMeterDays").withIndex("by_feedId_and_day", (q) =>
        q.eq("feedId", feedId).eq("day", day)).unique();
      if (prior && prior.observedAt > observedAt) continue;
      const same = prior && Object.keys(providerMeters.fields).every((key) => {
        const meter = key as keyof typeof meters;
        return prior.meters[meter] === meters[meter];
      });
      if (prior && prior.observedAt === observedAt) {
        if (!same) throw new ConvexError("PROVIDER_OBSERVATION_CONFLICT");
        continue;
      }
      if (prior) await ctx.db.patch("providerMeterDays", prior._id, { meters, observedAt });
      else await ctx.db.insert("providerMeterDays", { workspaceId, feedId, day, meters, observedAt });
      if (!same) changed += 1;
    }
    await ctx.db.patch("collectors", collector._id, {
      lastSeenAt: Math.max(collector.lastSeenAt ?? 0, now),
      lastSuccessAt: Math.max(collector.lastSuccessAt ?? 0, now),
    });
    return { ok: true as const, received: days.length, changed };
  },
});

export async function providerHistoryPage(ctx: QueryCtx, workspaceId: Id<"workspaces">, paginationOpts: PaginationOptions, range?: typeof providerHistoryRange.type) {
  if ((range && !validProviderHistoryRange(range)) || !Number.isInteger(paginationOpts.numItems)
    || paginationOpts.numItems < 1 || paginationOpts.numItems > 100) throw new ConvexError("INVALID_RANGE");
  const page = await ctx.db.query("providerMeterDays").withIndex("by_workspaceId_and_day", (q) => {
    const workspace = q.eq("workspaceId", workspaceId);
    return range ? workspace.gte("day", range.from).lte("day", range.through) : workspace;
  }).order("desc").paginate({
    ...paginationOpts,
    maximumRowsRead: Math.min(paginationOpts.maximumRowsRead ?? 200, 200),
    maximumBytesRead: Math.min(paginationOpts.maximumBytesRead ?? 500_000, 500_000),
  });
  const feedIds = [...new Set(page.page.map((row) => row.feedId))];
  const feeds = new Map(await Promise.all(feedIds.map(async (id) => [id, await ctx.db.get("providerMeterFeeds", id)] as const)));
  return { ...page, page: page.page.map(({ _id, day, meters, feedId, observedAt }) => {
    const feed = feeds.get(feedId);
    if (!feed || feed.workspaceId !== workspaceId) throw new ConvexError("INVALID_PROVIDER_FEED");
    return { id: _id, report: feed.report, account: feed.account, day, meters, observedAt };
  }) };
}

export const history = query({
  args: { ...providerHistoryRange.fields, paginationOpts: paginationOptsValidator },
  returns: paginationResultValidator(v.object({
    id: v.id("providerMeterDays"), report: providerReport, account: v.string(), day: v.string(), meters: providerMeters, observedAt: v.number(),
  })),
  handler: async (ctx, { from, through, paginationOpts }) => {
    const { workspace } = await requireWorkspaceAccess(ctx, "finance:read");
    return providerHistoryPage(ctx, workspace._id, paginationOpts, { from, through });
  },
});
