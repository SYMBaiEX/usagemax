# UsageMax operations runbook

## Service boundaries

- WorkOS owns user authentication, session rotation, delegated OAuth, SSO, agent registration, and organization identity.
- Convex owns authorization, hashed collector credentials, authoritative usage snapshots, recent telemetry, projections, and realtime subscriptions.
- Vercel serves the Next.js product and the stable `usagemax.com/api` facade. Public clients never depend on a deployment-provider hostname.
- Stripe owns payment details, Checkout, invoices, and the customer portal.
  UsageMax stores only customer/subscription identifiers and a bounded billing
  status projection. The Stripe webhook enters through
  `/api/webhooks/stripe`, is signature-verified in Convex, and is idempotent by
  Stripe event ID.
- The npm collector is one-shot. Optional `usagemax service install` schedules these one-shot jobs (15-minute default), not a resident daemon. A complete unchanged inventory skips parsing and upload; incomplete inventories cannot safely take that shortcut. Use `service status` for scheduler reachability and last-run health, and `service uninstall` to stop future jobs without deleting checkpoints.

## CLI product analytics

The production Convex Functions panel exposes the internal
`productAnalytics:summary` query to deployment operators. Pass an inclusive
UTC `throughDay` and a window of one to 30 `days`. It returns daily active
installations and a breakdown by CLI version, operating system, and
architecture. A `truncated` result covers only the rows scanned. Shorten the
window before comparing totals.

A daily count measures participating interactive installations. A person can
use more than one installation, and a shell that opts out or runs only through
scripts is absent from the count. The daily identifier changes each UTC day
and cannot produce an installation-level monthly count. The public CLI guide
documents the exact payload and controls.

## WorkOS organization lifecycle

Configure a WorkOS webhook at `https://usagemax.com/api/webhooks/workos` for:

- `organization.updated`
- `organization.deleted`
- `organization_membership.created`
- `organization_membership.updated`
- `organization_membership.deleted`
- `dsync.activated`
- `dsync.deleted`
- `dsync.user.created`
- `dsync.user.updated`
- `dsync.user.deleted`
- `dsync.group.created`
- `dsync.group.updated`
- `dsync.group.deleted`
- `dsync.group.user_added`
- `dsync.group.user_removed`

Set `WORKOS_CLIENT_ID` and the endpoint-specific `WORKOS_WEBHOOK_SECRET` on the
production Convex deployment. Requests are signature- and timestamp-verified in
Convex before any state change. Event IDs are deduplicated for 90 days and each
membership keeps the latest authorization-change timestamp, so retries and
out-of-order delivery cannot restore stale access. Privileged operations reject
JWTs issued before a membership authorization change and require session refresh.
Directory events are projected separately so provider lifecycle state and
workspace membership state can be audited without storing directory payloads.

## WorkOS Connect delegated OAuth

Set the public WorkOS AuthKit environment domain as `WORKOS_AUTHKIT_DOMAIN` on
Convex and `NEXT_PUBLIC_WORKOS_AUTHKIT_DOMAIN` on Vercel. Set
`WORKOS_CONNECT_CLIENT_ID` when the delegated Connect application is separate
from the website AuthKit client; otherwise the verifier falls back to
`WORKOS_CLIENT_ID`. The web app mirrors WorkOS authorization-server metadata at
`/.well-known/oauth-authorization-server`, and the protected-resource document
points agents to that WorkOS issuer. Access tokens are verified against the
WorkOS JWKS with issuer, audience, expiry, and scope checks; UsageMax never
stores a client secret.

Enable Agent Registration in WorkOS under Authentication → Agents before
advertising the hosted `agent_auth` skill. Configure `usage:read` for trusted
registrations and keep anonymous/untrusted registrations limited to the minimum
read-only scope. Standard authorization-code clients can use
`GET /api/v1/agent/workspace` with the `usage:read` scope; the endpoint passes
the verified bearer to Convex so tenant membership remains authoritative.

## Public organization metadata

The site emits the factual UsageMax Organization JSON-LD identity by default.
If the business has a verified postal address that should be public, configure
all five values on the web deployment so the schema can publish a complete
`PostalAddress` rather than a partial or guessed location:

