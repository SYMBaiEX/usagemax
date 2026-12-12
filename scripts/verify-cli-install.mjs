// Exercise the packed npm distribution outside the monorepo. Only package
// installation uses the registry. All collector traffic stays on loopback.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const exec = promisify(execFile);
const win = process.platform === "win32";
const root = fileURLToPath(new URL("../packages/cli/", import.meta.url));
const pkg = JSON.parse(await readFile(join(root, "package.json"), "utf8"));
const directory = await mkdtemp(join(tmpdir(), "umx-npm-"));
const home = join(directory, "fixture home");
const config = join(home, "config");
const bin = join(directory, "node_modules", ".bin", "usagemax");
const token = "umx_" + "a".repeat(64);
const marker = "private-fixture-must-stay-local";
const code = "UMX-AAAA-BBBB-CCCC-DDDD";
const calls = [];
let interrupt = true;
let deviceId;
let origin;
const server = createServer(async (req, res) => {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const data = Buffer.concat(chunks).toString();
  assert.ok(!data.includes(marker), "Local session material appeared in a request");
  const body = JSON.parse(data);
  assert.equal(req.method, "POST");
  res.setHeader("content-type", "application/json");
  if (req.url === "/v1/devices/link") {
    assert.equal(body.code, code);
    assert.equal(body.cliVersion, pkg.version);
    deviceId = body.deviceId;
    res.end(JSON.stringify({ token, ingestUrl: origin + "/v1/telemetry/llm", profileHandle: "fixture" }));
    return;
  }
  assert.equal(req.headers.authorization, "Bearer " + token);
  assert.ok(deviceId && deviceId === req.headers["x-usagemax-device-id"]);
  assert.equal(req.url, "/v2/usage/snapshots");
  calls.push(body);
  if (body.operation === "partitions" && interrupt) {
    interrupt = false;
    res.writeHead(409).end(JSON.stringify({ error: "fixture_interrupted" }));
    return;
  }
  res.end(JSON.stringify({ ok: true, runId: body.runId }));
});

const sqlite = await import("node:sqlite").catch(() => null);
async function seed() {
  const timestamp = new Date(Date.now() - 86_400_000).toISOString();
  const sessions = join(home, ".codex", "sessions", ...timestamp.slice(0, 10).split("-"));
  await mkdir(sessions, { recursive: true });
  const model = "fixture-provider/unknown-model";
  const tokens = { input_tokens: 1000, cached_input_tokens: 250, output_tokens: 125, total_tokens: 1125 };
  await writeFile(join(sessions, "rollout-test.jsonl"), [
    { timestamp, type: "turn_context", payload: { model, cwd: marker } },
    { timestamp, type: "event_msg", payload: { type: "token_count", info: { model, last_token_usage: tokens, total_token_usage: tokens } } },
  ].map(row => JSON.stringify(row)).join("\n") + "\n");
  if (!sqlite) return;
  await mkdir(join(home, "devin"));
  const db = new sqlite.DatabaseSync(join(home, "devin", "sessions.db"));
  try {
    const time = Date.parse(timestamp) / 1000;
    db.exec("CREATE TABLE sessions (id TEXT PRIMARY KEY, last_activity_at INTEGER); CREATE TABLE message_nodes (row_id INTEGER PRIMARY KEY, session_id TEXT, created_at INTEGER, chat_message TEXT);");
    db.prepare("INSERT INTO sessions VALUES (?, ?)").run(marker, time);
    const insert = db.prepare("INSERT INTO message_nodes (session_id, created_at, chat_message) VALUES (?, ?, ?)");
    for (const generation_model of ["swe-2-low", "swe-2-1-medium"]) {
      insert.run(marker, time, JSON.stringify({
        role: "assistant", content: marker,
        metadata: { request_id: marker + generation_model, generation_model, started_generation_at: timestamp,
          metrics: { input_tokens: 100, output_tokens: 20, cache_read_tokens: 0, cache_creation_tokens: 0 } },
      }));
    }
  } finally { db.close(); }
}

const npm = (args, cwd) => win
  ? exec(process.execPath, [join(dirname(process.execPath), "node_modules/npm/bin/npm-cli.js"), ...args], { cwd, timeout: 120_000 })
  : exec("npm", args, { cwd, timeout: 120_000 });

