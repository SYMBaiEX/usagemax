# UsageMax telemetry contracts

UsageMax accepts reconciled daily snapshots and individual request events.

## HTTP API policy

The public `/api` namespace currently serves API version 1 and identifies it
with `X-API-Version: 1`. Errors use `{ error, message, hint, documentation }`. Rate-limit
responses include `Retry-After` only when the server has a bounded retry value;
there are no fabricated remaining-quota headers. The retired screen route
returns `Deprecation: true` and a `Sunset` date. `POST /api/v1/sandbox/validate`
validates the content-free telemetry batch contract without authentication or
storage and never accepts prompts, completions, secrets, or unknown fields.

### Collector diagnostics

`GET /api/v1/devices/status` is a read-only credential check. Send the collector
key in `Authorization: Bearer …` and, when checking a particular installation,
send `x-usagemax-device-id`. The response never includes the token, its hash, or
the raw authorized UUID. A recognized key reports its collector type, write
scopes, profile/name, activation state, and one of `active`, `revoked`,
`workspace_disabled`, `membership_inactive`, `device_mismatch`, or `scope_missing`.
The response also reports whether the `telemetry:write` scope is present through
`scopeStatus` and `ingestAuthorized`. A key created through the advanced account
flow is active immediately and remains unbound
until its first valid write; linked CLI keys are bound during link exchange.

HTTP `200` means the credential was recognized, not necessarily that ingestion
is authorized: check both `scopeStatus` and `ingestAuthorized`. HTTP `409` means
the supplied installation UUID does not match the key's binding; HTTP `401`
means the credential was not accepted. A numeric-only CLI projection is
`[httpStatus, ingestAuthorized ? 1 : 0]`, so `200 1` is authorized and `200 0`
is recognized but blocked. A write-path smoke test may POST one `agent_state`
event with every token counter and `costMicros` set to zero; it returns `202`
for a new batch and `200` for an identical replay. This is observability-only:
`agent_state` does not update token or spend accounting, and the probe can bind
an unbound advanced key.

- **Snapshot v2** is the recommended path for local coding-agent history. It is
  authoritative, correction-aware, and optimized for a short-lived CLI run.
- **Event v2** records live model attempts, tool calls, agent state, and outcomes.

Neither path accepts prompts, completions, files, or tool payloads.

## Authoritative snapshot endpoint

`POST https://usagemax.com/api/v2/usage/snapshots` accepts a small operation
envelope. The link response supplies the exact `snapshotUrl`; clients must not
derive it or depend on an infrastructure-provider hostname.

A run follows this sequence:

1. `begin` declares a UUID `runId`, mode, source inventory, partition count, and
   coverage bounds. `inventoryComplete` only certifies that local discovery
   finished. `parserCoverageCertified` separately states that the parser can
   account for every source/day in the requested range; omit or set it false
   unless a source-level manifest proves that claim.
2. `sessions` uploads opaque, installation-scoped session hashes in chunks of
   at most 250. Local paths and raw session identifiers never leave the device.
3. `partitions` uploads at most 20 source/day partitions per request, with at
   most 100 provider/model rows per partition.
4. `complete` atomically publishes coverage and leaderboard metadata only after
   every declared partition has been accepted. `fail` records a bounded error
   code without advancing the local checkpoint.

The canonical row identity is:

`collector + source + UTC day + provider + model`

Each partition carries a monotonically increasing revision, a stable
`partitionId`, and a server-recomputed payload hash. Replaying the same payload
is safe. Reusing an idempotency key for different content is rejected.
A parser-certified complete partition can remove rows that disappeared locally;
without both parser certification and a complete source inventory, lower
counters and omitted rows are kept at their last accepted values. The native
ccusage adapter currently sends aggregate output without a per-file/day
manifest, so its full scan is reported as unverified and cannot authorize
decreases or deletion cleanup. The HTTP endpoint caps each JSON request at 2 MB;
the CLI targets 1.5 MB for partition batches and checkpoints every acknowledged
request so interrupted runs can resume idempotently.

Snapshot token buckets mirror ccusage's disjoint local accounting categories:
input, output, cache read, cache write, reasoning, and unclassified. Their exact
sum must equal `totalTokens`. Aggregate reports do not fabricate request counts.
Unknown pricing remains explicitly unknown and contributes no guessed cost.

