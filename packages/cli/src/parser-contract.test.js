import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createRequire } from "node:module";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { promisify } from "node:util";
import test from "node:test";
import { ccusageDailyArgs, nextPricingDays } from "./ccusage.js";
import { buildSnapshotPlan, reportDateArgs } from "./core.js";
import { providerPricingRoutes, restorePricingModelNames } from "./pricing-routes.js";
import { CCUSAGE_VERSION, ccusageEnvironment, sourceInventory, SUPPORTED_SOURCES } from "./sources.js";
const require = createRequire(import.meta.url);

test("the installed ccusage version and daily adapters match the collector", () => {
  assert.equal(require("ccusage/package.json").version, CCUSAGE_VERSION);
  const schema = require("ccusage/config-schema.json").definitions["ccusage-config"].properties;
  const adapters = Object.keys(schema).filter(name => schema[name]?.properties?.commands?.properties?.daily);
  // Devin is read directly from SQLite. All other adapters need paths for
  // change detection before the incremental sync can discover their data.
  assert.deepEqual(adapters.sort(), SUPPORTED_SOURCES.filter(name => name !== "devin").sort());
});

test("incremental date bounds reconcile UTC rollover without incompatible --last", () => {
  const now = Date.parse("2026-01-01T00:01:00Z");
  assert.deepEqual(reportDateArgs({ lastSyncAt: 1, lastReconciledDay: "2025-12-31" }, { now }), ["--since", "2025-12-31", "--until", "2026-01-01"]);
  assert.deepEqual(reportDateArgs({ lastSyncAt: 1, lastReconciledDay: "2026-01-01" }, { now }), ["--since", "2026-01-01", "--until", "2026-01-01"]);
  assert.equal(reportDateArgs({}, { now, full: true })[1], "2024-01-01");
});

test("incremental scans include the last partial day and all missed UTC days", () => {
  const now = Date.parse("2026-01-03T11:00:00Z");
  const config = { lastSyncAt: "2025-12-31T00:00:05Z", lastReconciledDay: "2025-12-30" };
  assert.deepEqual(reportDateArgs(config, { now }), ["--since", "2025-12-30", "--until", "2026-01-03"]);
  assert.deepEqual(ccusageDailyArgs(config, { now }).slice(-4), reportDateArgs(config, { now }));
  for (const lastReconciledDay of [undefined, "2025-02-30", "2026-01-04", "invalid"]) {
    assert.equal(reportDateArgs({ ...config, lastReconciledDay }, { now })[1], "2025-12-31");
  }
  assert.equal(reportDateArgs({ lastSyncAt: "invalid" }, { now })[1], "2024-01-01");
  assert.equal(reportDateArgs(config, { full: true, now })[1], "2024-01-01");
});

test("online rollover retries recent missing rates while retaining the regular same-day window", () => {
  const now = Date.parse("2026-03-02T01:00:00Z");
  const config = {
    lastSyncAt: "2026-03-01T07:00:00Z", lastReconciledDay: "2026-03-01",
    missingPricingDays: ["2025-09-01", "2026-02-29", "2026-02-28", "2026-03-04", "bad", null],
  };
  const scan = options => ccusageDailyArgs(config, { now, ...options }).slice(-4);
  assert.deepEqual(scan({}), ["--since", "2026-02-28", "--until", "2026-03-02"]);
  assert.equal(scan({ offlinePricing: true })[1], "2026-03-01");
  assert.equal(scan({ full: true })[1], "2024-01-01");
  assert.equal(scan({ now: Date.parse("2026-03-01T22:00:00Z") })[1], "2026-03-01");
  assert.equal(reportDateArgs(config, { now })[1], "2026-03-01");
  assert.deepEqual(nextPricingDays(config, ["2026-03-02"], { since: "2026-03-02", through: "2026-03-02" }),
    ["2026-02-28", "2026-03-02"]);
  assert.deepEqual(nextPricingDays(config, [], { since: "2026-02-28", through: "2026-03-02" }), []);
  assert.deepEqual(nextPricingDays(config, [], { since: "2026-03-08", through: "2026-03-08" }), []);
  const offline = { ...config, lastReconciledDay: "2026-02-01" };
  assert.equal(ccusageDailyArgs(offline, { now }).at(-3), "2026-02-01");
});

