# UsageMax billing

UsageMax keeps personal usage and the small-team workspace free. Paid plans
cover workspace capacity, governance, support, and contracted controls; token
counts are never used as a hidden billable meter.

## Commercial paths

- **Free** — personal history and small-team collaboration with published
  guardrails.
- **Team** — **$49/month** flat workspace subscription for customers who need
  paid workspace operations. An active subscription unlocks 100 members, 50
  teams, 200 projects, 250 devices, 50 budgets, and up to 90 days of detailed
  retention. There is no token-count or per-seat usage meter. The recurring
  Price is configured with `STRIPE_TEAM_PRICE_ID`.
- **Enterprise** — a written agreement with contract-specific capacity,
  identity, retention, export, residency, and support commitments.

Owners and administrators can set detailed telemetry retention in Workspace
settings. New free workspaces start with 30 days. Changing plans preserves the
current retention period, including older settings above the new limit. Once
you choose a shorter period, you can only increase it within the current plan
limit. Reducing retention can permanently remove older detail. Daily usage
totals are kept separately.

## Required configuration

Set the following values in Vercel:

- `STRIPE_SECRET_KEY` — Stripe secret key; never send to the browser.
- `STRIPE_WEBHOOK_SECRET` — the signing secret for
  `https://usagemax.com/api/webhooks/stripe`; this is verified at the Vercel
  webhook boundary against the raw request body.
- `STRIPE_TEAM_PRICE_ID` — a recurring Stripe Price in the production
  currency and interval you sell.
- `BILLING_INTERNAL_SECRET` — the same high-entropy secret in Vercel and
  Convex. It signs server-only billing handoffs; it is never returned to a
  browser.
- `NEXT_PUBLIC_CONVEX_SITE_URL` — the Convex site URL used by the webhook
  facade.
- `NEXT_PUBLIC_APP_URL` — normally `https://usagemax.com`.

Convex only needs `BILLING_INTERNAL_SECRET` for the billing handoff. The Stripe
API key and webhook signing secret stay in Vercel; the Convex deployment never
receives Stripe credentials.

Create the Stripe recurring product and Price before enabling the checkout
button. Keep the Price ID in deployment configuration, not in source code.

## Pricing rationale

The $49 monthly Team price is a deliberate flat-workspace position: Portkey's
public Production plan is $49/month, LangSmith Plus is $39 per seat/month
before usage, Helicone Pro is $79/month before usage, and Braintrust Pro is
$249/month. UsageMax keeps token counts out of the invoice and includes team
governance at a single workspace price, while Enterprise remains custom for
identity, residency, retention, and contractual support requirements. Recheck
the competitor pages before changing this rate; the links below are the
official pricing references reviewed on 2026-09-19:

- [Portkey pricing](https://portkey.ai/pricing)
- [LangSmith pricing](https://www.langchain.com/pricing)
- [Helicone pricing](https://www.helicone.ai/pricing)
- [Braintrust pricing](https://www.braintrust.dev/pricing)
- [Langfuse pricing](https://langfuse.com/pricing)

## Webhook contract

Stripe sends events to `/api/webhooks/stripe`. The Vercel Node route verifies
the raw body with Stripe's SDK, retrieves the subscription's current state, and
sends only a small normalized snapshot to Convex using an HMAC signed with
`BILLING_INTERNAL_SECRET`. Convex verifies that short-lived handoff and
enqueues a bounded projection. It deduplicates by Stripe event ID; it does not
infer chronology from event IDs or Stripe's second-precision `created` time.
If the current subscription cannot be retrieved or the signed handoff fails,
the endpoint returns a retryable error rather than projecting the stale event
payload.
During a staggered Vercel/Convex rollout, the Vercel facade falls back to the
previous signed raw-event route only when the new snapshot route returns 404;
other failures remain retryable. The canonical current-state path takes over
automatically as soon as the Convex snapshot route is deployed.

Stripe destinations on a shared account receive other products' events too.
New checkout sessions and subscriptions carry the explicit `product: usagemax`
metadata marker. For an authenticated event with affirmative foreign-product
evidence (a complete nonmatching Price list, a different explicit product
marker or checkout origin), the facade asks the HMAC-authenticated
`/v1/billing/stripe-scope` endpoint if either Stripe reference is already
linked to a workspace. Only an explicit unlinked result is acknowledged without
a Stripe retrieval or billing write. Existing workspace metadata, known Prices,
linked customers/subscriptions, incomplete evidence and older deployments retain
the current-state path. The scope endpoint is read-only; its signature has a
separate purpose prefix. A failed lookup remains retryable. Deploy Convex before
Vercel; a legacy 404 does not silently drop an event. Logs for retrieval errors
contain only bounded error categories, not customer or invoice details.

In a shared-account billing sandbox, verify an unrelated signed invoice and
checkout acknowledge with no entitlement change and that existing linked
cancellations and UsageMax checkouts still reconcile. Verify the live API key's
account and read permissions separately; the scope exclusion does not validate
that key. Do not blindly replay production Stripe events or change prices,
subscriptions or payment methods during incident recovery.

Register these event types for the endpoint: `checkout.session.completed`,
`customer.subscription.created`, `customer.subscription.updated`,
`customer.subscription.deleted`, `invoice.paid`, and
`invoice.payment_failed`. Duplicate event IDs are ignored. Payment details
never enter Convex.

## Customer experience

Workspace administrators use **Start Team plan** to open Stripe Checkout and
**Manage billing** to open the Stripe-hosted customer portal. Checkout and
portal sessions are generated server-side only after a WorkOS-authenticated
workspace access check. Customer linking also requires a short-lived server
signature, so a caller cannot attach an arbitrary Stripe customer to its
workspace.

Scheduling personal account deletion pauses collector uploads, device linking,
and new checkout attempts. The seven-day recovery window gives the owner time
to cancel deletion or resolve billing. Scheduling deletion does not cancel a
subscription. The account page directs the owner to the billing portal or
support. After seven days, an active or unresolved subscription keeps local
erasure on hold until cancellation is confirmed. The owner can still cancel
deletion during this hold. Once data erasure starts, cancellation is disabled.

Configure the portal to allow payment-method updates, invoice history, and
subscription cancellation or plan changes only after the corresponding
customer-support policy is approved.

## Verify billing in a sandbox

Use a separate Stripe sandbox, recurring Team Price, and UsageMax deployment.
Forward Stripe's signed events to the sandbox app through Stripe CLI and use the
listener's signing secret for that app. Verify that an initial decline leaves
the workspace free, a successful checkout grants Team limits, and repeat
checkout requests reuse the open session. Simulate a failed subscription
invoice and confirm that `past_due` preserves Team access while the customer
can update their payment method. Schedule cancellation through the portal,
then confirm that the final cancellation event restores Free limits.

Keep the live portal configured for payment-method updates, invoice history,
and cancellation at the end of the current term.

## Enterprise pilots

Enterprise activation remains operator-controlled. A paid pilot can be
manually invoiced while the customer-specific WorkOS identity, retention,
export, support, and capacity gates are verified. Do not claim residency,
SCIM lifecycle, immutable SIEM export, compliance certification, or an SLA
until the corresponding evidence is retained in the enterprise readiness
record.
