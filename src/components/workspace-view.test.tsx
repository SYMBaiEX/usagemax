// @vitest-environment node
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, test, vi } from "vitest";
import { getFunctionName } from "convex/server";
import { readFileSync, writeFileSync } from "node:fs";
import type { AnchorHTMLAttributes } from "react";
import { workspaceRoute } from "@/lib/product-navigation";
import { Workspace, Ledger, Teams, Budgets } from "./workspace-view";

const fixture = vi.hoisted(() => ({
  enterprise: false,
  dashboardState: "ready" as "ready" | "loading" | "empty" | "no-history" | "error",
  failedRenewal: false,
  deletionPending: false,
  billingStatus: "" as "" | "trialing" | "canceled" | "incomplete",
  candidateStatus: "Exhausted" as "Exhausted" | "CanLoadMore" | "LoadingFirstPage",
  candidateQuery: vi.fn(),
  roster: [] as { _id: string; name: string; manager: boolean; joinedAt: number; userId: string }[],
  candidateResults: [] as { userId: string; name: string; email: string }[],
  projectStatus: "Exhausted" as "Exhausted" | "CanLoadMore" | "LoadingFirstPage",
  providerRows: [
    { id: "provider-devin", report: "devin-consumption", account: "engineering", day: "2026-09-14", meters: { acus: 12.25 } },
    { id: "provider-cursor", report: "cursor-team", account: "platform", day: "2026-09-14", meters: { tokens: 120_450, chargeMicros: 750 } },
    { id: "provider-windsurf", report: "windsurf-analytics", account: "research", day: "2026-09-14", meters: { promptCredits: 82, flexCredits: 4.5 } },
  ],
  projectResults: [] as {
    _id: string;
    name: string;
    key: string;
    costCenter: string;
    teamId?: string;
    archivedAt?: number;
  }[],
  overview: {
    workspace: {
      id: "workspace_fixture",
      name: "Platform engineering",
      organizationId: "org_fixture",
      retentionDays: 30,
    },
    userId: "user_fixture",
    policy: {
      enterprise: false,
      tier: "free",
      members: 10,
      teams: 5,
      devices: 25,
      projects: 20,
      budgets: 5,
    },
    capabilities: {
      "collectors:self": true,
      "finance:read": true,
      "finance:manage": true,
      "billing:read": true,
      "billing:manage": true,
      "data:export": true,
      "members:manage": true,
      "teams:manage": true,
      "workspace:manage": true,
      "audit:read": true,
      "integrations:manage": true,
    },
    teams: [
      {
        _id: "team_platform",
        name: "Platform",
        description: "Agent infrastructure",
        canManageRoster: true,
      },
      {
        _id: "team_product",
        name: "Product",
        description: "Customer experiences",
        canManageRoster: false,
      },
      {
        _id: "team_archived",
        name: "Archived team",
        description: "Historical team",
        canManageRoster: false,
        archivedAt: 1,
      },
    ],
    projects: [
      {
        _id: "project_1",
        name: "Developer tools",
        key: "devtools",
        costCenter: "R&D",
        teamId: "team_platform",
      },
    ],
  },
}));
vi.mock("next/link", () => ({
  default: ({ children, href, className, "aria-current": current }: AnchorHTMLAttributes<HTMLAnchorElement>) => <a href={href} className={className} aria-current={current}>{children}</a>,
}));
vi.mock("./workspace.module.css", () => ({
  default: new Proxy({}, { get: (_, key) => String(key) }),
}));
vi.mock("@workos-inc/authkit-nextjs/components", () => ({
  useAuth: () => ({ switchToOrganization: vi.fn() }),
}));
function readDashboardFixture() {
  if (fixture.dashboardState === "loading") return undefined;
  if (fixture.dashboardState === "error") return new Error("Dashboard fixture unavailable");
  const empty = fixture.dashboardState !== "ready";
  const current = {
    startDay: "2026-09-01", endDay: "2026-09-30", totalTokens: empty ? 0 : 248_200_000,
    costMicros: empty ? null : 48_250_000, requests: empty ? 0 : 576, activeDays: empty ? 0 : 2,
    recordedDays: empty ? 0 : 2, costTrackedDays: empty ? 0 : 1, recordedRows: empty ? 0 : 3,
    costTrackedRows: empty ? 0 : 2, uncertainCostRows: 0, truncated: false,
  };
  const analysis = {
    input: 80_000_000, output: 20_000_000, cacheRead: 100_000_000, cacheWrite: 0, reasoning: 0,
    other: 0, errors: 2, pricedCost: 48_250_000, pricedTokens: 200_000_000,
    reported: 0, estimated: 0, equivalent: 48_250_000, uncertain: 0, gaps: [],
  };
  return {
    current,
    analysis, previousAnalysis: analysis,
    previousTrend: [{ day: "2026-08-30", totalTokens: 200_000_000, costMicros: 40_000_000, requests: 480 }],
    previousGroups: { models: [], sources: [], modelCount: 0, sourceCount: 0 },
    previous: { ...current, startDay: "2026-08-02", endDay: "2026-08-31", totalTokens: 200_000_000 },
    trend: empty ? [] : [
      { day: "2026-09-29", totalTokens: 200_000_000, costMicros: 48_250_000, requests: 576 },
      { day: "2026-09-30", totalTokens: 48_200_000, costMicros: null, requests: 0 },
    ],
    models: empty ? [] : [
      { model: "gpt-5.6-sol", provider: "openai", totalTokens: 200_000_000, costMicros: 48_250_000, requests: 576, activeDays: 1, pricedCost: 48_250_000, partialCost: false },
      { model: "swe-2.1", provider: "cognition", totalTokens: 48_200_000, costMicros: null, requests: 0, activeDays: 1, pricedCost: 0, partialCost: true },
    ],
    sources: empty ? [] : [{ source: "devin", totalTokens: 48_200_000, costMicros: null, requests: 0, activeDays: 1, pricedCost: 0, partialCost: true }],
    modelCount: empty ? 0 : 2, sourceCount: empty ? 0 : 1, breakdownTruncated: false,
    collection: { deviceCount: 3, firstDay: fixture.dashboardState === "no-history" ? null : "2024-02-11", lastDay: "2026-09-30" },
  };
}

