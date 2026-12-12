<div align="center">
  <a href="https://usagemax.com">
    <img src="https://raw.githubusercontent.com/SYMBaiEX/usagemax/main/public/brand/icon-192.png" alt="UsageMax" width="88" height="88">
  </a>

  <h1>UsageMax</h1>

  <p><strong>Your AI work, in perspective.</strong><br>
  A private-by-default usage ledger for people and teams building with AI.</p>

  <p>
    <a href="https://usagemax.com">Live app</a> ·
    <a href="https://docs.usagemax.com">Docs</a> ·
    <a href="https://usagemax.com/integrations">Integrations</a> ·
    <a href="https://usagemax.com/pricing.md">Pricing</a> ·
    <a href="https://usagemax.com/methodology">How we count</a> ·
    <a href="https://github.com/SYMBaiEX/usagemax/issues">Issues</a>
  </p>

  <p>
    <a href="https://github.com/SYMBaiEX/usagemax/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/SYMBaiEX/usagemax/ci.yml?branch=main&label=checks" alt="Checks"></a>
    <a href="https://github.com/SYMBaiEX/usagemax/actions/workflows/codeql.yml"><img src="https://img.shields.io/github/actions/workflow/status/SYMBaiEX/usagemax/codeql.yml?branch=main&label=codeql" alt="CodeQL"></a>
    <a href="https://www.npmjs.com/package/usagemax"><img src="https://img.shields.io/npm/v/usagemax?label=npm" alt="npm package"></a>
    <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-orange" alt="MIT license"></a>
  </p>

  <p>
    <a href="https://www.skills.sh/symbaiex/usagemax/usage-observability"><img src="https://skills.sh/b/symbaiex/usagemax/usage-observability" alt="usage-observability on skills.sh"></a>
    <a href="https://www.skills.sh/symbaiex/usagemax/enterprise-reporting"><img src="https://skills.sh/b/symbaiex/usagemax/enterprise-reporting" alt="enterprise-reporting on skills.sh"></a>
    <a href="https://www.skills.sh/symbaiex/usagemax/collector-diagnostics"><img src="https://skills.sh/b/symbaiex/usagemax/collector-diagnostics" alt="collector-diagnostics on skills.sh"></a>
  </p>
</div>

<p align="center">
  <a href="https://usagemax.com"><img src="docs/screenshots/home.png" alt="UsageMax dashboard" width="960"></a>
</p>

UsageMax reconciles the AI usage histories already on your computers into one
clear view of tokens, model mix, tracked cost, sessions, and activity. The
open-source CLI performs bounded local scans and uploads aggregate snapshots to
the versioned UsageMax API.

> **The short version:** one-shot collector, private by default, public only by
> choice. Prompts and completions never leave the computer.

## What you get

