import { fetchQuery } from "convex/nextjs";
import { api } from "../../../../convex/_generated/api";
import { apiResponse } from "@/lib/api-response";

export const dynamic = "force-dynamic";

export async function GET() {
  const stats = await fetchQuery(api.public.network, {});
  const response = apiResponse({ stats });
  response.headers.set("cache-control", "public, s-maxage=5, stale-while-revalidate=30");
  return response;
}
