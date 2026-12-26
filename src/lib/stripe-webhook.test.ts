import { describe, expect, it } from "vitest";
import type Stripe from "stripe";
import { deliverStripeBillingSnapshot, foreignStripeBillingCandidate, stripeBillingScopeIsLinked, isSupportedStripeBillingEvent, stripeBillingSnapshot, stripeSubscriptionIdForEvent, verifyStripeTeamPrice } from "./stripe-webhook";

function event(type: string, object: Record<string, unknown>): Stripe.Event {
  return {
    id: "evt_test_01",
    type,
    created: 1_800_000_000,
    data: { object },
  } as unknown as Stripe.Event;
}

describe("Stripe billing webhook normalization", () => {
  it("finds subscription IDs from supported event payload shapes", () => {
    expect(stripeSubscriptionIdForEvent(event("customer.subscription.updated", { id: "sub_123" })))
      .toBe("sub_123");
    expect(stripeSubscriptionIdForEvent(event("checkout.session.completed", { subscription: "sub_123" })))
      .toBe("sub_123");
    expect(stripeSubscriptionIdForEvent(event("invoice.paid", {
      parent: { subscription_details: { subscription: { id: "sub_123" } } },
    }))).toBe("sub_123");
    expect(stripeSubscriptionIdForEvent(event("invoice.payment_failed", { subscription: "sub_456" })))
      .toBe("sub_456");
    expect(stripeSubscriptionIdForEvent(event("customer.created", { id: "cus_123" })))
      .toBeUndefined();
  });

  it("projects current retrieved subscription state rather than stale event state", () => {
    const stripeEvent = event("customer.subscription.updated", {
      id: "sub_123",
      status: "active",
    });
    const snapshot = stripeBillingSnapshot(stripeEvent, {
      id: "sub_123",
      customer: { id: "cus_123" },
      status: "canceled",
      cancel_at_period_end: false,
      metadata: { workspaceId: "workspace_123", tier: "team" },
      items: {
        data: [{
          price: { id: "price_team" },
          quantity: 5,
          current_period_end: 1_800_000_060,
        }],
      },
    } as unknown as Stripe.Subscription, 1_800_000_002_000);

    expect(isSupportedStripeBillingEvent(stripeEvent)).toBe(true);
    expect(snapshot).toEqual({
      eventId: "evt_test_01",
      eventType: "customer.subscription.updated",
      eventCreatedAt: 1_800_000_000_000,
      snapshotRetrievedAt: 1_800_000_002_000,
      subscriptionId: "sub_123",
      customerId: "cus_123",
      workspaceId: "workspace_123",
      priceId: "price_team",
      tier: "team",
      status: "canceled",
      seatQuantity: 5,
      currentPeriodEnd: 1_800_000_060_000,
      cancelAtPeriodEnd: false,
    });
  });

  it("projects a Stripe portal cancellation recorded as cancel_at", () => {
    const snapshot = stripeBillingSnapshot(event("customer.subscription.updated", { id: "sub_flexible" }), {
      id: "sub_flexible",
      customer: "cus_123",
      status: "past_due",
      cancel_at: 1_800_000_030,
      cancel_at_period_end: false,
      items: { data: [{ current_period_end: 1_800_000_060 }] },
    } as unknown as Stripe.Subscription, 1_800_000_002_000);
    expect(snapshot).toMatchObject({
      status: "past_due",
      currentPeriodEnd: 1_800_000_030_000,
      cancelAtPeriodEnd: true,
    });
  });

  it("handles expired incomplete subscriptions without widening the Convex status set", () => {
    const snapshot = stripeBillingSnapshot(event("customer.subscription.deleted", { id: "sub_expired" }), {
      id: "sub_expired",
      customer: "cus_123",
      status: "incomplete_expired",
      cancel_at_period_end: false,
      metadata: {},
      items: { data: [] },
    } as unknown as Stripe.Subscription, 1_800_000_002_000);
    expect(snapshot.status).toBe("canceled");
    expect(snapshot.currentPeriodEnd).toBeUndefined();
  });

  it("verifies grants against the configured Team Price and fails closed on missing configuration", () => {
    const paid = { tier: "team", status: "active", priceId: "price_team" } as const;
    expect(verifyStripeTeamPrice(paid, "price_team")).toEqual({ teamPriceVerified: true, allowLegacy: true });
    expect(verifyStripeTeamPrice(paid, "price_other")).toEqual({ teamPriceVerified: false, allowLegacy: false });
    expect(() => verifyStripeTeamPrice(paid, "")).toThrow("stripe_price_not_configured");
    expect(() => verifyStripeTeamPrice(paid, "prod_team")).toThrow("stripe_price_not_configured");
    expect(verifyStripeTeamPrice({ ...paid, status: "canceled" }, undefined))
      .toEqual({ teamPriceVerified: false, allowLegacy: true });
  });

  it("uses the legacy signed webhook only while the new Convex route is absent", async () => {
    const requests: Array<{ url: string; init?: RequestInit }> = [];
    const fetcher = async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      requests.push({ url, init });
      return new Response(null, { status: requests.length === 1 ? 404 : 200 });
    };

    const response = await deliverStripeBillingSnapshot({
      convexSiteUrl: "https://example.convex.site",
      body: "{\"status\":\"active\"}",
      rawEvent: "{\"id\":\"evt_safe\"}",
      stripeSignature: "t=1,v1=signed",
      issuedAt: "1800000000000",
      handoffSignature: "a".repeat(64),
      fetcher: fetcher as typeof fetch,
    });

    expect(response.status).toBe(200);
    expect(requests.map(({ url }) => url)).toEqual([
      "https://example.convex.site/v1/billing/stripe-sync",
      "https://example.convex.site/v1/billing/stripe-webhook",
    ]);
    expect(requests[0]?.init?.body).toBe("{\"status\":\"active\"}");
    expect(new Headers(requests[1]?.init?.headers).get("stripe-signature")).toBe("t=1,v1=signed");
    expect(requests[1]?.init?.body).toBe("{\"id\":\"evt_safe\"}");
  });

  it.each([
    { status: 503, allowLegacy: true },
    { status: 404, allowLegacy: false },
  ])("does not fall back when the snapshot responds with $status and allowLegacy is $allowLegacy", async ({ status, allowLegacy }) => {
    const requests: string[] = [];
    const fetcher = async (input: RequestInfo | URL) => {
      requests.push(String(input));
      return new Response(null, { status });
    };
    const response = await deliverStripeBillingSnapshot({
      convexSiteUrl: "https://example.convex.site",
      body: "{}",
      rawEvent: "{}",
      stripeSignature: "t=1,v1=signed",
      issuedAt: "1800000000000",
      handoffSignature: "a".repeat(64),
      allowLegacy,
      fetcher: fetcher as typeof fetch,
    });
    expect(response.status).toBe(status);
    expect(requests).toHaveLength(1);
  });
});

