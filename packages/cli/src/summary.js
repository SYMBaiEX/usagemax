import { normalizedSnapshotRows } from "./core.js";
import { devinRates } from "./devin-pricing.js";

export function summaryRange(days = "30", now = Date.now()) {
  if (!/^[1-9]\d{0,2}$/.test(days) || Number(days) > 365) throw new Error("--days must be an integer from 1 to 365.");
  const date = offset => new Date(now - offset * 86_400_000).toISOString().slice(0, 10);
  return { since: date(Number(days) - 1), through: date(0) };
}

// Local estimates are display-only. The server independently checks the
// effective catalog and tier evidence when pricing a synchronized snapshot.
function estimate({ current, source, provider, model, period, missingPricingTokens }) {
  if (source !== "devin" || provider !== "cognition") {
    return current.costMicros > 0 ? { micros: current.costMicros, unknown: missingPricingTokens } : null;
  }
  const rate = devinRates.find(card => card.model === model && card.from <= period);
  if (!rate || current.unclassifiedTokens) return null;
  const milliMicros = current.inputTokens * Math.round(rate.input * 1000)
    + current.outputTokens * Math.round(rate.output * 1000)
    + current.cacheReadTokens * Math.round(rate.cacheRead * 1000)
    + current.cacheWriteTokens * Math.round(rate.flatCacheWrite * 1000);
  return { micros: Math.round(milliMicros / 1000), unknown: 0 };
}

const tokenFields = ["inputTokens", "outputTokens", "cacheReadTokens", "cacheWriteTokens", "reasoningTokens", "unclassifiedTokens", "totalTokens"];

function counters() {
  return { ...Object.fromEntries(tokenFields.map(field => [field, 0])), estimatedCostMicros: null, unpricedTokens: 0 };
}

export function localSummary(report, range) {
  const totals = counters();
  const groups = new Map();
  for (const row of normalizedSnapshotRows(report).values()) {
    const { source, provider, model, period, current } = row;
    if (period < range.since || period > range.through) continue;
    const key = JSON.stringify([source, provider, model]);
    const group = groups.get(key) ?? { source, provider, model, ...counters(), requests: source === "devin" ? 0 : null };
    const price = estimate(row);
    for (const target of [group, totals]) {
      for (const field of tokenFields) target[field] += current[field];
      if (price) target.estimatedCostMicros = (target.estimatedCostMicros ?? 0) + price.micros;
      target.unpricedTokens += price?.unknown ?? current.totalTokens;
    }
    if (group.requests !== null) group.requests += current.requests;
    groups.set(key, group);
  }
  const models = [...groups.values()].sort((a, b) => b.totalTokens - a.totalTokens || a.model.localeCompare(b.model));
  return { ...range, timezone: "UTC", pricingMode: "bundled", totals, models };
}

export function displaySummary({ since, through, totals, models, devinReadFailed, parserWarningCount }) {
  const money = micros => micros === null ? "unknown" : "$" + (micros / 1e6).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 6 });
  const count = value => value.toLocaleString("en-US");
  console.log(`Local usage · ${since} to ${through} UTC · bundled estimates in USD`);
  console.log(`${count(totals.totalTokens)} tokens · ${money(totals.estimatedCostMicros)} estimated · ${count(totals.unpricedTokens)} tokens without a local price`);
  if (models.length) console.table(models.map(row => ({
    Source: row.source, Provider: row.provider, Model: row.model, Tokens: row.totalTokens,
    "Cache reads": row.cacheReadTokens, Requests: row.requests ?? "—",
    Estimate: money(row.estimatedCostMicros), Unpriced: row.unpricedTokens,
  })));
  else console.log("No local usage found in this range. Run usagemax doctor --deep to check detected sources.");
  if (devinReadFailed || parserWarningCount) console.log("Some sources reported problems. Run usagemax doctor --deep to check coverage.");
}
