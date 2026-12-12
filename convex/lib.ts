// The split live dashboard and single-query fallback must agree on these
// bounds, including the first row where a ranking becomes partial.
export const DASHBOARD_DETAIL_LIMIT = 3_000;
export const DASHBOARD_RANK_LIMIT = 8;
export const DASHBOARD_GROUP_LIMIT = 128;
export const DASHBOARD_GAP_LIMIT = 4;
export const DASHBOARD_MAX_DAYS = 90;

// Split reads must keep every group until the two windows have been merged.
// For large final rankings retain both leaderboards, since a high-priced
// model can be outside the top eight by token volume.
export function rankDashboardGroups<T extends { totalTokens: number; costMicros: number | null }>(
  groups: Map<string, T>, limit = DASHBOARD_RANK_LIMIT,
) {
  const byTokens = [...groups].sort(([a, left], [b, right]) => right.totalTokens - left.totalTokens || a.localeCompare(b));
  if (groups.size <= DASHBOARD_GROUP_LIMIT) return byTokens.map(([, row]) => row);
  const leaders = new Map(byTokens.slice(0, limit));
  if (limit === DASHBOARD_RANK_LIMIT) {
    const bySpend = byTokens.filter(([, row]) => row.costMicros !== null)
      .sort(([a, left], [b, right]) => (right.costMicros ?? 0) - (left.costMicros ?? 0) || a.localeCompare(b));
    for (const [key, row] of bySpend.slice(0, limit)) leaders.set(key, row);
  }
  return [...leaders.values()];
}

export function unidentifiedModel(model: string) {
  return ["unknown", "mixed", "unattributed"].includes(model.toLowerCase());
}

// Older collectors marked unallocated remainders as estimated zeros.
// Preserve explicit free usage and zeros reported by the provider.
export function trackedCost(row: { costMicros: number; costBasis?: string; model?: string }) {
  if (row.costMicros > 0 || row.costBasis === "reported") return row.costMicros;
  if (!row.costBasis || row.costBasis === "unknown" || (row.model && unidentifiedModel(row.model))) return null;
  return row.costMicros;
}

type Gap = { day: string; totalTokens: number; source: string; model: string; provider: string };
export function largestGaps<T extends Gap>(rows: T[]) {
  return rows.sort((a, b) => b.totalTokens - a.totalTokens || b.day.localeCompare(a.day)
    || a.model.localeCompare(b.model) || a.source.localeCompare(b.source) || a.provider.localeCompare(b.provider))
    .slice(0, DASHBOARD_GAP_LIMIT);
}
export const DAY_MS = 86_400_000;
export const PRICING_MAX_AGE_MS = 3 * DAY_MS;
export const MIN_EVENT_TIME = Date.UTC(2024, 0, 1);
// Deploy protocol support first. The registry check promotes a candidate
// only after npm actually serves that version on the latest channel.
export const SUPPORTED_CLI_VERSION = "0.3.16";
export const PRIOR_CLI_VERSION = "0.3.15";

export function dayFromTimestamp(value: number) {
  return new Date(value).toISOString().slice(0, 10);
}

export function isValidHistoricalDay(day: string, now = Date.now()) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return false;
  const timestamp = Date.parse(`${day}T00:00:00.000Z`);
  return Number.isFinite(timestamp)
    && new Date(timestamp).toISOString().slice(0, 10) === day
    && timestamp >= MIN_EVENT_TIME
    && timestamp <= now + DAY_MS;
}

export function trailingDayCutoff(now: number, dayCount: number) {
  return dayFromTimestamp(now - (Math.max(1, Math.floor(dayCount)) - 1) * DAY_MS);
}

export function clampNonNegative(value: unknown, maximum = Number.MAX_SAFE_INTEGER) {
  if (typeof value !== "number" || !Number.isFinite(value)) return 0;
  return Math.min(maximum, Math.max(0, Math.round(value)));
}

export function cleanText(value: unknown, fallback: string, maximumLength = 120) {
  if (typeof value !== "string") return fallback;
  const cleaned = value.trim().replace(/[\u0000-\u001f\u007f]/g, " ").slice(0, maximumLength);
  return cleaned || fallback;
}

export async function sha256(value: string) {
  const bytes = new TextEncoder().encode(value);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export function jsonResponse(body: unknown, status = 200, extraHeaders?: Record<string, string>) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      "access-control-allow-origin": "*",
      "x-request-id": crypto.randomUUID(),
      ...extraHeaders,
    },
  });
}
