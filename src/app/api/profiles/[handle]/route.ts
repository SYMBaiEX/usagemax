import { fetchQuery } from "convex/nextjs";
import { api } from "../../../../../convex/_generated/api";
import { apiError, apiResponse } from "@/lib/api-response";

export const dynamic = "force-dynamic";

export async function GET(_request: Request, context: { params: Promise<{ handle: string }> }) {
  const { handle } = await context.params;
  const result = await fetchQuery(api.public.profile, { handle }).catch(() => undefined);
  if (result === undefined) return apiError("service_unavailable", 503);
  if (!result?.stats) return apiError("profile_not_found", 404);
  const stats = result.stats;
  return apiResponse({
    user: {
      login: result.profile.handle,
      name: result.profile.displayName,
      avatarUrl: result.profile.avatarUrl ?? null,
      bio: result.profile.bio,
      verified: result.profile.isVerified,
      verification: result.profile.verification,
    },
    stats: {
      activeDays: stats.activeDays,
      currentStreakDays: stats.currentStreakDays,
      deviceCount: stats.deviceCount,
      firstDate: stats.firstDay ?? null,
      lastDate: stats.lastDay ?? null,
      longestStreakDays: stats.longestStreakDays,
      sessionCount: stats.sessions,
      topModel: stats.topModel,
      topModelProvider: stats.topModelProvider ?? null,
      topModelMetric: stats.topModelMetric ?? "spend",
      sessionCoverage: stats.sessionCoverage ?? "unknown",
      totalSpendUsd: stats.totalCostMicros / 1_000_000,
      totalTokens: stats.totalTokens,
      inputTokens: stats.inputTokens,
      outputTokens: stats.outputTokens,
      cacheReadTokens: stats.cacheReadTokens,
      cacheWriteTokens: stats.cacheWriteTokens ?? 0,
      reasoningTokens: stats.reasoningTokens,
      unclassifiedTokens: stats.unclassifiedTokens ?? 0,
      costBasis: stats.costBasis ?? "unknown",
      costSource: stats.costSource ?? null,
      sources: stats.sources ?? [],
      lastEventAt: stats.lastEventAt ?? null,
      leaderboardRank: stats.leaderboardRank ?? null,
      peakDay: stats.peakDay
        ? { date: stats.peakDay, spendUsd: (stats.peakDayCostMicros ?? 0) / 1_000_000 }
        : null,
      avgSpendPerActiveDay: (stats.avgCostPerActiveDayMicros ?? 0) / 1_000_000,
      lastSyncAt: stats.lastSyncAt ?? null,
      syncStatus: stats.syncStatus ?? "stale",
      syncErrorCode: stats.syncErrorCode ?? null,
      pricingVersion: stats.pricingVersion ?? null,
    },
    models: result.models.map((model) => ({
      provider: model.provider,
      model: model.model,
      totalTokens: model.totalTokens,
      spendUsd: model.costMicros / 1_000_000,
      costBasis: model.costBasis ?? stats.costBasis ?? "unknown",
      cacheReadTokens: model.cacheReadTokens ?? 0,
      cacheWriteTokens: model.cacheWriteTokens ?? 0,
      reasoningTokens: model.reasoningTokens ?? 0,
      unclassifiedTokens: model.unclassifiedTokens ?? 0,
      requests: model.requests,
      errors: model.errors,
      lastUsedAt: model.lastUsedAt,
    })),
  });
}
