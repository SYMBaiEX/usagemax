// @vitest-environment node
import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import Stripe from "stripe";
const { retrieve } = vi.hoisted(() => ({ retrieve: vi.fn() }));
vi.mock("@/lib/stripe", () => ({
  stripeClient: () => ({ webhooks: new Stripe("sk_test_fixture").webhooks, subscriptions: { retrieve } }),
}));
const secret = "whsec_fixture";
const stripe = new Stripe("sk_test_fixture");
const config = { NEXT_PUBLIC_CONVEX_SITE_URL: "https://fixture.convex.site", STRIPE_WEBHOOK_SECRET: secret,
  BILLING_INTERNAL_SECRET: "billing_fixture", STRIPE_TEAM_PRICE_ID: "price_usagemax", NEXT_PUBLIC_APP_URL: "https://usagemax.com" };
const request = (object: Record<string, unknown>, type = "invoice.payment_failed", valid = true) => {
  const payload = JSON.stringify({ id: "evt_fixture", type, created: Math.floor(Date.now() / 1000), data: { object } });
  const signature = stripe.webhooks.generateTestHeaderString({ payload, secret: valid ? secret : "other_secret" });
  return new Request("https://usagemax.com/api/webhooks/stripe", { method: "POST", body: payload,
    headers: { "stripe-signature": signature } });
};
const foreignInvoice = { customer: "cus_foreign", subscription: "sub_foreign", lines: {
  has_more: false, data: [{ price: { id: "price_other" } }],
} };
const owned = { ...foreignInvoice, lines: { has_more: false, data: [{ price: "price_usagemax" }] } };
const currentSubscription = { id: "sub_foreign", customer: "cus_foreign", status: "canceled",
  metadata: { workspaceId: "legacy_workspace", tier: "team" }, items: { data: [{ price: { id: "price_other" } }] } };
const invoke = async (object: Record<string, unknown>, type?: string, valid?: boolean) =>
  (await import("./route")).POST(request(object, type, valid));
beforeEach(() => {
  vi.resetModules();
  vi.resetAllMocks();
  for (const [key, value] of Object.entries(config)) vi.stubEnv(key, value);
  retrieve.mockResolvedValue(currentSubscription);
});
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });
describe("Stripe webhook product boundary", () => {
  it("acknowledges foreign events only after a negative scope probe, without Stripe lookup or projection", async () => {
    const fetcher = vi.fn(async () => Response.json({ ok: true, linked: false }));
    vi.stubGlobal("fetch", fetcher);
    const response = await invoke(foreignInvoice);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, ignored: true });
    expect(fetcher.mock.calls).toHaveLength(1);
    expect(retrieve).not.toHaveBeenCalled();
  });
  it("does not trust even foreign-looking events without a valid signature", async () => {
    const fetcher = vi.fn();
    vi.stubGlobal("fetch", fetcher);
    expect((await invoke(foreignInvoice, undefined, false)).status).toBe(401);
    expect(fetcher).not.toHaveBeenCalled();
    expect(retrieve).not.toHaveBeenCalled();
  });
  it.each([200, 404])("retains linked/cross-version cancellation handling after a %s scope response", async (status) => {
    const endpoints: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (input: string) => {
      endpoints.push(input);
      return endpoints.length === 1
        ? Response.json({ ok: true, linked: true }, { status })
        : Response.json({ ok: true, accepted: true }, { status: 202 });
    }));
    expect((await invoke(foreignInvoice)).status).toBe(202);
    expect(retrieve).toHaveBeenCalledWith("sub_foreign");
    expect(endpoints.map((url) => new URL(url).pathname)).toEqual(["/v1/billing/stripe-scope", "/v1/billing/stripe-sync"]);
  });
  it("never acknowledges failure or malformed ownership evidence", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ linked: false })));
    const response = await invoke(foreignInvoice);
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: "billing_scope_unavailable" });
    expect(retrieve).not.toHaveBeenCalled();
  });
  it("retries own-product Stripe lookup failures rather than masking them", async () => {
    const fetcher = vi.fn();
    vi.stubGlobal("fetch", fetcher);
    retrieve.mockRejectedValueOnce({ type: "StripePermissionError", code: "resource_missing", message: "private fixture" });
    const response = await invoke(owned);
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: "billing_state_unavailable" });
    expect(retrieve).toHaveBeenCalledOnce();
    expect(fetcher).not.toHaveBeenCalled();
  });
});