function readFixtureQuery(reference: Parameters<typeof getFunctionName>[0]) {
  switch (getFunctionName(reference)) {
    case "workspaces:overview":
      return {
        ...fixture.overview,
        deletionPending: fixture.deletionPending,
        ...(fixture.billingStatus ? { billing: { status: fixture.billingStatus, stripeCustomerId: "cus_fixture", seatQuantity: 1, currentPeriodEnd: Date.UTC(2026, 11, 20) } } : {}),
        ...(fixture.failedRenewal ? { billing: { status: "past_due", stripeCustomerId: "cus_fixture" } } : {}),
        policy: {
          ...fixture.overview.policy,
          enterprise: fixture.enterprise,
          maxRetentionDays: fixture.enterprise ? 365 : fixture.failedRenewal || fixture.billingStatus === "trialing" ? 90 : 30,
          tier: fixture.failedRenewal || fixture.billingStatus === "trialing" ? "team" : fixture.overview.policy.tier,
        },
      };
    case "workspaces:list":
      return [
        {
          id: "workspace_fixture",
          name: "Platform engineering",
          organizationId: "org_fixture",
        },
      ];
    case "personal:preferences":
      return {
        timezone: "UTC",
        weekStartsOn: "monday",
        defaultRange: "all",
        notificationBudgets: true,
        notificationCoverage: true,
      };
    case "personal:dashboardHistory":
    case "personal:dashboardLatest": {
      const result = readDashboardFixture();
      if (!result || result instanceof Error) return result;
      const history = getFunctionName(reference) === "personal:dashboardHistory";
      const empty = fixture.dashboardState !== "ready";
      return {
        ...result,
        workspaceId: fixture.overview.workspace.id,
        detailCount: empty ? 0 : history ? 2 : 1,
        analysis: history && !empty ? result.analysis : {
          input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, other: empty ? 0 : 48_200_000,
          errors: 0, pricedCost: 0, pricedTokens: 0, reported: 0, estimated: 0, equivalent: 0, uncertain: 0,
          gaps: empty ? [] : [{ day: "2026-09-30", source: "devin", provider: "cognition", model: "swe-2.1", missing: true, totalTokens: 48_200_000 }],
        },
        current: {
          ...result.current,
          startDay: history ? "2026-09-01" : "2026-09-30",
          endDay: history ? "2026-09-29" : "2026-09-30",
          totalTokens: empty ? 0 : history ? 200_000_000 : 48_200_000,
          costMicros: history ? result.current.costMicros : null,
          requests: history ? result.current.requests : 0,
          activeDays: empty ? 0 : 1, recordedDays: empty ? 0 : 1,
          costTrackedDays: history ? result.current.costTrackedDays : 0,
          recordedRows: empty ? 0 : history ? 2 : 1,
          costTrackedRows: history ? result.current.costTrackedRows : 0,
        },
        trend: history ? result.trend.slice(0, 1) : result.trend.slice(1),
        models: history ? result.models.slice(0, 1) : result.models.slice(1),
        modelCount: empty ? 0 : 1,
        sources: history ? [] : result.sources,
        sourceCount: empty || history ? 0 : 1,
      };
    }
    case "personal:dashboard":
      return readDashboardFixture();
    case "personal:overviewUpdates":
      return {
        notices: [{ id: "notice", title: "Sync needs attention", createdAt: 1789426800000, kind: "coverage" }],
        devices: [{ id: "my-device", name: "Work laptop", failed: true }],
        budgets: [{ id: "track", name: "Monthly engineering", source: "Tracked", thresholdPercent: 80,
          limitMicros: 12_000_000, observedMicros: 11_000_000, month: new Date().toISOString().slice(0, 7), currency: "USD" }],
      };
    case "personal:summary":
      return {
        stats: {
          totalTokens: 104_882_412_911,
          totalCostMicros: 28_938_140_000,
          activeDays: 243,
          deviceCount: 3,
          firstDay: "2024-02-11",
          sessionCoverage: "partial",
          sources: ["claude", "codex", "cursor", "devin"],
        },
        models: ["claude-opus-4-6", "gpt-5.6-sol", "claude-sonnet-4-6", "swe-2.1"].map(
          (model, i) => ({ _id: String(i), model }),
        ),
      };
    case "personal:savedViews":
      return [];
    case "finance:summary":
      return {
        explanation:
          "Estimated, reported and billed amounts are separate views, not amounts to add together.",
        totals: [
          {
            _id: "total",
            basis: "reported",
            currency: "USD",
            amountMicros: 948_450_000,
          },
          { _id: "euro", basis: "billed", currency: "EUR", amountMicros: 15_000_000 },
        ],
      };
    case "finance:reconciliation":
      return {
        status: "needs_review",
        billedMicros: 980_000_000,
        reportedMicros: 948_450_000,
        differenceMicros: 31_550_000,
        note: "Subscriptions and credits can explain differences. Review the invoice evidence.",
      };
    case "budgets:list":
      return [
        {
          _id: "budget_1",
          name: "September research",
          observedMicros: 748_000_000,
          limitMicros: 1_000_000_000,
          currency: "USD",
          source: "tracked",
          basis: "estimated",
          thresholdPercent: 80,
          enabled: true,
          evaluatedAt: 1789426800000,
          lastEvaluatedMonth: new Date().toISOString().slice(0, 7),
        },
      ];
    default:
      return [];
  }
}

