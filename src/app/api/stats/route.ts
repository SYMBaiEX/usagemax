import { fetchQuery } from "convex/nextjs";
import { api } from "../../../../convex/_generated/api";
import { apiError, apiResponse } from "@/lib/api-response";

export const dynamic = "force-dynamic";

export async function GET() {
  const stats = await fetchQuery(api.public.network, {}).catch(() => undefined);
  if (stats === undefined) return apiError("service_unavailable", 503);
  const response = apiResponse({ stats });
  response.headers.set("cache-control", "public, s-maxage=5, stale-while-revalidate=30");
  return response;
}
