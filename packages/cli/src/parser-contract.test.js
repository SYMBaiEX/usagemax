import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createRequire } from "node:module";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { promisify } from "node:util";
import test from "node:test";
import { ccusageDailyArgs } from "./ccusage.js";
import { reportDateArgs } from "./core.js";
import { ccusageEnvironment, sourceInventory } from "./sources.js";
const require = createRequire(import.meta.url);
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
