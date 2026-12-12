import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";

const cursorFile = "sync-cursor.json";

export async function clearUploadCursor(directory) {
  // A stale cursor cannot match another journal. Cleanup must not turn an
  // already committed baseline into a failed sync.
  await unlink(join(directory, cursorFile)).catch(() => {});
}

function validJournal(pending) {
  if (pending?.version !== 1 || typeof pending.runId !== "string" || !pending.runId
      || !Array.isArray(pending.requests) || pending.requests.length < 2
      || !Number.isSafeInteger(pending.cursor) || pending.cursor < 0 || pending.cursor > pending.requests.length
      || !pending.checkpoint || typeof pending.checkpoint !== "object" || Array.isArray(pending.checkpoint)) return false;
  return pending.requests.every((entry, index) => {
    if (entry?.payload?.runId !== pending.runId || entry.payload.operation !== undefined) return false;
    if (index === 0) return entry.operation === "begin";
    if (index === pending.requests.length - 1) return entry.operation === "complete";
    return entry.operation === "sessions" || entry.operation === "partitions";
  });
}

// Hash each request once and store only a cursor and checksum. A damaged or
// stale cursor falls back to replaying the saved, idempotent requests.
async function openCursor(directory, config) {
  const pending = config.pendingSync;
  const digest = createHash("sha256").update(JSON.stringify([config.deviceId, config.snapshotUrl, pending.runId]));
  for (const request of pending.requests) digest.update(JSON.stringify(request));
  const journalHash = digest.digest("hex");
  const checksum = (cursor) => createHash("sha256").update(journalHash).update(String(cursor)).digest("hex");
  const path = join(directory, cursorFile);
  try {
    const saved = JSON.parse(await readFile(path, "utf8"));
    if (Number.isSafeInteger(saved?.cursor) && saved.cursor > pending.cursor && saved.cursor <= pending.requests.length
        && saved.checksum === checksum(saved.cursor)) pending.cursor = saved.cursor;
  } catch (error) {
    if (error.code !== "ENOENT" && !(error instanceof SyntaxError)) throw error;
  }
  return async (cursor) => {
    const temp = `${path}.${randomUUID()}.tmp`;
    try {
      await writeFile(temp, JSON.stringify({ cursor, checksum: checksum(cursor) }), { flag: "wx", mode: 0o600 });
      await rename(temp, path);
    } catch (error) {
      await unlink(temp).catch(() => {});
      throw error;
    }
  };
}

// The pending journal is saved before network I/O under the config lock.
// Keep it immutable until the final, atomic baseline write.
export async function resumeUpload(config, { save, request, checkpointDirectory, warn = () => {}, onProgress = () => {} }) {
  const pending = config.pendingSync;
  if (!validJournal(pending)) {
    throw new Error("Invalid saved sync; preserve the config for recovery.");
  }
  try {
    const saveCursor = checkpointDirectory ? await openCursor(checkpointDirectory, config) : () => save(config);
    // Counts logical snapshot operations acknowledged by the server. A single
    // operation can include transport retries inside the request function.
    const uploadMetrics = { operationsAcknowledged: 0, operationMs: 0, checkpointWrites: 0, checkpointMs: 0 };
    for (let index = pending.cursor; index < pending.requests.length; index += 1) {
      const { operation, payload } = pending.requests[index];
      onProgress({ index: index + 1, total: pending.requests.length, operation });
      const requestStarted = Date.now();
      const response = await request(config, operation, payload, operation === "partitions" ? 60_000 : 30_000);
      if (response?.ok !== true || (response.runId !== undefined && response.runId !== pending.runId)) {
        throw new Error("Unexpected snapshot acknowledgment.");
      }
      uploadMetrics.operationsAcknowledged += 1;
      uploadMetrics.operationMs += Date.now() - requestStarted;
      warn(response);
      pending.cursor = index + 1;
      const checkpointStarted = Date.now();
      await saveCursor(pending.cursor);
      uploadMetrics.checkpointWrites += 1;
      uploadMetrics.checkpointMs += Date.now() - checkpointStarted;
      onProgress({ index: index + 1, total: pending.requests.length, operation, acknowledged: true });
    }
    // Commit local baseline and remove the journal in the same atomic write.
    const next = { ...config, ...pending.checkpoint };
    delete next.pendingSync;
    const finalCheckpointStarted = Date.now();
    await save(next);
    if (checkpointDirectory) await clearUploadCursor(checkpointDirectory);
    uploadMetrics.checkpointWrites += 1;
    uploadMetrics.checkpointMs += Date.now() - finalCheckpointStarted;
    Object.assign(config, next);
    delete config.pendingSync;
    return { ...pending.result, resumed: true, uploadMetrics };
  } catch (error) {
    if (error?.code === "snapshot_run_expired") {
      pending.terminalError = "snapshot_run_expired";
      await save(config);
      throw new Error("Saved upload expired. Run usagemax sync --restart to rescan retained history while preserving the last committed checkpoint. Already accepted usage remains on the server.", { cause: error });
    }
    throw new Error(`${error instanceof Error ? error.message : "Upload failed."} Run usagemax sync again to resume saved run ${pending.runId}; its payload and checkpoints have been retained.`, { cause: error });
  }
}

export function restartExpiredUpload(config) {
  if (config.pendingSync?.terminalError !== "snapshot_run_expired") throw new Error("Only an expired upload can restart. Run sync normally to resume or verify its status first.");
  delete config.pendingSync;
  config.lastFullSyncAt = undefined;
  config.sourceFingerprint = null;
}

export async function withConfigLock(directory, action) {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const path = join(directory, "collector.lock");
  try {
    await writeFile(path, `${process.pid}\n`, { flag: "wx", mode: 0o600 });
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
    const owner = (await readFile(path, "utf8").catch(() => "unknown")).trim();
    const busy = new Error(`Collector config is locked by PID ${/^\d+$/.test(owner) ? owner : "unknown"}. If that process has exited, remove only ${path} and rerun sync; keep config.json for resume.`);
    busy.code = "USAGEMAX_BUSY";
    throw busy;
  }
  try {
    return await action();
  } finally {
    await unlink(path);
  }
}
