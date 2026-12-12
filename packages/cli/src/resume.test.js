import assert from "node:assert/strict";
import test from "node:test";
import { resumeUpload, restartExpiredUpload, withConfigLock } from "./resume.js";
import { mkdtemp, rm, readFile, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { scanPolicy } from "./core.js";
import { buildSnapshotUploadRequests } from "./upload.js";

function fixture() {
  return {
    snapshots: { old: { totalTokens: 100 } },
    pendingSync: {
      version: 1, runId: "fixed", cursor: 0, result: { changedRows: 1 },
      requests: ["begin", "sessions", "partitions", "complete"].map((operation) => ({ operation, payload: { runId: "fixed", stamp: "immutable" } })),
      checkpoint: { snapshots: { old: { totalTokens: 120 } }, lastSyncComplete: false },
    },
  };
}
test("expired runs require an explicit restart and preserve committed snapshots", async () => {
  const config = fixture();
  let saved;
  assert.throws(() => restartExpiredUpload(config), /Only an expired/);
  await assert.rejects(resumeUpload(config, { save: async value => { saved = structuredClone(value); }, request: async () => { const error = new Error("expired"); error.code = "snapshot_run_expired"; throw error; } }), /sync --restart/);
  assert.equal(saved.pendingSync.terminalError, "snapshot_run_expired");
  restartExpiredUpload(saved);
  assert.equal(saved.pendingSync, undefined);
  assert.equal(saved.snapshots.old.totalTokens, 100);
  assert.equal(saved.lastFullSyncAt, undefined);
});
test("lost response resumes exact pending request and does not advance baseline prematurely", async () => {
  let disk = fixture();
  const sent = [];
  const save = async (config) => { disk = structuredClone(config); };
  await assert.rejects(resumeUpload(structuredClone(disk), { save, request: async (_, operation, payload) => {
    sent.push({ operation, payload });
    if (operation === "partitions") throw new Error("response lost after commit");
    return { ok: true };
  } }), /resume saved run fixed/);
  assert.equal(disk.pendingSync.cursor, 2);
  assert.equal(disk.snapshots.old.totalTokens, 100);
  const config = structuredClone(disk);
  const resumed = await resumeUpload(config, { save, request: async (_, operation, payload) => { sent.push({ operation, payload }); return { ok: true }; } });
  assert.deepEqual(sent[2], sent[3]);
  assert.deepEqual(sent.map((s) => s.operation), ["begin", "sessions", "partitions", "partitions", "complete"]);
  assert.equal(disk.snapshots.old.totalTokens, 120);
  assert.equal(disk.pendingSync, undefined);
  assert.equal(config.pendingSync, undefined);
  assert.equal(resumed.uploadMetrics.operationsAcknowledged, 2);
  assert.equal(resumed.uploadMetrics.checkpointWrites, 3);
});
test("local write failure after complete replays completion and retains old baseline", async () => {
  let disk = fixture();
  disk.pendingSync.cursor = 3;
  const operations = [];
  await assert.rejects(resumeUpload(structuredClone(disk), {
    save: async () => { throw new Error("disk full"); },
    request: async (_, op) => { operations.push(op); return { ok: true }; },
  }), /disk full/);
  assert.equal(disk.snapshots.old.totalTokens, 100);
  await resumeUpload(structuredClone(disk), {
    save: async (config) => { disk = structuredClone(config); },
    request: async (_, op) => { operations.push(op); return { ok: true }; },
  });
  assert.deepEqual(operations, ["complete", "complete"]);
  assert.equal(disk.snapshots.old.totalTokens, 120);
});
test("failure of final checkpoint write resumes without issuing new network requests", async () => {
  let disk = fixture();
  disk.pendingSync.cursor = 3;
  let writes = 0;
  await assert.rejects(resumeUpload(structuredClone(disk), {
    save: async (config) => { if (++writes === 2) throw new Error("disk full"); disk = structuredClone(config); },
    request: async () => ({ ok: true }),
  }));
  assert.equal(disk.pendingSync.cursor, 4);
  await resumeUpload(structuredClone(disk), {
    save: async (config) => { disk = structuredClone(config); }, request: async () => assert.fail("already acknowledged"),
  });
  assert.equal(disk.snapshots.old.totalTokens, 120);
});

async function journalDirectory(t) {
  const directory = await mkdtemp(join(tmpdir(), "usagemax-journal-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

test("large uploads keep the journal immutable and resume only unacknowledged requests", async (t) => {
  const checkpointDirectory = await journalDirectory(t);
  const path = join(checkpointDirectory, "sync-cursor.json");
  let disk = fixture();
  const runId = disk.pendingSync.runId;
  const plan = buildSnapshotUploadRequests({
    runId, begin: { runId },
    sessions: Array.from({ length: 4613 }, (_, index) => ({ sessionKey: String(index).padStart(64, "0") })),
    partitions: Array.from({ length: 235 }, (_, index) => ({ partitionId: `p${index}` })),
  });
  disk.pendingSync.requests = plan.requests;
  let saves = 0;
  const save = async (value) => { saves++; disk = structuredClone(value); };
  const sent = [];
  const options = {
    checkpointDirectory, save, request: async (_, operation, payload) => {
      sent.push({ operation, payload });
      if (sent.length === 22) throw new Error("interrupted");
      return { ok: true, runId };
    },
  };
  await assert.rejects(resumeUpload(structuredClone(disk), options), /interrupted/);
  assert.equal(saves, 0);
  assert.equal(disk.pendingSync.cursor, 0);
  const cursor = await readFile(path, "utf8");
  assert.ok(Buffer.byteLength(cursor) < 128);
  assert.equal(JSON.parse(cursor).cursor, 21);
  assert.equal(cursor.includes(runId), false);
  if (process.platform !== "win32") assert.equal((await stat(path)).mode & 0o777, 0o600);
  const resumed = await resumeUpload(JSON.parse(JSON.stringify(disk)), options);
  assert.deepEqual(sent, [...plan.requests.slice(0, 21), ...plan.requests.slice(21, 22), ...plan.requests.slice(21)]);
  assert.equal(resumed.uploadMetrics.operationsAcknowledged, 12);
  assert.equal(saves, 1);
  assert.equal(disk.snapshots.old.totalTokens, 120);
  await assert.rejects(readFile(path), { code: "ENOENT" });
});

test("acknowledged completion survives interrupted baseline commit and cursor damage safely replays", async (t) => {
  const checkpointDirectory = await journalDirectory(t);
  const path = join(checkpointDirectory, "sync-cursor.json");
  const save = async () => { throw new Error("disk full"); };
  await assert.rejects(resumeUpload(fixture(), { checkpointDirectory, save, request: async () => ({ ok: true }) }), /disk full/);
  const original = await readFile(path, "utf8");
  await resumeUpload(fixture(), { checkpointDirectory, save: async () => {}, request: async () => assert.fail("already acknowledged") });
  for (const cursor of ["{", original.replace('"cursor":4', '"cursor":3'), original]) {
    await writeFile(path, cursor);
    const changed = fixture();
    if (cursor === original) changed.pendingSync.requests[1].payload.stamp = "another journal";
    const sent = [];
    await resumeUpload(changed, { checkpointDirectory, save: async () => {}, request: async (_, op) => { sent.push(op); return { ok: true }; } });
    assert.deepEqual(sent, ["begin", "sessions", "partitions", "complete"]);
  }
});

test("invalid journals and unrelated acknowledgments cannot advance the local baseline", async () => {
  for (const patch of [{ cursor: 10 }, { cursor: -1 }, { cursor: 1.5 }, { cursor: undefined }, { requests: [] }, { runId: "stale" }, { checkpoint: null }]) {
    const config = fixture();
    Object.assign(config.pendingSync, patch);
    await assert.rejects(resumeUpload(config, { save: assert.fail, request: assert.fail }), /Invalid saved sync/);
  }
  for (const response of [{}, { ok: true, runId: "other" }]) {
    const config = fixture();
    await assert.rejects(resumeUpload(config, { save: assert.fail, request: async () => response }), /Unexpected snapshot/);
    assert.equal(config.pendingSync.cursor, 0);
    assert.equal(config.snapshots.old.totalTokens, 100);
  }
});

test("concurrent commands cannot overwrite pending runs; failures release lock", async () => {
  const directory = await mkdtemp(join(tmpdir(), "usagemax-lock-"));
  try {
    await assert.rejects(withConfigLock(directory, async () => {
      await assert.rejects(withConfigLock(directory, async () => assert.fail("must not enter")), /locked by PID/);
      assert.equal((await readFile(join(directory, "collector.lock"), "utf8")).trim(), String(process.pid));
      throw new Error("interrupted upload");
    }), /interrupted upload/);
    assert.equal(await withConfigLock(directory, async () => "resumed"), "resumed");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("exact resume commits saved fingerprint, so same partial scan skips and new files do not", async () => {
  let disk = fixture();
  Object.assign(disk.pendingSync.checkpoint, {
    snapshotProtocolVersion: 2, sourceInventoryVersion: 3, knownSources: ["codex"],
    lastScanSucceeded: true, lastCoverage: "partial", sourceFingerprint: "original-inventory",
    lastReconciledDay: "2026-09-15", lastFullSyncAt: "2026-09-15T00:00:00Z",
  });
  const original = structuredClone(disk.pendingSync.requests);
  const sent = [];
  await resumeUpload(structuredClone(disk), {
    save: async (config) => { disk = structuredClone(config); },
    request: async (_, operation, payload) => { sent.push({ operation, payload }); return { ok: true }; },
  });
  assert.deepEqual(sent, original);
  assert.equal(disk.lastSyncComplete, false);
  const inventory = { sources: ["codex"], complete: true, errors: 0, truncated: false, fingerprint: "original-inventory" };
  const options = { today: "2026-09-15", now: Date.parse("2026-09-15T01:00:00Z"), inventoryVersion: 3 };
  assert.equal(scanPolicy(disk, inventory, options).skip, true);
  assert.equal(scanPolicy(disk, { ...inventory, fingerprint: "files-changed-during-upload" }, options).skip, false);
  assert.equal(disk.sourceFingerprint, "original-inventory");
});
