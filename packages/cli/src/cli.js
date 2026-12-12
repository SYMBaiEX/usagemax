#!/usr/bin/env node

import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmod, mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { homedir, platform } from "node:os";
import { dirname, join } from "node:path";
import process from "node:process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";

import { prepareArchiveRecovery } from "./archives.js";
import { buildSessionPlan, buildSnapshotPlan, localModelCoverage, normalizeLinkCode, reportDateArgs, scanPolicy, sourceSummary, validHttpsUrl } from "./core.js";
import { ccusageDailyArgs, nextPricingDays } from "./ccusage.js";
import { readDevinUsage } from "./devin-local.js";
import { stableInstallationId } from "./installation.js";
import { PRICING_ROUTES_VERSION, providerPricingRoutes, restorePricingModelNames } from "./pricing-routes.js";
import { createProgress } from "./progress.js";
import { productAnalyticsStatus, recordProductAnalytics, setProductAnalyticsEnabled } from "./product-analytics.js";
import { cursorUsage, devinUsage, providerUsageUpload, syncProviderUsage, windsurfUsage } from "./provider-usage.js";
import { displaySummary, localSummary, summaryRange } from "./summary.js";
import { intervalMinutes, manageService, runScheduledSync } from "./service.js";
import { collectorCanWrite, collectorStatusView, requestCollectorStatus, requestSnapshot, requestTelemetrySmokeTest } from "./transport.js";
import { clearUploadCursor, resumeUpload, restartExpiredUpload, withConfigLock } from "./resume.js";
import { CCUSAGE_VERSION, ccusageEnvironment, ccusageHome, devinDatabases, discoverProviderArchives, discoverWslWindowsHomeStatus, LARGE_JSONL_WARNING_BYTES, SOURCE_INVENTORY_VERSION, sourceInventory, SUPPORTED_SOURCES } from "./sources.js";
import { checkForUpdate, packageManagerFor, runLatest, updateCommandWillRun, updateGlobal, updateRequest } from "./updates.js";
import { buildSnapshotUploadRequests } from "./upload.js";

// Make the short-lived collector recognizable in Activity Monitor and `ps`.
// Windows may still display the underlying node.exe image name in Task Manager.
process.title = "UsageMax";

const require = createRequire(import.meta.url);
const executeFile = promisify(execFile);
const { version: VERSION } = require("../package.json");
const PUBLIC_API_ORIGIN = "https://usagemax.com/api";
const DEFAULT_LINK_ENDPOINT = `${PUBLIC_API_ORIGIN}/v1/devices/link`;
const DEFAULT_STATUS_ENDPOINT = `${PUBLIC_API_ORIGIN}/v1/devices/status`;
const CONFIG_FILE = "config.json";
const MAX_REPORT_BYTES = 100 * 1024 * 1024;
const TOKEN_PATTERN = /^umx_[a-f0-9]{64}$/;
const DEVICE_PATTERN = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;

function configDirectory() {
  if (process.env.USAGEMAX_CONFIG_DIR) return process.env.USAGEMAX_CONFIG_DIR;
  if (platform() === "win32") return join(process.env.APPDATA || join(homedir(), "AppData", "Roaming"), "UsageMax");
  return join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "usagemax");
}

function configPath() {
  return join(configDirectory(), CONFIG_FILE);
}

function isLegacyDirectApi(config) {
  try {
    const ingest = new URL(config.ingestUrl);
    const profile = new URL(config.profileUrl || "https://usagemax.com");
    return profile.hostname === "usagemax.com"
      && ingest.hostname.endsWith(".convex.site")
      && ingest.pathname === "/v1/telemetry/llm";
  } catch {
    return false;
  }
}

async function readConfig() {
  try {
    const parsed = JSON.parse(await readFile(configPath(), "utf8"));
    if (!parsed || parsed.version !== 1 || !TOKEN_PATTERN.test(parsed.token || "")
        || !validHttpsUrl(parsed.ingestUrl, { allowLocalhost: true })
        || typeof parsed.deviceId !== "string" || !parsed.deviceId) {
      throw new Error("Invalid collector configuration.");
    }
    parsed.snapshots = parsed.snapshots && typeof parsed.snapshots === "object" ? parsed.snapshots : {};
    if (isLegacyDirectApi(parsed)) {
      parsed.ingestUrl = `${PUBLIC_API_ORIGIN}/v1/telemetry/llm`;
      parsed.snapshotUrl = `${PUBLIC_API_ORIGIN}/v2/usage/snapshots`;
      parsed.statusUrl = `${PUBLIC_API_ORIGIN}/v1/devices/status`;
      parsed.revokeUrl = `${PUBLIC_API_ORIGIN}/v1/devices/revoke`;
      // Migrate in memory. The next successful checkpoint persists the new URLs.
    }
    parsed.snapshotUrl = validHttpsUrl(parsed.snapshotUrl, { allowLocalhost: true })
      || parsed.ingestUrl.replace(/\/v1\/telemetry\/llm$/, "/v2/usage/snapshots");
    parsed.statusUrl = validHttpsUrl(parsed.statusUrl, { allowLocalhost: true })
      || parsed.ingestUrl.replace(/\/v1\/telemetry\/llm$/, "/v1/devices/status");
    parsed.revokeUrl = validHttpsUrl(parsed.revokeUrl, { allowLocalhost: true })
      || parsed.ingestUrl.replace(/\/v1\/telemetry\/llm$/, "/v1/devices/revoke");
    return parsed;
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw new Error("Cannot read the saved UsageMax config. Check file permissions or restore config.json from a backup. No saved link or checkpoints were changed.", { cause: error });
  }
}

async function writeConfig(config) {
  const path = configPath();
  const directory = dirname(path);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const temporary = join(directory, `.config.${process.pid}.${randomUUID()}.tmp`);
  try {
    await writeFile(temporary, `${JSON.stringify(config, null, 2)}\n`, { encoding: "utf8", mode: 0o600, flag: "wx" });
    await rename(temporary, path);
    if (platform() !== "win32") await chmod(path, 0o600);
  } catch (error) {
    await unlink(temporary).catch(() => undefined);
    throw error;
  }
}

function option(args, name) {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : undefined;
}

function deviceLabel() {
  if (platform() === "darwin") return "Mac";
  if (platform() === "win32") return "Windows PC";
  if (platform() === "linux" && process.env.WSL_DISTRO_NAME) return `WSL · ${process.env.WSL_DISTRO_NAME}`;
  if (platform() === "linux") return "Linux computer";
  return "Computer";
}

