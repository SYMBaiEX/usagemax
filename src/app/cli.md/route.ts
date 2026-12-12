const markdown = `---
title: UsageMax CLI
description: Install, link, sync, and schedule the lightweight UsageMax collector.
canonical: https://usagemax.com/cli.md
last-updated: 2026-12-12
---

# UsageMax CLI

The UsageMax CLI is a short-lived, one-shot collector for supported local AI usage histories. It reads provider files locally, sends bounded aggregate snapshots over HTTPS, and exits. It does not run a filesystem watcher or resident telemetry daemon.

## Install

Run <code>bunx usagemax --help</code> or
<code>npm exec --yes usagemax -- --help</code>. To install a global
command, run <code>npm install --global usagemax</code> and then
<code>usagemax --help</code>. The package is published on
[npm](https://www.npmjs.com/package/usagemax); use the repository source when
you need a release newer than the current public npm tag. The CLI checks npm's
<code>latest</code> dist-tag at most twice per day. Run <code>usagemax update</code>
to update a global installation through Bun or npm; use <code>--check</code> for
a read-only check. Run <code>usagemax update sync</code> to hand a command to the
current release without typing <code>@latest</code>, or set
<code>USAGEMAX_AUTO_UPDATE=1</code> for an explicit automatic handoff. Set
<code>--no-update-check</code> or <code>USAGEMAX_DISABLE_UPDATE_CHECK=1</code> in
offline environments. Interactive
terminals show a small stderr progress line; JSON, quiet, CI, and scheduled runs
remain machine-readable and quiet.

## Preview before linking

With CLI 0.3.16 or later, use <code>usagemax summary --days 30 --json</code>
for a local breakdown of tokens, cache usage, Devin request counts and
estimated spend by source and model. The range includes today in UTC.
A null estimate means the price is unknown. Inspect the upload plan with
<code>usagemax sync --dry-run --offline-pricing --explain</code>. Both commands
work offline once installed. The dashboard can apply newer rate cards.

The same release returns one object from <code>link --json</code>. If linking
succeeds but the upload fails, run <code>usagemax sync</code> to resume.

For automation, add <code>--json</code> to <code>status</code>, <code>link</code>,
<code>unlink</code>, <code>update</code>, or <code>--version</code>. JSON sync
summaries include the CLI and ccusage versions, elapsed milliseconds, coverage,
source list, checkpoint counts, and an explicit <code>skipReason</code> when an
unchanged inventory avoids parsing and upload.

## Link a computer

1. Sign in at [UsageMax](https://usagemax.com/sign-in).
2. Create a one-use computer link from [Account](https://usagemax.com/account).
3. Run <code>bunx usagemax link UMX-XXXX-XXXX-XXXX-XXXX</code> on the computer.
4. Run <code>usagemax sync</code> to upload a bounded reconciliation.

The computer name selected in Account is retained. Use <code>--name "Work laptop"</code> only when you want the current CLI to explicitly override that account-side name.

The link code and collector token are never included in documentation examples, URLs, telemetry fields, or logs. Use <code>usagemax status</code> to inspect local state without printing the token. Add <code>--remote</code> to verify the stored key against UsageMax without exposing it. The <code>token status</code> and <code>telemetry test</code> commands are included in CLI <code>0.3.10</code>; if npm <code>latest</code> still points to an older release, use the repository source until that release is published.

For an advanced key that is not stored by the CLI, pipe the token through stdin and optionally check an installation UUID:

    printf '%s' "$USAGEMAX_COLLECTOR_TOKEN" | usagemax token status

The status check is read-only. It reports the key format, collector scopes, activation state, account-side profile/name, and whether the supplied installation is unbound, bound, matched, or mismatched. New advanced keys do not require activation; linked CLI keys are bound during the link exchange.

To verify the authenticated telemetry write path, run <code>usagemax telemetry test</code>. A linked installation uses its local key; pipe an advanced collector key through stdin with <code>--token-stdin</code>. The command sends one content-free, zero-token <code>agent_state</code> event and exits non-zero when ingestion is rejected. The event may bind an otherwise unbound advanced key to the supplied installation UUID.

Snapshot uploads return a read-only status URL and <code>Location</code> header for the current run. Poll it with the same bearer token and installation UUID; it reports bounded progress and coverage metadata, never snapshot rows, workspace identifiers, or credential hashes.

## Provider usage reports

<code>usagemax provider devin --org &lt;id&gt;</code> shows session ACUs and, where available, on-demand spend. Add <code>--daily</code> for the Enterprise consumption breakdown. <code>usagemax provider cursor</code> shows team token usage and charges. <code>usagemax provider windsurf</code> shows Windsurf or Devin Desktop usage in the team's billing units.

Use <code>--json</code> for machine-readable output. Add <code>--sync --account &lt;label&gt;</code> to upload daily totals to the linked workspace and view them under Usage → Provider usage. The CLI sends provider credentials only to the selected provider. See the [CLI provider setup](https://github.com/SYMBaiEX/usagemax/tree/main/packages/cli#provider-usage-reports).

## Optional scheduling

Use <code>usagemax service install</code> only when periodic checkpoints are wanted. The scheduler invokes the same bounded one-shot process at a low priority; it does not keep a background scanner resident. Use <code>service status</code>, <code>service uninstall</code>, or the platform scheduler controls to manage it.

See the [authentication guide](https://usagemax.com/auth.md), [sandbox](https://usagemax.com/sandbox), and [OpenAPI contract](https://usagemax.com/openapi.json) for the credential and request boundary.
`;

const headers = { "cache-control": "public, max-age=3600, stale-while-revalidate=86400", "content-type": "text/markdown; charset=utf-8", vary: "Accept" };

export function GET() { return new Response(markdown, { headers }); }
export function HEAD() { return new Response(null, { headers }); }
