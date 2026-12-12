// @vitest-environment node
import { renderToStaticMarkup } from "react-dom/server";
import type { AnchorHTMLAttributes } from "react";
import { getFunctionName } from "convex/server";
import { afterEach, describe, expect, test, vi } from "vitest";
import { AccountView } from "./account-view";
import { AutomaticSync, PairingCommand, type Launcher } from "./account-collector";

const fixture = vi.hoisted(() => ({
  changes: {} as Record<string, unknown>,
  account: {
    user: { name: "Ada", email: "ada@example.com", avatarUrl: null },
    workspace: { id: "workspace_ada", name: "Ada", kind: "personal", role: "owner" },
    capabilities: {
      "workspace:delete": true,
      "profile:manage": true,
      "collectors:manage": true,
      "collectors:self": true,
      "data:export": true,
      "audit:read": false,
    },
    profile: {
      handle: "ada",
      displayName: "Ada",
      bio: "",
      avatarUrl: null,
      isPublic: false,
      isVerified: false,
    },
    collectors: [],
    connectedSources: [],
    coverage: null,
    deletionRequest: {
      requestedAt: 1,
      scheduledFor: 2,
      canCancel: true,
      subscriptionStillOpen: true,
      waitingForBillingCancellation: true,
      billingCancellationConfirmed: false,
      billingPortalAvailable: true,
    },
  },
}));

vi.mock("next/link", () => ({
  default: (props: AnchorHTMLAttributes<HTMLAnchorElement>) => <a {...props} />,
}));
vi.mock("@workos-inc/authkit-nextjs/components", () => ({
  useAuth: () => ({ signOut: vi.fn() }),
}));
vi.mock("convex/react", () => ({
  AuthLoading: () => null,
  Authenticated: ({ children }: { children: React.ReactNode }) => children,
  Unauthenticated: () => null,
  useAction: () => vi.fn(),
  useMutation: () => vi.fn(),
  useQuery: (reference: Parameters<typeof getFunctionName>[0] | "skip") =>
    reference === "skip"
      ? undefined
      : getFunctionName(reference) === "account:current"
        ? { ...fixture.account, ...fixture.changes }
        : undefined,
  usePaginatedQuery: () => ({ results: [], status: "LoadingFirstPage", loadMore: vi.fn() }),
}));

describe("account deletion billing hold", () => {
  test("explains the pause and links to billing without implying deletion is complete", () => {
    const html = renderToStaticMarkup(<AccountView />);
    expect(html).toContain("Deletion is paused until billing is resolved.");
    expect(html).toContain("UsageMax will not cancel the subscription for you.");
    expect(html).toContain('action="/api/billing/portal?flow=account&amp;workspace=workspace_ada"');
    expect(html).toContain(">Manage billing</button>");
    expect(html).toContain("Cancel deletion and restore collectors");
    expect(html).toContain("Device linking and uploads are paused.");
    expect(html).not.toContain("Generate link command");
    expect(html).not.toContain("Create API key");
    expect(html).not.toContain("Make public");
    expect(html).not.toContain("Hard deletion is scheduled");
  });
  test("does not offer to restore an account after data erasure starts", () => {
    fixture.account.deletionRequest.canCancel = false;
    try {
      const html = renderToStaticMarkup(<AccountView />);
      expect(html).toContain("Account erasure has started and can no longer be canceled.");
      expect(html).not.toContain("Cancel deletion and restore collectors");
      expect(html).not.toContain("seven-day recovery window");
    } finally {
      fixture.account.deletionRequest.canCancel = true;
    }
  });
  test("surfaces unresolved billing before the deletion deadline", () => {
    fixture.account.deletionRequest.waitingForBillingCancellation = false;
    try {
      const html = renderToStaticMarkup(<AccountView />);
      expect(html).toContain("Scheduling deletion does not cancel your subscription.");
      expect(html).toContain('href="/workspace?tab=billing"');
      expect(html).toContain("seven-day recovery window");
    } finally {
      fixture.account.deletionRequest.waitingForBillingCancellation = true;
    }
  });
  test("reports cancellation confirmation as still in progress", () => {
    fixture.account.deletionRequest.waitingForBillingCancellation = false;
    fixture.account.deletionRequest.billingCancellationConfirmed = true;
    const html = renderToStaticMarkup(<AccountView />);
    expect(html).toContain("Billing is canceled or inactive.");
    expect(html).toContain("Account deletion is still in progress");
    expect(html).not.toContain('action="/api/billing/portal?flow=account');
    fixture.account.deletionRequest.waitingForBillingCancellation = true;
    fixture.account.deletionRequest.billingCancellationConfirmed = false;
  });
});

