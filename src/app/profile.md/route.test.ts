// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest";

const fetchQuery = vi.hoisted(() => vi.fn());
vi.mock("convex/nextjs", () => ({ fetchQuery }));

import { GET, HEAD } from "./route";

beforeEach(() => {
  fetchQuery.mockReset();
});

describe("public profile markdown route", () => {
  it("serves a stable profile template when no handle is supplied", async () => {
    const response = await GET(new Request("https://test/profile.md"));
    const body = await response.text();
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/markdown");
    expect(response.headers.get("link")).toBe('<https://usagemax.com/profile.md>; rel="canonical"');
    expect(body).toContain("# UsageMax profile markdown");
    expect(body).toContain("https://usagemax.com/symbiex.md");
  });

  it("renders a heading-led, frontmatter-backed profile", async () => {
    fetchQuery.mockResolvedValue({
      profile: { handle: "Builder", displayName: "A Builder", isVerified: true },
      stats: { totalTokens: 1234, totalCostMicros: 4560000, activeDays: 3, sessions: 4, deviceCount: 2, currentStreakDays: 2, firstDay: "2026-09-01", lastDay: "2026-09-03", topModel: "model-x", costBasis: "reported" },
      models: [{ provider: "openai", model: "model-x", totalTokens: 1234, costMicros: 4560000 }],
    });

    const response = await GET(new Request("https://test/profile.md?handle=Builder"));
    const body = await response.text();
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/markdown");
    expect(body.startsWith("---\n")).toBe(true);
    expect(response.headers.get("cache-control")).toBe("public, max-age=0, s-maxage=5, must-revalidate");
    expect(body).toContain("# @builder · UsageMax profile");
    expect(body).toContain("| 1 | openai | model-x | 1,234 | $4.56 |");
    expect(fetchQuery).toHaveBeenCalledWith(expect.anything(), { handle: "builder" });
  });

  it("returns an agent-readable 404 for private or missing profiles", async () => {
    fetchQuery.mockResolvedValue(null);
    const response = await GET(new Request("https://test/profile.md?handle=missing"));
    expect(response.status).toBe(404);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("content-type")).toContain("text/markdown");
    expect(await response.text()).toContain("# UsageMax profile not found");
  });

  it("supports a bodyless HEAD response", async () => {
    fetchQuery.mockResolvedValue({ profile: { handle: "builder" }, stats: { totalCostMicros: 0 }, models: [] });
    const response = await HEAD(new Request("https://test/profile.md?handle=builder"));
    expect(response.status).toBe(200);
    expect(response.body).toBeNull();
    expect(response.headers.get("link")).toContain("/builder");
    expect(response.headers.get("cache-control")).toContain("must-revalidate");
  });

  it("never confirms a hidden or invalid account with a successful HEAD", async () => {
    fetchQuery.mockResolvedValue(null);
    for (const handle of ["hidden", "invalid%2Fhandle"]) {
      const response = await HEAD(new Request("https://test/profile.md?handle=" + handle));
      expect(response.status).toBe(404);
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(response.body).toBeNull();
    }
    expect(fetchQuery).toHaveBeenCalledOnce();
  });

  it("distinguishes unknown costs from confirmed zeroes", async () => {
    fetchQuery.mockResolvedValue({
      profile: { handle: "builder" }, stats: { totalCostMicros: 0, costBasis: "unknown" },
      models: [
        { provider: "a", model: "model-x", totalTokens: 2, costMicros: 0, costBasis: "reported" },
        { provider: "b", model: "unattributed", totalTokens: 2, costMicros: 0, costBasis: "estimated" },
      ],
    });
    const text = await (await GET(new Request("https://test/profile.md?handle=builder"))).text();
    expect(text).toContain("| Tracked spend | unknown |");
    expect(text).toContain("| model-x | 2 | $0.00 |");
    expect(text).toContain("| unattributed | 2 | unknown |");
  });

  it("returns a non-cacheable temporary error on backend failure", async () => {
    fetchQuery.mockRejectedValueOnce(new Error("private diagnostic"));
    const response = await GET(new Request("https://test/profile.md?handle=builder"));
    expect(response.status).toBe(503);
    expect(response.headers.get("retry-after")).toBe("60");
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.text()).not.toContain("private diagnostic");
  });
});
