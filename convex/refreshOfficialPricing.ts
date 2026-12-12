"use node";

import { ConvexError, v } from "convex/values";
import { internal } from "./_generated/api";
import { internalAction } from "./_generated/server";
import { DAY_MS, dayFromTimestamp, sha256 } from "./lib";
import { catalogProviders, pricingFailure, pricingProvider } from "./officialPricingSchema";
import { readPricingFeeds } from "./pricingFeeds";

const refreshResult = v.object({
  provider: pricingProvider,
  changed: v.boolean(),
  modelCount: v.optional(v.number()),
  error: v.optional(pricingFailure),
});

export const refresh = internalAction({
  args: { providers: v.optional(v.array(pricingProvider)) },
  returns: v.array(refreshResult),
  handler: async (ctx, { providers }): Promise<(typeof refreshResult.type)[]> => {
    const observedAt = Date.now();
    const feeds = await readPricingFeeds(providers ?? catalogProviders, dayFromTimestamp(observedAt + DAY_MS));
    return Promise.all(feeds.map(async feed => {
      const { provider } = feed;
      if ("models" in feed) {
        const { models } = feed;
        const revision = await sha256(JSON.stringify(models));
        try {
          const changed = await ctx.runMutation(internal.officialPricing.recordObservation, {
            provider, observedAt, revision, models,
          });
          return { provider, changed, modelCount: models.length };
        } catch (error) {
          if (!(error instanceof ConvexError && error.data === "INVALID_PRICING_OBSERVATION")
            && !String(error).includes("INVALID_PRICING_OBSERVATION")) throw error;
        }
      }
      const reason = "error" in feed ? feed.error : "invalid_source";
      await ctx.runMutation(internal.officialPricing.recordFailure, { provider, observedAt, reason });
      console.warn("Pricing refresh failed", provider, reason);
      return { provider, changed: false, error: reason };
    }));
  },
});