function help(command) {
  if (command) {
    const usage = {
      link: "Usage: usagemax link <one-use-code> [--no-sync] [--name <name>] [--offline-pricing] [--json]",
      sync: "Usage: usagemax sync [--full] [--archives] [--restart] [--dry-run] [--explain] [--offline-pricing] [--json] [--quiet|--no-progress]",
      status: "Usage: usagemax status [--remote] [--json] [--quiet|--no-progress]",
      doctor: "Usage: usagemax doctor [--deep] [--json] [--quiet|--no-progress]",
      "token status": "Usage: printf '%s' \"$USAGEMAX_COLLECTOR_TOKEN\" | usagemax token status [--device-id <uuid>] [--json] [--quiet|--no-progress]\nRead-only credential check; the token is read from stdin and never printed.",
      telemetry: "Usage: usagemax telemetry status|disable|enable [--json]\nSet USAGEMAX_TELEMETRY_DISABLED=1 or DO_NOT_TRACK=1 to opt out via the environment.\nRun `usagemax telemetry test --help` for the collector smoke test.",
      "telemetry status": "Usage: usagemax telemetry status [--json]\nCheck whether optional CLI product telemetry is enabled.",
      "telemetry disable": "Usage: usagemax telemetry disable [--json]\nTurn off optional CLI product telemetry and remove its local identifier.",
      "telemetry enable": "Usage: usagemax telemetry enable [--json]\nTurn on optional CLI product telemetry unless an environment override disables it.",
      "telemetry test": "Usage: usagemax telemetry test [--token-stdin] [--device-id <uuid>] [--json] [--quiet|--no-progress]\nSend one content-free zero-token observability event to verify the write path.",
      service: "Usage: usagemax service install [--every <minutes>] | status | run | uninstall",
      "service install": "Usage: usagemax service install [--every <minutes>]",
      "service status": "Usage: usagemax service status",
      "service run": "Usage: usagemax service run",
      "service uninstall": "Usage: usagemax service uninstall",
      update: "Usage: usagemax update [--check|--no-install] [--json]\n       usagemax update <command args> [--json]",
      summary: "Usage: usagemax summary [--days 30] [--json]\nLocal usage by agent and model, including Devin. Uses bundled estimates, no account or network required.",
      report: "Usage: usagemax report [...ccusage args]",
      provider: "Usage: usagemax provider devin [--org <id>] [--daily] [--since YYYY-MM-DD] [--until YYYY-MM-DD] [--json]\n       usagemax provider cursor [--email <member>] [--since YYYY-MM-DD] [--until YYYY-MM-DD] [--json]\n       usagemax provider windsurf [--since YYYY-MM-DD] [--until YYYY-MM-DD] [--json]\n       Add --sync --account <label> to upload daily totals to your linked workspace. Cursor sync requires the full team report.\nSet DEVIN_API_KEY, CURSOR_API_KEY, or WINDSURF_API_KEY in the environment.",
      unlink: "Usage: usagemax unlink [--revoke] [--json]",
    }[command];
    process.stdout.write(`${usage || `No help is available for '${command}'. Run usagemax --help.`}\n`);
    return;
  }
  process.stdout.write(`UsageMax ${VERSION}\n\n`);
  process.stdout.write("Link aggregate coding-agent usage to your UsageMax profile.\n\n");
  process.stdout.write("Commands:\n");
  process.stdout.write("  usagemax                         Sync changed local usage\n");
  process.stdout.write("  usagemax link <one-use-code>     Link and sync this computer\n");
  process.stdout.write("           [--no-sync] [--name <name>]\n");
  process.stdout.write("  usagemax sync [--full] [--archives] [--restart] [--dry-run] [--explain] [--json]\n");
  process.stdout.write("                                  Reconcile once; --archives performs one-time recovery\n");
  process.stdout.write("           [--quiet|--no-progress] [--check-updates|--no-update-check]  Control progress and the cached release check\n");
  process.stdout.write("           [--offline-pricing]     Use the bundled model prices without fetching pricing catalogs\n");
  process.stdout.write("           [--json]                  Emit a single JSON result, including any initial sync\n");
  process.stdout.write("  usagemax status                  Show local link status\n");
  process.stdout.write("           --remote [--json]        Verify the stored collector credential without printing it\n");
  process.stdout.write("           [--quiet|--no-progress]  Disable interactive progress output\n");
  process.stdout.write("  usagemax token status [--device-id <uuid>] [--json] [--quiet|--no-progress]\n");
  process.stdout.write("                                  Diagnose a key piped on stdin; never pass it as an argument\n");
  process.stdout.write("  usagemax telemetry status|disable|enable [--json]\n");
  process.stdout.write("                                  Manage optional CLI product telemetry\n");
  process.stdout.write("  usagemax telemetry test [--token-stdin] [--device-id <uuid>] [--json] [--quiet|--no-progress]\n");
  process.stdout.write("                                  Send one zero-token observability smoke event\n");
  process.stdout.write("  usagemax service install [--every 15]\n");
  process.stdout.write("                                  Opt into lightweight OS-scheduled sync\n");
  process.stdout.write("  usagemax service status|run|uninstall\n");
  process.stdout.write("  usagemax doctor [--deep] [--json] [--quiet|--no-progress]\n");
  process.stdout.write("                                  Check source coverage; --deep parses full history\n");
  process.stdout.write("  usagemax update                  Update the global CLI through Bun or npm\n");
  process.stdout.write("           [--check] [--json]       Check only or emit machine-readable status\n");
  process.stdout.write("  usagemax update <command args>   Run a command through the latest CLI\n");
  process.stdout.write("  usagemax summary [--days 30] [--json]  Show offline tokens and estimates by agent and model\n");
  process.stdout.write("  usagemax report [...args]        Run a local ccusage report\n");
  process.stdout.write("  usagemax provider devin|cursor|windsurf   Report provider usage and optionally sync to your workspace\n");
  process.stdout.write("  usagemax unlink [--revoke]       Remove locally; --revoke also disables uploads\n");
  process.stdout.write("           [--json]                  Emit machine-readable unlink status\n");
  process.stdout.write("\nAdd --help after a command for its usage.\n");
}

function validateCommandArgs(command, args) {
  const specs = {
    link: { flags: ["--no-sync", "--json", "--offline-pricing", "--check-updates", "--no-update-check"], values: ["--name"], positional: 1 },
    sync: { flags: ["--full", "--archives", "--restart", "--dry-run", "--explain", "--offline-pricing", "--json", "--quiet", "--no-progress", "--check-updates", "--no-update-check"], values: [], positional: 0 },
    summary: { flags: ["--json"], values: ["--days"], positional: 0 },
    status: { flags: ["--remote", "--json", "--quiet", "--no-progress"], values: [], positional: 0 },
    doctor: { flags: ["--deep", "--json", "--quiet", "--no-progress", "--check-updates", "--no-update-check"], values: [], positional: 0 },
    unlink: { flags: ["--revoke", "--json"], values: [], positional: 0 },
    "token status": { flags: ["--json", "--quiet", "--no-progress"], values: ["--device-id"], positional: 0 },
    "telemetry status": { flags: ["--json"], values: [], positional: 0 },
    "telemetry disable": { flags: ["--json"], values: [], positional: 0 },
    "telemetry enable": { flags: ["--json"], values: [], positional: 0 },
    "telemetry test": { flags: ["--token-stdin", "--json", "--quiet", "--no-progress"], values: ["--device-id"], positional: 0 },
    "provider devin": { flags: ["--daily", "--json", "--sync"], values: ["--org", "--since", "--until", "--account"], positional: 0 },
    "provider cursor": { flags: ["--json", "--sync"], values: ["--email", "--since", "--until", "--account"], positional: 0 },
    "provider windsurf": { flags: ["--json", "--sync"], values: ["--since", "--until", "--account"], positional: 0 },
  };
  if (command === "service") {
    const action = args[0] || "status";
    if (!["install", "status", "run", "uninstall"].includes(action)) throw new Error(`Unknown service action: ${action}. Run usagemax service --help.`);
    command = `service ${action}`;
    args = args.slice(1);
    specs[command] = { flags: ["--json"], values: ["--config-dir", ...(action === "install" ? ["--every"] : [])], positional: 0 };
  }
  const spec = specs[command];
  if (!spec) return;
  let positional = 0;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (!arg.startsWith("-")) {
      positional += 1;
      continue;
    }
    if (spec.flags.includes(arg)) continue;
    if (spec.values.includes(arg)) {
      if (index + 1 >= args.length || args[index + 1].startsWith("-")) throw new Error(`${arg} requires a value.`);
      index += 1;
      continue;
    }
    throw new Error(`Unknown option for ${command}: ${arg}. Run usagemax ${command} --help.`);
  }
  if (positional > spec.positional) throw new Error(`Unexpected argument for ${command}. Run usagemax ${command} --help.`);
}

function ccusageCliPath() {
  return join(dirname(require.resolve("ccusage/package.json")), "src", "cli.js");
}

async function localUsageReport(config, { full = false, offlinePricing = false, env, range } = {}) {
  const now = Date.now();
  const args = [ccusageCliPath(), ...ccusageDailyArgs(config, { full, offlinePricing, now })];
  if (range) {
    args[args.indexOf("--since") + 1] = range.since;
    args[args.indexOf("--until") + 1] = range.through;
  }
  const sourceEnv = env || await ccusageEnvironment();
  const pricing = providerPricingRoutes(sourceEnv);
  // Only ccusage needs the extra overlap for missing local rates.
  const pricingRange = { since: option(args, "--since"), through: option(args, "--until") };
  let stdout;
  let stderr;
  try {
    ({ stdout, stderr } = await executeFile(process.execPath, args, {
      encoding: "utf8",
      maxBuffer: MAX_REPORT_BYTES,
      timeout: 10 * 60 * 1000,
      killSignal: "SIGKILL",
      env: { ...pricing.env, CCUSAGE_TELEMETRY_DISABLED: "1", NO_COLOR: "1" },
    }));
  } catch (error) {
    const reason = error?.killed ? "timed out" : error?.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" ? "exceeded the report size limit" : "failed";
    throw new Error(`ccusage ${reason}; UsageMax did not upload this scan or advance its checkpoint. Run \`usagemax doctor --deep\` for local diagnostics.`, { cause: error });
  }
  let report;
  try {
    report = JSON.parse(stdout);
  } catch (error) {
    throw new Error("ccusage returned an invalid report; UsageMax did not upload this scan or advance its checkpoint. Run `usagemax doctor --deep` for local diagnostics.", { cause: error });
  }
  const parserWarningCount = String(stderr || "").split(/\r?\n/)
    .filter((line) => /\b(?:warn(?:ing)?|error|failed|skipped)\b/i.test(line)).length;
  report = restorePricingModelNames(report, pricing.restore);
  if (!Array.isArray(report?.daily)) throw new Error("ccusage returned an unsupported daily report.");
  try {
    const [, since, , through] = reportDateArgs(config, { full: full || config?.devinBackfillPending, now });
    const devin = await readDevinUsage(devinDatabases({ env: sourceEnv }), range || { since, through, includePreviousDay: !full && !config?.devinBackfillPending });
    report.daily.push(...devin.daily);
    if (devin.session.length) report.session = [...(Array.isArray(report.session) ? report.session : []), ...devin.session];
  } catch {
    process.stderr.write("Devin history could not be read. Check the local sessions.db and use Node 22.13+, Bun, or sqlite3.\n");
    return { report, pricingRange, parserWarningCount, devinReadFailed: true };
  }
  return { report, pricingRange, parserWarningCount, devinReadFailed: false };
}

