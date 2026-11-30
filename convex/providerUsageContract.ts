import { v } from "convex/values";
import { dayFromTimestamp } from "./lib";

export const providerReports = ["devin-sessions", "devin-consumption", "cursor-team", "windsurf-analytics"] as const;
export const providerReport = v.union(...providerReports.map((report) => v.literal(report)));

export const providerMeters = v.object({
  tokens: v.optional(v.number()),
  acus: v.optional(v.number()),
  promptCredits: v.optional(v.number()),
  flexCredits: v.optional(v.number()),
  chargeMicros: v.optional(v.number()),
});
const providerDay = v.object({ day: v.string(), meters: providerMeters });
export const providerUsageUpload = v.object({
  report: providerReport,
  account: v.string(),
  observedAt: v.number(),
  days: v.array(providerDay),
});

export const MAX_PROVIDER_DAYS = 31;
export const MAX_PROVIDER_UPLOAD_BYTES = 16_384;

export const providerHistoryRange = v.object({ from: v.string(), through: v.string() });

export function validProviderHistoryRange({ from, through }: typeof providerHistoryRange.type) {
  return [from, through].every((day) => {
    const time = Date.parse(day);
    return /^\d{4}-\d{2}-\d{2}$/.test(day) && Number.isFinite(time) && dayFromTimestamp(time) === day;
  }) && from <= through;
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function isProviderUsageUpload(value: unknown): value is typeof providerUsageUpload.type {
  return record(value) && Object.keys(value).every((key) => Object.hasOwn(providerUsageUpload.fields, key))
    && providerReports.some((report) => report === value.report) && typeof value.account === "string"
    && typeof value.observedAt === "number" && Array.isArray(value.days) && value.days.length <= MAX_PROVIDER_DAYS
    && value.days.every((row) => record(row) && Object.keys(row).length === 2 && typeof row.day === "string"
      && record(row.meters) && Object.entries(row.meters).every(([key, amount]) =>
        Object.hasOwn(providerMeters.fields, key) && typeof amount === "number"));
}

export function validProviderMeters(report: typeof providerReport.type, meters: typeof providerMeters.type) {
  const { tokens, acus, promptCredits, flexCredits, chargeMicros } = meters;
  const credits = promptCredits !== undefined && flexCredits !== undefined;
  const hasAnyCredits = promptCredits !== undefined || flexCredits !== undefined;
  if (Object.values(meters).some((value) => !Number.isFinite(value) || value < 0 || value > 1_000_000_000_000_000)) return false;
  if ([tokens, chargeMicros].some((value) => value !== undefined && !Number.isSafeInteger(value))) return false;
  switch (report) {
    case "devin-consumption":
      return acus !== undefined && tokens === undefined && !hasAnyCredits && chargeMicros === undefined;
    case "devin-sessions":
      return acus !== undefined && tokens === undefined && !hasAnyCredits;
    case "cursor-team":
      return chargeMicros !== undefined && acus === undefined && !hasAnyCredits;
    case "windsurf-analytics":
      return chargeMicros === undefined && (credits
        ? tokens === undefined && acus === undefined
        : !hasAnyCredits && ((tokens !== undefined) !== (acus !== undefined)));
  }
}
