export const SESSION_BATCH_SIZE = 250;
export const PARTITION_BATCH_SIZE = 20;
// Keep headroom below the server's 2 MB request cap for UTF-8 expansion and
// protocol fields added by older/newer clients.
export const MAX_PARTITION_REQUEST_BYTES = 1_500_000;

/**
 * Build a stable, replayable upload journal without reordering partition chunks.
 * @param {{runId: string, begin: object, sessions?: object[], partitions?: object[]}} options
 */
export function buildSnapshotUploadRequests({ runId, begin, sessions = [], partitions = [] }) {
  if (partitions.length > 100_000) throw new Error("This sync exceeds the server limit of 100,000 usage partitions. No data was uploaded.");
  const requests = [{ operation: "begin", payload: begin }];
  let sessionBatches = 0;
  let partitionBatches = 0;

  for (let offset = 0; offset < sessions.length; offset += SESSION_BATCH_SIZE) {
    requests.push({
      operation: "sessions",
      payload: { runId, sessions: sessions.slice(offset, offset + SESSION_BATCH_SIZE) },
    });
    sessionBatches += 1;
  }

  // The envelope already includes both array brackets. Each additional
  // element contributes only its own UTF-8 bytes and a separating comma.
  const envelopeBytes = Buffer.byteLength(JSON.stringify({ operation: "partitions", runId, partitions: [] }));
  let batchBytes = envelopeBytes;
  let maxPartitionRequestBytes = 0;
  let batch = [];
  const flushPartitions = () => {
    if (!batch.length) return;
    requests.push({ operation: "partitions", payload: { runId, partitions: batch } });
    maxPartitionRequestBytes = Math.max(maxPartitionRequestBytes, batchBytes);
    batchBytes = envelopeBytes;
    batch = [];
    partitionBatches += 1;
  };

  for (const partition of partitions) {
    const bytes = Buffer.byteLength(JSON.stringify(partition));
    if (envelopeBytes + bytes > MAX_PARTITION_REQUEST_BYTES) {
      throw new Error("A usage partition is too large to upload safely; no data was uploaded. Run `usagemax doctor --deep` and contact UsageMax support with the CLI version.");
    }
    if (batch.length >= PARTITION_BATCH_SIZE || (batch.length && batchBytes + 1 + bytes > MAX_PARTITION_REQUEST_BYTES)) {
      flushPartitions();
    }
    batchBytes += bytes + (batch.length ? 1 : 0);
    batch.push(partition);
  }
  flushPartitions();

  requests.push({ operation: "complete", payload: { runId } });
  return {
    requests,
    sessionBatches,
    partitionBatches,
    requestCount: requests.length,
    maxPartitionRequestBytes,
  };
}