function printModelCoverage(coverage) {
  process.stdout.write(`Found ${coverage.models} provider/model pairs. ccusage flagged missing rates for ${coverage.missingPricingModels} pairs (${coverage.missingPricingTokens} tokens). ${coverage.unattributedTokens} tokens lack a model and ${coverage.unclassifiedTokens} lack a token category. Server estimates are separate.\n`);
}

function reportDays(report) {
  return [...new Set(Array.isArray(report?.daily)
    ? report.daily.map((row) => row?.period).filter((day) => /^\d{4}-\d{2}-\d{2}$/.test(day || ""))
    : [])].sort();
}

function syncCoverageReason(inventoryComplete, devinReadFailed = false) {
  if (devinReadFailed) return "The Devin database could not be read. Its retained history will be retried on the next scan.";
  return inventoryComplete
    ? "The local file inventory was readable, but ccusage returns aggregate reports without a per-file/day parse manifest. Lower or omitted counters remain protected."
    : "The local file inventory had read errors or reached its file limit, and ccusage does not certify per-file/day parsing. Lower or omitted counters remain protected.";
}

function formatDuration(ms) {
  if (!Number.isFinite(ms) || ms < 0) return "not run";
  if (ms < 1_000) return `${Math.round(ms)}ms`;
  const seconds = ms / 1_000;
  return `${seconds < 10 ? seconds.toFixed(1) : Math.round(seconds)}s`;
}

function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return "unknown size";
  const units = ["B", "KiB", "MiB", "GiB", "TiB"];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value < 10 && unit ? value.toFixed(1) : Math.round(value)} ${units[unit]}`;
}

function timingSummary(timingsMs) {
  const phases = [
    ["inventory", timingsMs.inventoryMs],
    ["parse", timingsMs.parseMs],
    ["plan", timingsMs.planningMs],
    ["upload", timingsMs.uploadMs],
  ].filter(([, duration]) => Number.isFinite(duration));
  return `${formatDuration(timingsMs.totalMs)} total${phases.length ? ` (${phases.map(([name, duration]) => `${name} ${formatDuration(duration)}`).join(", ")})` : ""}`;
}

function largeJsonlSummary(inventory) {
  const files = inventory?.largeJsonlFiles;
  if (!files?.count) return "none detected";
  const sources = files.bySource.map((item) => `${item.source}: ${item.count}`).join(", ");
  return `${files.count} file(s) ≥${Math.round(LARGE_JSONL_WARNING_BYTES / (1024 * 1024))} MiB; ${formatBytes(files.bytes)} total (${sources})`;
}

function snapshotEndpoint(config) {
  return validHttpsUrl(config.snapshotUrl, { allowLocalhost: true })
    || config.ingestUrl.replace(/\/v1\/telemetry\/llm$/, "/v2/usage/snapshots");
}

async function snapshotRequest(config, operation, payload, timeout = 30_000) {
  return requestSnapshot(snapshotEndpoint(config), config, operation, payload, { timeout });
}

function newerVersion(recommended) {
  if (!/^\d+\.\d+\.\d+$/.test(recommended || "")) return false;
  const current = VERSION.split(".").map(Number);
  const next = recommended.split(".").map(Number);
  return next.some((value, index) => value > current[index] && next.slice(0, index).every((prior, priorIndex) => prior === current[priorIndex]));
}

function warnVersion(body) {
  if (newerVersion(body?.recommendedCliVersion)) {
    process.stderr.write(`UsageMax ${body.recommendedCliVersion} is available. Run \`usagemax update sync\` or set USAGEMAX_AUTO_UPDATE=1.\n`);
  }
}

