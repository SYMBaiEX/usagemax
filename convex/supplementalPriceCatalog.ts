import type { ObservedModelRate, ObservedRate } from "./officialPriceCatalog";
import type { SupplementalProvider } from "./officialPricingSchema";

export const supplementalUrl = "https://models.dev/api.json";

// Route names in the collector are stable even if a registry spells them differently.
export const registryAliases: Partial<Record<SupplementalProvider, string>> = {
  moonshot: "moonshotai", fireworks: "fireworks-ai", together: "togetherai",
};

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// USD / 1M tokens. Only accept prices the integer-micro calculator can represent.
function price(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 10_000
    && Math.abs(value * 10_000 - Math.round(value * 10_000)) < 1e-7;
}

function readRate(cost: Record<string, unknown>): ObservedRate | undefined {
  const { input, output, cache_read, cache_write, reasoning } = cost;
  if (!price(input) || !price(output) || input === 0 || output === 0
    || (cache_read !== undefined && !price(cache_read)) || (cache_write !== undefined && !price(cache_write))
    || (reasoning !== undefined && reasoning !== output)) return;
  return {
    input, output, cacheRead: cache_read ?? null,
    ...(cache_write === undefined ? {} : { flatCacheWrite: cache_write }),
  };
}

function supportedModel(model: string, value: unknown): ObservedModelRate | undefined {
  if (!object(value) || value.id !== model || !/^[a-zA-Z0-9][a-zA-Z0-9_.:/-]{0,119}$/.test(model)
    || value.status === "deprecated" || !object(value.modalities)
    || !Array.isArray(value.modalities.input) || !value.modalities.input.includes("text")
    || !Array.isArray(value.modalities.output) || value.modalities.output.length !== 1 || value.modalities.output[0] !== "text"
    || !object(value.cost)) return;
  const cost = value.cost;
  // Unknown modifiers, audio charges and context tiers cannot be inferred from
  // a flat total. Skip just that model, without dropping the whole provider.
  const supported = ["input", "output", "cache_read", "cache_write", "reasoning"];
  if (Object.keys(cost).some(k => !supported.includes(k) && k !== "tiers" && k !== "context_over_200k")) return;
  const standard = readRate(cost);
  if (!standard) return;
  if (cost.tiers === undefined && cost.context_over_200k === undefined) return { model, standard };
  // Prefer the explicit threshold to the legacy context_over_200k field.
  if (!Array.isArray(cost.tiers) || cost.tiers.length !== 1) return;
  const [longCost] = cost.tiers;
  if (!object(longCost) || Object.keys(longCost).some(k => !supported.includes(k) && k !== "tier")
    || !object(longCost.tier) || longCost.tier.type !== "context") return;
  const shortMax = longCost.tier.size;
  const long = readRate(longCost);
  if (!long || typeof shortMax !== "number" || !Number.isSafeInteger(shortMax) || shortMax <= 0 || shortMax > 100_000_000) return;
  return { model, standard, context: { shortMax, long } };
}

// A single public file serves all selected providers. Never query an upstream
// service with customer identifiers, observed model names or usage data.
export function supplementalRates(registry: unknown, provider: SupplementalProvider): ObservedModelRate[] {
  const id = registryAliases[provider] ?? provider;
  const entry = object(registry) && registry[id];
  if (!object(entry) || entry.id !== id || !object(entry.models)) throw new Error("INVALID_REGISTRY_PROVIDER");
  const rows: ObservedModelRate[] = [];
  for (const model of Object.keys(entry.models).sort()) {
    const row = supportedModel(model, entry.models[model]);
    if (row) rows.push(row);
  }
  if (!rows.length || rows.length > 1_000) throw new Error("INVALID_REGISTRY_SIZE");
  return rows;
}
