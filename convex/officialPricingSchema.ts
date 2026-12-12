import { defineTable } from "convex/server";
import { v } from "convex/values";

export const primaryProviders = ["openai", "anthropic", "cognition", "xai", "google"] as const;
export const supplementalProviders = [
  "deepseek", "moonshot", "mistral", "opencode", "openrouter", "alibaba", "minimax",
  "zai", "groq", "cerebras", "fireworks", "together", "cohere",
] as const;
export const catalogProviders = [...primaryProviders, ...supplementalProviders] as const;
export type PricingProvider = typeof catalogProviders[number];
export type SupplementalProvider = typeof supplementalProviders[number];
export const pricingProvider = v.union(...catalogProviders.map(provider => v.literal(provider)));
export function isSupplemental(provider: string): provider is SupplementalProvider {
  return supplementalProviders.some(name => name === provider);
}
const observedRate = v.object({
  input: v.number(),
  output: v.number(),
  cacheRead: v.union(v.number(), v.null()),
  cacheWrite: v.optional(v.record(v.string(), v.number())),
  flatCacheWrite: v.optional(v.number()),
});
export const observedModelRate = v.object({
  model: v.string(),
  standard: observedRate,
  context: v.optional(v.object({ shortMax: v.number(), long: v.union(observedRate, v.null()) })),
  through: v.optional(v.string()),
});
export const pricingFailure = v.union(v.literal("source_unavailable"), v.literal("invalid_source"));

export const officialPricingTables = {
  officialPricingCatalogs: defineTable({
    provider: pricingProvider,
    effectiveDay: v.string(),
    revision: v.string(),
    models: v.array(observedModelRate),
    observedAt: v.number(),
  }).index("by_provider_and_effectiveDay", ["provider", "effectiveDay"]),
  officialPricingHealth: defineTable({
    provider: pricingProvider,
    lastCheckAt: v.number(),
    lastSuccessAt: v.optional(v.number()),
    lastError: v.optional(pricingFailure),
    failures: v.optional(v.number()),
    nextRetryAt: v.optional(v.number()),
    modelCount: v.optional(v.number()),
  }).index("by_provider", ["provider"]).index("by_nextRetryAt", ["nextRetryAt"]),
};