async function link(args) {
  const code = normalizeLinkCode(args.find((arg, index) => !arg.startsWith("-") && args[index - 1] !== "--name"));
  if (!code) throw new Error("Paste the one-use UMX link code shown at usagemax.com/account.");
  const json = args.includes("--json");
  const configuredEndpoint = process.env.USAGEMAX_LINK_ENDPOINT || DEFAULT_LINK_ENDPOINT;
  const endpoint = validHttpsUrl(configuredEndpoint, { allowLocalhost: true });
  if (!endpoint) throw new Error("USAGEMAX_LINK_ENDPOINT must use HTTPS, except for localhost development.");
  const requestedName = option(args, "--name");
  const name = requestedName?.trim().slice(0, 80) || undefined;
  const previous = await readConfig();
  const deviceId = await stableInstallationId(configDirectory(), previous?.deviceId);
  const headers = { "content-type": "application/json" };
  if (previous?.token) headers.authorization = `Bearer ${previous.token}`;
  const response = await fetch(endpoint, {
    method: "POST",
    headers,
    body: JSON.stringify({ code, ...(name ? { name, nameExplicit: true } : {}), platform: platform(), cliVersion: VERSION, deviceId }),
    signal: AbortSignal.timeout(15_000),
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(body?.error === "invalid_or_expired_link_code" ? "That link code is invalid, expired, or already used." : "UsageMax could not link this computer.");
  const ingestUrl = validHttpsUrl(body.ingestUrl, { allowLocalhost: true });
  const snapshotUrl = validHttpsUrl(body.snapshotUrl, { allowLocalhost: true }) || ingestUrl?.replace(/\/v1\/telemetry\/llm$/, "/v2/usage/snapshots");
  const statusUrl = validHttpsUrl(body.statusUrl, { allowLocalhost: true }) || ingestUrl?.replace(/\/v1\/telemetry\/llm$/, "/v1/devices/status");
  const revokeUrl = validHttpsUrl(body.revokeUrl, { allowLocalhost: true }) || ingestUrl?.replace(/\/v1\/telemetry\/llm$/, "/v1/devices/revoke");
  if (!TOKEN_PATTERN.test(body.token || "") || !ingestUrl || !snapshotUrl || !statusUrl || !revokeUrl) throw new Error("UsageMax returned an invalid link response.");
  const profileHandle = typeof body.profileHandle === "string" ? body.profileHandle : undefined;
  const savedName = typeof body.deviceName === "string" && body.deviceName.trim() ? body.deviceName.trim().slice(0, 80) : (name || deviceLabel());
  const sameAccount = Boolean(previous && previous.profileHandle && previous.profileHandle === profileHandle);
  const config = {
    version: 1,
    token: body.token,
    ingestUrl,
    snapshotUrl,
    statusUrl,
    revokeUrl,
    profileUrl: validHttpsUrl(body.profileUrl) || "https://usagemax.com/account",
    profileHandle,
    deviceId,
    deviceName: savedName,
    linkedAt: new Date().toISOString(),
    snapshots: sameAccount ? previous.snapshots : {},
  };
  await writeConfig(config);
  await clearUploadCursor(configDirectory());
  warnVersion(body);
  const linked = { linked: true, version: VERSION, deviceName: savedName, profileHandle: config.profileHandle || null, profileUrl: config.profileUrl, deviceIdConfigured: true };
  if (!json) process.stdout.write(`Linked ${savedName} to ${config.profileHandle ? `@${config.profileHandle}` : "UsageMax"}.\n`);
  if (args.includes("--no-sync")) {
    process.stdout.write(json ? `${JSON.stringify({ ...linked, sync: "skipped" })}\n` : "No usage was uploaded. Run `usagemax sync --full` when you are ready.\n");
    return;
  }
  if (!json) process.stdout.write("Running the first one-shot sync…\n");
  try {
    const result = await sync(["--full", ...args.filter((arg) => arg === "--json" || arg === "--offline-pricing")], config, { silent: json });
    if (json) process.stdout.write(`${JSON.stringify({ ...linked, sync: "complete", result })}\n`);
  } catch (error) {
    if (json) process.stdout.write(`${JSON.stringify({ ...linked, sync: "failed" })}\n`);
    throw error;
  }
}

async function sync(args, suppliedConfig, options = {}) {
  const progress = createProgress({ json: args.includes("--json"), quiet: args.includes("--quiet"), noProgress: args.includes("--no-progress") });
  progress.start("Preparing local usage sync…");
  let recovery;
  try {
    const baseEnv = await ccusageEnvironment();
    recovery = args.includes("--archives")
      ? await prepareArchiveRecovery(baseEnv)
      : { archives: 0, cleanup: async () => undefined, env: baseEnv, unsupported: 0 };
    return await syncPrepared(args, suppliedConfig, recovery, progress, options);
  } catch (error) {
    // Clear the transient line; the shared top-level handler prints one
    // stable error message so failures are not duplicated.
    progress.stop();
    throw error;
  } finally {
    await recovery?.cleanup();
    progress.stop();
  }
}

async function syncPrepared(args, suppliedConfig, recovery, progress, { silent = false }) {
  const startedAt = Date.now();
  const timingsMs = { inventoryMs: null, parseMs: null, planningMs: null, uploadMs: null, totalMs: null };
  const withTimings = (result) => {
    timingsMs.totalMs = Date.now() - startedAt;
    return { ...result, timingsMs: { ...timingsMs }, durationMs: timingsMs.totalMs };
  };
  const dryRun = args.includes("--dry-run");
  const stored = suppliedConfig || await readConfig();
  if (!stored && !dryRun) throw new Error("This computer is not linked. Open https://usagemax.com/account and create a link code.");
  // A preview must never mint a persistent device identity or advance a baseline.
  const config = stored || { deviceId: "preview", snapshots: {} };
  if (!dryRun) config.deviceId = await stableInstallationId(configDirectory(), config.deviceId);
  const requestedFull = args.includes("--full");
  const requestedArchives = args.includes("--archives");
  const explain = args.includes("--explain");
  const json = args.includes("--json");
  const offlinePricing = args.includes("--offline-pricing") || process.env.USAGEMAX_OFFLINE_PRICING === "1";
  const pricingMode = offlinePricing ? "bundled" : "live-with-bundled-fallback";
  const pricingVersion = `ccusage@${CCUSAGE_VERSION}:${pricingMode}:${PRICING_ROUTES_VERSION}`;
  if (args.includes("--restart") && !dryRun) {
    restartExpiredUpload(config);
    await writeConfig(config);
    await clearUploadCursor(configDirectory());
  }
  if (config.pendingSync) {
    progress.update("Resuming the saved upload checkpoint…");
    if (dryRun) {
      const result = withTimings({ ...config.pendingSync.result, dryRun: true, pendingRunId: config.pendingSync.runId, cliVersion: VERSION, ccusageVersion: CCUSAGE_VERSION });
      process.stdout.write(json ? `${JSON.stringify(result)}\n` : `Dry run: saved run ${config.pendingSync.runId} awaits resume; no upload.\n`);
      progress.succeed("Dry run complete; saved upload remains untouched.");
      return result;
    }
    const uploadStarted = Date.now();
    const result = await resumeUpload(config, {
      checkpointDirectory: configDirectory(),
      save: writeConfig,
      request: snapshotRequest,
      warn: warnVersion,
      onProgress: ({ index, total, operation, acknowledged }) => progress.update(`${acknowledged ? "Uploaded" : "Uploading"} ${index}/${total} · ${operation}`),
    });
    timingsMs.uploadMs = Date.now() - uploadStarted;
    const summary = withTimings({ ...result, cliVersion: VERSION, ccusageVersion: CCUSAGE_VERSION });
    const sent = summary.uploadMetrics?.operationsAcknowledged;
    progress.succeed(`Resumed sync · ${timingSummary(summary.timingsMs)}`);
    if (silent) return summary;
    process.stdout.write(json ? `${JSON.stringify(summary)}\n`
      : `Resumed and completed the saved sync${Number.isFinite(sent) ? ` · ${sent} upload operation(s) acknowledged` : ""} · ${timingSummary(summary.timingsMs)}. Run sync again to scan newer local changes.\n`);
    return summary;
  }
  const inventoryStarted = Date.now();
  const inventory = await sourceInventory({ env: recovery.env, home: ccusageHome(recovery.env) });
  timingsMs.inventoryMs = Date.now() - inventoryStarted;
  progress.update(`Found ${inventory.sources.length} source${inventory.sources.length === 1 ? "" : "s"} and ${inventory.files}${inventory.truncated ? "+" : ""} local data file${inventory.files === 1 ? "" : "s"}.`);
  const today = new Date().toISOString().slice(0, 10);
  const knownSources = Array.isArray(config.knownSources) ? config.knownSources : [];
  const { bootstrap, full, skip, inventoryStable } = scanPolicy(config, inventory, {
    today, now: Date.now(), inventoryVersion: SOURCE_INVENTORY_VERSION, requestedFull, requestedArchives, pricingVersion,
  });
  if (skip) {
    const result = withTimings({
      accepted: 0,
      changedRows: 0,
      sessions: 0,
      sources: inventory.sources,
      discoveredSources: inventory.sources,
      corrections: 0,
      protectedRegressions: 0,
      scanned: false,
      full: false,
      coverage: config.lastCoverage || "partial",
      // Older local configs may have called a readable inventory “complete”
      // before parser certification existed; never upgrade that old label.
      coverageStatus: config.lastCoverageStatus || "unverified",
      coverageReason: config.lastCoverageReason || "Local source metadata is unchanged; no usage report was parsed in this run.",
      inventoryComplete: inventory.complete && inventory.errors === 0 && !inventory.truncated,
      inventoryErrors: inventory.errors,
      inventoryTruncated: inventory.truncated,
      inventoryFiles: inventory.files,
      largeJsonlFiles: inventory.largeJsonlFiles,
      parserWarningCount: config.lastParserWarningCount || 0,
      skipReason: "inventory_unchanged",
      ...(dryRun ? { dryRun: true, linked: Boolean(stored) } : {}),
      cliVersion: VERSION,
      ccusageVersion: CCUSAGE_VERSION,
      pricingMode,
    });
    if (silent) return result;
    if (json) process.stdout.write(`${JSON.stringify(result)}\n`);
    else {
      process.stdout.write(`Already up to date. No usage logs were parsed or uploaded · inventory ${formatDuration(timingsMs.inventoryMs)}.\n`);
      if (explain) process.stdout.write(`Coverage remains ${result.coverageStatus}; the unchanged file fingerprint allowed this safe no-op. ${result.coverageReason}\n`);
    }
    progress.succeed("No local changes; upload skipped.");
    return result;
  }
  progress.update(`Parsing ${full ? "retained" : "changed"} local usage history…`);
  const parseStarted = Date.now();
  const { report, pricingRange, parserWarningCount, devinReadFailed } = await localUsageReport(config, { env: recovery.env, full, offlinePricing });
  timingsMs.parseMs = Date.now() - parseStarted;
  // ccusage v20 exposes aggregates, not proof that every discovered file was
  // parsed. Inventory success alone cannot authorize destructive corrections.
  const parserCoverageCertified = false;
  const inventoryComplete = inventory.complete && inventory.errors === 0 && !inventory.truncated;
  const authoritative = parserCoverageCertified;
  const legacySnapshotBootstrap = bootstrap
    && Object.keys(config.snapshots || {}).length > 0;
  const runId = randomUUID();
  const revision = Date.now();
  const planningStarted = Date.now();
  const { partitions, nextSnapshots, regressions, regressionDetails, modelCoverage, missingPricingDays } = buildSnapshotPlan(report, config.snapshots, {
    bootstrap,
    complete: authoritative,
    full,
    pricingVersion,
    revision,
    runId,
  });
  const sessions = buildSessionPlan(report, config.deviceId);
  const sources = sourceSummary(report);
  const days = reportDays(report);
  const sourcesWithoutUsageRows = inventory.sources.filter((source) => !sources.includes(source));
  timingsMs.planningMs = Date.now() - planningStarted;
  const coverageStatus = !full || !inventoryComplete || devinReadFailed ? "partial" : parserCoverageCertified ? "complete" : "unverified";
  const coverageReason = syncCoverageReason(inventoryComplete, devinReadFailed);
  const result = {
    accepted: null,
    changedRows: partitions.reduce((sum, partition) => sum + partition.rows.filter((row) => JSON.stringify(row.previous) !== JSON.stringify(row.current)).length, 0),
    sessions: sessions.length,
    sources,
    corrections: authoritative ? regressions.length : 0,
    protectedRegressions: authoritative ? 0 : regressions.length,
    ...(explain ? { protectedRegressionExamples: regressionDetails.slice(0, 8) } : {}),
    partitions: partitions.length,
    scanned: true,
    full,
    modelCoverage,
    coverage: authoritative ? "complete" : "partial",
    coverageStatus,
    coverageReason,
    inventoryComplete,
    inventoryErrors: inventory.errors,
    inventoryTruncated: inventory.truncated,
    inventoryFiles: inventory.files,
    discoveredSources: inventory.sources,
    sourcesWithoutUsageRows,
    parserCoverageCertified,
    devinReadFailed,
    parserWarningCount,
    largeJsonlFiles: inventory.largeJsonlFiles,
    range: { from: days[0] ?? null, to: days.at(-1) ?? null },
    cliVersion: VERSION,
    ccusageVersion: CCUSAGE_VERSION,
    pricingMode,
  };
  progress.update(`Prepared ${partitions.length} usage chunk${partitions.length === 1 ? "" : "s"} and ${sessions.length} session identifier${sessions.length === 1 ? "" : "s"}.`);
  if (requestedArchives) {
    result.archives = recovery.archives;
    result.unsupportedArchives = recovery.unsupported;
  }
  const beginPayload = {
    runId,
    mode: requestedArchives ? "archives" : full ? "full" : "incremental",
    baselineMode: legacySnapshotBootstrap ? "adopt-current" : "apply",
    sourceCount: inventory.sources.length,
    partitionCount: partitions.length,
    inventoryComplete,
    inventoryErrors: inventory.errors,
    inventoryTruncated: inventory.truncated,
    parserCoverageCertified,
    coverageStartDay: days[0],
    coverageEndDay: days.at(-1),
  };
  const uploadPlan = buildSnapshotUploadRequests({ runId, begin: beginPayload, sessions, partitions });
  result.uploadPlan = {
    requestCount: uploadPlan.requestCount,
    sessionBatches: uploadPlan.sessionBatches,
    partitionBatches: uploadPlan.partitionBatches,
    maxPartitionRequestBytes: uploadPlan.maxPartitionRequestBytes,
  };
  if (explain && !json) printModelCoverage(modelCoverage);
  if (dryRun) {
    const summary = withTimings({ ...result, dryRun: true, linked: Boolean(stored) });
    if (json) process.stdout.write(`${JSON.stringify(summary)}\n`);
    else {
      process.stdout.write(`Dry run: ${partitions.length} usage chunk(s), ${result.changedRows} changed row(s), ${sessions.length} session IDs; ${uploadPlan.requestCount} upload request(s) planned · ${timingSummary(summary.timingsMs)}. No upload.\n`);
      if (explain) {
        process.stdout.write(`Coverage ${coverageStatus}; local inventory ${inventoryComplete ? "complete" : "partial"} (${inventory.files}${inventory.truncated ? "+" : ""} files, ${inventory.sources.length} detected sources); report rows from ${sources.length} source(s), ${days[0] || "unknown"} to ${days.at(-1) || "unknown"}. ${coverageReason}\n`);
        if (sourcesWithoutUsageRows.length) process.stdout.write(`No usage rows for detected source(s): ${sourcesWithoutUsageRows.join(", ")}. This can mean no activity in this range; it is not proof of a parser omission.\n`);
        if (regressions.length) process.stdout.write(`Held ${regressions.length} lower or omitted source/day/model row(s) at their previous values; no totals were lowered and no history was deleted. Examples: ${regressionDetails.slice(0, 5).map((row) => `${row.source}/${row.day}/${row.provider}/${row.model}`).join(", ")}\n`);
        if (parserWarningCount) process.stdout.write(`ccusage emitted ${parserWarningCount} warning/error line(s); text and paths are intentionally omitted.\n`);
        process.stdout.write(`Large JSONL candidates (≥${Math.round(LARGE_JSONL_WARNING_BYTES / (1024 * 1024))} MiB): ${largeJsonlSummary(inventory)}. This is a review signal, not proof of missing usage.\n`);
      }
    }
    progress.succeed("Dry run complete; nothing uploaded.");
    return result;
  }
  const syncedAt = new Date().toISOString();
  config.pendingSync = {
    version: 1, runId, cursor: 0, requests: uploadPlan.requests, result,
    checkpoint: {
      snapshots: nextSnapshots, snapshotProtocolVersion: 2,
      lastSyncAt: syncedAt, lastReconciledDay: today, lastSyncComplete: authoritative,
      lastScanSucceeded: !devinReadFailed, lastCoverage: result.coverage, lastCoverageStatus: coverageStatus, lastPricingVersion: pricingVersion,
      lastParserWarningCount: parserWarningCount,
      lastCoverageReason: coverageReason,
      sourceInventoryVersion: SOURCE_INVENTORY_VERSION,
      devinBackfillPending: devinReadFailed,
      missingPricingDays: nextPricingDays(config, missingPricingDays, pricingRange),
      knownSources: [...new Set([...knownSources, ...inventory.sources, ...sources])].sort(),
      sourceFingerprint: inventoryStable ? inventory.fingerprint : null,
      ...(full ? { lastFullSyncAt: syncedAt } : {}),
    },
  };
  config.lastSyncComplete = false;
  const uploadStarted = Date.now();
  await writeConfig(config);
  const uploaded = await resumeUpload(config, {
    checkpointDirectory: configDirectory(),
    save: writeConfig,
    request: snapshotRequest,
    warn: warnVersion,
    onProgress: ({ index, total, operation, acknowledged }) => progress.update(`${acknowledged ? "Uploaded" : "Uploading"} ${index}/${total} · ${operation}`),
  });
  timingsMs.uploadMs = Date.now() - uploadStarted;
  result.uploadMetrics = uploaded.uploadMetrics;
  const summary = withTimings(result);
  if (silent) return summary;
  progress.succeed(`Sync complete · ${uploadPlan.requestCount} request(s) · ${timingSummary(summary.timingsMs)}`);
  if (json) process.stdout.write(`${JSON.stringify(summary)}\n`);
  else {
    process.stdout.write(partitions.length || sessions.length
      ? `Completed ${partitions.length} usage chunk(s) and ${sessions.length} session identifier(s) from ${sources.join(", ") || "local agents"}${full ? " across retained history" : ""} · ${uploadPlan.requestCount} upload operation(s) · ${timingSummary(summary.timingsMs)}.\n`
      : `Already up to date. No usage rows changed${full ? " after a full-history reconciliation" : ""} · ${timingSummary(summary.timingsMs)}.\n`);
    if (regressions.length) process.stdout.write(`Held ${regressions.length} lower or omitted source/day/model row(s) at their previous values; no totals were lowered and no history was deleted.\n`);
    process.stdout.write(`Coverage ${coverageStatus}: ${coverageReason}\n`);
    if (parserWarningCount) process.stdout.write(`ccusage emitted ${parserWarningCount} warning/error line(s); text and paths are intentionally omitted.\n`);
    if (explain) {
      process.stdout.write(`Local inventory ${inventoryComplete ? "complete" : "partial"} (${inventory.files}${inventory.truncated ? "+" : ""} files, ${inventory.sources.length} detected sources); report rows from ${sources.length} source(s), ${days[0] || "unknown"} to ${days.at(-1) || "unknown"}.\n`);
      if (sourcesWithoutUsageRows.length) process.stdout.write(`No usage rows for detected source(s): ${sourcesWithoutUsageRows.join(", ")}. This can mean no activity in this range; it is not proof of a parser omission.\n`);
      if (regressions.length) process.stdout.write(`Examples held: ${regressionDetails.slice(0, 5).map((row) => `${row.source}/${row.day}/${row.provider}/${row.model}`).join(", ")}\n`);
      process.stdout.write(`Large JSONL candidates (≥${Math.round(LARGE_JSONL_WARNING_BYTES / (1024 * 1024))} MiB): ${largeJsonlSummary(inventory)}. This is a review signal, not proof of missing usage.\n`);
    }
  }
  return summary;
}

function collectorStatusEndpoint(config) {
  return validHttpsUrl(process.env.USAGEMAX_STATUS_ENDPOINT, { allowLocalhost: true })
    || validHttpsUrl(config.statusUrl, { allowLocalhost: true })
    || config.ingestUrl.replace(/\/v1\/telemetry\/llm$/, "/v1/devices/status");
}

function printRemoteStatus(view) {
  process.stdout.write(`Remote credential: ${view.status || "unavailable"}${view.httpStatus ? ` (HTTP ${view.httpStatus})` : ""}\n`);
  if (view.reason) process.stdout.write(`${view.reason}\n`);
  if (view.credentialType) process.stdout.write(`Type: ${view.credentialType}${view.writeOnly ? "; write-only" : ""}\n`);
  if (view.scopes?.length) process.stdout.write(`Scopes: ${view.scopes.join(", ")}\n`);
  if (view.scopeStatus) process.stdout.write(`Ingest scope: ${view.scopeStatus === "valid" ? "authorized" : "missing telemetry:write"}\n`);
  if (typeof view.ingestAuthorized === "boolean") process.stdout.write(`Ingestion: ${view.ingestAuthorized ? "authorized" : "blocked"}\n`);
  if (view.deviceBinding) process.stdout.write(`Device binding: ${view.deviceBinding}\n`);
  if (view.profileHandle) process.stdout.write(`Profile: @${view.profileHandle}\n`);
  if (view.deviceName) process.stdout.write(`Computer: ${view.deviceName}\n`);
  if (view.platform || view.cliVersion) process.stdout.write(`Runtime: ${view.platform || "unknown"}${view.cliVersion ? ` · CLI ${view.cliVersion}` : ""}\n`);
  if (view.activation) process.stdout.write(`Activation: ${view.activation}\n`);
  if (view.expiresAt === null) process.stdout.write("Expiration: none\n");
  if (view.lastSuccessAt) process.stdout.write(`Last accepted write: ${new Date(view.lastSuccessAt).toISOString()}\n`);
  if (view.lastFailureAt) process.stdout.write(`Last rejected write: ${new Date(view.lastFailureAt).toISOString()}${view.lastFailureCode ? ` · ${view.lastFailureCode}` : ""}\n`);
}

async function status(args = []) {
  const config = await readConfig();
  const remote = args.includes("--remote");
  const json = args.includes("--json");
  const progress = createProgress({ json, quiet: args.includes("--quiet"), noProgress: args.includes("--no-progress") });
  if (!config) {
    if (json) {
      process.stdout.write(`${JSON.stringify({ linked: false, version: VERSION, ccusageVersion: CCUSAGE_VERSION, configPath: configPath(), remote: remote ? { status: "not_linked" } : undefined })}\n`);
      if (remote) process.exitCode = 1;
      return;
    }
    process.stdout.write("Not linked. Open https://usagemax.com/account to connect this computer.\n");
    if (remote) process.exitCode = 1;
    return;
  }
  const stableId = await stableInstallationId(configDirectory(), config.deviceId);
  if (config.deviceId !== stableId) {
    config.deviceId = stableId;
    await writeConfig(config);
  }
  const local = {
    linked: true,
    version: VERSION,
    ccusageVersion: CCUSAGE_VERSION,
    configPath: configPath(),
    deviceName: config.deviceName || deviceLabel(),
    profileHandle: config.profileHandle || null,
    deviceIdConfigured: Boolean(config.deviceId),
    lastSyncAt: config.lastSyncAt || null,
    lastFullSyncAt: config.lastFullSyncAt || null,
    pendingSync: config.pendingSync?.runId || null,
    coverage: config.lastCoverage || null,
    knownSources: Array.isArray(config.knownSources) ? config.knownSources : [],
    snapshotRows: Object.keys(config.snapshots || {}).length,
    profileUrl: config.profileUrl || "https://usagemax.com/account",
  };
  let remoteView;
  if (remote) {
    progress.start("Checking the stored collector credential…");
    try {
      const result = await requestCollectorStatus(collectorStatusEndpoint(config), config);
      remoteView = collectorStatusView(result.httpStatus, result.body, config.token);
      progress.succeed("Remote credential checked.");
    } catch (error) {
      progress.stop();
      remoteView = { tokenFormat: "valid", status: "unavailable", reason: error instanceof Error ? error.message : "Collector status unavailable." };
    }
    if (json) {
      process.stdout.write(`${JSON.stringify({ ...local, remote: remoteView })}\n`);
      if (!collectorCanWrite(remoteView)) process.exitCode = 1;
      return;
    }
  }
  if (json) {
    process.stdout.write(`${JSON.stringify(local)}\n`);
    return;
  }
  process.stdout.write(`Linked: ${config.deviceName || deviceLabel()}${config.profileHandle ? ` → @${config.profileHandle}` : ""}\n`);
  process.stdout.write(`CLI: ${VERSION} · ccusage ${CCUSAGE_VERSION}\n`);
  process.stdout.write(`Last sync: ${config.lastSyncAt || "never"}\n`);
  process.stdout.write(`Last full reconciliation: ${config.lastFullSyncAt || "never"}\n`);
  process.stdout.write(`Coverage: ${config.lastCoverage || "unknown"} · ${Object.keys(config.snapshots || {}).length} checkpoint rows\n`);
  if (Array.isArray(config.knownSources) && config.knownSources.length) process.stdout.write(`Known sources: ${config.knownSources.join(", ")}\n`);
  if (config.pendingSync) process.stdout.write(`Pending sync: ${config.pendingSync.runId}; rerun sync to resume\n`);
  process.stdout.write(`Profile: ${config.profileUrl || "https://usagemax.com/account"}\n`);
  if (remote) printRemoteStatus(remoteView);
  if (remote && !collectorCanWrite(remoteView)) process.exitCode = 1;
}

async function readTokenFromStdin() {
  if (process.stdin.isTTY) throw new Error("Pipe the collector token on stdin; never pass it as a command-line argument.");
  // fs.promises.readFile does not consistently accept file descriptor 0
  // across the Node versions supported by the CLI. Read the pipe as a stream
  // instead, and bound it so an accidental large stdin cannot be buffered.
  let input = "";
  for await (const chunk of process.stdin) {
    input += String(chunk);
    if (input.length > 256) throw new Error("stdin did not contain a valid UsageMax collector token.");
  }
  const token = input.trim();
  if (!TOKEN_PATTERN.test(token)) throw new Error("stdin did not contain a valid UsageMax collector token (expected umx_ plus 64 lowercase hexadecimal characters).");
  return token;
}

async function tokenStatus(args = []) {
  const requestedDeviceId = option(args, "--device-id");
  if (requestedDeviceId && !DEVICE_PATTERN.test(requestedDeviceId)) throw new Error("--device-id must be a UUID.");
  const localConfig = await readConfig();
  const deviceId = requestedDeviceId || localConfig?.deviceId;
  const json = args.includes("--json");
  const progress = createProgress({ json, quiet: args.includes("--quiet"), noProgress: args.includes("--no-progress") });
  progress.start("Checking the collector credential…");
  let token;
  try {
    token = await readTokenFromStdin();
  } catch (error) {
    progress.stop();
    throw error;
  }
  const configuredEndpoint = process.env.USAGEMAX_STATUS_ENDPOINT || DEFAULT_STATUS_ENDPOINT;
  const endpoint = validHttpsUrl(configuredEndpoint, { allowLocalhost: true });
  try {
    if (!endpoint) throw new Error("USAGEMAX_STATUS_ENDPOINT must use HTTPS, except for localhost development.");
    const result = await requestCollectorStatus(endpoint, { token, deviceId });
    const view = collectorStatusView(result.httpStatus, result.body, token);
    progress.succeed("Collector credential checked.");
    if (json) process.stdout.write(`${JSON.stringify(view)}\n`);
    else {
      process.stdout.write("Credential format: valid (umx_ + 64 lowercase hexadecimal characters)\n");
      printRemoteStatus(view);
    }
    if (!collectorCanWrite(view)) process.exitCode = 1;
  } catch (error) {
    progress.stop();
    throw error;
  }
}

async function telemetryTest(args = []) {
  const requestedDeviceId = option(args, "--device-id");
  if (requestedDeviceId && !DEVICE_PATTERN.test(requestedDeviceId)) throw new Error("--device-id must be a UUID.");
  const json = args.includes("--json");
  const progress = createProgress({ json, quiet: args.includes("--quiet"), noProgress: args.includes("--no-progress") });
  const localConfig = await readConfig();
  let token;
  try {
    if (!localConfig || args.includes("--token-stdin")) {
      token = await readTokenFromStdin();
    } else {
      token = localConfig.token;
    }
    const deviceId = requestedDeviceId || await stableInstallationId(configDirectory(), localConfig?.deviceId);
    const configuredEndpoint = process.env.USAGEMAX_TELEMETRY_ENDPOINT || localConfig?.ingestUrl || `${PUBLIC_API_ORIGIN}/v1/telemetry/llm`;
    const endpoint = validHttpsUrl(configuredEndpoint, { allowLocalhost: true });
    if (!endpoint) throw new Error("USAGEMAX_TELEMETRY_ENDPOINT must use HTTPS, except for localhost development.");
    progress.start("Sending a zero-token telemetry smoke event…");
    const result = await requestTelemetrySmokeTest(endpoint, { token, deviceId });
    if (result.ok) progress.succeed("Telemetry smoke event accepted.");
    else progress.fail("Telemetry smoke event was rejected.");
    const summary = { ...result, deviceIdConfigured: true };
    if (json) process.stdout.write(`${JSON.stringify(summary)}\n`);
    else if (result.ok) process.stdout.write(`UsageMax accepted the smoke event (HTTP ${result.httpStatus}). No token or cost totals were recorded.\n`);
    else process.stdout.write(`Telemetry check failed (${result.status}${result.httpStatus ? `, HTTP ${result.httpStatus}` : ""}). Run usagemax token status --device-id ${deviceId} to diagnose the credential.\n`);
    if (!result.ok) process.exitCode = 1;
  } catch (error) {
    progress.stop();
    throw error;
  }
}

async function doctor(args = []) {
  const json = args.includes("--json");
  const progress = createProgress({ json, quiet: args.includes("--quiet"), noProgress: args.includes("--no-progress") });
  progress.start(args.includes("--deep") ? "Auditing retained source history…" : "Inspecting local source coverage…");
  try {
    const config = await readConfig();
    const env = await ccusageEnvironment();
    const inventory = await sourceInventory({ env, home: ccusageHome(env) });
    const windowsHomeDiscovery = await discoverWslWindowsHomeStatus();
    const scheduler = await manageService("status", { directory: configDirectory(), cli: fileURLToPath(import.meta.url) })
      .catch(() => ({ health: "unavailable", hint: "Check usagemax service status." }));
    progress.update(`Found ${inventory.sources.length} source${inventory.sources.length === 1 ? "" : "s"} and ${inventory.files}${inventory.truncated ? "+" : ""} local data file${inventory.files === 1 ? "" : "s"}.`);
    const archives = await discoverProviderArchives({ env, home: ccusageHome(env) });
    const homes = String(env.USAGEMAX_DISCOVERED_HOMES || ccusageHome(env)).split(",").filter(Boolean);
    const result = {
      cliVersion: VERSION,
      ccusageVersion: CCUSAGE_VERSION,
      configPath: configPath(),
      linked: Boolean(config),
      homes,
      scheduler,
      lastSyncAt: config?.lastSyncAt || null,
      pendingUpload: Boolean(config?.pendingSync),
      windowsHomeDiscovery,
      detectedSources: inventory.sources,
      files: inventory.files,
      inventoryComplete: inventory.complete,
      inventoryErrors: inventory.errors,
      inventoryTruncated: inventory.truncated,
      largeJsonlFiles: inventory.largeJsonlFiles,
      supportedSources: SUPPORTED_SOURCES,
      archives: archives.length,
      environment: platform() === "linux" && process.env.WSL_DISTRO_NAME ? `WSL ${process.env.WSL_DISTRO_NAME}` : platform(),
      mode: args.includes("--deep") ? "deep" : "metadata-only",
    };
    if (args.includes("--deep")) {
      progress.update("Parsing retained local usage history…");
      const { report, parserWarningCount, devinReadFailed } = await localUsageReport(config, { env, full: true, offlinePricing: true });
      result.parsedSources = sourceSummary(report);
      result.modelCoverage = localModelCoverage(report);
      result.sessions = buildSessionPlan(report, config?.deviceId || "unlinked").length;
      const days = reportDays(report);
      result.reportedRange = { from: days[0] ?? null, to: days.at(-1) ?? null };
      result.sourcesWithoutUsageRows = inventory.sources.filter((source) => !result.parsedSources.includes(source));
      result.parserCoverageCertified = false;
      const inventoryComplete = inventory.complete && inventory.errors === 0 && !inventory.truncated;
      result.coverageStatus = inventoryComplete && !devinReadFailed ? "unverified" : "partial";
      result.coverageReason = syncCoverageReason(inventoryComplete, devinReadFailed);
      result.parserWarningCount = parserWarningCount;
    }
    progress.succeed("Coverage check complete.");
    if (json) {
      process.stdout.write(`${JSON.stringify(result)}\n`);
      return;
    }
    process.stdout.write(`Collector: ${config ? "linked" : "not linked"}\n`);
    process.stdout.write(`Automatic sync: ${scheduler.health}. ${scheduler.hint}\n`);
    if (config?.pendingSync) process.stdout.write("Saved upload pending. Run usagemax sync to resume.\n");
    process.stdout.write(`Discovered homes: ${homes.length} (${homes.join(", ")})\n`);
    process.stdout.write(`Detected sources: ${inventory.sources.join(", ") || "none"} (${inventory.files}${inventory.truncated ? "+" : ""} data files)\n`);
    process.stdout.write(`Supported sources: ${SUPPORTED_SOURCES.join(", ")} (+ named pi-format stores)\n`);
    if (platform() === "linux" && process.env.WSL_DISTRO_NAME) {
      process.stdout.write(`Windows home discovery: ${windowsHomeDiscovery.status}`);
      if (windowsHomeDiscovery.selected.length) {
        process.stdout.write(` (${windowsHomeDiscovery.selected.join(", ")})`);
      }
      process.stdout.write("\n");
      if (windowsHomeDiscovery.status === "ambiguous") {
        process.stdout.write("No Windows profile was selected to avoid mixing users. Set USAGEMAX_ADDITIONAL_HOME to the exact profile path you own, for example /mnt/c/Users/<your-profile>.\n");
      } else if (windowsHomeDiscovery.status === "unavailable") {
        process.stdout.write("No supported provider directory was found in readable Windows profiles. If your data is elsewhere, set USAGEMAX_ADDITIONAL_HOME to its exact profile path.\n");
      }
    }
    if (archives.length) process.stdout.write(`Recovery: ${archives.length} compressed provider archive(s) detected; run \`bunx usagemax sync --archives\` once to reconcile them\n`);
    if (!inventory.complete) process.stdout.write(`Inventory: incomplete (${inventory.errors} read error(s)${inventory.truncated ? ", file limit reached" : ""}); no-change shortcut disabled\n`);
    if (result.parsedSources) {
      printModelCoverage(result.modelCoverage);
      process.stdout.write(`Full-history report: ${result.parsedSources.join(", ") || "no sources with rows"}; ${result.sessions} private session identifiers; ${result.reportedRange.from || "unknown"} to ${result.reportedRange.to || "unknown"}.\n`);
      process.stdout.write(`Coverage ${result.coverageStatus}: ${result.coverageReason}\n`);
      if (result.sourcesWithoutUsageRows.length) process.stdout.write(`No usage rows for detected source(s): ${result.sourcesWithoutUsageRows.join(", ")}. This can mean no activity in the selected dates; it is not proof of a parser omission.\n`);
      if (result.parserWarningCount) process.stdout.write(`ccusage emitted ${result.parserWarningCount} warning/error line(s); text and paths are intentionally omitted.\n`);
    }
    if (inventory.largeJsonlFiles.count) process.stdout.write(`Large JSONL candidates (≥${Math.round(LARGE_JSONL_WARNING_BYTES / (1024 * 1024))} MiB): ${largeJsonlSummary(inventory)}. This is a review signal, not proof of missing usage.\n`);
    process.stdout.write(`Mode: one-shot, metadata no-op check, ${args.includes("--deep") ? "deep local parse" : "no log parsing"}\n`);
  } catch (error) {
    progress.stop();
    throw error;
  }
}

async function report(args) {
  const forwarded = args.length ? args : ["daily"];
  const child = spawn(process.execPath, [ccusageCliPath(), ...forwarded], {
    stdio: "inherit",
    env: { ...await ccusageEnvironment(), CCUSAGE_TELEMETRY_DISABLED: "1" },
  });
  const code = await new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", (status) => resolve(status ?? 1));
  });
  if (code !== 0) process.exitCode = code;
}

