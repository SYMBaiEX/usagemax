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

test("daily CSV follows cursors with the same workspace and filters, including empty pages", async () => {
  const daily = { day: "2026-11-21", source: "editor", provider: "cognition", model: "swe-2.1",
    totalTokens: 120, costMicros: 12345, costBasis: "estimated", workspaceId: "internal-id" };
  fetchQuery.mockResolvedValueOnce({ workspace: { id: "workspace1" } })
    .mockResolvedValueOnce({ page: [daily], isDone: false, continueCursor: "next" })
    .mockResolvedValueOnce({ page: [], isDone: false, continueCursor: "last" })
    .mockResolvedValueOnce({ page: [{ ...daily, day: "2026-11-20", costMicros: 0, costBasis: "reported" }], isDone: true });
  const response = await GET(new Request(base + "?dataset=daily&format=csv&from=2026-11-20&through=2026-11-21&model=swe-2.1&source=editor"));
  expect(response.headers.get("Content-Disposition")).toBe('attachment; filename="usagemax-daily.csv"');
  expect(response.headers.get("Content-Type")).toBe("text/csv; charset=utf-8");
  expect(response.headers.get("Cache-Control")).toBe("private, no-store");
  const text = await response.text();
  expect(text).not.toContain("internal-id");
  expect(text).not.toContain("_export");
  const [header, first, second, ...end] = text.split("\r\n");
  expect(end).toEqual([""]);
  expect(header).toContain("totalTokens,costMicros,costUsd,costBasis");
  expect(first).toContain('"swe-2.1"');
  expect(first).toContain('120,12345,0.012345,"estimated"');
  expect(second).toContain('120,0,0.000000,"reported"');
  expect(fetchMutation).toHaveBeenCalledOnce();
  const pages = fetchQuery.mock.calls.slice(1);
  expect(pages.map(([, args]) => args)).toEqual([null, "next", "last"].map(cursor => expect.objectContaining({
    dataset: "daily", expectedWorkspaceId: "workspace1",
    dailyFilters: { startDay: "2026-11-20", endDay: "2026-11-21", model: "swe-2.1", source: "editor" },
    paginationOpts: { numItems: 250, cursor },
  })));
});

test("ledger CSV quotes commas, quotes and line breaks, protects text, and retains negative numeric credits", async () => {
  fetchQuery.mockResolvedValueOnce({ workspace: { id: "workspace1" } })
    .mockResolvedValueOnce({ page: [{
      account: "   =1+1", note: 'Credit, "accepted"\nnext', currency: "USD", amountMicros: -42,
      model: "\t+1", provider: "@formula", person: "\u200B-1", invoiceId: "＝1",
    }], isDone: true });
  const response = await GET(new Request(base + "?dataset=ledger&format=csv"));
  const text = await response.text();
  expect(text).toContain('"Credit, ""accepted""\nnext"');
  for (const field of ["   =1+1", "\t+1", "@formula", "\u200B-1", "＝1"]) expect(text).toContain("\"'" + field + "\"");
  expect(text).toContain('"USD",-42,-0.000042,');
});

test("models CSV distinguishes a missing price from zero and emits headers on an empty export", async () => {
  const exportModels = async (page: unknown[]) => {
    fetchQuery.mockResolvedValueOnce({ workspace: { id: "workspace1" } }).mockResolvedValueOnce({ page, isDone: true });
    return (await GET(new Request(base + "?dataset=models&format=csv"))).text();
  };
  const header = await exportModels([]);
  expect(header).toMatch(/^provider,model,[^\n]*lastUsedAt\r\n$/);
  const text = await exportModels([
    { model: "new", totalTokens: 10, costMicros: 0, costBasis: "unknown" },
    { model: "unattributed", totalTokens: 20, costMicros: 0, costBasis: "estimated" },
  ]);
  expect(text.startsWith(header)).toBe(true);
  expect(text).toContain('10,0,,"unknown"');
  expect(text).toContain('20,0,,"estimated"');
});