For recognized collector versions, UsageMax can estimate eligible snapshots
from a provider-specific source or a qualified model ID. Direct Codex and Claude
estimates can receive API-equivalent corrections. Reported amounts stay intact.
The model, usage date and disjoint counters must establish the rate, including
any context tier and cache-write duration. New prices apply from the next UTC
day. See [catalog health and retries](operations-runbook.md#model-catalog-health).

The official CLI performs a one-shot scan and exits. It does not install a
resident filesystem watcher. A first sync, explicit `--full` sync, or inventory
revision can catalog history back to 2024; normal runs send only changed
partitions.

## Event endpoint

UsageMax records one normalized event per provider attempt. Retries share a
`logicalRequestId` but must have distinct `eventKey` values. Every HTTP batch also
requires an `Idempotency-Key`; replaying an identical batch is safe, while reusing
the key for different data returns `409`.

### Native endpoint

`POST /api/v1/telemetry/llm`

Required event fields:

- `eventKey`: stable source identifier, maximum 180 characters
- `model`: resolved model name
- `occurredAt`: ISO timestamp or Unix milliseconds

Useful optional fields:

- `eventType`: `model_request`, `tool_call`, `agent_state`, or `outcome`
- `logicalRequestId`, `sessionId`, `agentId`, `parentAgentId`, `agentName`
- `source`, `provider`, `requestedModel`
- `inputTokens`, `outputTokens`, `cacheReadTokens`, `cacheWriteTokens`, `reasoningTokens`, `totalTokens`
- `costMicros`, `latencyMs`, `timeToFirstTokenMs`
- `costBasis`: `reported`, `estimated`, or `unknown`
- `pricingSource`, `pricingVersion`, `serviceTier`, `region`, `currency`, `modality`
- `projectId`, `costCenter` for private allocation and future chargeback
- `status`: `ok`, `error`, or `cancelled`
- `state`, `task`, `traceId`, `spanId`
- `completeness`: `reported`, `estimated`, or `unknown`

Every authenticated usage write request must include `X-UsageMax-Device-ID` with the
stable installation UUID. The public Next proxy and the Convex HTTP boundary
both enforce this requirement, so reaching the infrastructure host directly
cannot bypass installation binding. Status reads may omit the header to inspect
the credential's unqualified state; supplying it reports `matched` or
`mismatch` without returning the stored UUID.

One request accepts 1–100 events and at most 1 MB of JSON. Across event and
snapshot APIs, each collector is limited to 180 operations and 20,000 accepted
items per minute, with bounded burst capacity. Timestamps before 2024 or more
than five minutes in the future are rejected.

For event schema v2, token categories follow the current OpenTelemetry GenAI convention:

- `inputTokens` includes every input token, including cache reads and writes.
- `cacheReadTokens` and `cacheWriteTokens` are informational subsets of input.
- `reasoningTokens` is an informational subset of output.
- `totalTokens` is therefore normally `inputTokens + outputTokens`, not the sum
  of every field. Send `totalTokens` explicitly when a provider defines it
  differently.

Public accounting projections convert event counters to **disjoint** buckets:
cache reads/writes are removed from input, and reasoning is removed from output.
The original provider counters remain unchanged on each raw event. If a source's
reported total contradicts its categories, the total is preserved as unclassified
rather than inventing a split. Legacy ccusage aggregate events retain their
explicit disjoint-input convention. Native events default to schema v2; the
legacy aggregate signature or an explicit schema v1 selects the old convention.

`costMicros` is only meaningful together with `costBasis`. A provider-returned
zero is still `reported`. Mark a locally calculated amount `estimated`.
`pricingSource` and `pricingVersion` identify the calculator or billing export.

Only `model_request` events update token and spend accounting. `tool_call`,
`agent_state`, and `outcome` events may feed bounded enterprise telemetry without
changing profile totals, sessions, spend, or leaderboards. Display frames and
animation heartbeats are not part of this API.

### Automatic event estimates

For a successful schema v2 `model_request` with no cost, omit `costMicros`,
`pricingSource` and `pricingVersion`. Send the exact provider and resolved
model ID. Supply these values only when the request meets all conditions.

| Native field | OTLP attribute | Required value |
| --- | --- | --- |
| `modality` | `usagemax.modality` | `text` |
| `serviceTier` | `gen_ai.request.service_tier` | `standard` |
| `region` | `usagemax.region` | `global` |
| `currency` | `gen_ai.usage.cost.currency` | `USD` |
| `completeness` | Derived from usage attributes | `reported` |

Include positive reported input and output counts and all applicable cache
and reasoning subsets. A fresh rate for the usage day must match the route,
model variant and token breakdown. Requests with a different requested model,
unresolved cache-write pricing or contradictory totals remain unpriced.
UsageMax records the rate source, version and `estimated` basis when it can
calculate a quote. A missing price otherwise stays `unknown`. Replays use
the original payload and never reprice accepted events.

### OTLP endpoint

`POST /api/v1/traces` accepts OTLP/HTTP JSON `resourceSpans`. UsageMax maps the
OpenTelemetry GenAI semantic attributes into the native content-free contract,
including `gen_ai.usage.cache_read.input_tokens`,
`gen_ai.usage.cache_creation.input_tokens`, and
`gen_ai.usage.reasoning.output_tokens`. Deprecated UsageMax aliases remain
accepted during migration.
Pricing context is accepted from `gen_ai.usage.cost.source`,
`gen_ai.usage.cost.version`, `gen_ai.request.service_tier`, `cloud.region`, and
`gen_ai.usage.cost.currency`; UsageMax-specific aliases are also supported.
OTLP protobuf and gzip belong in the planned collector gateway rather than the
MVP Convex HTTP action.

## Privacy boundary

The allowlist intentionally excludes prompts, completions, source code, file
paths, tool arguments, tool output, environment variables, and free-form OTLP
attributes. API keys are SHA-256 hashed before storage. Public profiles are
separate from workspace telemetry and are designed to be opt-in.
The public API location and client source are not secrets. Each installation
receives a random 256-bit, write-only collector credential that is shown once,
stored only in that installation's user-private config, bound to its stable
installation identity, rate-limited, and independently revocable. UsageMax does
not place shared backend credentials in the CLI or browser bundle.
Imported device names are salted and hashed before persistence. Public grouped
data uses stable labels such as `Device 1`; hostnames never enter the public
projection.