async function providerReport(provider, args) {
  const shouldSync = args.includes("--sync");
  const account = option(args, "--account");
  const email = option(args, "--email");
  if (!shouldSync && account !== undefined) throw new Error("--account requires --sync.");
  if (shouldSync && !/^[a-z0-9][a-z0-9-]{0,39}$/.test(account ?? "")) {
    throw new Error("Provide --account with a stable lowercase label for this account, such as engineering.");
  }
  if (shouldSync && email !== undefined) throw new Error("Cursor sync requires a team-wide report. Remove --email to sync.");
  const config = shouldSync ? await withConfigLock(configDirectory(), readConfig) : null;
  if (shouldSync && !config) throw new Error("Link this computer to the intended UsageMax workspace before syncing provider usage.");
  const options = { since: option(args, "--since"), until: option(args, "--until") };
  const reports = { devin: devinUsage, cursor: cursorUsage, windsurf: windsurfUsage };
  const observedAt = Date.now();
  const result = await reports[provider]({ ...options, org: option(args, "--org"), daily: args.includes("--daily"), email }, { now: observedAt });
  const upload = config ? await syncProviderUsage(snapshotEndpoint(config), config, providerUsageUpload(result, account, observedAt)) : undefined;
  if (args.includes("--json")) {
    process.stdout.write(`${JSON.stringify({ ...result, upload })}\n`);
    return;
  }
  const amount = new Intl.NumberFormat("en-US", { maximumFractionDigits: 6 });
  let summary;
  if (provider === "devin") summary = `${amount.format(result.totalAcus)} ACUs`;
  else if (provider === "cursor") summary = `${amount.format(result.totalTokens)} recorded tokens · $${amount.format(result.chargedCents / 100)} charged`;
  else if (result.billingStrategy === "ACU") summary = `${amount.format(result.totals.acus)} ACUs`;
  else if (result.billingStrategy === "DOLLARS") summary = `${amount.format(result.totals.totalTokens)} recorded tokens`;
  else summary = `${amount.format(result.totals.promptCredits)} prompt credits · ${amount.format(result.totals.flexCredits)} flex credits`;
  const name = { devin: "Devin", cursor: "Cursor", windsurf: "Windsurf" }[provider];
  const timezone = result.timezone ? ` (${result.timezone})` : "";
  process.stdout.write(`${name} ${result.scope} · ${result.since} to ${result.until}${timezone}\n${summary}\n`);
  if (result.days.length) console.table(result.days);
  if (upload) process.stdout.write(`Synced ${upload.received} provider day(s) to the linked UsageMax workspace · ${upload.changed} changed.\n`);
}

