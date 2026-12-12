import { getFunctionName } from "convex/server";
import { beforeEach, expect, test, vi } from "vitest";
import { POST as checkout } from "./route";
import { POST as portal } from "../portal/route";

const { fetchQuery, stripeClient, portalSession, listSessions, checkoutSession } = vi.hoisted(() => ({
  fetchQuery: vi.fn(),
  stripeClient: vi.fn(),
  portalSession: vi.fn(),
  listSessions: vi.fn(),
  checkoutSession: vi.fn(),
}));
vi.mock("@workos-inc/authkit-nextjs", () => ({
  withAuth: async () => ({ user: { id: "user_fixture" }, accessToken: "session-fixture" }),
}));
vi.mock("convex/nextjs", () => ({ fetchQuery, fetchMutation: vi.fn() }));
vi.mock("@/lib/stripe", () => ({
  stripeClient, stripePriceId: () => "price_fixture", appOrigin: () => "https://usagemax.com",
}));

const request = (path: string) => new Request(`https://usagemax.com/api/billing/${path}`, { method: "POST" });
const overview = {
  workspace: { id: "workspace_one" },
  capabilities: { "billing:manage": true, "billing:read": true },
  policy: { tier: "free" },
  billing: { stripeCustomerId: "cus_one", status: "inactive" },
};

beforeEach(() => {
  vi.resetAllMocks();
  fetchQuery.mockResolvedValue(overview);
  stripeClient.mockReturnValue({
    billingPortal: { sessions: { create: portalSession } },
    checkout: { sessions: { list: listSessions, create: checkoutSession } },
  });
});

test("checkout uses one authenticated workspace snapshot and a flat subscription", async () => {
  listSessions.mockResolvedValue({ data: [] });
  checkoutSession.mockResolvedValue({ url: "https://checkout.stripe.com/test" });
  const result = await checkout(request("checkout?workspace=workspace_one"));
  expect(result.status).toBe(303);
  expect(result.headers.get("location")).toBe("https://checkout.stripe.com/test");
  expect(fetchQuery).toHaveBeenCalledOnce();
  const [reference, args, options] = fetchQuery.mock.calls[0];
  expect(getFunctionName(reference)).toBe("workspaces:overview");
  expect(args).toEqual({ section: "billing" });
  expect(options).toEqual({ token: "session-fixture" });
  expect(checkoutSession.mock.calls[0][0]).toMatchObject({
    customer: "cus_one", client_reference_id: "workspace_one",
    line_items: [{ price: "price_fixture", quantity: 1 }],
  });
});

test.each([
  { policy: { tier: "enterprise" } },
  { policy: { tier: "team" } },
  { billing: { status: "incomplete" } },
  { billing: { status: "past_due" } },
  { billing: { status: "paused" } },
  { billing: { status: "unpaid" } },
])("blocks duplicate checkout when the workspace already has a plan or a pending payment (%o)", async (fields) => {
  fetchQuery.mockResolvedValue({ ...overview, ...fields });
  const result = await checkout(request("checkout"));
  expect(result.status).toBe(409);
  expect(await result.json()).toEqual({ error: "billing_already_started" });
  expect(stripeClient).not.toHaveBeenCalled();
});

test("deletion pauses checkout while retaining the portal for cancellation", async () => {
  fetchQuery.mockResolvedValue({ ...overview, deletionPending: true });
  const result = await checkout(request("checkout?flow=workspace"));
  expect(result.headers.get("location")).toContain("billing=account_deletion_pending");
  expect(stripeClient).not.toHaveBeenCalled();
  portalSession.mockResolvedValue({ url: "https://billing.stripe.com/test" });
  const open = await portal(request("portal?flow=account&workspace=workspace_one"));
  expect(open.status).toBe(303);
  expect(portalSession).toHaveBeenCalledWith({
    customer: "cus_one", return_url: "https://usagemax.com/account?billing=manage#account-billing",
  });
});

test("a stale browser tab cannot start or manage another workspace's subscription", async () => {
  for (const submit of [checkout, portal]) {
    const result = await submit(request("billing?workspace=workspace_two"));
    expect(result.status).toBe(409);
    expect(await result.json()).toEqual({ error: "billing_workspace_changed" });
  }
  expect(stripeClient).not.toHaveBeenCalled();
});

test.each(["billing:manage", "billing:read"])("requires %s before accessing Stripe", async (permission) => {
  fetchQuery.mockResolvedValue({ ...overview, capabilities: { ...overview.capabilities, [permission]: false } });
  for (const submit of [checkout, portal]) {
    expect((await submit(request("billing"))).status).toBe(403);
  }
  expect(stripeClient).not.toHaveBeenCalled();
});
