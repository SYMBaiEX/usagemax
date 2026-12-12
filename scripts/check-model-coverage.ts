import { DAY_MS, dayFromTimestamp } from "../convex/lib";
import { catalogProviders } from "../convex/officialPricingSchema";
import { readPricingFeeds } from "../convex/pricingFeeds";
import cli from "../packages/cli/package.json";

// Public, read-only drift check. No Convex deployment, user data or secrets.
const nextDay = dayFromTimestamp(Date.now() + DAY_MS);
const feeds = await readPricingFeeds(catalogProviders, nextDay);
let count = 0;
for (const feed of feeds) {
  if ("error" in feed) {
    console.error(feed.provider, feed.error);
    process.exitCode = 1;
    continue;
  }
  const active = feed.models.filter(m => !m.through || m.through >= nextDay);
  count += active.length;
  console.log(feed.provider, active.length, "eligible model rates");
  if (!active.length || feed.models.length > 1_000 || new Set(feed.models.map(m => m.model)).size !== feed.models.length) {
    console.error(feed.provider, "invalid catalog size or duplicate model");
    process.exitCode = 1;
  }
}
console.log(count, "provider-model rates for", nextDay, "UTC");

// Fetch metadata only. A new parser must pass the adapter contract tests
// before a reviewed dependency update can ship to collectors.
const response = await fetch("https://registry.npmjs.org/ccusage/latest", {
  signal: AbortSignal.timeout(15_000), redirect: "error",
});
if (!response.ok) throw new Error("Could not check the ccusage registry");
const latest = (await response.json() as { version?: string }).version;
if (!latest || !/^\d+\.\d+\.\d+$/.test(latest)) throw new Error("Invalid ccusage release metadata");
console.log("ccusage pinned", cli.dependencies.ccusage, "latest", latest);
if (latest !== cli.dependencies.ccusage) {
  console.error("Review the ccusage release and run the CLI parser contract tests.");
  process.exitCode = 1;
}