| Surface | Purpose |
| --- | --- |
| **Private workspace** | Compare computers, providers, models, projects, and cost centers in one tenant-scoped view. |
| **Public profile** | Opt-in profile, leaderboard, activity, model mix, cost estimate, and streaks. |
| **Collector API** | Installation-bound, write-only snapshots and content-free telemetry. |
| **`usagemax` CLI** | A `bunx`-friendly scanner with archive recovery, safe diagnostics, and optional OS scheduling. |
| **Python SDK** | [Install from PyPI](https://pypi.org/project/usagemax/) to read public usage, send telemetry, and work with gateway receipts. |
| **Agent interfaces** | Bounded OpenAPI, MCP, Markdown, WebMCP, A2A, and installable skill surfaces. |

The physical HUD/screen project is intentionally separate from this repository.
It can consume UsageMax telemetry, but it is not required to use the platform.

## Connect a computer

### 1. Create a link code

Sign in at [usagemax.com/account](https://usagemax.com/account), choose
**Link a computer**, give it a name, and copy the one-use command. The code is
valid for ten minutes and can be used once.

### 2. Link and sync

Run the command on the computer or WSL distribution that owns the history:

```bash
bunx usagemax link UMX-XXXX-XXXX-XXXX-XXXX

# Optional explicit name; the account keeps this name for the installation.
bunx usagemax link UMX-XXXX-XXXX-XXXX-XXXX --name "Work laptop"
```

The first link performs a full one-shot sync. Every installation receives a
stable random ID, so relinking or renaming it rotates its key without creating
a duplicate device.

### 3. Reconcile when you choose

```bash
bunx usagemax sync --dry-run --explain  # inspect the bounded plan
bunx usagemax sync                      # upload changed usage
bunx usagemax sync --full               # reconcile all retained history
bunx usagemax status --remote            # check the saved credential safely
```

### Preview before linking

With CLI 0.3.16 or later, run `usagemax summary --days 30` for a local breakdown of tokens, cache reads, estimated spend and pricing gaps. Run `usagemax sync --dry-run --offline-pricing --explain` to inspect the upload plan without an account. Both commands work offline after installation.

### CLI updates and progress

The CLI checks npm's `latest` dist-tag at most twice per day. Run
`usagemax update` to check the live npm release and install that exact version
through Bun or npm; use `--check` for a read-only check. Run
`usagemax update sync` to hand a command to the checked release without typing
`@latest`, or set `USAGEMAX_AUTO_UPDATE=1` for an explicit automatic handoff.
Use `--no-update-check` or set
`USAGEMAX_DISABLE_UPDATE_CHECK=1` in offline environments. Interactive
terminals show a small stderr progress line; JSON,
quiet, CI, and scheduled runs remain machine-readable and quiet.

## Coverage and correctness

UsageMax pins its [ccusage](https://github.com/ccusage/ccusage) dependency and
uses the following adapters: Amp, Antigravity, Claude Code, Cline, Codebuff, Codex,
DeepSeek Harness, GitHub Copilot CLI, Factory Droid, Gemini CLI, Goose, Grok Build, Hermes, Kilo
Code, Kimi CLI, OpenClaw, OpenCode, Pi, Qwen Code, and ZCode. Named Pi-format
stores are discovered as well. A separate local SQLite reader counts Devin model requests, including SWE-2.0 and SWE-2.1.

The collector recognizes supported provider overrides, bounded home locations,
Claude Desktop sessions, `.cc-mirror`, renamed Claude/Codex backup folders, and
supported Windows homes from WSL. Normal syncs inspect known locations and
immediate home entries; they do not crawl the whole disk.

```bash
bunx usagemax doctor                 # metadata-only coverage check
bunx usagemax doctor --deep --json   # retained-history audit
bunx usagemax sync --archives        # one-time compressed-history recovery
bunx usagemax report                 # local ccusage report
bunx usagemax status --json          # version, coverage, checkpoints, and link state
bunx usagemax update --check --json  # machine-readable npm release check
```

Full scans can catalog retained history from 2024 onward. A readable file
inventory is not proof that an aggregate parser consumed every file and day.
UsageMax reports those two states separately; counter decreases and missing
rows remain protected unless the parser explicitly certifies its coverage.
Model IDs come from the logs. The CLI refreshes LiteLLM and models.dev pricing
through ccusage when it parses a sync. Bundled rates are used as a fallback and
can be selected with `usagemax sync --offline-pricing`. Unpriced usage still
counts toward token totals. In [Usage history](https://usagemax.com/workspace?tab=usage#usage-history),
expand **Model pricing** to review missing rates, unidentified models and
the last successful check for each price list. UsageMax checks five provider
price lists every six hours and supplemental rates daily. See the
[catalog runbook](docs/operations-runbook.md#model-catalog-health) for
effective dates, retries and the read-only `bun run coverage:models` check.

Devin CLI and Devin Local model usage is included in normal sync when it is recorded in the local Devin database. For Devin Cloud, Cursor team usage, and Windsurf analytics, use the [provider report commands](https://github.com/SYMBaiEX/usagemax/tree/main/packages/cli#provider-usage-reports). Add `--sync --account <label>` to send daily totals to the linked workspace. Provider credentials are sent only to the selected provider. For sources that lack a supported local history or API, send native or OTLP/HTTP telemetry or use a provider billing export.

## Privacy and resource use

| Stays on the computer | May be uploaded |
| --- | --- |
| Prompts and completions | Aggregate token counters |
| Source code and file contents | Provider, model, and source names |
| Project paths and tool payloads | Dates, costs, and coverage state |
| Provider credentials and secrets | Opaque SHA-256 session identities |

The CLI is short-lived. It skips unchanged inventories, parses only the
necessary date range, uses a local lock to prevent overlap, and never downloads
a package per run. Optional scheduling invokes the same one-shot process and
backs off after failures.

```bash
bun install -g usagemax
usagemax service install          # approximately every 15 minutes
usagemax service install --every 30
usagemax service status
usagemax service uninstall
```

Scheduling is opt-in. macOS uses a user LaunchAgent, Linux/WSL uses a user
systemd timer, and Windows uses Task Scheduler. Sleeping or battery-powered
computers are not needlessly woken.

## Credentials and safe diagnostics

UsageMax has separate credentials for website sign-in, one-use linking, and
collector writes. A collector key is exactly `umx_` followed by 64 lowercase
hexadecimal characters. It is generated server-side, displayed once, stored
locally with user-only permissions, and stored by UsageMax only as a SHA-256
hash.

For an **Advanced · custom telemetry collector** key, pipe the secret through
stdin. Never put it in a command-line argument, URL, request body, repository,
or log:

```bash
set +x
set -o pipefail
printf '%s' "$USAGEMAX_COLLECTOR_TOKEN" \
  | bunx usagemax token status \
      --json \
  | jq -r '[.httpStatus, (if .ingestAuthorized then 1 else 0 end)] | @tsv'
```

`token status` and `telemetry test` are included in CLI `0.3.12`. If a fresh
environment still has an older npm tag, run `usagemax update token status` or use
`node packages/cli/src/cli.js token status` from this repository until the new
package is published.

To prove the authenticated write path, send one content-free `agent_state`
event with all token and cost values set to zero:

```bash
set +x
set -o pipefail
printf '%s' "$USAGEMAX_COLLECTOR_TOKEN" \
  | bunx usagemax telemetry test \
      --token-stdin \
      --json
```

This writes one observability event and does not change token or spend totals.
An unbound advanced key becomes bound to this CLI installation on its first
accepted write. The CLI returns a non-zero exit code if the credential
cannot ingest or the API rejects the event.

The numeric projection is deliberately small:

| Result | Meaning |
| --- | --- |
| `200 1` | Recognized, active, and authorized to ingest. |
| `200 0` | Recognized but blocked; inspect the redacted JSON status. |
| `409 0` | The installation UUID does not match the key binding. |
| `401 0` | The format/key was not accepted; the server does not reveal which reason. |

The read-only diagnostic reports credential type, scopes, activation state,
profile/name, binding state, and last accepted/rejected write. It never returns
the token, its hash, or the authorized UUID. Advanced keys are active
immediately; they bind on the first valid write. Linked CLI keys are bound
during the link exchange.

## Agent and developer surfaces

| Surface | URL |
| --- | --- |
| OpenAPI | [openapi.json](https://usagemax.com/openapi.json) |
| Agent capability view | [/?mode=agent](https://usagemax.com/?mode=agent) |
| Public MCP | [server-card.json](https://usagemax.com/.well-known/mcp/server-card.json) |
| Documentation MCP | [/docs-mcp](https://usagemax.com/docs-mcp) |
| A2A card | [agent-card.json](https://usagemax.com/.well-known/agent-card.json) |
| Skills index | [agent-skills/index.json](https://usagemax.com/.well-known/agent-skills/index.json) |
| MCP Registry metadata | [server.json](https://raw.githubusercontent.com/SYMBaiEX/usagemax/main/server.json) |
| Skill source and install docs | [`skills/`](https://github.com/SYMBaiEX/usagemax/tree/main/skills) · [skills.sh](https://www.skills.sh/) |
| Auth guide | [/auth.md](https://usagemax.com/auth.md) |

Public reads are bounded and unauthenticated. The public MCP servers are
stateless, read-only, and do not expose private workspace data or collector
credentials. Collector ingestion is a separate authenticated API boundary.

## Repository map

```text
src/             Next.js web app, public routes, docs, and UI
convex/          Convex schema, authorization, ingestion, and projections
packages/cli/    Distributable `usagemax` package
docs/            Architecture, contracts, coverage, operations, and releases
skills/          Direct-installable agent skills and source notes
server.json      MCP Registry submission metadata for the public remote server
```

For the documentation map, start with [docs/README.md](docs/README.md). It
separates public product and integration guidance from contributor, operator,
release, and historical records.

## MCP Registry and skills.sh status

The public MCP server is published in the official Registry as
[`io.github.SYMBaiEX/usagemax@1.0.0`](https://registry.modelcontextprotocol.io/v0.1/servers/io.github.SYMBaiEX%2Fusagemax/versions/latest).
The [server.json](server.json) file is the versioned source metadata for that
listing; it contains no package or credential claim. The three `skills/` cards
have valid `name` and `description` frontmatter and are indexed on
[skills.sh](https://www.skills.sh/symbaiex/usagemax/usage-observability):

```bash
npx skills add SYMBaiEX/usagemax --skill usage-observability
npx skills add SYMBaiEX/usagemax --skill enterprise-reporting
npx skills add SYMBaiEX/usagemax --skill collector-diagnostics
```

The digest-pinned [Agent Skills index](https://usagemax.com/.well-known/agent-skills/index.json)
is the deployed inventory; the raw GitHub files are the install sources. The
directory's automated security audit state is external to this repository and
can change independently of these files.

## Development

Requirements: [Bun 1.4.2](https://bun.sh/) and Node.js 20 or newer. The web app
also needs a configured Convex development deployment.

```bash
bun install
bun run check       # lint, typecheck, tests, and production build
bun run cli:pack    # inspect the CLI archive
bun run cli:verify  # install the tarball and exercise a synthetic sync
```

For local web development, configure an ignored `.env.local`, then run
`bunx convex dev` and `bun run dev`. See
[CONTRIBUTING.md](CONTRIBUTING.md) for contribution boundaries and
[docs/RELEASE.md](docs/RELEASE.md) for release gates.

## Open source

UsageMax is released under the [MIT License](LICENSE). Third-party dependency
notices are in [NOTICE.md](NOTICE.md). Please report suspected vulnerabilities
privately through [SECURITY.md](SECURITY.md), not a public issue.