async function cli(args, expected = 0) {
  const env = {
    PATH: process.env.PATH, HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: home, APPDATA: home, LOCALAPPDATA: home,
    ...(win ? { SystemRoot: process.env.SystemRoot, TEMP: home, TMP: home } : {}),
    USAGEMAX_CONFIG_DIR: config, CODEX_HOME: join(home, ".codex"), DEVIN_DATA_DIR: join(home, "devin"),
    CI: "1", DO_NOT_TRACK: "1", USAGEMAX_DISABLE_UPDATE_CHECK: "1", USAGEMAX_OFFLINE_PRICING: "1",
    USAGEMAX_LINK_ENDPOINT: origin + "/v1/devices/link",
  };
  const command = win ? process.execPath : bin;
  const params = win ? [join(directory, "node_modules/usagemax/src/cli.js"), ...args] : args;
  const run = await exec(command, [...params, "--json"], { cwd: home, env, timeout: 45_000 }).catch(error => error);
  for (const secret of [token, code, marker]) assert.ok(![run.stdout, run.stderr].join("").includes(secret), "CLI emitted private fixture data");
  assert.equal(run.code ?? 0, expected, run.stderr);
  return JSON.parse(run.stdout);
}

try {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  origin = "http://127.0.0.1:" + server.address().port;
  const pack = await npm(["pack", "--ignore-scripts", "--json", "--pack-destination", directory], root);
  const metadata = JSON.parse(pack.stdout);
  const artifact = Array.isArray(metadata) ? metadata[0] : metadata[pkg.name] ?? metadata;
  assert.equal(artifact.filename, "usagemax-" + pkg.version + ".tgz");
  assert.deepEqual(artifact.files.map(file => file.path).sort(), [...pkg.files, "package.json"].sort());
  assert.match(pkg.dependencies.ccusage, /^\d+\.\d+\.\d+$/);
  const tarball = join(directory, artifact.filename);
  await writeFile(join(directory, "package.json"), '{"private":true}');
  await npm(["install", "--ignore-scripts", "--no-audit", "--no-fund", "--include=optional", tarball], directory);
  await seed();
  assert.deepEqual(await cli(["--version"]), { version: pkg.version, ccusageVersion: pkg.dependencies.ccusage });
  const doctor = await cli(["doctor", "--deep"]);
  assert.deepEqual(doctor.parsedSources, sqlite ? ["codex", "devin"] : ["codex"]);
  const summary = await cli(["summary", "--days", "7"]);
  assert.equal(summary.totals.totalTokens, sqlite ? 1365 : 1125);
  assert.equal(summary.models.find(item => item.source === "codex").unpricedTokens, 1125);
  if (sqlite) assert.equal(summary.totals.estimatedCostMicros, 1000);
  const preview = await cli(["sync", "--dry-run", "--explain"]);
  assert.equal(preview.dryRun, true);
  assert.equal(preview.linked, false);
  assert.equal(preview.changedRows, sqlite ? 3 : 1);
  assert.equal(calls.length, 0);
  assert.deepEqual(await readdir(config), []);
  const linked = await cli(["link", "--offline-pricing", code], 1);
  assert.equal(linked.linked, true);
  assert.equal(linked.sync, "failed");
  assert.ok((await cli(["status"])).pendingSync);
  assert.ok((await readdir(config)).includes("sync-cursor.json"));
  const resumed = await cli(["sync"]);
  assert.equal(resumed.resumed, true);
  assert.equal(calls.filter(call => call.operation === "begin").length, 1);
  const batches = calls.filter(call => call.operation === "partitions");
  assert.equal(batches.length, 2);
  assert.deepEqual(batches[0], batches[1]);
  const rows = batches[0].partitions.flatMap(partition => partition.rows);
  assert.equal(rows.reduce((sum, row) => sum + row.current.totalTokens, 0), sqlite ? 1365 : 1125);
  if (sqlite) assert.deepEqual(rows.filter(row => row.provider === "cognition").map(row => [row.model, row.current.requests]), [["swe-2.0", 1], ["swe-2.1", 1]]);
  assert.equal((await cli(["status"])).pendingSync, null);
  assert.ok(!(await readdir(config)).includes("sync-cursor.json"));
  const sent = calls.length;
  await writeFile(join(config, "service.json"), JSON.stringify({ minutes: 15, env: {} }));
  const idle = await cli(["service", "run"]);
  assert.equal(idle.status, "ok");
  assert.equal(idle.scanned, false);
  assert.equal(calls.length, sent);
  assert.equal((await cli(["unlink"])).unlinked, true);
  assert.equal((await cli(["status"])).linked, false);
  const relinked = await cli(["link", code, "--offline-pricing"]);
  assert.equal(relinked.sync, "complete");
  assert.equal(relinked.result.changedRows, sqlite ? 3 : 1);
  assert.equal((await cli(["unlink"])).unlinked, true);
  if (process.argv[2]) await copyFile(tarball, resolve(process.argv[2]));
  console.log(JSON.stringify({ file: artifact.filename, node: process.version, integrity: artifact.integrity, sources: doctor.parsedSources, preview: true, resume: true, idle: true }));
} finally {
  server.close();
  await rm(directory, { recursive: true, force: true });
}
