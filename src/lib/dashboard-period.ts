import type { FunctionReturnType } from "convex/server";
import type { api } from "../../convex/_generated/api";
import { DASHBOARD_DETAIL_LIMIT, DASHBOARD_RANK_LIMIT, DAY_MS } from "../../convex/lib";

type Dashboard = FunctionReturnType<typeof api.personal.dashboard>;
type History = FunctionReturnType<typeof api.personal.dashboardHistory>;
type Latest = FunctionReturnType<typeof api.personal.dashboardLatest>;
type Usage = Pick<Dashboard["current"], "totalTokens" | "requests" | "costMicros">;

function sumUsage(a: Usage, b: Usage) {
  return {
    totalTokens: a.totalTokens + b.totalTokens,
    requests: a.requests + b.requests,
    costMicros: a.costMicros === null ? b.costMicros : b.costMicros === null ? a.costMicros : a.costMicros + b.costMicros,
  };
}

function count(a: number | null, b: number | null) {
  return a === null || b === null ? null : a + b;
}

function rank<T extends Usage>(groups: Map<string, T>) {
  return [...groups]
    .sort(([a, left], [b, right]) => right.totalTokens - left.totalTokens || a.localeCompare(b))
    .slice(0, DASHBOARD_RANK_LIMIT)
    .map(([, row]) => row);
}

// Never add two partial top-N lists. When either slice hit a group or
// detail bound the server must rank the whole period in one transaction.
export function combineDashboard(history: History, latest: Latest): Dashboard | null {
  const a = history.current;
  const b = latest.current;
  if (history.workspaceId !== latest.workspaceId || Date.parse(a.endDay) + DAY_MS !== Date.parse(b.startDay) ||
      history.detailCount + latest.detailCount > DASHBOARD_DETAIL_LIMIT ||
      [history, latest].some((part) => part.models.length !== part.modelCount || part.sources.length !== part.sourceCount)) {
    return null;
  }
  const models = new Map(history.models.map((model) => [model.model, model]));
  const sources = new Map(history.sources.map((source) => [source.source, source]));
  for (const model of latest.models) {
    const prior = models.get(model.model);
    models.set(model.model, prior ? {
      model: model.model,
      provider: prior.provider === model.provider ? model.provider : null,
      ...sumUsage(prior, model),
    } : model);
  }
  for (const source of latest.sources) {
    const prior = sources.get(source.source);
    sources.set(source.source, prior ? { source: source.source, ...sumUsage(prior, source) } : source);
  }
  const current = {
    ...sumUsage(a, b),
    startDay: a.startDay, endDay: b.endDay,
    activeDays: a.activeDays + b.activeDays,
    recordedDays: a.recordedDays + b.recordedDays,
    costTrackedDays: a.costTrackedDays + b.costTrackedDays,
    recordedRows: count(a.recordedRows, b.recordedRows),
    costTrackedRows: count(a.costTrackedRows, b.costTrackedRows),
    uncertainCostRows: count(a.uncertainCostRows, b.uncertainCostRows),
    truncated: a.truncated || b.truncated,
  };
  return {
    current, previous: history.previous, trend: [...history.trend, ...latest.trend],
    models: rank(models), sources: rank(sources), modelCount: models.size, sourceCount: sources.size,
    collection: latest.collection, breakdownTruncated: current.recordedRows === null,
  };
}