describe("account-wide Stripe delivery ownership", () => {
  const reference = { customerId: "cus_foreign", subscriptionId: "sub_foreign" };
  const checkout = (extra: Record<string, unknown>) => event("checkout.session.completed", {
    customer: reference.customerId, subscription: reference.subscriptionId,
    success_url: "https://example.org/complete", cancel_url: "https://example.org/cancel", ...extra,
  });
  const scope = (e: Stripe.Event, teamPrice: string | undefined = "price_team") =>
    foreignStripeBillingCandidate(e, teamPrice, "price_enterprise", "https://usagemax.com");

  it("recognizes a foreign checkout even when Stripe omits line items", () => {
    expect(scope(checkout({}))).toEqual(reference);
  });
  it("never treats our former or newly marked checkout as foreign", () => {
    expect(scope(checkout({ metadata: { workspaceId: "legacy", tier: "team" } }))).toBeUndefined();
    expect(scope(checkout({ metadata: { product: "usagemax" } }))).toBeUndefined();
    expect(scope(checkout({ integration_identifier: "usagemax-team-checkout-fqrcgvmp" }))).toBeUndefined();
    expect(scope(checkout({ success_url: "https://usagemax.com/complete" }))).toBeUndefined();
  });
  it("recognizes both legacy and new invoice Price representations", () => {
    const invoice = event("invoice.payment_failed", {
      customer: reference.customerId, subscription: reference.subscriptionId,
      lines: { has_more: false, data: [{ price: { id: "price_other" } }] },
    });
    expect(scope(invoice)).toEqual(reference);
    expect(scope(event("invoice.paid", {
      customer: reference.customerId, parent: { subscription_details: { subscription: reference.subscriptionId } },
      lines: { has_more: false, data: [{ pricing: { price_details: { price: "price_other" } } }] },
    }))).toEqual(reference);
  });
  it("preserves incomplete, mixed, unknown-price, or UsageMax-marked invoice events", () => {
    const invoice = (lines: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
      event("invoice.payment_failed", { customer: reference.customerId,
        subscription: reference.subscriptionId, lines, ...extra });
    expect(scope(invoice({ has_more: true, data: [{ price: "price_other" }] }))).toBeUndefined();
    expect(scope(invoice({ has_more: false, data: [{ price: "price_other" }, {}] }))).toBeUndefined();
    expect(scope(invoice({ has_more: false, data: [{ price: "price_other" }, { price: "price_team" }] }))).toBeUndefined();
    expect(scope(invoice({ has_more: false, data: [{ price: "price_enterprise" }] }))).toBeUndefined();
    expect(foreignStripeBillingCandidate(invoice({ has_more: false, data: [{ price: "price_other" }] }), undefined, undefined, "https://usagemax.com")).toBeUndefined();
    expect(scope(invoice({ has_more: false, data: [{ price: "price_other" }] }, {
      parent: { subscription_details: { metadata: { workspaceId: "legacy" } } },
    }))).toBeUndefined();
  });
  it("handles subscription snapshots with complete Prices and leaves malformed references alone", () => {
    const subscription = event("customer.subscription.deleted", { id: reference.subscriptionId,
      customer: reference.customerId, items: { has_more: false, data: [{ price: { id: "price_other" } }] } });
    expect(scope(subscription)).toEqual(reference);
    expect(scope(event("customer.subscription.updated", { id: "broken", customer: reference.customerId,
      metadata: { product: "other" } }))).toBeUndefined();
  });
  it("only ignores after a signed explicit negative scope response; 404 retains the old path", async () => {
    const requests: Array<{ url: string; init?: RequestInit }> = [];
    const fetcher = async (input: RequestInfo | URL, init?: RequestInit) => {
      requests.push({ url: String(input), init });
      return Response.json({ ok: true, linked: false });
    };
    const args = { convexSiteUrl: "https://example.convex.site", reference, handoffSecret: "scope_secret",
      now: 1_800_000_000_000, fetcher: fetcher as typeof fetch };
    await expect(stripeBillingScopeIsLinked(args)).resolves.toBe(false);
    expect(requests[0]?.url).toBe("https://example.convex.site/v1/billing/stripe-scope");
    expect(JSON.parse(String(requests[0]?.init?.body))).toEqual(reference);
    expect(new Headers(requests[0]?.init?.headers).get("x-usagemax-signature")).toMatch(/^[a-f0-9]{64}$/);
    await expect(stripeBillingScopeIsLinked({ ...args, fetcher: (async () => Response.json({ ok: true, linked: true })) as typeof fetch })).resolves.toBe(true);
    await expect(stripeBillingScopeIsLinked({ ...args, fetcher: (async () => new Response(null, { status: 404 })) as typeof fetch })).resolves.toBe(true);
    for (const response of [Response.json({ linked: false }), Response.json({ ok: true, linked: "false" }), new Response(null, { status: 503 })]) {
      await expect(stripeBillingScopeIsLinked({ ...args, fetcher: (async () => response) as typeof fetch })).rejects.toThrow("stripe_scope_unavailable");
    }
  });
});