describe("computer pairing and sync diagnostics", () => {
  afterEach(() => { fixture.changes = {}; });

  const command = ({
    runner = "npm", status, now = 1,
  }: { runner?: Launcher; status?: Parameters<typeof PairingCommand>[0]["status"]; now?: number }) =>
    renderToStaticMarkup(<PairingCommand runner={runner} code="UMX-TEST" expiresAt={20}
      now={now} status={status} copied={false} copy={vi.fn()} />);

  test("offers the documented one-shot commands and installs scheduling from a persistent location", () => {
    expect(command({})).toContain("npx --yes usagemax link UMX-TEST");
    expect(command({ runner: "Bun" })).toContain("bunx usagemax link UMX-TEST");
    expect(command({ runner: "Installed" })).toContain(">usagemax link UMX-TEST<");
    const schedule = renderToStaticMarkup(<AutomaticSync runner="npm" />);
    expect(schedule).toContain("npm install -g usagemax");
    expect(schedule).toContain(">usagemax service install<");
    expect(schedule).toContain(">usagemax service status<");
    expect(schedule).not.toContain("npx");
  });

  test("hides expired, cancelled and consumed codes and distinguishes a failed upload from an earlier success", () => {
    expect(command({ now: 20 })).not.toContain("UMX-TEST");
    expect(command({ status: null })).not.toContain("UMX-TEST");
    const redeemed = { createdAt: 1, expiresAt: 20, redeemedAt: 2, collectorName: "Desktop",
      firstUploadAt: 3, failedAt: undefined, failureCode: undefined, syncPhase: "complete" as const };
    const success = command({ status: redeemed, now: 21 });
    expect(success).toContain("First sync confirmed");
    expect(success).not.toContain("UMX-TEST");
    const failure = command({ status: { ...redeemed, syncPhase: "failed", failedAt: 4 } });
    expect(failure).not.toContain("First sync confirmed");
    expect(failure).toContain("npx --yes usagemax doctor --deep");
    expect(failure).not.toContain("UMX-TEST");
  });

  test("shows only unexpired links, names the affected computer, and calls out incomplete data", () => {
    fixture.changes = {
      deletionRequest: null,
      pendingLinks: [
        { id: "new", deviceName: "Travel computer", expiresAt: Date.now() + 60_000 },
        { id: "old", deviceName: "Expired computer", expiresAt: Date.now() - 1 },
      ],
      collectors: [{ id: "desktop", name: "Desktop", platform: "darwin", keyPrefix: "umx",
        lastSyncPhase: "failed", inventoryErrors: 3, inventoryTruncated: true, lastFailureAt: 100 }],
      coverage: { phase: "failed", deviceName: "Desktop", status: "partial", acceptedPartitions: 1, partitionCount: 4 },
    };
    const html = renderToStaticMarkup(<AccountView />);
    expect(html).toContain("Cancel command for Travel computer");
    expect(html).not.toContain("Expired computer");
    expect(html).toContain("Sync interrupted");
    expect(html).toContain("The inventory was truncated");
    expect(html).toContain("Inventory errors</dt><dd>3");
    expect(html).not.toContain("Parser-certified retained history");
  });

  test.each([
    ["incremental", true, 0, false, "Incremental sync complete", "Latest scan complete"],
    ["archives", true, 0, false, "Archive scan complete", "Latest scan complete"],
    ["incremental", false, 2, false, "Partial source inventory", "Partial source inventory"],
    ["incremental", true, 0, true, "Partial source inventory", "Partial source inventory"],
  ] as const)("distinguishes %s coverage from source failures (%s, %i, %s)", (mode, inventoryComplete, inventoryErrors, inventoryTruncated, scan, device) => {
    const inventory = { inventoryComplete, inventoryErrors, inventoryTruncated };
    fixture.changes = {
      deletionRequest: null,
      collectors: [{ id: "desktop", name: "Desktop", platform: "darwin", keyPrefix: "umx",
        lastSyncPhase: "complete", coverageStatus: "partial", ...inventory }],
      coverage: { phase: "complete", mode, deviceName: "Desktop", status: "partial",
        acceptedPartitions: 1, partitionCount: 1, ...inventory },
    };
    const html = renderToStaticMarkup(<AccountView />);
    expect(html).toContain(`<dt>Status</dt><dd>${scan}</dd>`);
    expect(html).toContain(`Sync details <span>${device}</span>`);
    expect(html).not.toContain("Parser-certified retained history");
    if (inventoryComplete && !inventoryTruncated) expect(html).not.toContain("Partial source inventory");
  });

  test("suppresses public visibility controls and pairing steps for a read-only company workspace", () => {
    fixture.changes = {
      deletionRequest: null,
      workspace: { ...fixture.account.workspace, kind: "organization" },
      capabilities: { "profile:manage": true },
    };
    const html = renderToStaticMarkup(<AccountView />);
    expect(html).toContain("Edit profile");
    expect(html).toContain("Ask a workspace administrator");
    expect(html).toContain("Read-only access to collectors");
    expect(html).not.toContain("sync --full");
    expect(html).not.toContain("doctor --deep");
    expect(html).not.toContain("Make public");
    expect(html).not.toContain("Generate link command");
    expect(html).not.toContain("First sync confirmed");
  });
});