```text
USAGEMAX_ORG_ADDRESS_STREET
USAGEMAX_ORG_ADDRESS_LOCALITY
USAGEMAX_ORG_ADDRESS_REGION
USAGEMAX_ORG_ADDRESS_POSTAL_CODE
USAGEMAX_ORG_ADDRESS_COUNTRY
```

Verified authority profiles can be added in the same deployment with
`USAGEMAX_ORG_SAME_AS`, as a comma-separated list of HTTPS URLs (for example,
an official LinkedIn, Wikidata, or Wikipedia page once it genuinely exists).
Only supplied HTTPS URLs are emitted and duplicates are removed. Do not add
search results, impersonating profiles, or links that are not controlled by or
verifiably about UsageMax.

The address is intentionally all-or-nothing. Leaving any value unset keeps it
out of public metadata; do not use a private residence or an unverified
registered-agent address.

After configuration, exercise active → inactive → active membership transitions,
an organization deletion in a disposable tenant, a replayed event, an invalid
signature, and an older event delivered after a newer event. Retain the event IDs
and UsageMax audit rows as deployment evidence; never retain payload bodies.

## Release gates

1. `bun install --frozen-lockfile`
2. `bun run check`
3. `bun run cli:pack`
4. Deploy Convex additive schema/functions before the web app and CLI.
5. Verify `/health`, `/api/health`, sign-in/callback, a private account, a public profile, and one new collector reconciliation.
6. Verify the WorkOS webhook endpoint with a signed test event when lifecycle configuration changed.
7. Publish the CLI only through npm trusted publishing with provenance.
8. If billing changed, verify Stripe Checkout, portal, one successful invoice,
   one failed-payment transition, and a replayed webhook in a test customer.

## Alerts

Alert on sustained HTTP 5xx, authentication failure spikes, snapshot conflicts,
projection underflow, rate-limit saturation, failed snapshot runs, and stale
production deployments. Never include collector tokens, OAuth codes, prompts,
paths, or event payloads in alert text.

Use Vercel WAF rate limits on `/api/v1/devices/link`, `/api/v1/telemetry/llm`,
`/api/v1/traces`, and `/api/v2/usage/snapshots` for IP-level abuse control.
Convex independently enforces transactional per-collector request and item
budgets, so bypassing or discovering the facade does not bypass authorization.

### Cost and capacity checks

Inspect the selected deployment before setting thresholds. The following
commands are read-only. Use a staging deployment name for capacity trials.

```bash
bun x convex deployment usage --deployment "$DEPLOYMENT" --json
bun x convex deployment usage-limits list --deployment "$DEPLOYMENT"
bun x convex insights --deployment "$DEPLOYMENT" --json
```

Use warning limits for both a daily spike and a slow increase. Initial
investigation thresholds for this workload are 50,000 function calls per
day, 1 GB of database I/O per day and 3 GB per month. Revisit these after a
week of representative traffic and whenever the plan or active user count
changes. Warnings leave ingestion running. Treat a hard stop as a separate
availability decision.

- Check scheduled work first when calls rise without new data. An idle
  provider queue should poll once a minute. A backlog can trigger eleven
  more dispatches five seconds apart. New connections request immediate work.
- For bandwidth, separate cold imports from repeated syncs and compare the
  cost per changed row. Check public cache hits, visible dashboard sessions,
  export traffic, retained traces and Vercel transfer separately.
- Stop a trial on any accounting discrepancy or lost receipt. Investigate
  first-attempt errors even after successful retries. If the oldest queued
  import keeps aging or conflicts concentrate in one workspace, reduce
  simultaneous imports there before raising global concurrency. A split by
  collector may be necessary for sustained contention on a single profile.
- Compare usage against the current plan's included units and marginal rates.
  For a 15-minute schedule, 1,000 always-on devices have 96,000 opportunities
  to sync per day. Multiply by the observed fraction with changed data and
  measured cost per sync. Add onboarding, reads and background tasks separately.

### Upgrading the gateway alert scheduler