async function update(args = []) {
  const { json, checkOnly, commandArgs, handoffArgs } = updateRequest(args);
  const action = commandArgs[0];
  if (action && !["link", "sync", "status", "service", "provider", "report", "summary", "token", "telemetry", "doctor", "unlink", "--version", "-v"].includes(action)) {
    throw new Error("Unknown update option or command. Run usagemax update --help.");
  }
  // Never echo command arguments. They may include link codes, names or emails.
  const check = await checkForUpdate(configDirectory(), VERSION, { force: true });
  const commandWillRun = updateCommandWillRun({ latest: check.latest, checkOnly, commandArgs });
  if (!check.latest) {
    const result = {
      version: VERSION,
      latest: null,
      newer: false,
      status: "unavailable",
      ...(commandArgs.length ? { command: `usagemax ${action}`, commandWillRun: false } : {}),
    };
    process.stdout.write(json ? `${JSON.stringify(result)}\n` : `UsageMax CLI ${VERSION} · update check unavailable.\n`);
    if (!checkOnly) process.exitCode = 1;
    if (!json && commandArgs.length) process.stdout.write(`The requested command was not run because no release could be verified: \`usagemax ${action}\`.\n`);
    return;
  }
  if (commandWillRun) {
    // A release candidate can be ahead of npm. Keep its protocol and parser.
    if (!check.newer) return main(handoffArgs, true);
    if (!json) process.stdout.write(`Launching UsageMax ${check.latest}…\n`);
    return runLatest(handoffArgs, { version: check.latest });
  }
  if (!check.newer) {
    const result = {
      version: VERSION,
      latest: check.latest,
      newer: false,
      status: "current",
      ...(commandArgs.length ? { command: `usagemax ${action}`, commandWillRun } : {}),
    };
    process.stdout.write(json ? `${JSON.stringify(result)}\n` : `UsageMax CLI ${VERSION} is current.\n`);
    if (!json && commandArgs.length) process.stdout.write(`Check-only: the requested command was not run: \`usagemax ${action}\`.\n`);
    return;
  }
  const manager = packageManagerFor({ cliPath: process.argv[1], runtime: process.versions, env: process.env });
  const installCommand = manager === "bun"
    ? `bun add --global --force usagemax@${check.latest}`
    : `npm install --global --prefer-online usagemax@${check.latest}`;
  const available = {
    version: VERSION,
    latest: check.latest,
    newer: true,
    status: "available",
    manager,
    installCommand,
    ...(commandArgs.length ? { command: `usagemax ${action}`, commandWillRun: false } : {}),
  };
  if (checkOnly) {
    process.stdout.write(json ? `${JSON.stringify(available)}\n` : `UsageMax CLI ${check.latest} is available (current ${VERSION}). Run \`${installCommand}\`.\n`);
    if (!json && commandArgs.length) process.stdout.write(`Check-only: the requested command was not run. After installing, run \`usagemax ${action}\`.\n`);
    return;
  }
  if (!json) process.stdout.write(`Updating UsageMax ${VERSION} → ${check.latest} via ${manager}…\n`);
  try {
    await updateGlobal({ latest: check.latest, manager, quiet: json });
  } catch (error) {
    const result = { ...available, status: "failed", error: error instanceof Error ? error.message : String(error) };
    if (json) process.stdout.write(`${JSON.stringify(result)}\n`);
    else process.stderr.write(`UsageMax update failed: ${result.error}\n`);
    process.exitCode = 1;
    return;
  }
  const result = { ...available, status: "updated", installedVersion: check.latest };
  process.stdout.write(json ? `${JSON.stringify(result)}\n` : `UsageMax CLI is now ${check.latest}.\n`);
}

