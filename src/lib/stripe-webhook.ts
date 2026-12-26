import { createHmac } from "node:crypto";
import type Stripe from "stripe";

export type StripeBillingSnapshot = {
  eventId: string;
  eventType: string;
  eventCreatedAt: number;
  snapshotRetrievedAt: number;
  subscriptionId: string;
  customerId: string;
  workspaceId?: string;
  priceId?: string;
  tier?: "team" | "enterprise";
  status: "inactive" | "trialing" | "active" | "past_due" | "canceled" | "incomplete" | "unpaid" | "paused";
  seatQuantity?: number;
  currentPeriodEnd?: number;
  cancelAtPeriodEnd: boolean;
  invoiceId?: string;
};

const BILLING_EVENT_TYPES = new Set([
  "checkout.session.completed",
  "customer.subscription.created",
  "customer.subscription.updated",
  "customer.subscription.deleted",
  "invoice.paid",
  "invoice.payment_failed",
]);

type RecordValue = Record<string, unknown>;

function record(value: unknown): RecordValue | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as RecordValue
    : undefined;
}

function objectId(value: unknown): string | undefined {
  if (typeof value === "string" && value) return value;
  const id = record(value)?.id;
  return typeof id === "string" && id ? id : undefined;
}

export function isSupportedStripeBillingEvent(event: Stripe.Event) {
  return BILLING_EVENT_TYPES.has(event.type);
}

/** Extract only subscription IDs from the billing event shapes UsageMax handles. */
export function stripeSubscriptionIdForEvent(event: Stripe.Event): string | undefined {
  if (!isSupportedStripeBillingEvent(event)) return undefined;
  const data = record(event.data);
  const object = record(data?.object);
  if (!object) return undefined;

  if (event.type.startsWith("customer.subscription.")) {
    return objectId(object.id);
  }

  if (event.type === "checkout.session.completed") {
    return objectId(object.subscription);
  }

  const legacySubscription = objectId(object.subscription);
  if (legacySubscription) return legacySubscription;

  // Newer Stripe API versions place the subscription reference under
  // invoice.parent.subscription_details instead of invoice.subscription.
  const parent = record(object.parent);
  const details = record(parent?.subscription_details);
  return objectId(details?.subscription);
}

type BillingScopeReference = { customerId: string; subscriptionId: string };

function priceIds(list: unknown): { complete: boolean; ids: string[] } {
  const value = record(list);
  if (!Array.isArray(value?.data)) return { complete: false, ids: [] };
  const ids = value.data.map((raw) => {
    const item = record(raw);
    return objectId(item?.price) ?? objectId(item?.plan)
      ?? objectId(record(record(item?.pricing)?.price_details)?.price);
  });
  const qualified = ids.filter((id): id is string => typeof id === "string" && /^price_[A-Za-z0-9_]+$/.test(id));
  return { complete: value.has_more === false && ids.length > 0 && ids.length === qualified.length, ids: qualified };
}

function isUsageMaxMetadata(metadata: RecordValue | undefined) {
  // Keep every pre-marker checkout and potentially linked legacy workspace in
  // scope. A missing marker is not proof that a subscription is unrelated.
  return metadata?.product === "usagemax"
    || (typeof metadata?.workspaceId === "string" && metadata.workspaceId.length > 0);
}

function foreignCheckoutOrigin(object: RecordValue, configuredOrigin: string | undefined) {
  if (!configuredOrigin || typeof object.success_url !== "string" || typeof object.cancel_url !== "string")
    return false;
  try {
    const own = new URL(configuredOrigin);
    const success = new URL(object.success_url);
    const cancel = new URL(object.cancel_url);
    return success.protocol === "https:" && success.origin === cancel.origin
      && success.origin !== own.origin
      && success.hostname !== "usagemax.com" && !success.hostname.endsWith(".usagemax.com");
  } catch {
    return false;
  }
}

/**
 * A signed event is only a *candidate* for ignoring if there is affirmative
 * foreign-product evidence, not merely absent metadata. A separate, authenticated
 * database lookup must also establish that neither Stripe reference is linked
 * to UsageMax. This preserves older subscriptions whose price or metadata changed.
 */
