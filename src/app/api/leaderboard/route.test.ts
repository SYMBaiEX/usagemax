// @vitest-environment node
import { expect, test, vi } from "vitest";
import { fetchQuery } from "convex/nextjs";
import { GET } from "./route";

vi.mock("convex/nextjs", () => ({ fetchQuery: vi.fn() }));

test("ranking previews are CDN-cacheable with only the public display fields", async () => {
  vi.mocked(fetchQuery).mockResolvedValue([{
    profileId: "private", workspaceId: "private", displayName: "Public", handle: "public",
    score: 4, totalTokens: 4, sessions: 1, activeDays: 1, totalCostMicros: 150,
    lastEventAt: 77, verification: "collector", updatedAt: 88,
  }]);
  const response = await GET(new Request("https://example.org/api/leaderboard?window=7d&limit=5"));
  expect(fetchQuery).toHaveBeenCalledWith(expect.anything(), { period: "7d", metric: "tokens", limit: 5 });
  expect(response.headers.get("cache-control")).toBe("public, max-age=0, s-maxage=5, must-revalidate");
  expect(await response.json()).toMatchObject({
    leaderboard: [{ sessions: 1, activeDays: 1, totalCostMicros: 150, user: { login: "public" } }],
  });
  const full = await GET(new Request("https://example.org/api/leaderboard?limit=100000"));
  expect(vi.mocked(fetchQuery).mock.lastCall?.[1]).toMatchObject({ limit: 100 });
  expect(await full.text()).not.toContain("private");
});