test("deep doctor sees a previously unknown model in real ccusage output without exposing the ID", async t => {
  const home = await mkdtemp(join(tmpdir(), "usagemax-coverage-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const codexHome = join(home, ".codex");
  const sessions = join(codexHome, "sessions", "2026", "11", "21");
  await mkdir(sessions, { recursive: true });
  const model = "fixture-new-provider/unpriced-private-xyz";
  const timestamp = "2026-11-21T12:00:00Z";
  const tokens = { input_tokens: 1000, cached_input_tokens: 250, output_tokens: 125, total_tokens: 1125 };
  await writeFile(join(sessions, "rollout-test.jsonl"), [
    { timestamp, type: "turn_context", payload: { model } },
    { timestamp, type: "event_msg", payload: { type: "token_count", info: { model, last_token_usage: tokens, total_token_usage: tokens } } },
  ].map(record => JSON.stringify(record)).join("\n") + "\n");
  const { stdout } = await promisify(execFile)(process.execPath, [require.resolve("./cli.js"), "doctor", "--deep", "--json", "--quiet"], {
    cwd: home, timeout: 30_000,
    env: {
      HOME: home, USERPROFILE: home, CODEX_HOME: codexHome, XDG_CONFIG_HOME: join(home, "config"),
      USAGEMAX_CONFIG_DIR: join(home, "usage-config"), USAGEMAX_DISABLE_UPDATE_CHECK: "1",
    },
  });
  assert.deepEqual(JSON.parse(stdout).modelCoverage, {
    models: 1, missingPricingModels: 1, missingPricingTokens: 1125, unattributedTokens: 0, unclassifiedTokens: 0,
  });
  assert.doesNotMatch(stdout, /fixture-new-provider|unpriced-private-xyz|rollout-test/);
});

test("installed ccusage prices aliases independently and does not report unreadable absent stores", async t => {
  const home = await mkdtemp(join(tmpdir(), "usagemax-pricing-contract-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const sessions = join(home, ".codex", "sessions", "2026", "11", "21");
  await mkdir(sessions, { recursive: true });
  const models = ["grok-4.7", "grok-4.7-latest", "xai/grok-4.7", "deepseek-v4.1-flash", "DeepSeek-V4.1-Flash-1017"];
  for (const [index, model] of models.entries()) {
    const timestamp = `2026-11-21T12:0${index}:00Z`;
    const tokens = { input_tokens: 1000, cached_input_tokens: 250, output_tokens: 125, total_tokens: 1125 };
    await writeFile(join(sessions, `rollout-test-${index}.jsonl`), [
      { timestamp, type: "turn_context", payload: { model } },
      { timestamp, type: "event_msg", payload: { type: "token_count", info: { model, last_token_usage: tokens, total_token_usage: tokens } } },
    ].map(row => JSON.stringify(row)).join("\n") + "\n");
  }
  const entry = join(dirname(require.resolve("ccusage/package.json")), "src/cli.js");
  const args = ccusageDailyArgs({}, { full: true, offlinePricing: true, now: Date.parse("2026-11-22") });
  const { env, restore } = providerPricingRoutes(await ccusageEnvironment({ env: { HOME: home, USERPROFILE: home } }));
  const { stdout, stderr } = await promisify(execFile)(process.execPath, [entry, ...args], { env, cwd: home, timeout: 30_000 });
  assert.doesNotMatch(stderr, /kilo: skipped/i);
  const report = restorePricingModelNames(JSON.parse(stdout), restore);
  const { partitions, modelCoverage } = buildSnapshotPlan(report, {});
  assert.equal(modelCoverage.missingPricingModels, 0);
  const rows = partitions[0].rows;
  assert.deepEqual(rows.map(row => row.model).sort(), models.sort());
  assert.ok(rows.every(row => row.current.totalTokens === 1125 && row.current.costMicros > 0));
  assert.equal(new Set(rows.filter(row => /grok/i.test(row.model)).map(row => row.current.costMicros)).size, 1);
  assert.equal(new Set(rows.filter(row => /deepseek/i.test(row.model)).map(row => row.current.costMicros)).size, 1);
  assert.doesNotMatch(JSON.stringify(partitions), /usage-max-/);
});

test("installed ccusage preserves the mixed-tier Codex estimate without double-counting tier tokens", async t => {
  const home = await mkdtemp(join(tmpdir(), "usagemax-codex-tiers-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const codexHome = join(home, ".codex");
  const sessions = join(codexHome, "sessions", "2026", "10", "27");
  await mkdir(sessions, { recursive: true });
  const request = (input, output) => ({
    type: "token_count",
    info: { model: "gpt-5.5", last_token_usage: {
      input_tokens: input, cached_input_tokens: 20, output_tokens: output, total_tokens: input + output,
    } },
  });
  const settings = tier => ({ type: "thread_settings_applied", thread_settings: { service_tier: tier } });
  const records = [request(400, 20), settings("priority"), request(800, 50), settings("default"), request(200, 30)];
  await writeFile(join(sessions, "rollout-tier.jsonl"), records.map((payload, i) =>
    JSON.stringify({ timestamp: "2026-10-27T10:00:0" + i + "Z", type: "event_msg", payload })).join("\n") + "\n");
  const entry = join(dirname(require.resolve("ccusage/package.json")), "src/cli.js");
  const args = ccusageDailyArgs({}, { now: Date.parse("2026-10-28"), offlinePricing: true });
  const env = await ccusageEnvironment({ env: { HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: join(home, "config"), CODEX_HOME: codexHome } });
  const { stdout } = await promisify(execFile)(process.execPath, [entry, ...args], { env, cwd: home, timeout: 30_000 });
  const report = JSON.parse(stdout);
  const model = report.daily[0].agents[0].modelBreakdowns[0];
  assert.deepEqual(model.tierBreakdowns.map(row => row.tier).sort(), ["fast", "standard", "unknown"]);
  const [partition] = buildSnapshotPlan(report, {}, { pricingVersion: "ccusage@" + CCUSAGE_VERSION }).partitions;
  assert.match(partition.pricingVersion, /:tier-unverified$/);
  assert.equal(partition.rows.length, 1);
  assert.equal(partition.rows[0].current.totalTokens, 1500);
  assert.equal(partition.rows[0].current.cacheReadTokens, 60);
  assert.equal(partition.rows[0].current.costMicros, Math.round(model.cost * 1_000_000));
});

test("the parser loads Codex history on a computer without Claude Code", async () => {
  const entry = join(dirname(require.resolve("ccusage/package.json")), "src/cli.js");
  const home = await mkdtemp(join(tmpdir(), "usagemax-codex-only-"));
  const codexHome = join(home, ".codex");
  const sessions = join(codexHome, "sessions", "2026", "11", "21");
  try {
    await mkdir(sessions, { recursive: true });
    const model = "gpt-6.2-sol";
    const timestamp = "2026-11-21T12:00:00.000Z";
    const tokens = { input_tokens: 1000, cached_input_tokens: 250, output_tokens: 125, reasoning_output_tokens: 75, total_tokens: 1125 };
    const records = [
      { timestamp, type: "turn_context", payload: { model } },
      { timestamp, type: "event_msg", payload: { type: "token_count", info: { model, last_token_usage: tokens, total_token_usage: tokens } } },
    ];
    await writeFile(join(sessions, "rollout-test.jsonl"), records.map((row) => JSON.stringify(row)).join("\n"));
    const env = await ccusageEnvironment({ env: { HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: join(home, "config"), CODEX_HOME: codexHome } });
    assert.equal(env.CLAUDE_CONFIG_DIR, undefined);
    const checkpoint = { lastSyncAt: "2026-11-20T21:00:00Z", lastReconciledDay: "2026-11-20" };
    // A scan on the 24th must find usage on the 21st without waiting for the weekly full scan.
    for (const full of [true, false]) {
      const args = ccusageDailyArgs(checkpoint, { full, now: Date.parse("2026-11-24T12:00:00Z"), offlinePricing: true });
      const { stdout } = await promisify(execFile)(process.execPath, [entry, ...args], {
        env: { ...process.env, ...env, CLAUDE_CONFIG_DIR: undefined },
        cwd: home,
        timeout: 30_000,
      });
      const rows = JSON.parse(stdout).daily.flatMap((day) => day.agents).flatMap((agent) => agent.modelBreakdowns);
      assert.ok(rows.some((row) => row.modelName === model && row.inputTokens > 0));
    }
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});
test("installed ccusage accepts production combined-section incremental arguments", async () => {
  const entry = join(dirname(require.resolve("ccusage/package.json")), "src/cli.js");
  // Future bounds exercise the real native parser without returning personal history.
  // Use an empty home so this contract test does not scan the developer's local
  // provider histories (which can make a parser-only check take minutes).
  const home = await mkdtemp(join(tmpdir(), "usagemax-ccusage-contract-"));
  const args = ccusageDailyArgs({ lastSyncAt: "2099-01-01T12:00:00Z" }, { now: Date.parse("2099-01-02T00:00:00Z"), offlinePricing: true });
  assert.ok(ccusageDailyArgs({}).includes("--no-offline"));
  assert.ok(args.includes("--offline"));
  assert.ok(args.includes("--breakdown"), "model-level detail must be explicitly requested from ccusage");
  try {
    const { stdout } = await promisify(execFile)(process.execPath, [entry, ...args], {
      env: { ...process.env, HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: join(home, "config"), CODEX_HOME: join(home, ".codex") },
      timeout: 30_000,
      maxBuffer: 1024 * 1024,
    });
    assert.equal(typeof JSON.parse(stdout), "object");
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("discovers and parses DeepSeek Harness usage in a unified report", async (t) => {
  const entry = join(dirname(require.resolve("ccusage/package.json")), "src/cli.js");
  const home = await mkdtemp(join(tmpdir(), "usagemax-dsh-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const sessions = join(home, ".dsh", "sessions", "sample", "sample-session");
  await mkdir(sessions, { recursive: true });
  const time = Date.parse("2026-11-21T12:00:00Z");
  const records = [
    { type: "session", version: 4, id: "sample-session", createdAt: time },
    { type: "request/context", seq: 1, time, data: { provider: "deepseek-official", model: "deepseek-v4-pro" } },
    { type: "assistant/message", seq: 2, time, data: { turn: 1, step: 1, usage: { inputTokens: 20, outputTokens: 10, cacheReadTokens: 30, totalTokens: 60 } } },
  ];
  await writeFile(join(sessions, "session.v4.jsonl"), records.map((row) => JSON.stringify(row)).join("\n") + "\n");
  const env = await ccusageEnvironment({ env: { HOME: home, USERPROFILE: home } });
  assert.deepEqual((await sourceInventory({ env, cwd: home })).sources, ["dsh"]);
  const { stdout } = await promisify(execFile)(process.execPath, [entry, ...ccusageDailyArgs({}, { full: true, offlinePricing: true })], { cwd: home, env });
  const report = JSON.parse(stdout);
  assert.ok(report.daily[0].agents.some((row) => row.agent === "dsh" && row.totalTokens === 60));
  assert.ok(report.session.some((row) => row.agent === "dsh" && row.totalTokens === 60));
});