After deploying the active-project index, seed legacy projects with receipts
or open alerts that predate the queue. Run the internal mutation with
`{"cursor":null}`, then use the returned `continueCursor` until `isDone`.
Each call checks up to 25 projects. Repeating a page is safe.

```bash
bun x convex run --deployment "$DEPLOYMENT" gatewayOperations:backfillAlertChecks '{"cursor":null}'
```

## Ingestion incident

1. Confirm whether failures affect native events, snapshots, or both.
2. Keep collectors one-shot; do not advise tight retry loops.
3. For snapshot conflicts, preserve the failed run and receipt evidence. Do not manually add deltas.
4. For projection underflow, stop the affected collector and run a reviewed reconciliation against its authoritative snapshot rows.
5. If credentials may be exposed, revoke the collector. Existing totals remain.
6. Publish impact using counts and time windows, never customer content.

## Capacity test

Use synthetic inputs on a disposable backend. Production traffic, production
credentials, billing webhooks and imported customer data must stay out of this
test. Run the preview first. It builds the actual CLI upload batches without
reading credentials, creating users or sending requests.

```bash
bun run loadtest:ingest --dry-run
USAGEMAX_LOADTEST_REQUESTS=1000 USAGEMAX_LOADTEST_CONCURRENCY=25 \
USAGEMAX_LOADTEST_HTTP_BUDGET=8000 bun run loadtest:ingest --local --dry-run
USAGEMAX_LOADTEST_LOCAL_MIXED=1 USAGEMAX_LOADTEST_REQUESTS=1000 \
USAGEMAX_LOADTEST_CONCURRENCY=25 USAGEMAX_LOADTEST_HTTP_BUDGET=8000 \
bun run loadtest:ingest --local --dry-run
USAGEMAX_LOADTEST_MODE=mixed USAGEMAX_LOADTEST_REQUESTS=1000 \
USAGEMAX_LOADTEST_CONCURRENCY=25 USAGEMAX_LOADTEST_HTTP_BUDGET=6000 \
bun run loadtest:ingest --dry-run
```

### Disposable local benchmark

Use an empty, isolated self-hosted Convex instance with this revision's schema,
components and functions deployed. Bind the API to `127.0.0.1:43210` and HTTP
actions to `127.0.0.1:43211`. Keep outbound integrations disabled. Supply only
the disposable instance's own `CONVEX_SELF_HOSTED_ADMIN_KEY` in a clean shell
with no hosted Convex deployment variables or staging credentials. The local
fixture uses admin identity simulation for the synthetic users. The uploads
use the resulting write-only collector tokens.

```bash
CONVEX_SELF_HOSTED_URL=http://127.0.0.1:43210 \
USAGEMAX_LOADTEST_CONFIRM=disposable-loopback USAGEMAX_LOADTEST_REQUESTS=20 \
bun run loadtest:ingest --local
```

For the 1,000-device preview above, repeat with the same count, concurrency and
HTTP budget after a successful small run. Ten devices per hundred share one
profile. Every tenth device uploads 14 days and the rest upload one day.
Partition uploads and completions are replayed. The harness checks 20 live
dashboards and independently queries all 910 profiles for exact token and
cost deltas. The planned 7,820 HTTP requests include 5,000 uploads and 2,820
setup and verification calls. Use `USAGEMAX_LOADTEST_LEGACY_DASHBOARD=1` only
for comparison with a backend predating the split dashboard queries. Destroy
the disposable instance and its synthetic database after testing.

Use `USAGEMAX_LOADTEST_LOCAL_MIXED=1` with `--local` to exercise the same
90-day imports and single-day increments as hosted mixed mode. This variant
includes one session per device and checks 90-day totals. It skips explicit
receipt replays and staging preflights. At 1,000 devices the first 50 import
three sources, including ten writers on the first profile. The 14,450 rows
require 4,650 uploads plus 2,820 setup and verification calls. Run both
workloads, since this variant covers different failure modes.

### Hosted staging

