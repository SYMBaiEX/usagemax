// @vitest-environment node
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, expect, test, vi } from "vitest";
import { getFunctionName } from "convex/server";

const state = vi.hoisted(() => ({
  live: undefined as unknown,
  models: [] as unknown[],
  rankings: [] as unknown[],
  calls: [] as Array<{ name: string; args: unknown }>,
}));
vi.stubEnv("NEXT_PUBLIC_CONVEX_URL", "https://test.convex.cloud");
vi.mock("convex/react", () => ({
  useQuery: (ref: Parameters<typeof getFunctionName>[0], args: unknown) => {
    const name = getFunctionName(ref);
    state.calls.push({ name, args });
    if (name === "public:live") return state.live;
  },
}));
vi.mock("./use-public-data", () => ({
  usePublicRankings: () => state.rankings,
  useProfileHistory: (handle: string) => {
    state.calls.push({ name: "history", args: { handle } });
    return { profile: { handle: "public", displayName: "Public", bio: "" }, stats: null, models: state.models, daily: [], dailyModels: [], breakdowns: { sources: [], devices: [] }, coverage: { daily: "truncated", dailyModels: "truncated", sources: "truncated", devices: "complete" } };
  },
}));
vi.mock("next/dynamic", () => ({ default: () => () => null }));
vi.mock("./code-field", () => ({ CodeField: () => null }));
vi.mock("./profile-avatar", () => ({ ProfileAvatar: () => null }));
const { LeaderboardView, ProfileView } = await import("./usagemax");

beforeEach(() => { state.calls = []; state.live = undefined; state.models = []; state.rankings = []; });
test("history uses normalized public handles and overflow is distinct from empty detail", () => {
  const html = renderToStaticMarkup(<ProfileView handle="@PUBLIC" />);
  expect(state.calls).toContainEqual({ name: "history", args: { handle: "public" } });
  expect(state.calls.filter(call => call.name === "public:live")).toHaveLength(2);
  expect(html).toContain("Daily history unavailable for this volume");
  expect(html).toContain("Sources unavailable for this volume");
  expect(html).toContain("No breakdown reported yet.");
  expect(html).toContain("Loading recent public events");
  expect(html).toContain("All-time tokens");
});
test("separate live events render without requiring an internal database id", () => {
  state.live = { agents: [], events: [{ eventKey: "safe-key", eventType: "tool_call", source: "CLI", model: "model", totalTokens: 0, costMicros: 0, status: "ok", occurredAt: 1 }] };
  const html = renderToStaticMarkup(<ProfileView handle="public" />);
  expect(html).toContain("Tool Call");
  expect(html).not.toContain("Loading recent public events");
});

test("public model totals distinguish unpriced usage, reported zero, and costs with unknown basis", () => {
  state.models = [
    { model: "swe-2.1", provider: "cognition", totalTokens: 20, costMicros: 0, costBasis: "unknown" },
    { model: "other-model", provider: "fixture", totalTokens: 10, costMicros: 0, costBasis: "reported" },
    { model: "legacy-model", provider: "fixture", totalTokens: 30, costMicros: 125_000, costBasis: "unknown" },
  ];
  const html = renderToStaticMarkup(<ProfileView handle="public" />);
  expect(html).toContain("<strong>SWE-2.1</strong>");
  expect(html).toContain('<span class="model-value"><strong>20</strong><small>Unpriced</small></span>');
  expect(html).toContain('<span class="model-value"><strong>10</strong><small>$0</small></span>');
  expect(html).toContain('<span class="model-value"><strong>30</strong><small>$0.125</small><small>Basis unknown</small></span>');
});

test("leaderboard offers one profile link per row and labels each filter", () => {
  state.rankings = [{ handle: "builder", displayName: "Builder", period: "7d", metric: "tokens", score: 12, totalTokens: 20, totalCostMicros: 0, sessions: 1, activeDays: 1 }];
  const html = renderToStaticMarkup(<LeaderboardView />);
  expect(html.match(/href="\/builder"/g)).toHaveLength(1);
  expect(html.match(/aria-sort=/g)).toHaveLength(1);
  expect(html).toContain('aria-label="Rank profiles by"');
  expect(html).toContain('aria-label="Ranking period"');
  expect(html).toContain("Search the top 100 profiles");
});
