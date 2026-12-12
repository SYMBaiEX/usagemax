import { canonicalPriceModel } from "./officialPricingLookup";
import type { Doc } from "./_generated/dataModel";
import { legacyGrok47GovCloudEstimateMicros, verifiedEstimatedCost, type VerifiedRateCard } from "./verifiedModelPricing";

type Snapshot = Doc<"collectorUsageSnapshots">;
type PriceInput = Pick<Snapshot, "source" | "provider" | "model" | "day" | "pricingVersion" | "costBasis"
  | "inputTokens" | "outputTokens" | "cacheReadTokens" | "cacheWriteTokens" | "reasoningTokens"
  | "unclassifiedTokens" | "totalTokens" | "costMicros" | "priceCorrection">;

// New parser releases must explicitly retain our direct routing contract.
const directVersion = /^ccusage@(?:[2-9]\d|[1-9]\d{2,})\.\d+\.\d+:(?:bundled|live-with-bundled-fallback):direct-v1$/;
const legacyVersion = /^ccusage@20\.(?:0|1)\.\d+(?::(?:bundled|live-with-bundled-fallback)(?::direct-v1)?)?$/;

function isKnownGrokOverestimate(row: PriceInput) {
  if (row.provider !== "xai" || row.model !== "grok-4.7"
    || row.costBasis !== "estimated" || row.pricingVersion?.endsWith(":direct-v1")
    || row.inputTokens + row.cacheReadTokens >= 200_000) return false;
  // Match the old GovCloud tariff before treating the amount as incorrect.
  return row.costMicros === legacyGrok47GovCloudEstimateMicros(row);
}

function directComparison(row: PriceInput) {
  return (row.source === "codex" && row.provider === "openai")
    || (row.source === "claude" && row.provider === "anthropic");
}

export function usesCatalog(row: PriceInput) {
  const version = row.pricingVersion ?? "";
  if (row.costBasis === "reported" || row.totalTokens === 0 || row.unclassifiedTokens > 0
    || !(directVersion.test(version) || legacyVersion.test(version))) return false;
  if (directComparison(row) || isKnownGrokOverestimate(row)) return true;
  if (row.source === "devin" && row.provider === "cognition") {
    return (row.costBasis === "unknown" && row.costMicros === 0)
      || (row.costBasis === "estimated" && Boolean(row.priceCorrection));
  }
  // A bare name from a general-purpose client can be local or routed via
  // another host. Only use a provider-specific adapter or a qualified ID.
  return row.costBasis === "unknown" && row.costMicros === 0 && directVersion.test(version)
    && ((row.source === "gemini" && row.provider === "google")
      || (row.source === "grok" && row.provider === "xai")
      || (row.model.includes("/") && canonicalPriceModel(row.provider, row.model) !== row.model));
}

export function automaticSnapshotPrice(row: PriceInput, observedCard?: VerifiedRateCard | null) {
  if (observedCard === null || !usesCatalog(row)) return null;
  if (!observedCard && /^(official-observed|models-dev)-v1:/.test(row.priceCorrection?.rateCardVersion ?? "")) return null;
  const comparison = directComparison(row) || isKnownGrokOverestimate(row);
  const devin = row.source === "devin" && row.provider === "cognition";
  if (!observedCard && !comparison && !devin) return null;
  if (!observedCard && directComparison(row) && row.costMicros > 0 && !row.priceCorrection
    && !(row.costBasis === "estimated" && directVersion.test(row.pricingVersion ?? ""))) return null;
  const costBasis = comparison ? "api-equivalent" as const : "estimated" as const;
  const quote = verifiedEstimatedCost({
    ...row, model: canonicalPriceModel(row.provider, row.model), costBasis,
    evidence: { standardGlobalText: true },
  }, observedCard);
  return quote && quote.costMicros > 0 ? { ...quote, costBasis } : null;
}
