import { withAuth } from "@workos-inc/authkit-nextjs";
import { fetchMutation, fetchQuery } from "convex/nextjs";
import { api } from "../../../../../convex/_generated/api";
import { validateGatewayRange } from "../../../../../convex/gatewayContract";
import { validProviderHistoryRange } from "../../../../../convex/providerUsageContract";
import type { FunctionArgs, FunctionReturnType } from "convex/server";
import { apiError } from "@/lib/api-response";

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
  const from = search.get("from");
  const through = search.get("through");
  const model = search.get("model");
  const source = search.get("source");
  let dailyFilters: ExportArgs["dailyFilters"];
  let providerRange: ExportArgs["providerRange"];
  let gatewayFilters: ExportArgs["gatewayFilters"];
  if (dataset === "daily" && (from !== null || through !== null || model !== null || source !== null)) {
    if (!from || !through || !/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(through)
      || from > through || (model?.length ?? 0) > 200 || (source?.length ?? 0) > 200) {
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
    paginationOpts: { numItems: dataset === "provider-usage" || dataset === "gateway-receipts" ? 100 : 250, cursor },
  }, options);
  let first: Page;
  try {
    expectedWorkspaceId = (
      await fetchQuery(api.workspaces.overview, { section: "shell" }, options)
    ).workspace.id;
    first = await loadPage(null);
    await fetchMutation(api.personal.beginExport, { dataset, expectedWorkspaceId }, options);
  } catch {
    return apiError("forbidden", 403, { hint: "Refresh your UsageMax session and confirm that your workspace role permits exports." });
  }
  let cancelled = false;
  let current: Page | null = first;
  let cursor: string | null = null;
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (cancelled || request.signal.aborted) {
        controller.close();
        return;
      }
      try {
        const page = current ?? await loadPage(cursor);
        current = null;
        if (cancelled) return;
        if (request.signal.aborted) {
          controller.close();
          return;
        }
        controller.enqueue(
          encoder.encode(
            page.page.map((row) => JSON.stringify(row)).join("\n") +
              (page.page.length ? "\n" : ""),
          ),
        );
        cursor = page.continueCursor;
        if (page.isDone) {
          // A completion marker distinguishes a complete export from a dropped connection.
          controller.enqueue(
            encoder.encode(
              JSON.stringify({
                _export: "complete",
                dataset,
                consistentSnapshot: false,
              }) + "\n",
            ),
          );
          controller.close();
        }
      } catch {
        controller.error(new Error("Export interrupted; retry the download."));
      }
    },
    cancel() {
      cancelled = true;
    },
  });
  return new Response(stream, {
    headers: {
      "Content-Type": "application/x-ndjson",
      "Content-Disposition": `attachment; filename="usagemax-${dataset}.ndjson"`,
      "Cache-Control": "private, no-store",
      "X-Content-Type-Options": "nosniff",
    },
  });
}