Explicitly check the staging facade points at the intended staging database.
Use a dedicated, non-public workspace with no unrelated writers. Keep the
credential file outside the repository and restrict it to the operator.
Use a JSON array of records with a staging collector `token` and the bound
installation UUID `deviceId`. Mixed mode also needs the exact `profile` handle
on each record and a short-lived, finance-readable staging `viewerToken` JWT on
at least one record per profile. Each supplied viewer opens a separate live
dashboard, up to 50. Use distinct tokens and installations for every device.
The harness verifies each device and viewer's profile before uploading.

```bash
USAGEMAX_LOADTEST_MODE=mixed USAGEMAX_LOADTEST_REQUESTS=20 \
USAGEMAX_LOADTEST_SPREAD_SECONDS=60 USAGEMAX_LOADTEST_CONCURRENCY=2 \
USAGEMAX_LOADTEST_CONFIRM=staging \
USAGEMAX_LOADTEST_URL=https://stage.example.test/api/v2/usage/snapshots \
USAGEMAX_LOADTEST_ALLOWED_ORIGIN=https://stage.example.test \
USAGEMAX_LOADTEST_CONVEX_URL=https://example-stage-123.convex.cloud \
USAGEMAX_LOADTEST_ALLOWED_CONVEX_ORIGIN=https://example-stage-123.convex.cloud \
USAGEMAX_LOADTEST_CREDENTIALS_FILE=/private/staging-collectors.json \
bun run loadtest:ingest
```

- The default `snapshots` mode exercises 20 wide, 101-model snapshots with two
  workers and receipt replays. `telemetry` sends zero-token observability
  events to `/api/v1/telemetry/llm`. These modes accept a single staging
  `USAGEMAX_LOADTEST_TOKEN` and `USAGEMAX_LOADTEST_DEVICE_ID` instead of a file.
  Their receipt checks do not establish dashboard reconciliation.
- For `mixed`, place the shared workspace's devices first to concentrate writes.
  The first 5% of devices upload 90 days across three sources. The remainder
  upload a single increment. Each includes one synthetic session. Change
  `USAGEMAX_LOADTEST_IMPORTS` to select the exact number of historical imports.
  The 1,000-device preview schedules 14,450 model rows and 5,650 HTTP requests
  including 1,000 device preflights. Compare a 900-second spread with a
  zero-second burst under the same worker limit. Start small and check staging
  spend before increasing the budget. In-flight uploads are bounded by the
  worker count, even for a synchronized burst.
- The default `USAGEMAX_LOADTEST_HTTP_BUDGET` is 250. Staging caps it at 25,000
  and caps concurrency at 25 workers for single-mode tests or 50 for mixed
  tests. Mixed runs additionally cap input at 20,000 model rows. The harness
  stops on authentication or throttle responses, inconsistent receipts,
  dashboard errors or five failed scenarios. Each operation has one attempt
  by default. For a second trial, set `USAGEMAX_LOADTEST_ATTEMPTS=3` to exercise
  the CLI's retry policy for snapshot operations. The extra attempts share
  the unused HTTP budget, including any retries of explicit local signup
  transaction conflicts. The harness aborts when a retry would exceed this
  budget. Inspect `firstAttemptErrors` (network and non-2xx upload or preflight
  errors), `retries` and `signupRetries` even when every scenario succeeds.
  Revoke test credentials and remove the staging dataset after the test.

### Interpret results

Require zero failures and skipped scenarios, no abort reason, and
`accountingVerified: true` for mixed and local runs. The mixed workload
compares each viewer's starting totals with successful uploads across both
live queries and allows 15 seconds for convergence. The local mode also
checks every fresh profile independently. A failed run can leave partially
accepted data. Recreate the fixture before comparing trials.

Track p50/p95/p99 by HTTP operation and scenario, achieved completion rate,
launch delay, initial dashboard load and final convergence after the last
successful upload per profile. Launch delay includes worker queueing.
HTTP byte counts cover request and response bodies in the measured phase.
Dashboard bytes measure serialized query results. WebSocket handshakes,
reconnects and internal Convex executions are outside the HTTP budget.
Record Convex function calls, database bandwidth, scheduled backlog, conflicts
and Vercel usage before and after each trial. Divide the deltas by completed
devices and by new model rows. Measure steady syncs and initial imports
separately, then multiply by expected monthly changed syncs and onboardings
to estimate cost at current plan rates. Local timings alone cannot certify
hosted throughput or spend.

