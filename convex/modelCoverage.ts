import { v } from "convex/values";
import { query } from "./_generated/server";
import { requireWorkspaceAccess } from "./account";
import { catalogProviders, pricingFailure, pricingProvider, isSupplemental } from "./officialPricingSchema";

// History already carries the workspace's daily pricing evidence. Read only
// the small, shared status rows when a finance reader opens the details.
export const catalogs = query({
  args: {},
  returns: v.array(v.object({
    provider: pricingProvider,
    supplemental: v.boolean(),
    lastCheckAt: v.optional(v.number()),
    lastSuccessAt: v.optional(v.number()),
    lastError: v.optional(pricingFailure),
    modelCount: v.optional(v.number()),
    nextRetryAt: v.optional(v.number()),
  })),
  handler: async (ctx) => {
    await requireWorkspaceAccess(ctx, "finance:read");
    return Promise.all(catalogProviders.map(async (provider) => {
      const health = await ctx.db.query("officialPricingHealth")
        .withIndex("by_provider", q => q.eq("provider", provider)).unique();
      const supplemental = isSupplemental(provider);
      if (!health) return { provider, supplemental };
      const { lastCheckAt, lastSuccessAt, lastError, modelCount, nextRetryAt } = health;
      return { provider, supplemental, lastCheckAt, lastSuccessAt, lastError, modelCount, nextRetryAt };
    }));
  },
});
