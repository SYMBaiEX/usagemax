import { cronJobs } from "convex/server";
import { internal } from "./_generated/api";
import { primaryProviders } from "./officialPricingSchema";

const crons = cronJobs();

crons.cron("trim expired telemetry", "17 3 * * *", internal.telemetry.deleteExpired, {});
crons.interval("check published collector version", { hours: 1 }, internal.cliRelease.refresh, {});
crons.cron("trim expired CLI analytics", "11 0 * * *", internal.productAnalytics.purgeExpired, {});
crons.cron("resume due account deletions", "47 3 * * *", internal.account.processDueDeletionRequests, {});
crons.interval("evaluate monthly budgets", { minutes: 30 }, internal.budgets.evaluateAll, { cursor: null });
// Only the minute poll can start a short burst. Saving a connection also
// triggers a single immediate dispatch without spawning another polling loop.
crons.interval("shared provider import queue", { minutes: 1 }, internal.connections.dispatch, { wavesRemaining: 11 });
crons.interval("workspace telemetry retention", { hours: 24 }, internal.retention.sweep, {});
crons.interval("quiet coverage notifications", { hours: 24 }, internal.coverageAlerts.check, {});

crons.interval("evaluate gateway alerts", { minutes: 5 }, internal.gatewayOperations.scheduleAlerts, { cursor: null });

crons.cron("refresh official model pricing", "11 4 * * *", internal.refreshOfficialPricing.refresh, {});
crons.cron("refresh provider rate changes", "11 10,16,22 * * *", internal.refreshOfficialPricing.refresh, {
  providers: [...primaryProviders],
});
crons.cron("retry unavailable model catalogs", "41 * * * *", internal.officialPricing.retryDue, {});
crons.cron("recover delayed model estimates", "51 * * * *", internal.pricingBackfill.retryMissing, {});

crons.interval("resume historical pricing review", { hours: 1 }, internal.pricingBackfill.resume, {});

export default crons;
