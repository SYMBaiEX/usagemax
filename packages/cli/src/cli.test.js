import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import test from "node:test";
import { fileURLToPath } from "node:url";

const exec = promisify(execFile);
const cli = fileURLToPath(new URL("./cli.js", import.meta.url));

test("command help exits before sync, credential, or network work", async () => {
  for (const [args, expected] of [
    [["link", "--help"], "Usage: usagemax link"],
    [["sync", "--help"], "Usage: usagemax sync"],
    [["status", "--help"], "Usage: usagemax status"],
    [["doctor", "--help"], "Usage: usagemax doctor"],
    [["provider", "windsurf", "--help"], "usagemax provider windsurf"],
    [["unlink", "--help"], "Usage: usagemax unlink"],
    [["telemetry", "test", "--help"], "Usage: usagemax telemetry test"],
    [["service", "install", "--help"], "Usage: usagemax service install"],
    [["update", "--help"], "Usage: usagemax update"],
  ]) {
    const { stdout } = await exec(process.execPath, [cli, ...args], {
      env: { ...process.env, USAGEMAX_CONFIG_DIR: "/path/that/does/not/exist" },
    });
    assert.match(stdout, new RegExp(expected.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  }
});

test("JSON doctor output is stable and never echoes environment credentials", async () => {
  const home = await mkdtemp(path.join(tmpdir(), "usagemax-cli-doctor-"));
  const marker = "umx_test_do_not_echo_credential";
  try {
    const { stdout } = await exec(process.execPath, [cli, "doctor", "--json", "--quiet"], {
      env: {
        ...process.env,
        HOME: home,
        USERPROFILE: home,
        USAGEMAX_CONFIG_DIR: path.join(home, ".config", "usagemax"),
        USAGEMAX_DISABLE_UPDATE_CHECK: "1",
        USAGEMAX_TOKEN: marker,
      },
    });
    const report = JSON.parse(stdout);
    assert.equal(typeof report.cliVersion, "string");
    assert.ok(Array.isArray(report.supportedSources));
    assert.equal(report.windowsHomeDiscovery.status, "not-applicable");
    assert.equal(stdout.includes(marker), false);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("unknown documented command flags fail before work starts", async () => {
  for (const [command, flag, diagnostic] of [
    ["sync", "--definitely-not-a-sync-option", "Unknown option for sync"],
    ["status", "--definitely-not-a-status-option", "Unknown option for status"],
  ]) {
    await assert.rejects(
      exec(process.execPath, [cli, command, flag], {
        env: { ...process.env, USAGEMAX_CONFIG_DIR: "/path/that/does/not/exist", USAGEMAX_DISABLE_UPDATE_CHECK: "1" },
      }),
      (error) => error.code === 1 && error.stderr.includes(diagnostic),
    );
  }
});

async function sandbox(t) {
  const home = await mkdtemp(path.join(tmpdir(), "usagemax-command-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const env = { HOME: home, USERPROFILE: home, USAGEMAX_CONFIG_DIR: home, PATH: process.env.PATH, DO_NOT_TRACK: "1" };
  // Simulate the registry, never the UsageMax collector or a real package upgrade.
  const fixture = path.join(home, "registry.mjs");
  await writeFile(fixture, 'globalThis.fetch = async () => Response.json({ version: process.env.FIXTURE_VERSION });');
  const run = (...args) => exec(process.execPath, ["--import", fixture, cli, ...args], { cwd: home, env });
  return { home, env, run };
}

test("automatic update forwards the command exactly once", { skip: process.platform === "win32" }, async t => {
  const { home, env, run } = await sandbox(t);
  env.USAGEMAX_AUTO_UPDATE = "1";
  env.USAGEMAX_PACKAGE_MANAGER = "npm";
  env.USAGEMAX_PACKAGE_RUNNER = path.join(home, "capture");
  await writeFile(env.USAGEMAX_PACKAGE_RUNNER, '#!/bin/sh\nprintf "%s\\n" "$@"\n', { mode: 0o700 });
  await writeFile(path.join(home, "update-check.json"), JSON.stringify({ checkedAt: Date.now(), latest: "9.8.7" }));
  const { stdout } = await run("sync", "--full", "--quiet");
  assert.deepEqual(stdout.trim().split("\n"), ["--prefer-online", "usagemax@9.8.7", "--", "sync", "--full", "--quiet"]);
});

test("explicit updates never downgrade or echo private command arguments", async t => {
  const { env, run } = await sandbox(t);
  env.FIXTURE_VERSION = "0.0.1";
  const { stdout } = await run("update", "--version", "--json");
  assert.equal(JSON.parse(stdout).version, JSON.parse((await run("--version", "--json")).stdout).version);
  env.FIXTURE_VERSION = "10.0.0";
  for (const flags of [[], ["--json"]]) {
    const checked = await run("update", "--check", "link", "UMX-AAAA-AAAA-AAAA-AAAA", "--name", "private-device", ...flags);
    assert.doesNotMatch(checked.stdout + checked.stderr, /private-device|UMX-/);
    if (flags.length) assert.equal(JSON.parse(checked.stdout).commandWillRun, false);
  }
  delete env.FIXTURE_VERSION;
  await assert.rejects(run("update", "sync", "--json"), error => error.code === 1 && JSON.parse(error.stdout).status === "unavailable");
  await assert.rejects(run("update", "--typo"), /Unknown update option/);
});

test("invalid config is preserved and reported without printing any of its contents", async t => {
  const { home, run } = await sandbox(t);
  const file = path.join(home, "config.json");
  const broken = '{"token":"private-test-value"';
  await writeFile(file, broken);
  await assert.rejects(run("sync", "--json"), error => error.code === 1
    && error.stderr.includes("restore config.json") && !error.stderr.includes("private-test-value"));
  assert.equal(await readFile(file, "utf8"), broken);
});