export function foreignStripeBillingCandidate(
  event: Stripe.Event,
  teamPrice: string | undefined,
  enterprisePrice: string | undefined,
  appOrigin: string | undefined,
): BillingScopeReference | undefined {
  if (!isSupportedStripeBillingEvent(event)) return undefined;
  const object = record(record(event.data)?.object);
  if (!object) return undefined;
  const subscriptionId = stripeSubscriptionIdForEvent(event);
  const customerId = objectId(object.customer);
  if (!subscriptionId || !/^sub_[A-Za-z0-9_]{1,95}$/.test(subscriptionId)
    || !customerId || !/^cus_[A-Za-z0-9_]{1,95}$/.test(customerId)) return undefined;

  const details = record(record(object.parent)?.subscription_details);
  const legacyDetails = record(object.subscription_details);
  const subscription = record(object.subscription);
  const lineList = event.type.startsWith("invoice.") ? object.lines
    : event.type.startsWith("customer.subscription.") ? object.items : object.line_items;
  const lines = record(lineList);
  const lineMetadata = Array.isArray(lines?.data)
    ? lines.data.map((line) => record(record(line)?.metadata)) : [];
  const metadata = [record(object.metadata), record(details?.metadata),
    record(legacyDetails?.metadata), record(subscription?.metadata), ...lineMetadata];
  const prices = priceIds(lineList);
  const configured = [teamPrice, enterprisePrice].filter(
    (id): id is string => typeof id === "string" && /^price_[A-Za-z0-9_]+$/.test(id));
  if (metadata.some(isUsageMaxMetadata) || prices.ids.some((id) => configured.includes(id))
    || object.integration_identifier === "usagemax-team-checkout-fqrcgvmp") return undefined;

  const explicitOtherProduct = metadata.some((value) => typeof value?.product === "string"
    && value.product.length > 0 && value.product !== "usagemax");
  const nonMatchingPrices = typeof teamPrice === "string" && configured.includes(teamPrice)
    && prices.complete && prices.ids.every((id) => !configured.includes(id));
  const otherCheckout = event.type === "checkout.session.completed" && foreignCheckoutOrigin(object, appOrigin);
  if (!explicitOtherProduct && !nonMatchingPrices && !otherCheckout) return undefined;
  return { subscriptionId, customerId };
}

/**
 * Only an explicit, authenticated non-link response authorizes ignoring an
 * otherwise foreign event. During staggered deployments a missing scope route
 * keeps the former Stripe retrieval path; outages and malformed replies retry.
 */
export async function stripeBillingScopeIsLinked({
  convexSiteUrl, reference, handoffSecret, fetcher = fetch, now = Date.now(),
}: {
  convexSiteUrl: string;
  reference: BillingScopeReference;
  handoffSecret: string;
  fetcher?: typeof fetch;
  now?: number;
}): Promise<boolean> {
  const body = JSON.stringify(reference);
  const issuedAt = String(now);
  const signature = createHmac("sha256", handoffSecret)
    .update(`${issuedAt}.stripe-scope-v1:${body}`)
    .digest("hex");
  const response = await fetcher(`${convexSiteUrl}/v1/billing/stripe-scope`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-usagemax-issued-at": issuedAt,
      "x-usagemax-signature": signature },
    body,
    cache: "no-store",
    signal: AbortSignal.timeout(5_000),
  });
  if (response.status === 404) return true;
  if (response.status !== 200) throw new Error("stripe_scope_unavailable");
  const result: unknown = await response.json();
  const value = record(result);
  if (value?.ok !== true || typeof value.linked !== "boolean") throw new Error("stripe_scope_unavailable");
  return value.linked;
}

/**
 * Convert Stripe's freshly retrieved subscription into the deliberately small
 * projection sent to Convex. Event creation time is audit metadata only; the
 * millisecond retrieval time is the projection freshness guard.
 */
