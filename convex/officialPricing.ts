import { ConvexError, v } from "convex/values";
import { internalMutation, internalQuery, type MutationCtx } from "./_generated/server";
import { DAY_MS, dayFromTimestamp } from "./lib";
import { catalogProviders, observedModelRate, pricingFailure, pricingProvider } from "./officialPricingSchema";
import { internal } from "./_generated/api";

async function currentHealth(ctx: MutationCtx, provider: typeof pricingProvider.type) {
  return ctx.db.query("officialPricingHealth").withIndex("by_provider", (q) => q.eq("provider", provider)).unique();
}

export const recordObservation = internalMutation({
  args: {
    provider: pricingProvider, observedAt: v.number(),
    revision: v.string(), models: v.array(observedModelRate),
  },
  returns: v.boolean(),
  handler: async (ctx, args) => {
    if (!/^[a-f0-9]{64}$/.test(args.revision) || args.models.length < 1 || args.models.length > 1_000
      || new Set(args.models.map(row => row.model)).size !== args.models.length)
      throw new ConvexError("INVALID_PRICING_OBSERVATION");
    const { provider, observedAt, revision, models } = args;
    const health = await currentHealth(ctx, provider);
    if (health && health.lastCheckAt >= observedAt) return false;
    const latest = await ctx.db.query("officialPricingCatalogs")
      .withIndex("by_provider_and_effectiveDay", (q) => q.eq("provider", provider))
      .order("desc").first();
    // Catch format changes that still leave a plausible but truncated table.
    // Leave the last verified catalog and its success timestamp intact.
    if (latest && latest.models.length >= 4 && models.length < latest.models.length * 0.75)
      throw new ConvexError("INVALID_PRICING_OBSERVATION");
    const effectiveDay = dayFromTimestamp(observedAt + DAY_MS);
    const changed = latest?.revision !== revision;
    if (changed) {
      const record = { provider, observedAt, effectiveDay, revision, models };
      if (latest?.effectiveDay === effectiveDay) {
        await ctx.db.replace(latest._id, record);
      } else {
        await ctx.db.insert("officialPricingCatalogs", record);
      }
    }
    const state = { provider, lastCheckAt: observedAt, lastSuccessAt: observedAt, modelCount: models.length };
    if (health) await ctx.db.replace(health._id, state);
    else await ctx.db.insert("officialPricingHealth", state);
    return changed;
  },
});

export const recordFailure = internalMutation({
  args: { provider: pricingProvider, observedAt: v.number(), reason: pricingFailure },
  returns: v.null(),
  handler: async (ctx, { provider, observedAt, reason }) => {
    const health = await currentHealth(ctx, provider);
    if (health && health.lastCheckAt >= observedAt) return null;
    const failures = Math.min(4, (health?.failures ?? 0) + 1);
    // Align with the hourly retry sweep. After three retries the regular
    // schedule takes over until we see a successful response.
    const hour = 3_600_000;
    const firstSweep = Math.ceil((observedAt + 15 * 60_000 - 41 * 60_000) / hour) * hour + 41 * 60_000;
    const nextRetryAt = failures <= 3 ? firstSweep + (2 ** (failures - 1) - 1) * hour : undefined;
    const state = { lastCheckAt: observedAt, lastError: reason, failures, nextRetryAt };
    if (health) await ctx.db.patch(health._id, state);
    else await ctx.db.insert("officialPricingHealth", { provider, ...state });
    return null;
  },
});

export const retryDue = internalMutation({
  args: {},
  returns: v.null(),
  handler: async (ctx) => {
    const due = await ctx.db.query("officialPricingHealth")
      .withIndex("by_nextRetryAt", q => q.gt("nextRetryAt", 0).lte("nextRetryAt", Date.now()))
      .take(catalogProviders.length);
    if (due.length) {
      await ctx.scheduler.runAfter(0, internal.refreshOfficialPricing.refresh, {
        providers: due.map(row => row.provider),
      });
    }
    return null;
  },
});

export const status = internalQuery({
  args: {},
  returns: v.array(v.object({
    provider: pricingProvider,
    lastCheckAt: v.number(),
    lastSuccessAt: v.optional(v.number()),
    lastError: v.optional(pricingFailure),
    nextRetryAt: v.optional(v.number()),
    failures: v.optional(v.number()),
    modelCount: v.optional(v.number()),
    effectiveDay: v.optional(v.string()),
  })),
  handler: async (ctx) => {
    const results = await Promise.all(catalogProviders.map(async (provider) => {
      const health = await ctx.db.query("officialPricingHealth")
        .withIndex("by_provider", (q) => q.eq("provider", provider)).unique();
      if (!health) return null;
      const latest = await ctx.db.query("officialPricingCatalogs")
        .withIndex("by_provider_and_effectiveDay", (q) => q.eq("provider", provider))
        .order("desc").first();
      return {
        provider, lastCheckAt: health.lastCheckAt,
        lastSuccessAt: health.lastSuccessAt,
        lastError: health.lastError, modelCount: health.modelCount,
        nextRetryAt: health.nextRetryAt, failures: health.failures,
        effectiveDay: latest?.effectiveDay,
      };
    }));
    return results.filter((result) => result !== null);
  },
});
