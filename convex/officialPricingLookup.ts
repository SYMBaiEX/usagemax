import type { Doc } from "./_generated/dataModel";
import type { QueryCtx } from "./_generated/server";
import { PRICING_MAX_AGE_MS, dayFromTimestamp } from "./lib";
import { officialPricingSources } from "./officialPriceCatalog";
import { catalogProviders, isSupplemental, type PricingProvider } from "./officialPricingSchema";
import { registryAliases, supplementalUrl } from "./supplementalPriceCatalog";
import type { VerifiedRateCard } from "./verifiedModelPricing";

type Catalog = Doc<"officialPricingCatalogs"> | null | undefined;

export async function officialCatalogForDay(
  ctx: QueryCtx,
  provider: PricingProvider,
  day: string,
  now: number,
): Promise<Catalog> {
  if (day > dayFromTimestamp(now)) return null;
  const catalog = await ctx.db.query("officialPricingCatalogs")
    .withIndex("by_provider_and_effectiveDay", (q) => q.eq("provider", provider).lte("effectiveDay", day))
    .order("desc").first();
  // Undefined allows reviewed historical cards before the first observation.
  // Null deliberately blocks every fallback when an observation is stale.
  if (!catalog) return undefined;
  const health = await ctx.db.query("officialPricingHealth")
    .withIndex("by_provider", (q) => q.eq("provider", provider)).unique();
  return health?.lastSuccessAt && now - health.lastSuccessAt <= PRICING_MAX_AGE_MS ? catalog : null;
}

export function canonicalPriceModel(provider: string, model: string) {
  const route = model.split("/", 1)[0];
  const qualified = route === provider || (isSupplemental(provider) && registryAliases[provider] === route);
  const name = qualified && model.includes("/") ? model.slice(route.length + 1) : model;
  if (provider === "cognition") {
    // Reasoning level is distinct from a speed variant. Keep Flash,
    // Ultrafast and every other variant in the lookup key.
    return name.toLowerCase().replace(/-(low|medium|high|xhigh|max)$/, "")
      .replace(/^swe-2(?=$|-flash$)/, "swe-2.0");
  }
  return name;
}

export function officialRateCard(catalog: Catalog, model: string, day: string): VerifiedRateCard | null | undefined {
  if (!catalog) return catalog;
  const provider = catalog.provider;
  const normalized = canonicalPriceModel(provider, model);
  const entry = catalog.models.find(row => row.model === model)
    ?? catalog.models.find(row => row.model === normalized);
  if (!entry || day < catalog.effectiveDay || (entry.through && day > entry.through)) return null;
  const { standard, context, through } = entry;
  return {
    from: catalog.effectiveDay,
    through,
    standard,
    context,
    pricingSource: isSupplemental(provider) ? supplementalUrl : officialPricingSources[provider].pricingSource,
    pricingVersion: (isSupplemental(provider) ? "models-dev-v1:" : "official-observed-v1:")
      + provider + ":" + catalog.effectiveDay + ":" + catalog.revision.slice(0, 16),
  };
}

// A batch can contain 100 models. Read the shared catalog once per provider
// and UTC day per transaction. No cache lives across deployments or users.
export function priceLookup(ctx: QueryCtx, now: number) {
  const cache = new Map<string, Promise<Catalog>>();
  return async (providerId: string, model: string, day: string, unavailable?: () => void) => {
    const provider = catalogProviders.find(name => name === providerId);
    if (!provider) return undefined;
    const key = provider + ":" + day;
    let pending = cache.get(key);
    if (!pending) {
      pending = officialCatalogForDay(ctx, provider, day, now);
      cache.set(key, pending);
    }
    const catalog = await pending;
    if (catalog === null) unavailable?.();
    return officialRateCard(catalog, model, day);
  };
}
