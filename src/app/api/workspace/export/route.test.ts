import { getFunctionName } from "convex/server";
import { beforeEach, expect, test, vi } from "vitest";
import { GET } from "./route";

const { withAuth, fetchQuery, fetchMutation } = vi.hoisted(() => ({
  withAuth: vi.fn(),
  fetchQuery: vi.fn(),
  fetchMutation: vi.fn(),
}));
vi.mock("@workos-inc/authkit-nextjs", () => ({ withAuth }));
vi.mock("convex/nextjs", () => ({ fetchQuery, fetchMutation }));

const base = "https://usagemax.com/api/workspace/export";

beforeEach(() => {
  vi.resetAllMocks();
  withAuth.mockResolvedValue({ user: { id: "user_fixture" }, accessToken: "session-fixture" });
});

test("exports all requested provider pages and audits the workspace before streaming", async () => {
  const row = { day: "2026-11-21", report: "devin-sessions", meters: { acus: 2 } };
  fetchQuery.mockResolvedValueOnce({ workspace: { id: "workspace1" } })
    .mockResolvedValueOnce({ page: [row], isDone: false, continueCursor: "next" })
    .mockResolvedValueOnce({ page: [{ ...row, day: "2026-11-20" }], isDone: true });

  const response = await GET(new Request(base + "?dataset=provider-usage&from=2026-11-20&through=2026-11-21"));
  expect(response.status).toBe(200);
  expect(response.headers.get("Content-Disposition")).toBe('attachment; filename="usagemax-provider-usage.ndjson"');
  expect(response.headers.get("Cache-Control")).toBe("private, no-store");
  expect((await response.text()).trim().split("\n").map((line) => JSON.parse(line))).toEqual([
    row, { ...row, day: "2026-11-20" }, { _export: "complete", dataset: "provider-usage", consistentSnapshot: false },
  ]);
  const pages = fetchQuery.mock.calls.filter(([reference]) => getFunctionName(reference) === "personal:exportPage");
  expect(pages.map(([, args]) => args)).toEqual([null, "next"].map((cursor) => expect.objectContaining({
    dataset: "provider-usage", expectedWorkspaceId: "workspace1",
    providerRange: { from: "2026-11-20", through: "2026-11-21" },
    paginationOpts: { numItems: 100, cursor },
  })));
  const [[auditReference, auditArgs]] = fetchMutation.mock.calls;
  expect(getFunctionName(auditReference)).toBe("personal:beginExport");
  expect(auditArgs).toEqual({ dataset: "provider-usage", expectedWorkspaceId: "workspace1" });
});

test("checks gateway filters and returns forbidden before writing an export audit event", async () => {
  const valid = base + "?dataset=gateway-receipts&projectId=project1&from=2026-11-01&through=2026-11-21";
  expect((await GET(new Request(valid.replace("2026-11-21", "2026-12-21")))).status).toBe(400);
  expect(fetchQuery).not.toHaveBeenCalled();
  fetchQuery.mockResolvedValueOnce({ workspace: { id: "workspace1" } })
    .mockRejectedValueOnce(new Error("GATEWAY_PROJECT_NOT_FOUND"));
  expect((await GET(new Request(valid))).status).toBe(403);
  expect(fetchQuery.mock.calls[1][1]).toMatchObject({
    dataset: "gateway-receipts", gatewayFilters: { projectId: "project1", from: "2026-11-01", through: "2026-11-21" },
  });
  expect(fetchMutation).not.toHaveBeenCalled();
});
