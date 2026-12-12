import { NextResponse } from "next/server";

const errorGuidance: Record<string, { message: string; hint: string }> = {
  invalid_metric: { message: "The leaderboard metric is not supported.", hint: "Use metric=tokens or metric=spend." },
  invalid_window: { message: "The leaderboard window is not supported.", hint: "Use window=7d, window=30d, or window=all." },
  profile_not_found: { message: "No public UsageMax profile was found for this handle.", hint: "Check the handle or choose a profile from /leaderboard." },
  invalid_pagination_cursor: { message: "The pagination cursor is invalid or expired.", hint: "Start the bounded query again without cursor." },
  invalid_detail_parameters: { message: "The detail query parameters are invalid.", hint: "Provide groupBy=model|source|device and inclusive YYYY-MM-DD from and through dates." },
  public_detail_unavailable: { message: "The public detail query is temporarily unavailable.", hint: "Retry later or use the summary endpoint." },
  screen_api_retired: { message: "The local screen API is retired.", hint: "The HUD is a separate project; use the public UsageMax APIs for usage data." },
  invalid_sandbox_input: { message: "The sandbox validation input is invalid.", hint: "Send only bounded aggregate telemetry metadata; prompts, completions, secrets, and unknown fields are rejected." },
  api_root: { message: "Choose a documented UsageMax API endpoint.", hint: "Use /api/stats or /api/leaderboard for public reads; collector writes require the documented bearer credential and device header." },
  api_v1_root: { message: "The UsageMax v1 namespace requires a documented operation.", hint: "Use the OpenAPI contract for v1 collector endpoints; protected writes require a linked collector bearer token and device header." },
  invalid_dataset: { message: "The export dataset is not supported.", hint: "Choose daily, models, ledger, audit, telemetry, agents, outcomes, provider-usage, or gateway-receipts." },
  invalid_export_format: { message: "This dataset does not support the requested format.", hint: "Use format=ndjson for any dataset or format=csv for daily, models, ledger, or provider-usage." },
  invalid_export_filters: { message: "The export contains unsupported or repeated filters.", hint: "Use each parameter once. Only daily, provider-usage, and gateway-receipts support date filters." },
  invalid_daily_filters: { message: "The daily export filters are invalid.", hint: "Use inclusive YYYY-MM-DD from and through dates with optional exact model and source names." },
  invalid_provider_range: { message: "The provider export dates are invalid.", hint: "Use inclusive YYYY-MM-DD from and through dates or omit both dates." },
  invalid_gateway_filters: { message: "The gateway export filters are invalid.", hint: "Choose a projectId and inclusive YYYY-MM-DD from and through dates within the allowed range." },
  export_workspace_changed: { message: "Your active workspace changed.", hint: "Verify the workspace and start the download again." },
  forbidden: { message: "The authenticated account cannot perform this operation.", hint: "Refresh your UsageMax session or ask a workspace administrator for access." },
  service_unavailable: { message: "The UsageMax data service is temporarily unavailable.", hint: "Retry later and include the x-request-id if the problem persists." },
  api_route_not_found: { message: "This UsageMax API route does not exist.", hint: "Use the OpenAPI contract or the API guide to choose a supported endpoint." },
};

const API_DOCUMENTATION = "https://usagemax.com/docs";

export type ApiErrorBody = { error: string; message: string; hint: string; documentation: string };
export type ApiRateLimitPolicy = { limit: number; windowSeconds: number };

export const API_VERSION = "1";
export const PUBLIC_READ_RATE_LIMIT = { limit: 60, windowSeconds: 60 } as const;

export function applyRateLimitHeaders(headers: Headers, policy: ApiRateLimitPolicy = PUBLIC_READ_RATE_LIMIT) {
  headers.set("RateLimit-Policy", `${policy.limit};w=${policy.windowSeconds}`);
  headers.set("RateLimit-Limit", String(policy.limit));
  headers.set("RateLimit-Reset", String(policy.windowSeconds));
  // Remaining is intentionally omitted: this response helper does not own a
  // shared counter, so reporting a number here would be misleading.
}

export function apiResponse(body: unknown, init?: ResponseInit) {
  const response = NextResponse.json(body, init);
  response.headers.set("access-control-allow-origin", "*");
  // Public profiles may opt out at any time. Only anonymous aggregate
  // endpoints can opt in to serving stale data across revalidation.
  response.headers.set("cache-control", "public, max-age=0, s-maxage=5, must-revalidate");
  response.headers.set("x-request-id", crypto.randomUUID());
  response.headers.set("x-api-version", API_VERSION);
  applyRateLimitHeaders(response.headers);
  return response;
}

export function apiError(error: string, status: number, guidance?: Partial<{ message: string; hint: string; documentation: string }>, rateLimitPolicy?: ApiRateLimitPolicy) {
  const detail = errorGuidance[error] ?? {
    message: "The request could not be completed.",
    hint: "Check the request and consult https://usagemax.com/docs.",
  };
  const body: ApiErrorBody = { error, message: guidance?.message ?? detail.message, hint: guidance?.hint ?? detail.hint, documentation: guidance?.documentation ?? API_DOCUMENTATION };
  const response = NextResponse.json(body, { status });
  response.headers.set("access-control-allow-origin", "*");
  response.headers.set("cache-control", "no-store");
  response.headers.set("x-request-id", crypto.randomUUID());
  response.headers.set("x-api-version", API_VERSION);
  // Keep the error surface machine-readable too: public API clients should
  // receive the same throttle policy whether a request succeeds or fails.
  applyRateLimitHeaders(response.headers, rateLimitPolicy ?? PUBLIC_READ_RATE_LIMIT);
  // Tell automated clients when a transient response is safe to retry. 429 is
  // governed by the published rate-limit window; 503 uses the same bounded
  // minute so clients do not spin on a temporarily unavailable data service.
  if ((status === 429 || status === 503) && !response.headers.has("retry-after")) {
    response.headers.set("retry-after", String((rateLimitPolicy ?? PUBLIC_READ_RATE_LIMIT).windowSeconds));
  }
  return response;
}