async function maybeUpdate(command, args) {
  if (process.env.USAGEMAX_UPDATE_HANDOFF === "1" || process.env.USAGEMAX_DISABLE_UPDATE_CHECK === "1" || args.includes("--no-update-check")) return false;
  if (!["sync", "link", "doctor"].includes(command)) return false;
  const explicitCheck = args.includes("--check-updates");
  if (args.includes("--dry-run") || (!explicitCheck && args.includes("--json"))) return false;
  const check = await checkForUpdate(configDirectory(), VERSION, { force: explicitCheck });
  if (!check.newer) return false;
  if (process.env.USAGEMAX_AUTO_UPDATE === "1") {
    await runLatest([command, ...args.filter((arg) => !["--check-updates", "--no-update-check"].includes(arg))], { version: check.latest });
    return true;
  }
  process.stderr.write(`UsageMax ${check.latest} is available. Run \`usagemax update ${command}\` or set USAGEMAX_AUTO_UPDATE=1.\n`);
  return false;
}

async function removeLink(args = []) {
  const path = configPath();
  const config = await readConfig();
  const json = args.includes("--json");
  if (!config) {
    process.stdout.write(json ? `${JSON.stringify({ unlinked: false, reason: "not_linked" })}\n` : "This computer is not linked.\n");
    return;
  }
  const revoked = args.includes("--revoke");
  if (revoked) {
    const endpoint = validHttpsUrl(config.revokeUrl, { allowLocalhost: true });
    if (!endpoint) throw new Error("This collector does not have a valid revoke endpoint. Revoke it at https://usagemax.com/account.");
    const response = await fetch(endpoint, {
      method: "POST",
      headers: {
        authorization: `Bearer ${config.token}`,
        "x-usagemax-device-id": config.deviceId,
      },
      signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok) throw new Error("UsageMax could not revoke this collector. It remains linked locally.");
  }
  await unlink(path);
  await clearUploadCursor(configDirectory());
  if (json) {
    process.stdout.write(`${JSON.stringify({ unlinked: true, revoked, retainedInstallationIdentity: true })}\n`);
  } else {
    process.stdout.write(revoked
      ? "Revoked this collector and removed its local key. Existing usage totals were retained.\n"
      : "Removed the local UsageMax collector key. This computer's private installation identity was retained so relinking cannot duplicate its usage. Revoke the collector in your account if this computer is no longer trusted.\n");
  }
}

async function manageProductAnalytics(action, args) {
  const directory = configDirectory();
  const status = action === "status"
    ? await productAnalyticsStatus(directory)
    : await setProductAnalyticsEnabled(directory, action === "enable");
  if (args.includes("--json")) {
    process.stdout.write(`${JSON.stringify(status)}\n`);
    return;
  }
  const state = status.enabled ? "enabled" : "disabled";
  const reason = {
    DO_NOT_TRACK: " by DO_NOT_TRACK",
    USAGEMAX_TELEMETRY_DISABLED: " by USAGEMAX_TELEMETRY_DISABLED",
    CI: " in CI",
    settings_unavailable: " because the local preferences are unreadable",
  }[status.disabledBy] ?? "";
  process.stdout.write(`UsageMax CLI product telemetry is ${state}${reason}.\n`);
}

async function main(args = process.argv.slice(2), handedOff = false) {
  const command = args[0] || "sync";
  if (["--help", "-h", "help"].includes(command)) return help(args[1] === "telemetry" && args[2] ? `telemetry ${args[2]}` : args[1]);
  if (["--version", "-v"].includes(command)) return process.stdout.write(args.includes("--json") ? `${JSON.stringify({ version: VERSION, ccusageVersion: CCUSAGE_VERSION })}\n` : `${VERSION}\n`);
  if (command === "report") return report(args.slice(1));
  const invocationHelp = command === "update"
    ? ["--help", "-h"].includes(args[1])
    : args.slice(1).some((arg) => arg === "--help" || arg === "-h");
  if (invocationHelp) {
    const helpCommand = command === "token" && args[1] === "status" ? "token status"
      : command === "telemetry" && args[1] && !args[1].startsWith("-") ? `telemetry ${args[1]}`
        : command === "service" && !args[1]?.startsWith("-") ? `service ${args[1] || "status"}` : command;
    return help(helpCommand);
  }
  if (command === "provider") {
    const provider = args[1];
    if (!["devin", "cursor", "windsurf"].includes(provider)) throw new Error("Use `usagemax provider --help` for supported providers.");
    const providerArgs = args.slice(2);
    validateCommandArgs(`provider ${provider}`, providerArgs);
    return providerReport(provider, providerArgs);
  }
  if (command === "token" && args[1] !== "status") throw new Error("Use `usagemax token status`; run usagemax --help for all commands.");
  if (command === "telemetry") {
    const action = args[1];
    if (!["status", "disable", "enable", "test"].includes(action)) throw new Error("Use `usagemax telemetry --help` for the available actions.");
    const actionArgs = args.slice(2);
    validateCommandArgs(`telemetry ${action}`, actionArgs);
    return action === "test" ? telemetryTest(actionArgs) : manageProductAnalytics(action, actionArgs);
  }
  validateCommandArgs(command === "token" ? "token status" : command, args.slice(command === "token" ? 2 : 1));
  if (command === "summary") {
    const range = summaryRange(option(args, "--days"));
    const { report, parserWarningCount, devinReadFailed } = await localUsageReport(null, { range, full: true, offlinePricing: true });
    const result = { ...localSummary(report, range), parserWarningCount, devinReadFailed };
    if (args.includes("--json")) process.stdout.write(`${JSON.stringify(result)}\n`);
    else displaySummary(result);
    return;
  }
  if (command === "update") return update(args.slice(1));
  if (!handedOff && await maybeUpdate(command, args.slice(1))) return;
  if (command === "service") {
    const action = args[1] || "status";
    const directory = option(args, "--config-dir") || configDirectory();
    process.env.USAGEMAX_CONFIG_DIR = directory;
    let result;
    if (action === "run") {
      result = await runScheduledSync(directory, () => withConfigLock(directory, () => sync(["--json"], undefined, { silent: true })));
      if (result.status === "error") process.exitCode = 1;
    } else if (action === "status") {
      result = await manageService(action, { directory, cli: fileURLToPath(import.meta.url) });
    } else {
      result = await withConfigLock(directory, async () => {
        if (action === "install" && !await readConfig()) throw new Error("Link this computer before enabling automatic sync.");
        if (args.includes("--every") && option(args, "--every") === undefined) throw new Error("--every requires a number of minutes.");
        return manageService(action, { directory, cli: fileURLToPath(import.meta.url), minutes: args.includes("--every") ? intervalMinutes(option(args, "--every")) : undefined });
      });
    }
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    return;
  }
  if (command === "token" && args[1] === "status") return tokenStatus(args.slice(2));
  if (["link", "sync", "status", "doctor", "unlink"].includes(command)) {
    const directory = configDirectory();
    const result = await withConfigLock(directory, async () => {
      if (command === "link") return link(args.slice(1));
      if (command === "sync") return sync(args.slice(1));
      if (command === "status") return status(args.slice(1));
      if (command === "doctor") return doctor(args.slice(1));
      return removeLink(args.slice(1));
    });
    if (!process.exitCode) await recordProductAnalytics(directory, { command, args: args.slice(1), cliVersion: VERSION });
    return result;
  }
  throw new Error(`Unknown command: ${command}. Run usagemax --help.`);
}

main().catch((error) => {
  process.stderr.write(`UsageMax: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
