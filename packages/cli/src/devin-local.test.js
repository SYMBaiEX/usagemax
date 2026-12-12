import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { buildSessionPlan, buildSnapshotPlan } from "./core.js";
import { readDevinUsage } from "./devin-local.js";
import { devinDatabases, sourceInventory } from "./sources.js";

const sqlite = await import("node:sqlite").catch(() => null);
const date = (value) => Date.parse(value) / 1000;

test("Devin CLI history uploads each model request once through the snapshot plan", { skip: !sqlite }, async (t) => {
  const home = await mkdtemp(join(tmpdir(), "usagemax-devin-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const env = { HOME: home, USERPROFILE: home, DEVIN_DATA_DIR: join(home, "devin-fixture") };
  const [filename] = devinDatabases({ env });
  await mkdir(dirname(filename), { recursive: true });
  const db = new sqlite.DatabaseSync(filename);
  try {
    db.exec(`
      CREATE TABLE sessions (id TEXT PRIMARY KEY, last_activity_at INTEGER);
      CREATE TABLE message_nodes (row_id INTEGER PRIMARY KEY, session_id TEXT, created_at INTEGER, chat_message TEXT);
      CREATE INDEX idx_message_nodes_session ON message_nodes (session_id);
      INSERT INTO sessions VALUES ('private-session-a', 1795478400), ('private-session-b', 1795478400);
    `);
    const insert = db.prepare("INSERT INTO message_nodes (session_id, created_at, chat_message) VALUES (?, ?, ?)");
    const request = (requestId, model, started, input, output) => ({
      message_id: requestId,
      role: "assistant",
      content: "private message text",
      metadata: {
        request_id: requestId, generation_model: model, started_generation_at: started,
        metrics: { input_tokens: input, output_tokens: output, cache_read_tokens: 4, cache_creation_tokens: 3 },
      },
    });
    const first = "2026-11-22T23:59:59Z";
    const dayAfter = "2026-11-23T00:00:01Z";
    const older = request("request-1", "swe-2-low", first, 10, 11);
    insert.run("private-session-a", date(first), JSON.stringify(older));
    insert.run("private-session-b", date(dayAfter), JSON.stringify(older));
    insert.run("private-session-a", date(first), JSON.stringify(request("request-2", "swe-2-1-medium", first, 20, 5)));
    insert.run("private-session-a", date(first), JSON.stringify({ ...older, role: "user" }));
    insert.run("private-session-a", date(first), JSON.stringify(request("request-3", "adaptive", first, 80, 2)));
    insert.run("private-session-a", date(first), "{invalid-json");
  } finally {
    db.close();
  }

  assert.deepEqual((await sourceInventory({ env, cwd: home })).sources, ["devin"]);
  const range = { since: "2026-11-22", through: "2026-11-22" };
  const report = await readDevinUsage([filename], range);
  const plan = buildSnapshotPlan(report, {}, { full: true, complete: false });
  assert.equal(plan.partitions.length, 1);
  assert.equal(plan.partitions[0].day, "2026-11-22");
  assert.deepEqual(plan.partitions[0].rows.map(({ model, provider, costBasis, current }) => ({
    model, provider, costBasis, tokens: current.totalTokens, cacheRead: current.cacheReadTokens, requests: current.requests,
  })), [
    { model: "swe-2.0", provider: "cognition", costBasis: "unknown", tokens: 28, cacheRead: 4, requests: 1 },
    { model: "swe-2.1", provider: "cognition", costBasis: "unknown", tokens: 32, cacheRead: 4, requests: 1 },
  ]);
  assert.equal((await readDevinUsage([filename], { since: "2026-11-23", through: "2026-11-23" })).daily.length, 0);
  assert.doesNotMatch(JSON.stringify({ plan: plan.partitions, sessions: buildSessionPlan(report, "fixture-device") }), /private message text|private-session|request-1/);

  const cli = fileURLToPath(new URL("./cli.js", import.meta.url));
  const { stdout } = await promisify(execFile)(process.execPath, [cli, "doctor", "--deep", "--json", "--quiet"], {
    cwd: home,
    env: { ...process.env, ...env, USAGEMAX_CONFIG_DIR: join(home, "usage-config"), USAGEMAX_DISABLE_UPDATE_CHECK: "1" },
    timeout: 30_000,
  });
  assert.deepEqual(JSON.parse(stdout).parsedSources, ["devin"]);
  assert.doesNotMatch(stdout, /private message text|private-session|request-1/);
});

test("a late generation reconciles the previous day once, including pre-request-count checkpoints", { skip: !sqlite }, async (t) => {
  const home = await mkdtemp(join(tmpdir(), "usagemax-devin-late-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const filename = join(home, "sessions.db");
  const db = new sqlite.DatabaseSync(filename);
  t.after(() => db.close());
  db.exec(`
    CREATE TABLE sessions (id TEXT PRIMARY KEY, last_activity_at INTEGER);
    CREATE TABLE message_nodes (row_id INTEGER PRIMARY KEY, session_id TEXT, created_at INTEGER, chat_message TEXT);
    INSERT INTO sessions VALUES ('private', 1795392100);
  `);
  const insert = db.prepare("INSERT INTO message_nodes (session_id, created_at, chat_message) VALUES ('private', ?, ?)");
  const add = (requestId, generationModel, written) => insert.run(date(written), JSON.stringify({
    role: "assistant",
    metadata: {
      started_generation_at: "2026-11-22T23:59:30Z", request_id: requestId, generation_model: generationModel,
      metrics: { input_tokens: 12, output_tokens: 4 },
    },
  }));
  add("earlier", "swe-2.1-low", "2026-11-22T23:59:31Z");
  const range = { since: "2026-11-23", through: "2026-11-23", includePreviousDay: true };
  const first = buildSnapshotPlan(await readDevinUsage([filename], range), {});
  const previous = first.nextSnapshots;
  Object.values(previous)[0].requests = 0;
  add("late", "swe-2-1-high", "2026-11-23T00:00:30Z");
  add("late", "swe-2-1-high", "2026-11-23T00:00:31Z");
  // An anonymous generation carries token evidence but no request identity.
  add(undefined, "swe-2.1", "2026-11-23T00:00:32Z");
  const report = await readDevinUsage([filename], range);
  const next = buildSnapshotPlan(report, previous, { complete: false });
  assert.equal(next.partitions.length, 1);
  assert.equal(next.partitions[0].day, "2026-11-22");
  assert.equal(next.partitions[0].rows.length, 1);
  const [row] = next.partitions[0].rows;
  assert.equal(row.model, "swe-2.1");
  assert.equal(row.previous.totalTokens, 16);
  assert.equal(row.current.totalTokens, 48);
  assert.equal(row.current.requests, 2);
  assert.deepEqual(buildSnapshotPlan(report, next.nextSnapshots, { complete: false }).partitions, []);
  await assert.rejects(readDevinUsage([filename], { ...range, through: "2026-11-22" }), /Invalid Devin/);
});