## Recovery

- When Cursor changes a paginated report, the importer keeps the last complete
  amount and retries from page one after one, two and four minutes plus jitter.
  Repeated changes to the open day defer another attempt until after UTC midnight.
  Check the provider report and reconnect if a closed day keeps changing.
  Changes that preserve page counts and totals can escape this check.
- A lost snapshot response is replay-safe through collector-scoped partition receipts.
- A failed run may have committed complete source/day partitions; retrying a new run compares against server-owned snapshots and does not duplicate them.
- Raw telemetry expires independently of authoritative accounting snapshots.
- Restore projections from collector snapshots and retained non-expired request events; do not treat local CLI checkpoints as server authority.

### Model catalog health

Convex checks the OpenAI, Anthropic, Cognition, xAI and Google price lists at
04:11, 10:11, 16:11 and 22:11 UTC. The 04:11 run also reads one shared
models.dev document for the supplemental providers in
[`officialPricingSchema.ts`](../convex/officialPricingSchema.ts). All requests
use fixed public URLs. No customer data is sent to a pricing source.

1. Run `bun run coverage:models` to check live feeds, eligible rates and
   ccusage release metadata without writing to Convex. The **Model coverage**
   workflow runs at 05:29 UTC daily. For a ccusage version mismatch, review
   the changes and run `node --test packages/cli/src/parser-contract.test.js`
   against the proposed update before releasing the collector.
2. In the target Convex deployment, run `officialPricing:status` with `{}`.
   Compare each provider's last check, last success, model count, effective
   day and next retry. Changed prices apply from the next full UTC day.
3. For `source_unavailable`, check connectivity, redirects, content type and
   response size. For `invalid_source`, compare the published table or JSON
   with parser fixtures and investigate a sudden drop in model count. Preserve
   the previous catalog until the replacement passes validation.
4. The hourly sweep at minute 41 retries failed providers up to three times
   with increasing delays. After a fix, `refreshOfficialPricing:refresh` with
   `{"providers":["openai"]}` refreshes just that provider. Confirm a new
   successful check. An unchanged catalog keeps its original effective day.

After 72 hours without success, UsageMax pauses new quotes from that catalog.
At minute 51 of each hour, `pricingBackfill:retryMissing` checks up to 250
indexed snapshots delayed by stale rates or a usage day ahead of UTC. It
backs off between attempts and stops after six. A missing model, ambiguous
tier or unverified token breakdown needs separate review.
In **Workspace → Usage → History → Model pricing**, compare the loaded rows
with catalog health. Use **Filter history** to isolate a model and source.

### Historical model pricing

The server checks eligible collector snapshots against verified effective-dated rate cards during sync. The backfill applies the same rules to existing snapshot rows. It archives the original estimate in the snapshot and updates the matching cost projections in one transaction. Provider-reported charges and rows with ambiguous tiers, cache TTL, or projection attribution retain their source amounts.

Devin CLI and Local SWE costs use Cognition's published regular list rates as estimates. They apply to eligible local token snapshots, including sessions covered by subscriptions or promotions. Devin Cloud charges continue to come from provider reports.

Run `pricingBackfill:preview` with a null cursor and follow its returned cursor until `done`. Review the aggregate counts, then run `pricingBackfill:start` and monitor `pricingBackfill:status`. The hourly recovery schedule resumes interrupted jobs and starts a new sweep when the backfill version changes. Use a new version if new historical rates make existing snapshots eligible.

## Account deletion

- A confirmed deletion immediately revokes workspace collectors and starts a seven-day recovery window.
- Cancellation restores only collectors revoked by that specific request.
- At expiry, a bounded, resumable Convex job makes the profile private first, then removes public rows, telemetry, projections, snapshots, collector credentials, audit records, membership, profile, workspace, and the otherwise-unreferenced app user.
- The daily recovery cron resumes interrupted jobs. Anonymous network-level counters remain as non-identifying service statistics.
