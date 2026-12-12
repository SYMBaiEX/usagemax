// @vitest-environment node
import { renderToStaticMarkup } from "react-dom/server";
import { getFunctionName, type FunctionReturnType } from "convex/server";
import type { ReactNode, AnchorHTMLAttributes } from "react";
import { beforeEach, describe, expect, test, vi } from "vitest";

import { api } from "../../convex/_generated/api";
import { aggregateGateway } from "../../convex/gatewayMetrics";
import { GatewayWorkspace } from "./gateway-workspace";

const fixture = vi.hoisted(() => ({
  capabilities: { "finance:read": true, "collectors:manage": false, "data:export": false },
  projects: [{ _id: "project1", name: "Production gateway" }],
  linkedProject: null as { _id: string; name: string } | null,
  projectSwitchPending: false,
  evals: { runs: [] } as FunctionReturnType<typeof api.gatewayEvals.list>,
  reportCharges: [1] as Array<number | null>,
  omitChargeCoverage: false,
  alerts: { items: [], evaluatedAt: null, truncated: false } as FunctionReturnType<typeof api.gatewayOperations.workspaceReport>["alerts"],
  credentials: [] as { _id: string; name: string; keyPrefix: string; revokedAt: number | null; scope: "ingest" | "report"; lastSuccessAt: number | null }[],
  receipt: {
    requestId: "request:123",
    revision: 1,
    schemaVersion: 1 as const,
    model: "example",
    provider: "provider",
    status: "ok",
    settledAt: Date.UTC(2026, 10, 21),
    currency: "USD" as const,
    customerChargeNanos: 1,
    providerCostNanos: 0,
    providerCostBasis: "provider_reported",
    usage: { inputTokens: 0, outputTokens: 50 },
  },
  calls: [] as { name: string; args: unknown }[],
}));

vi.mock("next/link", () => ({
  default: (props: AnchorHTMLAttributes<HTMLAnchorElement>) => <a {...props} />,
}));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn() }) }));
vi.mock("react", async (importOriginal) => {
  const react = await importOriginal<typeof import("react")>();
  return {
    ...react,
    useTransition: () => fixture.projectSwitchPending ? [true, vi.fn()] : react.useTransition(),
  };
});
vi.mock("./workspace.module.css", () => ({
  default: new Proxy({}, { get: (_, key) => String(key) }),
}));
vi.mock("./gateway-workspace.module.css", () => ({
  default: new Proxy({}, { get: (_, key) => String(key) }),
}));
vi.mock("convex/react", () => ({
  Authenticated: ({ children }: { children: ReactNode }) => children,
  AuthLoading: () => null,
  Unauthenticated: () => null,
  useAction: () => vi.fn(),
  useMutation: () => vi.fn(),
  usePaginatedQuery: (reference: Parameters<typeof getFunctionName>[0], args: unknown) => {
    fixture.calls.push({ name: getFunctionName(reference), args });
    if (getFunctionName(reference) === "gatewayReceipts:history") {
      return { results: [fixture.receipt], status: "CanLoadMore", loadMore: vi.fn() };
    }
    return { results: fixture.projects, status: "Exhausted", loadMore: vi.fn() };
  },
  useQuery: (reference: Parameters<typeof getFunctionName>[0], args: unknown) => {
    const name = getFunctionName(reference);
    if (args === "skip") return undefined;
    fixture.calls.push({ name, args });
    switch (name) {
      case "account:session": return { profile: {} };
      case "workspaces:overview": return { capabilities: fixture.capabilities, policy: { enterprise: false }, workspace: { id: "workspace1", name: "Platform" } };
      case "gatewayCredentials:project": return fixture.linkedProject;
      case "gatewayReceipts:get": return fixture.receipt;
      case "gatewayOperations:workspaceReport": {
        const report = aggregateGateway(fixture.reportCharges.map((customerChargeNanos) => ({
          ...fixture.receipt, customerChargeNanos, status: "ok", providerCostBasis: "provider_reported",
        })));
        return {
          limit: 2000,
          ...report,
          overall: { ...report.overall, chargeCovered: fixture.omitChargeCoverage ? undefined : report.overall.chargeCovered },
          alerts: fixture.alerts,
        };
      }
      case "gatewayEvals:list": return fixture.evals;
      case "gatewayCredentials:list": return { credentials: fixture.credentials, truncated: false };
      default: throw new Error(`Unexpected query ${name}`);
    }
  },
}));

beforeEach(() => {
  fixture.capabilities["finance:read"] = true;
  fixture.capabilities["collectors:manage"] = false;
  fixture.capabilities["data:export"] = false;
  fixture.linkedProject = null;
  fixture.projectSwitchPending = false;
  fixture.evals = { runs: [] };
  fixture.reportCharges = [1];
  fixture.omitChargeCoverage = false;
  fixture.alerts = { items: [], evaluatedAt: null, truncated: false };
  fixture.credentials = [];
  fixture.calls.length = 0;
});