test("provider CSV flattens meter types and retains reported zeroes and exact micros", async () => {
  fetchQuery.mockResolvedValueOnce({ workspace: { id: "workspace1" } })
    .mockResolvedValueOnce({ page: [
      { account: "team", meters: { tokens: 100, chargeMicros: 0 } },
      { account: "team", meters: { acus: 0.25, chargeMicros: 50001 } },
      { account: "team", meters: { promptCredits: 3, flexCredits: 4 } },
    ], isDone: true });
  const response = await GET(new Request(base + "?dataset=provider-usage&format=csv"));
  expect((await response.text()).split("\r\n")).toEqual([
    "day,report,account,tokens,acus,promptCredits,flexCredits,chargeMicros,chargeUsd,observedAt",
    ',,"team",100,,,,0,0.000000,',
    ',,"team",,0.25,,,50001,0.050001,',
    ',,"team",,,3,4,,,',
    "",
  ]);
});

test.each([
  "dataset=daily&from=2026-02-30&through=2026-03-01",
  "dataset=daily&from=2026-02-01&through=2026-03-01&model=",
  "dataset=ledger&from=2026-02-01&through=2026-03-01",
  "dataset=telemetry&format=csv",
  "dataset=provider-usage&model=ignored",
  "dataset=daily&format=html",
  "dataset=daily&format=csv&format=ndjson",
  "dataset=models&dataset=ledger",
])("invalid filters never broaden the download or run a query for %s", async search => {
  expect((await GET(new Request(base + "?" + search))).status).toBe(400);
  expect(fetchQuery).not.toHaveBeenCalled();
  expect(fetchMutation).not.toHaveBeenCalled();
});

test("invalid dataset guidance covers all supported export names", async () => {
  const response = await GET(new Request(base + "?dataset=invalid"));
  expect(response.status).toBe(400);
  const body = await response.json();
  expect(body.error).toBe("invalid_dataset");
  for (const name of ["daily", "models", "ledger", "audit", "telemetry", "agents", "outcomes", "provider-usage", "gateway-receipts"]) {
    expect(body.hint).toContain(name);
  }
  expect(fetchQuery).not.toHaveBeenCalled();
});

test("a HEAD probe checks access without starting a download or creating an audit event", async () => {
  fetchQuery.mockResolvedValueOnce({ workspace: { id: "workspace1" } })
    .mockResolvedValueOnce({ page: [], isDone: false });
  const response = await GET(new Request(base + "?dataset=daily&format=csv", { method: "HEAD" }));
  expect(response.status).toBe(200);
  expect(response.body).toBeNull();
  expect(fetchQuery.mock.calls[1][1].paginationOpts.numItems).toBe(1);
  expect(fetchMutation).not.toHaveBeenCalled();
});

test.each([
  [{ data: "FORBIDDEN" }, 403], [{ data: "EXPORT_WORKSPACE_CHANGED_RESTART" }, 409],
  [new Error("private backend message"), 503],
] as const)("export failures surface a safe, actionable status", async (reason, status) => {
  fetchQuery.mockResolvedValueOnce({ workspace: { id: "workspace1" } }).mockRejectedValueOnce(reason);
  const response = await GET(new Request(base + "?dataset=daily&format=csv"));
  expect(response.status).toBe(status);
  expect(await response.text()).not.toContain("private backend message");
  expect(fetchMutation).not.toHaveBeenCalled();
});

test.each(["csv", "ndjson"])("a repeated cursor fails a %s stream without duplicating data or looping", async format => {
  fetchQuery.mockResolvedValueOnce({ workspace: { id: "workspace1" } })
    .mockResolvedValue({ page: [{ model: "x" }], isDone: false, continueCursor: "same" });
  const response = await GET(new Request(base + "?dataset=models&format=" + format));
  await expect(response.text()).rejects.toThrow("Export interrupted");
  expect(fetchQuery).toHaveBeenCalledTimes(3);
});
