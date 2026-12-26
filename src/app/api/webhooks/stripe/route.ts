import { createHmac } from "node:crypto";
import type Stripe from "stripe";
import { deliverStripeBillingSnapshot, foreignStripeBillingCandidate, isSupportedStripeBillingEvent, stripeBillingScopeIsLinked, stripeBillingSnapshot, stripeSubscriptionIdForEvent, verifyStripeTeamPrice } from "@/lib/stripe-webhook";
import { stripeClient } from "@/lib/stripe";

const convexSiteUrl = process.env.NEXT_PUBLIC_CONVEX_SITE_URL;

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function POST(request: Request) {
  if (!convexSiteUrl)
    return Response.json({ error: "billing_not_configured" }, { status: 503 });
  const webhookSecret = process.env.STRIPE_WEBHOOK_SECRET;
  const handoffSecret = process.env.BILLING_INTERNAL_SECRET;
  if (!webhookSecret || !handoffSecret)
    return Response.json({ error: "billing_not_configured" }, { status: 503 });

  const payload = await request.text();
  if (payload.length > 262_144)
    return Response.json({ error: "payload_too_large" }, { status: 413 });
  const signature = request.headers.get("stripe-signature");
  if (!signature)
    return Response.json({ error: "signature_required" }, { status: 401 });

  let stripe: ReturnType<typeof stripeClient>;
  try {
    stripe = stripeClient();
  } catch {
    return Response.json({ error: "billing_not_configured" }, { status: 503 });
  }
  let event: Stripe.Event;
  try {
    event = stripe.webhooks.constructEvent(payload, signature, webhookSecret);
  } catch {
    return Response.json({ error: "invalid_signature" }, { status: 401 });
  }
  if (!isSupportedStripeBillingEvent(event))
    return Response.json({ ok: true, ignored: true });

  const subscriptionId = stripeSubscriptionIdForEvent(event);
  if (!subscriptionId)
    return Response.json({ ok: true, ignored: true });

  const foreign = foreignStripeBillingCandidate(event, process.env.STRIPE_TEAM_PRICE_ID,
    process.env.STRIPE_ENTERPRISE_PRICE_ID, process.env.NEXT_PUBLIC_APP_URL ?? new URL(request.url).origin);
  if (foreign) {
    try {
      if (!(await stripeBillingScopeIsLinked({ convexSiteUrl, reference: foreign, handoffSecret })))
        return Response.json({ ok: true, ignored: true });
    } catch {
      // An unavailable ownership check is not evidence of non-ownership.
      return Response.json({ error: "billing_scope_unavailable" }, { status: 503 });
    }
  }

  let snapshot: ReturnType<typeof stripeBillingSnapshot>;
  let subscription: Stripe.Subscription;
  try {
    subscription = await stripe.subscriptions.retrieve(subscriptionId);
  } catch (error) {
    // Keep diagnostics bounded. Never log Stripe payloads, request IDs, customer
    // references, API keys, raw error messages or invoice details.
    const code = error && typeof error === "object" && "code" in error ? error.code : undefined;
    const type = error && typeof error === "object" && "type" in error ? error.type : undefined;
    const safe = (value: unknown) => typeof value === "string" && /^[a-zA-Z0-9_]{1,60}$/.test(value) ? value : "unknown";
    console.error("stripe_subscription_retrieval_failed", { type: safe(type), code: safe(code) });
    return Response.json({ error: "billing_state_unavailable" }, { status: 503 });
  }
  try {
    snapshot = stripeBillingSnapshot(event, subscription);
  } catch {
    // A malformed current-state response must not project stale event data.
    console.error("stripe_subscription_snapshot_invalid");
    return Response.json({ error: "billing_state_unavailable" }, { status: 503 });
  }

  let priceVerification: ReturnType<typeof verifyStripeTeamPrice>;
  try {
    priceVerification = verifyStripeTeamPrice(snapshot, process.env.STRIPE_TEAM_PRICE_ID);
  } catch {
    return Response.json({ error: "billing_not_configured" }, { status: 503 });
  }
  const body = JSON.stringify({ ...snapshot, teamPriceVerified: priceVerification.teamPriceVerified });
  const issuedAt = String(snapshot.snapshotRetrievedAt);
  const handoffSignature = createHmac("sha256", handoffSecret)
    .update(`${issuedAt}.${body}`)
    .digest("hex");
  let response: Response;
  try {
    response = await deliverStripeBillingSnapshot({
      convexSiteUrl,
      body,
      rawEvent: payload,
      stripeSignature: signature,
      issuedAt,
      handoffSignature,
      allowLegacy: priceVerification.allowLegacy,
    });
  } catch {
    return Response.json({ error: "billing_sync_unavailable" }, { status: 503 });
  }
  if (!response.ok)
    return Response.json({ error: "billing_sync_unavailable" }, { status: 503 });
  return new Response(response.body, {
    status: response.status,
    headers: {
      "cache-control": "no-store",
      "content-type": response.headers.get("content-type") ?? "application/json; charset=utf-8",
      "x-request-id": response.headers.get("x-request-id") ?? crypto.randomUUID(),
    },
  });
}