export function stripeBillingSnapshot(
  event: Stripe.Event,
  subscription: Stripe.Subscription,
  snapshotRetrievedAt = Date.now(),
): StripeBillingSnapshot {
  if (!isSupportedStripeBillingEvent(event)) throw new Error("unsupported_billing_event");
  if (!Number.isSafeInteger(snapshotRetrievedAt) || snapshotRetrievedAt <= 0)
    throw new Error("invalid_snapshot_time");

  const subscriptionRecord = subscription as unknown as RecordValue;
  const customerId = objectId(subscriptionRecord.customer);
  const subscriptionId = objectId(subscriptionRecord.id);
  if (!customerId || !subscriptionId) throw new Error("invalid_subscription_snapshot");

  const items = record(subscriptionRecord.items);
  const firstItem = Array.isArray(items?.data) ? record(items.data[0]) : undefined;
  const price = record(firstItem?.price);
  const metadata = record(subscriptionRecord.metadata);
  const statusValue = subscriptionRecord.status;
  const status = statusValue === "trialing" || statusValue === "active" || statusValue === "past_due"
      || statusValue === "canceled" || statusValue === "incomplete" || statusValue === "unpaid"
      || statusValue === "paused"
    ? statusValue
    : statusValue === "incomplete_expired"
      ? "canceled"
      : "inactive";
  // Flexible Billing can schedule cancellation using cancel_at (including
  // portal cancellations) while leaving cancel_at_period_end false.
  const cancelAt = status !== "canceled" && typeof subscriptionRecord.cancel_at === "number"
    && Number.isSafeInteger(subscriptionRecord.cancel_at) && subscriptionRecord.cancel_at > 0
    ? subscriptionRecord.cancel_at
    : undefined;
  const periodEnd = cancelAt ?? firstItem?.current_period_end ?? subscriptionRecord.current_period_end;
  const eventObject = record(record(event.data)?.object);
  const workspaceId = typeof metadata?.workspaceId === "string" && metadata.workspaceId.length <= 128
    ? metadata.workspaceId
    : undefined;
  const tier = metadata?.tier === "enterprise" || metadata?.tier === "team"
    ? metadata.tier
    : undefined;

  return {
    eventId: event.id,
    eventType: event.type,
    eventCreatedAt: event.created * 1000,
    snapshotRetrievedAt,
    subscriptionId,
    customerId,
    ...(workspaceId ? { workspaceId } : {}),
    ...(typeof price?.id === "string" ? { priceId: price.id } : {}),
    ...(tier ? { tier } : {}),
    status,
    ...(typeof firstItem?.quantity === "number" ? { seatQuantity: firstItem.quantity } : {}),
    ...(typeof periodEnd === "number" ? { currentPeriodEnd: periodEnd * 1000 } : {}),
    cancelAtPeriodEnd: status !== "canceled" && (subscriptionRecord.cancel_at_period_end === true || cancelAt !== undefined),
    ...(event.type.startsWith("invoice.") && typeof eventObject?.id === "string"
      ? { invoiceId: eventObject.id }
      : {}),
  };
}

/** Check whether a snapshot may grant Team access or use the legacy handoff. */
export function verifyStripeTeamPrice(
  snapshot: Pick<StripeBillingSnapshot, "tier" | "status" | "priceId">,
  configuredTeamPriceId: string | undefined,
) {
  const canGrantTeam = snapshot.tier !== "enterprise"
    && (snapshot.status === "active" || snapshot.status === "trialing");
  const configured = Boolean(configuredTeamPriceId && /^price_[A-Za-z0-9_]+$/.test(configuredTeamPriceId));
  if (!configured && canGrantTeam) throw new Error("stripe_price_not_configured");
  const teamPriceVerified = configured && snapshot.priceId === configuredTeamPriceId;
  return { teamPriceVerified, allowLegacy: !canGrantTeam || teamPriceVerified };
}

/**
 * Keep webhook delivery available while Vercel and Convex deploy separately.
 * An older Convex deployment has only the raw Stripe webhook route; use that
 * signed legacy contract only when the new snapshot route is absent (404).
 */
export async function deliverStripeBillingSnapshot({
  convexSiteUrl,
  body,
  rawEvent,
  stripeSignature,
  issuedAt,
  handoffSignature,
  allowLegacy = true,
  fetcher = fetch,
}: {
  convexSiteUrl: string;
  body: string;
  rawEvent: string;
  stripeSignature: string;
  issuedAt: string;
  handoffSignature: string;
  allowLegacy?: boolean;
  fetcher?: typeof fetch;
}) {
  const snapshotResponse = await fetcher(`${convexSiteUrl}/v1/billing/stripe-sync`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-usagemax-issued-at": issuedAt,
      "x-usagemax-signature": handoffSignature,
    },
    body,
    cache: "no-store",
    signal: AbortSignal.timeout(15_000),
  });
  if (snapshotResponse.status !== 404 || !allowLegacy) return snapshotResponse;

  return fetcher(`${convexSiteUrl}/v1/billing/stripe-webhook`, {
    method: "POST",
    headers: { "content-type": "application/json", "stripe-signature": stripeSignature },
    body: rawEvent,
    cache: "no-store",
    signal: AbortSignal.timeout(15_000),
  });
}