vi.mock("convex/react", () => ({
  Authenticated: ({ children }: { children: React.ReactNode }) => children,
  AuthLoading: () => null,
  Unauthenticated: () => null,
  useAction: () => vi.fn(),
  useMutation: () => vi.fn(),
  useQuery: readFixtureQuery,
  useQueries: (queries: Record<string, { query: Parameters<typeof getFunctionName>[0] }>) =>
    Object.fromEntries(Object.entries(queries).map(([key, { query }]) => [key, readFixtureQuery(query)])),
  usePaginatedQuery: (reference: Parameters<typeof getFunctionName>[0], args: unknown) => {
    const name = getFunctionName(reference);
    if (name === "workspaces:teamCandidates") fixture.candidateQuery(args);
    if (name === "workspaces:teamMembers") return { results: fixture.roster, status: "Exhausted", loadMore: vi.fn() };
    const results =
      name === "personal:usage"
        ? [{
            _id: "devin-row",
            day: "2026-09-14",
            model: "swe-2.1",
            source: "devin",
            totalTokens: 12_345,
            costMicros: 0,
            costBasis: "unknown",
            requests: 0,
          }, {
            _id: "included-row",
            day: "2026-09-14",
            model: "included-example",
            source: "codex",
            totalTokens: 67,
            costMicros: 0,
            costBasis: "reported",
            requests: 1,
          }, {
            _id: "legacy-row",
            day: "2026-09-14",
            model: "legacy-example",
            source: "telemetry",
            totalTokens: 28,
            costMicros: 750,
            costBasis: "unknown",
            requests: 2,
          }, ...[
            "claude-opus-4-6",
            "gpt-5.6-sol",
            "claude-sonnet-4-6",
            "gemini-2.5-pro",
            "gpt-5.6-sol",
            "claude-opus-4-6",
          ].map((model, i) => ({
            _id: String(i),
            day: "2026-09-14",
            model,
            source: i % 2 ? "codex" : "claude",
            totalTokens: 1_860_331 + i * 220_000,
            costMicros: 8_250_000 + i * 1_250_000,
            costBasis: "estimated",
            requests: 14 + i,
          }))]
        : name === "providerUsage:history"
          ? fixture.providerRows
          : name === "workspaces:members"
          ? [
              {
                id: "member_1",
                userId: "user_fixture",
                name: "Alex Chen",
                email: "alex@example.com",
                role: "owner",
                status: "active",
                source: "workos",
              },
            ]
          : name === "savings:list"
            ? [
                { _id: "s1", title: "Cache", state: "measuring", potentialMicros: 15_000_000, currency: "USD", evidence: "Invoice 1" },
                { _id: "s2", title: "Retries", state: "approved", potentialMicros: 20_000_000, currency: "USD", evidence: "Invoice 2" },
                { _id: "s3", title: "Unused plan", state: "dismissed", potentialMicros: 9_000_000, currency: "USD", evidence: "Invoice 3" },
                { _id: "s4", title: "Routing", state: "verified", potentialMicros: 30_000_000, currency: "USD", evidence: "Invoice 4", baseline: "September bill", resultEvidence: "October bill", observedMicros: 25_000_000 },
                { _id: "s5", title: "Batch", state: "proposed", potentialMicros: 7_000_000, currency: "EUR", evidence: "Invoice 5" },
              ]
          : name === "finance:entries"
            ? [
                {
                  _id: "entry_1",
                  day: "2026-09-14",
                  provider: "anthropic",
                  account: "Production",
                  basis: "reported",
                  amountMicros: 948_450_000,
                  currency: "USD",
                  kind: "usage",
                  source: "provider",
                  projectId: "project_201",
                  projectName: "Assigned outside first page",
                },
                {
                  _id: "entry_2", day: "2026-09-14", provider: "openai", account: "Research",
                  basis: "billed", amountMicros: 15_000_000, currency: "EUR", kind: "usage",
                  source: "manual", externalKey: "manual:bill-2", note: "Research allocation",
                },
              ]
            : [];
    return {
      results:
        name === "workspaces:teamCandidates"
          ? fixture.candidateResults
          : name === "workspaces:projects"
            ? fixture.projectResults
            : results,
      status:
        name === "workspaces:teamCandidates"
          ? fixture.candidateStatus
          : name === "workspaces:projects"
            ? fixture.projectStatus
            : "Exhausted",
      loadMore: vi.fn(),
    };
  },
}));

