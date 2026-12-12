# UsageMax CLI

Connect the AI usage history on a computer to one private UsageMax workspace.
The CLI scans locally, uploads bounded aggregates, and exits.

[UsageMax](https://usagemax.com) · [Account](https://usagemax.com/account) ·
[CLI documentation](https://usagemax.com/cli.md) ·
[API contract](https://usagemax.com/openapi.json) ·
[npm package](https://www.npmjs.com/package/usagemax) ·
[source repository](https://github.com/SYMBaiEX/usagemax/tree/main/packages/cli)

This package is the open-source `usagemax` command-line collector. It is not a
JavaScript or Python SDK and does not expose an import API. For programmatic
integrations, use the documented [OpenAPI contract](https://usagemax.com/openapi.json)
or the public [agent surfaces](https://usagemax.com/?mode=agent); the package
itself is intended to be invoked as a short-lived local process.

See the repository's [SDK and integration surface](https://github.com/SYMBaiEX/usagemax/blob/main/docs/sdk-ecosystem.md)
for the supported client matrix. UsageMax does not advertise Python or Go
packages until they are separately reviewed and published.

## Requirements

- Node.js 20 or newer
- Bun or npm
- For uploads, a UsageMax account and one link code per computer or WSL distribution
- For Devin history, Node.js 22.13+, Bun or the `sqlite3` command

## Quick start

```bash
# Preview local usage before linking. After installation both commands work offline.
npx --yes usagemax summary --days 30
npx --yes usagemax sync --dry-run --offline-pricing --explain

# Create a one-use code at https://usagemax.com/account. Pick one runner.
bunx usagemax link UMX-XXXX-XXXX-XXXX-XXXX

# npm users can run the same one-shot command with npx.
npx --yes usagemax link UMX-XXXX-XXXX-XXXX-XXXX

# Linking includes a first sync. For subsequent uploads run
npx --yes usagemax sync
```

The CLI checks npm's `latest` dist-tag at most twice per day. Run
`usagemax update` to update a global installation through the package manager
that launched it (Bun or npm). Add `--check` for a read-only check, or
`--json` for automation. A command suffix such as `usagemax update sync` hands
that command to the newest release. If the installed CLI is current or ahead,
it runs locally. `--check` and `--no-install` only report the command name and
omit all arguments, including one-use codes. Set
`USAGEMAX_AUTO_UPDATE=1` for an explicit automatic handoff. Use `--no-update-check` or set
`USAGEMAX_DISABLE_UPDATE_CHECK=1` in offline environments. Interactive
terminals show a small stderr progress line; JSON,
quiet, CI, and scheduled runs remain machine-readable and quiet.

Agent-friendly checks can request JSON and keep the secret out of arguments and
logs. This example only inspects local source coverage:

```bash
set +x
bunx usagemax doctor --deep --json | jq '{complete: .inventoryComplete, sources: .detectedSources}'
```

The JSON shape is intended for local automation; unsupported or unavailable
sources remain explicitly reported rather than being inferred.

The link code expires after ten minutes and is consumed once. The account-side
computer name is retained. Pass `--name "Work laptop"` only when the current
CLI should explicitly override it.

Each installation gets a stable random ID and a new write-only collector key.
Relinking or renaming that installation rotates the key without creating a
second device. Do not link two installations to the same copied or
network-mounted log tree; cross-installation duplicate history is ambiguous.

## Offline usage and spend

`usagemax summary --days 7 --json` reads the last seven UTC days including today.
Choose 1–365 days or omit the flag for 30 days. It includes Devin requests and
all supported ccusage sources. No account or collector key is needed. Keep the
output private if it contains custom model names. `estimatedCostMicros` is the
known subtotal in millionths of a US dollar. A null estimate means pricing
is unavailable. Check `unpricedTokens` for gaps. The dashboard can differ as
the server applies refreshed rate cards and checks tier evidence.

`sync --dry-run --offline-pricing` previews the upload plan before linking.
With a saved checkpoint it previews the next sync. A saved upload takes
precedence over a new scan. A preview never sends aggregates or creates a
device identity.

In 0.3.16, `link --json` returns a single object with `linked`, `sync`
(`complete`, `skipped` or `failed`) and a nested `result` on successful upload.
After an initial upload failure the link is retained. Run `usagemax sync` to resume.

## Commands

```text
usagemax                         Sync changed local usage
usagemax link <code> [options]   Link and sync a computer
usagemax sync [options]          Reconcile local usage once
usagemax summary [--days 30]     Inspect local tokens and estimates by model
usagemax status                  Show local link state
usagemax doctor                  Check discovered sources
usagemax report [ccusage args]   Run a local ccusage report
usagemax provider devin|cursor|windsurf   Read usage from a provider API locally
usagemax token status            Diagnose a key piped on stdin
usagemax telemetry test          Send one zero-token write-path smoke event
usagemax service install        Opt into periodic OS checkpoints
usagemax service status|run|uninstall
usagemax unlink [--revoke]       Remove local credentials
usagemax update                  Update the global CLI through Bun or npm
usagemax update --check          Check without installing
usagemax update sync             Run sync through the newest CLI release
```

Useful options:

```bash
bunx usagemax sync --full                 # all retained local history
bunx usagemax sync --archives             # one-time compressed-history recovery
bunx usagemax sync --restart              # restart an expired saved upload
bunx usagemax status --remote --json      # remote check; secret is never printed
bunx usagemax telemetry test --json       # one observability event; no accounting change
bunx usagemax doctor --deep --json        # parse and audit retained history
bunx usagemax link UMX-… --no-sync        # link without uploading yet
bunx usagemax --version --json             # print CLI and ccusage versions
bunx usagemax update --json                # update and return machine-readable status
bunx usagemax update --check --json        # check without installing
bunx usagemax unlink --json                # safe automation result; no secret output
```

## CLI product telemetry

The CLI shows a first-run notice and can send one activity signal per UTC day
from eligible interactive runs. The signal contains a rotating daily pseudonym,
the CLI version, OS family, and CPU architecture. It carries no account
identifier, command data, or usage history.

Run `usagemax telemetry status` to see the current preference, or
`usagemax telemetry disable` to opt out. `USAGEMAX_TELEMETRY_DISABLED=1` and
`DO_NOT_TRACK=1` also disable it. See the
[CLI product telemetry guide](https://docs.usagemax.com/cli-analytics).

## Sources and coverage

Sync uses ccusage's live LiteLLM catalog and models.dev fallback. Bundled rates
remain available if a refresh fails. Use `usagemax sync --offline-pricing` or
`USAGEMAX_OFFLINE_PRICING=1` for bundled rates on demand or in scheduled
environments. The flag controls pricing lookups only. Sync still contacts
UsageMax when uploading.

UsageMax pins [ccusage v20.1.3](https://github.com/ccusage/ccusage/releases/tag/v20.1.3)
and supports its 20 adapters, including Amp, Antigravity, Claude Code, Cline, Codebuff,
Codex, DeepSeek Harness, GitHub Copilot CLI, Factory Droid, Gemini CLI, Goose, Grok Build, Hermes,
Kilo Code, Kimi CLI, OpenClaw, OpenCode, Pi, Qwen Code, and ZCode. Named
Pi-format stores are discovered as well. UsageMax disables ccusage's own product telemetry.
The first sync after a parser version change reconciles retained history
from 2024-01-01. Subsequent runs return to the normal incremental schedule.

The collector requests ccusage's per-model breakdown. Newly observed models
can sync before a rate becomes available. Qualified IDs keep the provider
route and original model label. Previously uploaded source/day/model rows
keep their checkpoint identity so a classification change cannot count
the same tokens twice.

Codex can report a mix of service tiers for one day. If its recorded
tiers include fast, flex, ultrafast, unknown, or incomplete token counts,
UsageMax keeps ccusage's combined estimate for that Codex day. The upload
marks the day as `tier-unverified` without sending the tier breakdown.
For days with no recorded tiers, standard API-equivalent comparisons are
still available. These comparisons do not measure subscription charges.

When ccusage explicitly flags a missing price, the first online incremental
scan of a new UTC day rechecks affected dates in the previous three days.
The collector saves only the retry dates alongside its normal checkpoints.
Older dates are checked during weekly full scans. No extra background process
or software installation is needed.

`usagemax doctor --deep --json` and the JSON result of a parsed sync include
`modelCoverage`. It counts provider/model pairs, pairs and tokens flagged by
ccusage as missing rates, tokens without a model and tokens without a token
category. Use `sync --explain` to see these counts in the terminal. The counts
use local evidence for the scanned range. The server separately estimates
eligible snapshots such as Devin CLI usage. A missing local price does not
imply a zero bill.

The collector follows the supported provider environment overrides and bounded
home locations. It recognizes Claude Desktop sessions, `.cc-mirror`, renamed
Claude/Codex backup folders, and supported Windows homes from WSL. In WSL, use
one collector for the Windows provider homes it can read instead of linking the
same history again from Windows.

Full scans catalog retained history from 2024 onward. `sync --archives` safely
extracts supported Claude JSONL members into a private temporary directory and
removes them after reconciliation. Normal runs do not crawl the whole disk or
unpack archives.

DeepSeek Harness defaults to `~/.dsh/sessions`. Set `DSH_HOME` to one or more
comma-separated roots that each contain `sessions/` to collect custom paths.

UsageMax reads Devin CLI and Devin Local token counters from
`~/.local/share/devin/cli/sessions.db` on macOS and Linux, or
`%APPDATA%\devin\cli\sessions.db` on Windows. Set `DEVIN_DATA_DIR` to the directory
containing a custom database. Run `usagemax service install` with that variable
set to keep the same path on scheduled syncs. In WSL, the collector can use the
selected Windows user's database when there is no local Devin database.
Node 22.13+, Bun, and systems with the `sqlite3`
command can read it. Run `usagemax sync --full` to import retained history.
Incremental scans include the preceding UTC day to catch late writes. Duplicate
copies of a request count once. Model names and token counts appear in workspace History. UsageMax estimates
supported models at [Devin's published list rates](https://docs.devin.ai/desktop/models),
including usage covered by a subscription or promotion.

## Provider usage reports

```bash
usagemax provider devin --org org-example --json
usagemax provider devin --org org-example --daily
usagemax provider cursor --email member@example.com --json
usagemax provider windsurf --json
```

Set `DEVIN_API_KEY` to a v3 service user key or personal access token. Set
`DEVIN_ORG_ID` to supply the organization without a flag. The default report
groups session ACUs by the UTC day each session was created and includes Teams
on-demand spend where Devin supplies it. Use `--daily` for Enterprise billing-day
consumption (UTC−08:00), including Cascade, Terminal, Automations, and Review
where available. The reports require `ViewOrgSessions` and `ViewOrgConsumption`,
respectively. [Devin sessions API](https://docs.devin.ai/api-reference/v3/sessions/organizations-sessions) · [Devin consumption API](https://docs.devin.ai/api-reference/v3/consumption/organizations-consumption-daily)

Set `CURSOR_API_KEY` to a Cursor Team Admin API key. The report shows recorded
tokens, the count of events with token data, and Cursor charges in USD cents,
grouped by UTC date. Omit `--email` for the whole team. [Cursor Admin API](https://cursor.com/docs/account/teams/admin-api#get-usage-events-data)

Set `WINDSURF_API_KEY` to a Windsurf service key with **Analytics Read** or a
Devin service user key with **Use Local Analytics API**. The beta endpoint
reports ACUs, prompt and flex credits, or token buckets according to the team's
billing strategy and credential. [Windsurf and Devin Desktop Analytics API](https://docs.devin.ai/desktop/accounts/api-reference/get-consumption)

All provider reports default to the last 30 days, including today. Use `--since` and
`--until` for an inclusive range of up to 31 days. Reports run locally and the
CLI sends API keys only to the selected provider.

### Sync to the workspace dashboard

Link the CLI to the intended workspace, then run the report with `--sync` and
a stable `--account` label. Use a lowercase label such as `engineering` and
reuse it for the same provider account. Cursor member filters are available for
local reports. Use the whole team report for sync.

```bash
usagemax provider devin --org org-example --sync --account engineering
usagemax provider cursor --sync --account engineering
usagemax provider windsurf --sync --account engineering
```

Open **Workspace → Usage → Provider usage**. The table shows tokens, ACUs,
prompt credits, flex credits, and reported charges in their own columns. Devin
session and Enterprise billing reports have distinct labels. The same workspace
member can refresh the account from another linked computer. Sync replaces
previous values for the days the provider returns. Provider usage is private to
the linked workspace and viewable by members with finance read access.

## Safe collector diagnostics

An advanced key from **Advanced · custom telemetry collector** is a
`umx_` prefix followed by 64 lowercase hexadecimal characters. Pipe it through
stdin; never pass it as an argument or put it in a URL:

```bash
set +x
set -o pipefail
printf '%s' "$USAGEMAX_COLLECTOR_TOKEN" \
  | bunx usagemax token status \
      --json
```

The `token status` and `telemetry test` commands are included in CLI `0.3.12`.
If a fresh environment still has an older npm tag, run `usagemax update token status` or
`node packages/cli/src/cli.js token status` from this repository until the new
package is published.

The response is read-only and contains only status, type, scopes, profile/name,
activation state, and a binding result of `unbound`, `bound`, `matched`, or
`mismatch`. It never returns the token, hash, or raw authorized UUID.

For a numeric-only result suitable for a smoke check:

```bash
set +x
set -o pipefail
printf '%s' "$USAGEMAX_COLLECTOR_TOKEN" \
  | bunx usagemax token status \
      --json \
  | jq -r '[.httpStatus, (if .ingestAuthorized then 1 else 0 end)] | @tsv'
```

`200 1` is active and ingestion-authorized. `200 0` is recognized but blocked;
inspect `status` and `scopeStatus` in the unfiltered JSON. `409 0` is a device
binding mismatch. `401 0` means the format/key was rejected.

New advanced keys are active immediately and need no activation or propagation.
They bind on their first valid write. Linked CLI keys are bound during the link
exchange. A `401` means the key format is invalid or the key is unknown,
revoked, disabled, or from another deployment. A `409` means the supplied
installation does not match. A recognized key missing `telemetry:write` has
`status: scope_missing`, `scopeStatus: missing_telemetry_write`, and
`ingestAuthorized: false`.

For a write-path smoke check, run `usagemax telemetry test`. A linked install
uses its stored collector key. For an advanced key, pipe it through stdin:

```bash
set +x
printf '%s' "$USAGEMAX_COLLECTOR_TOKEN" \
  | bunx usagemax telemetry test \
      --token-stdin \
      --json
```

The command sends one `agent_state` event with all token counters and
`costMicros` set to zero. It never sends prompts or raw logs. The event is
observability-only and does not update accounting; the first accepted write
binds an otherwise unbound advanced key to the CLI installation. Rejected
credentials return a non-zero process exit code for reliable scripts.

## Privacy and resource use

The CLI uploads aggregate token counters, provider/model names, source names,
dates, cost provenance, coverage state, and opaque SHA-256 session identities.
It never uploads prompts, completions, source code, file contents, project
paths, tool payloads, or provider credentials.

Every sync is one-shot. A complete unchanged inventory can skip parsing and
uploading on the same UTC day. After time offline, the next incremental scan
covers the last reconciled UTC day through today, including activity after
the previous sync. New sources, weekly reconciliation, `--full` and
`--archives` trigger a full scan. Historical uploads use
250 opaque sessions per request and partition batches capped at 20 items and
1.5 MB. Partition order is preserved and each acknowledged batch is checkpointed
so a retry can safely resume.

The terminal summary reports inventory, parse, planning, and upload time. JSON
keeps `durationMs` and adds `timingsMs`, `uploadPlan`, and `uploadMetrics`;
upload metrics count server-acknowledged logical operations (a retry remains
inside one operation) and local checkpoint-write time.
`--explain` shows reported dates, discovered sources with no rows in that range,
and a few source/day/model identifiers for lower counters held at their prior
values. It never prints local file paths.

The metadata inventory and parser coverage are separate. `doctor --deep` reports
the dates/sources present in ccusage output, warning-line counts, and aggregate
metadata for JSONL files at least 64 MiB (never their paths). Large files are a
review signal, not proof of a parser error. Since ccusage currently returns
aggregates rather than a per-file/day parse manifest, UsageMax marks parser
coverage unverified and keeps lower/omitted counters unchanged; the data
confidence UI does not label inventory success as parser-certified history.

Optional scheduling invokes the same process at low priority:

```bash
npm install --global usagemax            # or bun install -g usagemax
usagemax service install                 # approximately every 15 minutes
usagemax service install --every 30      # 5–1440 minutes
usagemax service status
usagemax service uninstall
```

The scheduler uses a user LaunchAgent on macOS, a user systemd timer on
Linux/WSL, and Task Scheduler on Windows. It does not install a resident
watcher, wake a sleeping computer, download packages per run, or replay missed
intervals. Failures back off for up to six hours and the collector lock prevents
overlapping syncs.

`service status` and `doctor` report whether the job is pending, stale, in backoff,
partially successful or healthy. A successful unchanged scan can have zero
acknowledged operations. Reinstall the service after changing the runtime or
source paths. Reinstalling resets the retry delay and preserves usage.

## Recovery and checkpoints

Uploads are idempotent and resumable. Before network I/O, the CLI saves a
journal containing the current run, ordered operations, and next checkpoint
in the user-only config directory. Each acknowledgment advances a small,
checksummed cursor. A lost cursor safely replays saved operations. If a process or network request
fails, rerun:

```bash
usagemax sync
```

An expired run can be restarted with `sync --restart`; already accepted usage
remains safe. Do not delete `config.json` to retry a failed upload. See the
[operations runbook](https://github.com/SYMBaiEX/usagemax/blob/main/docs/operations-runbook.md)
for recovery guidance.

## Development

From the repository root:

```bash
bun install
bun run --cwd packages/cli test
bun run --cwd packages/cli pack:check  # dry-run; lifecycle scripts disabled
```

`pack:check` only inspects the local archive shape. It does not publish, contact
the npm registry, or establish that any registry tag contains this version.

The package is MIT-licensed. See the included [LICENSE](LICENSE), the
repository [LICENSE](https://github.com/SYMBaiEX/usagemax/blob/main/LICENSE),
[security policy](https://github.com/SYMBaiEX/usagemax/blob/main/SECURITY.md),
and [contributing guide](https://github.com/SYMBaiEX/usagemax/blob/main/CONTRIBUTING.md).
