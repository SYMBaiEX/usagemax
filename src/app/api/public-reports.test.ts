// @vitest-environment node
import { expect, test, vi } from "vitest";
import { fetchQuery } from "convex/nextjs";
import { GET as leaderboard } from "./leaderboard/route";
import { GET as stats } from "./stats/route";
import { GET as profile } from "./profiles/[handle]/route";
import { GET as daily } from "./profiles/[handle]/daily/route";

vi.mock("convex/nextjs", () => ({ fetchQuery: vi.fn() }));

const context = { params: Promise.resolve({ handle: "builder" }) };
const request = (path: string) => new Request("https://test/api/" + path);

test.each([
  ["leaderboard", () => leaderboard(request("leaderboard"))],
  ["stats", stats],
  ["profile", () => profile(request("profiles/builder"), context)],
  ["daily", () => daily(request("profiles/builder/daily"), context)],
] as const)("%s responds to an outage with a retryable API error", async (_name, get) => {
  vi.mocked(fetchQuery).mockRejectedValueOnce(new Error("private diagnostic"));
  const response = await get();
  expect(response.status).toBe(503);
  expect(response.headers.get("cache-control")).toBe("no-store");
  expect(response.headers.get("retry-after")).toBe("60");
  const body = await response.json();
  expect(body.error).toBe("service_unavailable");
  expect(JSON.stringify(body)).not.toContain("private diagnostic");
});

test("an unpublished profile is a non-cacheable 404 without a retry signal", async () => {
  vi.mocked(fetchQuery).mockResolvedValueOnce(null);
  const response = await profile(request("profiles/builder"), context);
  expect(response.status).toBe(404);
  expect(response.headers.get("cache-control")).toBe("no-store");
  expect(response.headers.has("retry-after")).toBe(false);
  expect(await response.json()).toMatchObject({ error: "profile_not_found" });
});
