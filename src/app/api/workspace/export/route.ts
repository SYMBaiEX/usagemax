import { withAuth } from "@workos-inc/authkit-nextjs";
import { fetchMutation, fetchQuery } from "convex/nextjs";
import { api } from "../../../../../convex/_generated/api";
import { validateGatewayRange } from "../../../../../convex/gatewayContract";
import { validProviderHistoryRange } from "../../../../../convex/providerUsageContract";
import type { FunctionArgs, FunctionReturnType } from "convex/server";
import { apiError } from "@/lib/api-response";
import { csvColumns, csvRow } from "./csv";

export const dynamic = "force-dynamic";
export const maxDuration = 300;
type ExportArgs = FunctionArgs<typeof api.personal.exportPage>;
const datasets: readonly ExportArgs["dataset"][] = [
  "daily", "models", "ledger", "audit", "telemetry", "agents", "outcomes", "provider-usage", "gateway-receipts",
];

export async function GET(request: Request) {
  const { user, accessToken } = await withAuth();
  if (!user || !accessToken)
    return apiError("unauthorized", 401, { hint: "Sign in to UsageMax before requesting a workspace export." });
  const search = new URL(request.url).searchParams;
  const dataset = datasets.find((value) => value === search.get("dataset"));
  if (!dataset)
    return apiError("invalid_dataset", 400);
  const format = search.get("format") ?? "ndjson";
  const columns = format === "csv" ? csvColumns(dataset) : undefined;
  if (format !== "ndjson" && !columns)
    return apiError("invalid_export_format", 400);
  // Never turn a partial/unsupported filter into an unfiltered download.
  const allowed = new Set(["dataset", "format"]);
  if (["daily", "provider-usage", "gateway-receipts"].includes(dataset)) {
    allowed.add("from").add("through");
  }
  if (dataset === "daily") allowed.add("model").add("source");
  if (dataset === "gateway-receipts") allowed.add("projectId");
  for (const key of search.keys()) {
    if (!allowed.delete(key)) return apiError("invalid_export_filters", 400);
  }
  const from = search.get("from");
  const through = search.get("through");
  const model = search.get("model");
  const source = search.get("source");
  let dailyFilters: ExportArgs["dailyFilters"];
  let providerRange: ExportArgs["providerRange"];
  let gatewayFilters: ExportArgs["gatewayFilters"];
  if (dataset === "daily" && (from !== null || through !== null || model !== null || source !== null)) {
    if (!from || !through || !validProviderHistoryRange({ from, through })
      || (model !== null && (!model.trim() || model.length > 200))
      || (source !== null && (!source.trim() || source.length > 200))) {
      return apiError("invalid_daily_filters", 400);
    }
    dailyFilters = { startDay: from, endDay: through, model: model || undefined, source: source || undefined };
  }
  if (dataset === "provider-usage" && (from !== null || through !== null)) {
    if (!from || !through || !validProviderHistoryRange({ from, through }))
      return apiError("invalid_provider_range", 400);
    providerRange = { from, through };
  }
  if (dataset === "gateway-receipts") {
    const projectId = search.get("projectId") ?? "";
    if (!/^[a-z0-9]{1,80}$/.test(projectId) || !from || !through)
      return apiError("invalid_gateway_filters", 400);
    try {
      validateGatewayRange({ from, through });
    } catch {
      return apiError("invalid_gateway_filters", 400);
    }
    gatewayFilters = { projectId, from, through };
  }
  const options = { token: accessToken };
  const headers = {
    "Content-Type": columns ? "text/csv; charset=utf-8" : "application/x-ndjson",
    "Content-Disposition": `attachment; filename="usagemax-${dataset}.${format}"`,
    "Cache-Control": "private, no-store",
    "X-Content-Type-Options": "nosniff",
  };
  const pageSize = dataset === "provider-usage" || dataset === "gateway-receipts" ? 100 : 250;
  type Page = FunctionReturnType<typeof api.personal.exportPage>;
  let expectedWorkspaceId: FunctionReturnType<
    typeof api.workspaces.overview
  >["workspace"]["id"];
  const loadPage = (cursor: string | null) => fetchQuery(api.personal.exportPage, {
    dataset,
    dailyFilters,
    providerRange,
    gatewayFilters,
    expectedWorkspaceId,
    paginationOpts: { numItems: request.method === "HEAD" ? 1 : pageSize, cursor },
  }, options);
  let first: Page;
  try {
    expectedWorkspaceId = (
      await fetchQuery(api.workspaces.overview, { section: "shell" }, options)
    ).workspace.id;
    first = await loadPage(null);
    // Next also serves HEAD from GET. Check access but don't audit a probe as a download.
    if (request.method === "HEAD") return new Response(null, { headers });
    if (request.signal.aborted) return new Response(null, { status: 499 });
    await fetchMutation(api.personal.beginExport, { dataset, expectedWorkspaceId }, options);
  } catch (error) {
    const code = error && typeof error === "object" && "data" in error
      ? error.data : error instanceof Error ? error.message : undefined;
    if (code === "EXPORT_WORKSPACE_CHANGED_RESTART") return apiError("export_workspace_changed", 409);
    if (typeof code === "string" && ["FORBIDDEN", "AUTH_REQUIRED", "PROFILE_REQUIRED", "GATEWAY_PROJECT_NOT_FOUND"].includes(code)) {
      return apiError("forbidden", 403, { hint: "Refresh your UsageMax session and confirm that your workspace role permits exports." });
    }
    return apiError("service_unavailable", 503);
  }
  let cancelled = false;
  let current: Page | null = first;
  let cursor: string | null = null;
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (cancelled) return;
      try {
        request.signal.throwIfAborted();
        const page = current ?? await loadPage(cursor);
        current = null;
        if (cancelled) return;
        request.signal.throwIfAborted();
        if (!page.isDone && (!page.continueCursor || page.continueCursor === cursor))
          throw new Error("Export cursor did not advance");
        const prefix = columns && cursor === null ? columns.join(",") + "\r\n" : "";
        const body = page.page.map(row => columns ? csvRow(columns, row) : JSON.stringify(row) + "\n").join("");
        controller.enqueue(encoder.encode(prefix + body));
        cursor = page.continueCursor;
        if (page.isDone) {
          // Keep CSV rectangular. Only NDJSON includes a completion record.
          if (!columns) controller.enqueue(encoder.encode(
            JSON.stringify({ _export: "complete", dataset, consistentSnapshot: false }) + "\n",
          ));
          controller.close();
        }
      } catch {
        controller.error(new Error("Export interrupted. Retry the download."));
      }
    },
    cancel() {
      cancelled = true;
    },
  });
  return new Response(stream, { headers });
}