function render(projectHint = "project1", receiptHint: string | null = "request:123") {
  return renderToStaticMarkup(<GatewayWorkspace projectHint={projectHint} receiptHint={receiptHint} today="2026-11-21" />);
}

describe("private gateway workspace", () => {
  test("skips project and receipt queries when the workspace role lacks gateway access", () => {
    fixture.capabilities["finance:read"] = false;
    const view = render();
    expect(view).toContain("Gateway access required");
    expect(fixture.calls.map(({ name }) => name)).toEqual(["account:session", "workspaces:overview"]);
  });

  test("resolves a linked request within its project and distinguishes zero from unreported usage", () => {
    const view = render();
    expect(fixture.calls).toContainEqual({
      name: "gatewayReceipts:get",
      args: { projectId: "project1", requestId: "request:123" },
    });
    expect(fixture.calls).toContainEqual({
      name: "gatewayReceipts:history",
      args: { projectId: "project1", from: "2026-11-15", through: "2026-11-21" },
    });
    expect(view).toContain("Load older receipts");
    expect(view).toContain("Apply dates");
    expect(view).not.toContain("Export these dates");
    expect(view).toContain("Provider breakdown");
    expect(view).toContain("Model breakdown");
    expect(view).toContain("Operational alerts");
    expect(view).toContain("Set up eval publication");
    expect(view).toContain("<dt>Input</dt><dd>0</dd>");
    expect(view).toContain("<dt>Cache read</dt><dd>Unreported</dd>");
    expect(view).toContain("<dt>Customer charge (USD)</dt><dd>$0.000000001</dd>");
    expect(view).toContain("<dt>Provider cost (USD)</dt><dd>$0.00</dd>");
    expect(view).not.toContain("Create key");
  });

  test("links the applied project and UTC dates for users with export access", () => {
    fixture.capabilities["data:export"] = true;
    const view = render();
    expect(view).toContain('href="#gateway-receipts">Receipts</a>');
    expect(view).toContain('href="#gateway-evals">Evaluations</a>');
    expect(view).toContain('dataset=gateway-receipts&amp;projectId=project1&amp;from=2026-11-15&amp;through=2026-11-21">Export these dates</a>');
    expect(view.indexOf("Settlements from 2026-11-15 through 2026-11-21 UTC.")).toBeLessThan(view.indexOf("Export these dates"));
  });

  test("warns above the collapsed alerts when coverage is incomplete and preserves observed findings", () => {
    const now = fixture.receipt.settledAt;
    fixture.alerts.evaluatedAt = now;
    expect(render()).toContain("No alerts have been recorded for this project.");
    fixture.alerts.truncated = true;
    const partial = render();
    expect(partial).not.toContain("No alerts have been recorded");
    expect(partial).toContain("Limited alert coverage.");
    expect(partial).toContain("1,000 receipts per hour");
    expect(partial.indexOf("Limited alert coverage.")).toBeLessThan(partial.indexOf("Operational alerts"));
    fixture.alerts.items = [
      { key: "provider_errors|test", rule: "provider_errors", provider: "test", samples: 5, observed: 20, openedAt: now, updatedAt: now },
      { key: "slow_provider|test", rule: "slow_provider", provider: "test", samples: 10, observed: 5200, openedAt: now, updatedAt: now },
      { key: "billing_pending|test", rule: "billing_pending", provider: "test", samples: 1, observed: 1, openedAt: now, updatedAt: now },
    ];
    const findings = render();
    expect(findings).toContain("20% errors across 5 attempts");
    expect(findings).toContain("P95 5,200 ms across 10 samples");
    expect(findings).toContain("1 pending receipt");
    expect(findings).toContain("Limited alert coverage.");
  });

  test("keeps receipt and active key actions available in the narrow layouts", () => {
    fixture.capabilities["collectors:manage"] = true;
    fixture.credentials = [
      { _id: "active", name: "Production", keyPrefix: "ugw_active", revokedAt: null, scope: "ingest", lastSuccessAt: null },
      { _id: "revoked", name: "Retired", keyPrefix: "ugw_retired", revokedAt: Date.UTC(2026, 10, 20), scope: "ingest", lastSuccessAt: null },
    ];
    const view = render();
    const mobileReceipts = view.match(/<ul[^>]*aria-label="Recent gateway receipts"[\s\S]*?<\/ul>/)?.[0];
    const mobileKeys = view.match(/<ul[^>]*aria-label="Project gateway keys"[\s\S]*?<\/ul>/)?.[0];
    expect(mobileReceipts).toContain('aria-label="View receipt request:123"');
    expect(mobileKeys).toContain('aria-label="Rotate Production"');
    expect(mobileKeys).toContain('aria-label="Revoke Production"');
    expect(mobileKeys).not.toContain('aria-label="Rotate Retired"');
    expect(view).toContain('aria-current="page" aria-label="Gateway"');
  });

  test("distinguishes an empty date range, missing charges, reported zero, and partial coverage", () => {
    fixture.reportCharges = [];
    expect(render()).toContain("<dt>Recorded customer charges</dt><dd>—</dd>");
    fixture.reportCharges = [null];
    expect(render()).toContain("<dt>Recorded customer charges</dt><dd>Unreported</dd>");
    fixture.reportCharges = [0];
    expect(render()).toContain("<dt>Recorded customer charges</dt><dd>$0.00</dd>");
    fixture.reportCharges = [0, null];
    expect(render()).toContain('<dt>Recorded customer charges</dt><dd>$0.00<small class="hint"> (1 of 2 receipts)</small></dd>');
    fixture.omitChargeCoverage = true;
    expect(render()).toContain("<dt>Recorded customer charges</dt><dd>Coverage unavailable</dd>");
    fixture.reportCharges = [1_000_000_000, null];
    expect(render()).toContain('<dt>Recorded customer charges</dt><dd>$1.00<small class="hint"> (coverage unavailable)</small></dd>');
  });

  test("puts the receipt lookup ahead of date filters and reporting", () => {
    const view = render("project1", null);
    expect(view).toContain('placeholder="Paste a request ID"');
    expect(view).toContain('type="submit">Find receipt</button>');
    expect(view.indexOf("Find receipt")).toBeLessThan(view.indexOf("Apply dates"));
    expect(view.indexOf("Find receipt")).toBeLessThan(view.indexOf("Gateway analytics"));
    expect(view.indexOf("Find receipt")).toBeLessThan(view.indexOf("Hosted eval runs"));
  });

  test("does not look up a receipt in another project when the linked project is unavailable", () => {
    const view = render("project2");
    expect(view).toContain("linked project");
    expect(fixture.calls.some(({ name }) => name.startsWith("gatewayReceipts:"))).toBe(false);
  });

  test("opens an authorized linked project outside the current picker page", () => {
    fixture.linkedProject = { _id: "project2", name: "Historical project" };
    const view = render("project2");
    expect(view).toContain("Historical project");
    expect(fixture.calls).toContainEqual({
      name: "gatewayReceipts:get",
      args: { projectId: "project2", requestId: "request:123" },
    });
  });

  test("shows synthetic run metrics and baseline regressions for the selected project", () => {
    const observation = { caseId: "json-answer", inputTokens: 40, outputTokens: 16, chargedMicrousd: 19, latencyMs: 87 };
    fixture.evals.runs = [{
      runId: "fixture-100-2",
      baselineRunId: "fixture-100-1",
      createdAt: Date.UTC(2026, 10, 21),
      report: {
        mode: "fixture", dataset: "gateway-smoke", datasetVersion: "1", evaluator: "deterministic-v1",
        routes: [
          { id: "near-flash", provider: "near-ai", model: "example", passed: 0, total: 1, results: [{ ...observation, passed: false }] },
          { id: "phala-flash", provider: "phala", model: "example", passed: 1, total: 1, results: [{ ...observation, passed: true }] },
        ],
      },
      gate: { passed: false, regressions: [{ routeId: "near-flash", caseId: "json-answer" }] },
    }];

    const view = render();
    expect(fixture.calls).toContainEqual({ name: "gatewayEvals:list", args: { projectId: "project1" } });
    expect(view).toContain("fixture-100-2 · Fixture · 1/2 cases passed · Quality regression");
    expect(view).toContain("<dt>Input / output tokens</dt><dd>80 / 32</dd>");
    expect(view).toContain("<dt>Simulated charge</dt><dd>$0.000038</dd>");
    expect(view).toContain("<dt>P95 latency</dt><dd>87 ms</dd>");
    expect(view).toContain("<dt>Baseline run</dt><dd>fixture-100-1</dd>");
    expect(view).toContain("near-flash / json-answer");
  });

  test("a key manager without financial access can issue ingest keys only", () => {
    fixture.capabilities["finance:read"] = false;
    fixture.capabilities["collectors:manage"] = true;
    const view = render();
    expect(view).toContain("Create key");
    expect(view).toContain('href="#gateway-keys">Keys</a>');
    expect(view).not.toContain('href="#gateway-receipts">Receipts</a>');
    expect(view).not.toContain('value="report"');
    expect(view).not.toContain("Hosted eval runs");
    expect(fixture.calls.some(({ name }) => name === "gatewayEvals:list")).toBe(false);
    expect(fixture.calls.some(({ name }) => name.startsWith("gatewayReceipts:"))).toBe(false);
  });

  test("disables project selection and credential creation while switching projects", () => {
    fixture.capabilities["finance:read"] = false;
    fixture.capabilities["collectors:manage"] = true;
    fixture.projectSwitchPending = true;
    const view = render("project1", null);
    expect(view).toContain("Switching projects…");
    expect(view).toContain("<label>Project<select disabled");
    expect(view).toContain('name="scope" disabled');
    expect(view).toContain('type="submit" disabled="">Create key</button>');
  });
});