describe("workspace product surfaces", () => {
  test("free workspace opens the overview without showing paid connections", () => {
    fixture.enterprise = false;
    const html = renderToStaticMarkup(<Workspace />);
    expect(html).toContain("Free workspace");
    expect(html).toContain('aria-label="Period totals"');
    expect(html).toContain("248.2M");
    expect(html).toContain("$48.25");
    expect(html).toContain("+24.1%");
    expect(html).toContain("2 / 3 usage rows");
    expect(html).toContain("Daily usage and spend");
    expect(html).toContain("Token mix");
    expect(html).toContain("Cost / 1M tokens");
    expect(html).toContain("$0.241");
    expect(html).toContain("Change on 1 matched day");
    expect(html).toContain("Reported errors");
    expect(html).toContain("Monthly engineering");
    expect(html).toContain("Threshold reached");
    expect(html).toContain("Rank models by");
    expect(html).toContain("Rank sources by");
    expect(html).toContain("Previous period");
    expect(html).toContain("Next period");
    expect(html).toContain("Custom");
    expect(html).toContain("Usage by source");
    expect(html).toContain("Provider charges");
    expect(html).toContain('aria-current="page"');
    expect(html).toContain("Personal workspace");
    expect(html).not.toContain("tab=connections");
    expect(html).not.toContain("credential");
  });
  test("carries dashboard model and source drill-downs into History and its export", () => {
    const overview = renderToStaticMarkup(<Workspace />);
    expect(overview).toContain("from=2026-09-01&amp;through=2026-09-30&amp;model=swe-2.1#usage-history");
    expect(overview).toContain("from=2026-09-01&amp;through=2026-09-30&amp;source=devin#usage-history");
    expect(overview).toContain("from=2026-09-01&amp;through=2026-09-30&amp;section=provider-usage#provider-usage");
    expect(overview).toContain("Export NDJSON");
    expect(overview).toContain("Export CSV");
    expect(overview).toContain("from=2026-09-30&amp;through=2026-09-30&amp;model=swe-2.1&amp;source=devin#usage-history");
    const history = renderToStaticMarkup(<Workspace tab="Usage" usageFilters={{
      from: "2026-09-01", through: "2026-09-30", model: "swe-2.1", source: "devin",
    }} />);
    expect(history).toContain("dataset=daily&amp;from=2026-09-01&amp;through=2026-09-30&amp;model=swe-2.1&amp;source=devin");
    expect(history).toMatch(/<option value="devin" selected="">/);
    expect(history).toContain("model=swe-2.1&amp;source=devin&amp;format=csv");
    expect(workspaceRoute({ tab: "usage", from: "2026-09-01", through: "2026-09-30", section: "provider-usage" }).href)
      .toBe("/workspace?tab=usage&from=2026-09-01&through=2026-09-30&section=provider-usage#provider-usage");
  });
  test("offers spreadsheets only for supported export types", () => {
    const html = renderToStaticMarkup(<Workspace tab="Settings" />);
    expect(html).toContain("dataset=models&amp;format=csv");
    expect(html).not.toContain("dataset=telemetry&amp;format=csv");
    expect(html).toContain("Download Telemetry as NDJSON");
  });
  test("groups workspace navigation while hiding sections the current role cannot use", () => {
    const access = fixture.overview.capabilities["finance:read"];
    try {
      fixture.overview.capabilities["finance:read"] = false;
      const html = renderToStaticMarkup(<Workspace />);
      expect(html).toContain('aria-label="Collapse sidebar"');
      expect(html).toContain('aria-label="Workspace sections"');
      expect(html).toContain('aria-label="Analytics"');
      expect(html).toContain('href="/workspace?tab=teams"');
      expect(html).not.toContain('href="/workspace?tab=usage"');
      expect(html).toContain("Latest unread notifications");
      expect(html).toContain("Sync needs attention");
      expect(html).not.toContain("Monthly engineering");
      expect(html).not.toContain("Export CSV");
      expect(renderToStaticMarkup(<Workspace tab="Usage" />)).not.toContain("Model pricing");
      expect(html).not.toContain('href="/workspace/gateway"');
    } finally {
      fixture.overview.capabilities["finance:read"] = access;
    }
  });
  test("distinguishes pending data, an empty period, and a workspace with no usage source", () => {
    try {
      fixture.dashboardState = "loading";
      expect(renderToStaticMarkup(<Workspace />)).toContain("Loading usage overview");
      fixture.dashboardState = "error";
      const unavailable = renderToStaticMarkup(<Workspace />);
      expect(unavailable).toContain("Period analytics are unavailable");
      expect(unavailable).toContain('aria-label="Lifetime totals"');
      expect(unavailable).toContain(">Open History ");
      fixture.dashboardState = "empty";
      expect(renderToStaticMarkup(<Workspace />)).toContain("No usage in this period");
      fixture.dashboardState = "no-history";
      const noHistory = renderToStaticMarkup(<Workspace />);
      expect(noHistory).toContain("Connect your first usage source");
      expect(noHistory).not.toContain("Export NDJSON");
      fixture.overview.capabilities["collectors:self"] = false;
      const restricted = renderToStaticMarkup(<Workspace />);
      expect(restricted).toContain("Waiting for workspace usage");
      expect(restricted).not.toContain("Link a computer");
      expect(restricted).not.toContain("Connect telemetry");
    } finally {
      fixture.overview.capabilities["collectors:self"] = true;
      fixture.dashboardState = "ready";
    }
  });
  test("enterprise exposes its connections tab and form labels", () => {
    fixture.enterprise = true;
    const overview = fixture.overview as unknown as Parameters<
      typeof Teams
    >[0]["overview"];
    const html = renderToStaticMarkup(
      <>
        <Workspace />
        <Teams overview={overview} />
      </>,
    );
    expect(html).toContain("tab=connections");
    expect(html).toContain('aria-label="Workspace sections"');
    expect(html).toContain('scope="col"');
  });
  test("opens linked usage and billing sections with actions for authorized roles", () => {
    const usage = renderToStaticMarkup(<Workspace tab="Usage" />);
    expect(usage).toMatch(/href="\/workspace\?tab=usage"[^>]*aria-current="page"/);
    expect(usage).toContain('dataset=daily&amp;from=2024-01-01&amp;through=');
    expect(usage).toContain('type="date" min="2024-01-01"');
    expect(usage).toContain("Export filtered history");

    const billing = renderToStaticMarkup(<Workspace tab="Billing" billingStatus="success" />);
    expect(billing).toMatch(/href="\/workspace\?tab=billing"[^>]*aria-current="page"/);
    expect(billing).toContain("Your plan will update after payment is confirmed.");
    expect(billing).not.toContain("Start Team plan");
  });
  test("shows Team access and a recovery action after a failed renewal", () => {
    const enterprise = fixture.enterprise;
    fixture.enterprise = false;
    fixture.failedRenewal = true;
    try {
      const page = renderToStaticMarkup(<Workspace tab="Billing" billingStatus="success" />);
      expect(page).toContain("<strong>Team</strong>");
      expect(page).toContain("<strong>Past due</strong>");
      expect(page).toContain("Payment failed. Use Manage billing");
      expect(page).not.toContain("Your Team plan is active.");
      expect(page).toContain("Up to 90 days");
      expect(page).not.toContain("Start Team plan");
    } finally {
      fixture.failedRenewal = false;
      fixture.enterprise = enterprise;
    }
  });

  test("shows flat plan limits, trial dates and restart actions for the current billing state", () => {
    const enterprise = fixture.enterprise;
    fixture.enterprise = false;
    try {
      fixture.billingStatus = "trialing";
      const trial = renderToStaticMarkup(<Workspace tab="Billing" />);
      expect(trial).toContain("Trial ends");
      expect(trial).toContain("Dec 20, 2026");
      expect(trial).toContain("Member limit");
      expect(trial).not.toContain("Billed seats");
      expect(renderToStaticMarkup(<Workspace tab="Settings" />)).toContain('min="1" max="90"');
      fixture.billingStatus = "incomplete";
      const incomplete = renderToStaticMarkup(<Workspace tab="Billing" billingStatus="success" />);
      expect(incomplete).toContain("Checkout needs another payment step.");
      expect(incomplete).not.toContain("Awaiting confirmation");
      expect(incomplete).not.toContain("Start Team plan");
      fixture.billingStatus = "canceled";
      const canceled = renderToStaticMarkup(<Workspace tab="Billing" billingStatus="success" />);
      expect(canceled).toContain("Start Team plan");
      expect(canceled).not.toContain("Dec 20, 2026");
      fixture.deletionPending = true;
      const pending = renderToStaticMarkup(<Workspace tab="Billing" />);
      expect(pending).toContain("Review account deletion");
      expect(pending).toContain("Manage billing");
      expect(pending).not.toContain("Start Team plan");
    } finally {
      fixture.billingStatus = "";
      fixture.deletionPending = false;
      fixture.enterprise = enterprise;
    }
  });

  test("keeps a longer retention setting available on a downgraded workspace", () => {
    const enterprise = fixture.enterprise;
    fixture.enterprise = false;
    fixture.overview.workspace.retentionDays = 90;
    try {
      const settings = renderToStaticMarkup(<Workspace tab="Settings" />);
      expect(settings).toContain("Keep 90 days");
      expect(settings).toContain("Keep the existing period or choose 1–30 days.");
      expect(settings).not.toContain('<option value="31">31</option>');
    } finally {
      fixture.overview.workspace.retentionDays = 30;
      fixture.enterprise = enterprise;
    }
  });

  test("ledger keeps existing assignments visible without rendering project pickers on every row", () => {
    const page = renderToStaticMarkup(<Workspace tab="Ledger" />);
    expect(page).toContain("Assigned outside first page");
    expect(page).toContain('aria-label="Change project for anthropic on 2026-09-14, Assigned outside first page"');
    expect(page).not.toContain('aria-label="Project key prefix"');
    const overview = {
      ...fixture.overview,
      capabilities: { ...fixture.overview.capabilities, "finance:manage": false },
    } as unknown as Parameters<typeof Ledger>[0]["overview"];
    const readOnly = renderToStaticMarkup(<Ledger overview={overview} />);
    expect(readOnly).toContain("Assigned outside first page");
    expect(readOnly).not.toContain("Change project");
  });

  test("ledger supports CSV export, currency comparison and correction of manual records only", () => {
    const page = renderToStaticMarkup(<Workspace tab="Ledger" />);
    expect(page).toContain("dataset=ledger&amp;format=csv");
    expect(page).toContain("Compare currency");
    expect(page).toContain("Record ID · bill-2");
    expect(page).toContain("Research allocation");
    expect(page).toContain("Edit openai record");
    expect(page).not.toContain("Edit anthropic record");
    const overview = {
      ...fixture.overview,
      capabilities: { ...fixture.overview.capabilities, "finance:manage": false, "data:export": false },
    } as unknown as Parameters<typeof Ledger>[0]["overview"];
    const readOnly = renderToStaticMarkup(<Ledger overview={overview} />);
    expect(readOnly).not.toContain("Edit openai record");
    expect(readOnly).not.toContain("dataset=ledger");
  });

  test("monthly budget exposes current headroom and restricts editing to managers", () => {
    const page = renderToStaticMarkup(<Budgets editable />);
    expect(page).toContain("$252.00 remaining");
    expect(page).toContain("Edit September research");
    expect(page).toContain("Unpriced usage is excluded");
    expect(renderToStaticMarkup(<Budgets editable={false} />)).not.toContain("Edit September research");
  });

  test("savings separates open potential by currency and excludes dismissed and verified actions", () => {
    const page = renderToStaticMarkup(<Workspace tab="Savings" />);
    expect(page).toContain("Savings by currency");
    expect(page).toContain("$35.00");
    expect(page).toContain("€7.00");
    expect(page).toContain("$25.00");
    expect(page).toContain("Baseline · September bill");
    expect(page).toContain("Result · October bill");
    expect(page).not.toContain('<option value="verified">');
  });

  test("team management opens the active team and explains empty membership states", () => {
    const overview = fixture.overview as unknown as Parameters<
      typeof Teams
    >[0]["overview"];
    const html = renderToStaticMarkup(<Teams overview={overview} />);
    expect(html).toContain('aria-pressed="true"');
    expect(html).toContain("Edit team settings");
    expect(html).toContain("This team has no active members yet.");
    expect(html).toContain("Invitations will appear here after you send one.");
    expect(html).toContain("Projects &amp; cost centers");
  });
  test("team assignment controls follow the team's management capabilities", () => {
    const overview = {
      ...fixture.overview,
      capabilities: {
        ...fixture.overview.capabilities,
        "teams:manage": false,
      },
    } as unknown as Parameters<typeof Teams>[0]["overview"];
    const html = renderToStaticMarkup(<Teams overview={overview} />);
    expect(html).not.toContain("Add to team");

    const managerOnly = {
      ...fixture.overview,
      capabilities: {
        ...fixture.overview.capabilities,
        "members:manage": false,
        "teams:manage": true,
      },
    } as unknown as Parameters<typeof Teams>[0]["overview"];
    fixture.roster = [
      { _id: "r1", userId: "user_fixture", name: "Ada", manager: true, joinedAt: 1 },
      { _id: "r2", userId: "user_member", name: "Lin", manager: false, joinedAt: 2 },
    ];
    const readOnly = { ...managerOnly, teams: [managerOnly.teams[1]] };
    const readOnlyHtml = renderToStaticMarkup(<Teams overview={readOnly} />);
    expect(fixture.candidateQuery).toHaveBeenLastCalledWith("skip");
    expect(readOnlyHtml).toContain("Only this team’s managers");
    expect(readOnlyHtml).not.toContain("Add to team");
    expect(readOnlyHtml).not.toContain("Remove from team");
    fixture.candidateResults = [
      {
        userId: "user_candidate",
        name: "Priya Shah",
        email: "priya@example.com",
      },
    ];
    const managerHtml = renderToStaticMarkup(<Teams overview={managerOnly} />);
    expect(fixture.candidateQuery).toHaveBeenLastCalledWith({ teamId: "team_platform" });
    expect(managerHtml).toContain("Remove Lin from Platform");
    expect(managerHtml).not.toContain("Remove Ada from Platform");
    expect(managerHtml).toContain("Add to team");
    expect(managerHtml).not.toContain("Team manager");
    expect(managerHtml).toContain("Priya Shah · priya@example.com");
    fixture.candidateResults = [];
    fixture.roster = [];
  });
  test("project pages and sparse team-candidate pages keep pagination available", () => {
    fixture.projectStatus = "CanLoadMore";
    fixture.projectResults = [
      {
        _id: "project_research",
        name: "Research portal",
        key: "research",
        costCenter: "R&D",
        teamId: "team_platform",
      },
    ];
    fixture.candidateStatus = "CanLoadMore";
    fixture.candidateResults = [];
    const overview = fixture.overview as unknown as Parameters<
      typeof Teams
    >[0]["overview"];
    const html = renderToStaticMarkup(<Teams overview={overview} />);
    expect(html).toContain("Research portal");
    expect(html).toContain("No eligible members on this page; load more below");
    expect(html.match(/>Load more<\/button>/g)).toHaveLength(2);
    fixture.projectStatus = "Exhausted";
    fixture.projectResults = [];
    fixture.candidateStatus = "Exhausted";
  });
  test("archived teams are absent from invite options and projects expose an edit lifecycle", () => {
    const overview = fixture.overview as unknown as Parameters<
      typeof Teams
    >[0]["overview"];
    const inviteHtml = renderToStaticMarkup(<Teams overview={overview} />);
    expect(inviteHtml).toContain('<option value="team_platform">Platform</option>');
    expect(inviteHtml).toContain('<option value="team_product">Product</option>');
    expect(inviteHtml).not.toContain('<option value="team_archived">');

    fixture.projectResults = [
      {
        _id: "project_editable",
        name: "Research portal",
        key: "research",
        costCenter: "R&D",
        teamId: "team_platform",
      },
    ];
    const projectHtml = renderToStaticMarkup(<Teams overview={overview} />);
    expect(projectHtml).toContain("Edit or archive");
    expect(projectHtml).toContain("Archive this project");
    expect(projectHtml).toContain("Team: Platform");
    expect(projectHtml).toContain("Save project");
    expect(projectHtml).not.toContain('<option value="team_archived">');
    fixture.projectResults = [];
  });
  test("archived project team history is visible but cannot be reassigned from the picker", () => {
    fixture.projectResults = [
      {
        _id: "project_archived_team",
        name: "Legacy service",
        key: "legacy",
        costCenter: "R&D",
        teamId: "team_archived",
      },
    ];
    const overview = fixture.overview as unknown as Parameters<
      typeof Teams
    >[0]["overview"];
    const html = renderToStaticMarkup(<Teams overview={overview} />);
    expect(html).toContain("Team: Archived team (archived)");
    expect(html).toContain('value="keep-archived:team_archived"');
    expect(html).toContain("Keep current: Archived team (archived)");
    expect(html).not.toContain('<option value="team_archived">');
    expect(html).toContain('<option value="team_platform">Platform</option>');
    fixture.projectResults = [];
  });
  test("finance-only users can inspect projects but cannot edit their lifecycle", () => {
    fixture.projectResults = [
      {
        _id: "project_finance_readonly",
        name: "Finance report",
        key: "finance-report",
        costCenter: "Finance",
        teamId: "team_platform",
      },
    ];
    const overview = {
      ...fixture.overview,
      capabilities: {
        ...fixture.overview.capabilities,
        "members:manage": false,
        "teams:manage": false,
        "finance:read": true,
      },
    } as unknown as Parameters<typeof Teams>[0]["overview"];
    const html = renderToStaticMarkup(<Teams overview={overview} />);
    expect(html).toContain("Finance report");
    expect(html).toContain("Team: Platform");
    expect(html).not.toContain("Edit or archive");
    expect(html).not.toContain("Archive this project");
    expect(html).not.toContain("Save project");
    fixture.projectResults = [];
  });
  test("project and candidate initial loading states do not look empty", () => {
    fixture.projectStatus = "LoadingFirstPage";
    fixture.candidateStatus = "LoadingFirstPage";
    const overview = fixture.overview as unknown as Parameters<
      typeof Teams
    >[0]["overview"];
    const html = renderToStaticMarkup(<Teams overview={overview} />);
    expect(html).toContain("Loading projects…");
    expect(html).toContain("Loading eligible members…");
    expect(html).not.toContain(
      "Add a project to connect teams with cost centers.",
    );
    fixture.projectStatus = "Exhausted";
    fixture.candidateStatus = "Exhausted";
  });
  test("renders representative light/dark layout fixtures when explicitly requested", () => {
    const directory = process.env.USAGEMAX_VISUAL_DIR;
    if (!directory) return;
    const css = readFileSync(
      new URL("./workspace.module.css", import.meta.url),
      "utf8",
    ).replaceAll(/:global\(([^)]+)\)/g, "$1");
    const globals = readFileSync(
      new URL("../app/globals.css", import.meta.url),
      "utf8",
    ).replace('@import "tailwindcss";', "");
    const themes = readFileSync(
      new URL("../app/themes.css", import.meta.url),
      "utf8",
    );
    fixture.enterprise = true;
    // Deliberately synthetic presentation fixture; no auth bypass or fixture route ships.
    const overview = fixture.overview as unknown as Parameters<
      typeof Teams
    >[0]["overview"];
    const markup = renderToStaticMarkup(
      <>
        <div className="shell workspace">
          <Workspace tab="Usage" />
        </div>
        <div className="shell body">
          <Teams overview={overview} />
          <Ledger overview={overview} />
          <Budgets editable />
        </div>
      </>,
    );
    for (const theme of ["light", "dark"])
      writeFileSync(
        `${directory}/${theme}.html`,
        `<!doctype html><html data-theme="${theme}"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>UsageMax layout fixture — ${theme}</title><style>${globals}\n${themes}\n${css}\n:root{--font-sans:Arial,sans-serif;--font-mono:monospace}</style><body><p style="padding:12px 48px">Layout fixture · synthetic data · no live actions</p>${markup}</body></html>`,
      );
    expect(markup).toContain("September research");
  });

  test("renders provider-reported meters in separate dashboard columns", () => {
    const markup = renderToStaticMarkup(<Workspace tab="Usage" />);
    expect(markup).toContain('id="provider-usage"');
    expect(markup).toMatch(/<th scope="col">Tokens<\/th><th scope="col">ACUs<\/th><th scope="col">Prompt credits<\/th><th scope="col">Flex credits<\/th>/);
    expect(markup).toMatch(/Devin · engineering.*?<\/small><\/td><td>—<\/td><td>12\.25<\/td>/);
    expect(markup).toMatch(/Cursor · platform.*?<\/small><\/td><td>120,450<\/td><td>—<\/td>/);
    expect(markup).toMatch(/Windsurf \/ Devin Desktop · research.*?<\/small><\/td><td>—<\/td><td>—<\/td><td>82<\/td><td>4\.5<\/td>/);
    expect(markup).toMatch(/<dt>Prompt credits<\/dt><dd>82<\/dd>.*?<dt>Flex credits<\/dt><dd>4\.5<\/dd>/);
    expect(markup).toContain("$0.00075");
    expect(markup).toContain("Devin CLI and Local setup");
  });

  test("shows Devin model counts, reported zero, and amounts with an unknown basis", () => {
    const markup = renderToStaticMarkup(<Workspace tab="Usage" />);
    expect(markup).toContain("Model pricing");
    expect(markup).toContain("8 of 9 rows with costs");
    expect(markup).toContain('<option value="devin">Devin CLI / Local</option>');
    expect(markup).toMatch(/swe-2\.1<small>Devin CLI \/ Local<\/small><\/td><td>12,345<\/td><td>—<\/td><td>Unknown<\/td>/);
    expect(markup).toMatch(/included-example<small>codex<\/small><\/td><td>67<\/td><td>\$0\.00<\/td><td>Reported<\/td>/);
    expect(markup).toMatch(/legacy-example<small>telemetry<\/small><\/td><td>28<\/td><td>\$0\.00075<\/td><td>Unknown<\/td>/);
    expect(markup).toContain("<dd>$0.00075<small>Unknown</small></dd>");
    expect(markup).toMatch(/<strong>swe-2\.1<\/strong>.*?<dt>Tokens<\/dt><dd>12,345<\/dd>.*?<dt>Tracked cost<\/dt><dd>Unknown<\/dd>/);
  });
});
