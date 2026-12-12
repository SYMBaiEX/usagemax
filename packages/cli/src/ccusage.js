import { reportDateArgs } from "./core.js";

// Recheck an explicitly missing rate on the next UTC day's normal scan.
// Bound the extra history even if a provider never publishes a rate. Older
// gaps still participate in the regular weekly reconciliation.
function recentPricingDays(days, through) {
  if (!Array.isArray(days)) return [];
  const first = new Date(Date.parse(through) - 3 * 86_400_000).toISOString().slice(0, 10);
  return days.filter(day => typeof day === "string" && day >= first && day <= through
    && /^\d{4}-\d{2}-\d{2}$/.test(day) && Number.isFinite(Date.parse(day))
    && new Date(day).toISOString().slice(0, 10) === day);
}

export function nextPricingDays(config, missingPricingDays, { since, through }) {
  // A later incremental scan on the same day must keep pending older dates.
  const retained = recentPricingDays(config?.missingPricingDays, through).filter(day => day < since);
  return [...new Set([...retained, ...recentPricingDays(missingPricingDays, through)])].sort();
}

/** Build the stable, model-complete ccusage command used by sync and doctor. */
export function ccusageDailyArgs(config, options = {}) {
  const dates = reportDateArgs(config, options);
  const through = dates[3];
  if (!options.full && !options.offlinePricing && config?.lastReconciledDay !== through) {
    for (const day of recentPricingDays(config?.missingPricingDays, through)) {
      if (day < dates[1]) dates[1] = day;
    }
  }
  return [
    "daily",
    "--json",
    options.offlinePricing ? "--offline" : "--no-offline",
    "--mode",
    "calculate",
    "--timezone",
    "UTC",
    "--by-agent",
    "--breakdown",
    "--order",
    "asc",
    "--sections",
    "daily,session",
    ...dates,
  ];
}
