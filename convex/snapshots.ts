import { ConvexError, v } from "convex/values";

import type { Doc } from "./_generated/dataModel";
import type { MutationCtx, QueryCtx } from "./_generated/server";
import { internalMutation } from "./_generated/server";
import { internalQuery } from "./_generated/server";
import { internal } from "./_generated/api";
import { DAY_MS, dayFromTimestamp } from "./lib";
import { enforceCollectorRateLimit } from "./rateLimits";
import { assertCollectorMembership } from "./collectorAccess";
import { ensureProfileDevice } from "./devices";
import { automaticSnapshotPrice, usesCatalog } from "./snapshotPricing";
import { priceLookup } from "./officialPricingLookup";

const costBasisValidator = v.union(
  v.literal("reported"),
  v.literal("estimated"),
  v.literal("api-equivalent"),
  v.literal("unknown"),
);

const countersValidator = v.object({
  inputTokens: v.number(),
  outputTokens: v.number(),
  cacheReadTokens: v.number(),
  cacheWriteTokens: v.number(),
  reasoningTokens: v.number(),
  unclassifiedTokens: v.number(),
  totalTokens: v.number(),
  costMicros: v.number(),
  requests: v.number(),
  errors: v.number(),
});

const rowValidator = v.object({
  provider: v.string(),
  model: v.string(),
  previous: countersValidator,
  current: countersValidator,
  costBasis: costBasisValidator,
  contentHash: v.string(),
  lastUsedAt: v.number(),
});

const sessionValidator = v.object({
  source: v.string(),
  sessionKey: v.string(),
  firstActivityAt: v.optional(v.number()),
  lastActivityAt: v.optional(v.number()),
});

type Counters = typeof countersValidator.type;
type Basis = typeof costBasisValidator.type | "mixed";
type Collector = Doc<"collectors">;

const counterFields = [
  "inputTokens",
  "outputTokens",
  "cacheReadTokens",
  "cacheWriteTokens",
  "reasoningTokens",
  "unclassifiedTokens",
  "totalTokens",
  "costMicros",
  "requests",
  "errors",
] as const;

const zeroCounters = (): Counters => ({
  inputTokens: 0,
  outputTokens: 0,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  reasoningTokens: 0,
  unclassifiedTokens: 0,
  totalTokens: 0,
  costMicros: 0,
  requests: 0,
  errors: 0,
});

function add(target: Counters, source: Counters) {
  for (const field of counterFields) target[field] += source[field];
}

function subtract(left: Counters, right: Counters): Counters {
  return Object.fromEntries(counterFields.map((field) => [field, left[field] - right[field]])) as Counters;
}

function isZero(value: Counters) {
  return counterFields.every((field) => value[field] === 0);
}

function validateCounters(value: Counters) {
  for (const field of counterFields) {
    if (!Number.isSafeInteger(value[field]) || value[field] < 0) throw new ConvexError("INVALID_SNAPSHOT_COUNTER");
  }
  const classified = value.inputTokens + value.outputTokens + value.cacheReadTokens + value.cacheWriteTokens + value.reasoningTokens + value.unclassifiedTokens;
  if (classified !== value.totalTokens) throw new ConvexError("INVALID_SNAPSHOT_TOTAL");
}

function nextValue(current: number, delta: number) {
  const next = current + delta;
  if (!Number.isSafeInteger(next) || next < 0) throw new ConvexError("PROJECTION_UNDERFLOW");
  return next;
}

function mergeBasis(left: Basis | undefined, right: Basis | undefined): Basis | undefined {
  if (!right) return left;
  if (!left || left === right) return right;
  return "mixed";
}

function minOptional(left: number | undefined, right: number | undefined) {
  if (left === undefined) return right;
  if (right === undefined) return left;
  return Math.min(left, right);
}

function maxOptional(left: number | undefined, right: number | undefined) {
  if (left === undefined) return right;
  if (right === undefined) return left;
  return Math.max(left, right);
}

async function collectorForKey(ctx: MutationCtx, keyHash: string, installationIdHash?: string) {
  const collector = await ctx.db.query("collectors").withIndex("by_keyHash", (q) => q.eq("keyHash", keyHash)).unique();
  if (!collector || collector.revokedAt || !collector.scopes.includes("telemetry:write")) throw new ConvexError("INVALID_COLLECTOR");
  await assertCollectorMembership(ctx, collector);
  if (collector.installationIdHash && installationIdHash && collector.installationIdHash !== installationIdHash) {
    throw new ConvexError("DEVICE_ID_MISMATCH");
  }
  if (!collector.installationIdHash && installationIdHash) {
    await ctx.db.patch(collector._id, { installationIdHash });
    return { ...collector, installationIdHash };
  }
  return collector;
}

// Status reads must never bind an advanced key as a side effect. They share
// the same authorization boundary as writes, but only compare a supplied
// installation hash and leave an unbound collector unchanged.
async function collectorForStatus(ctx: QueryCtx, keyHash: string, installationIdHash: string) {
  const collector = await ctx.db.query("collectors").withIndex("by_keyHash", (q) => q.eq("keyHash", keyHash)).unique();
  if (!collector || collector.revokedAt || !collector.scopes.includes("telemetry:write")) throw new ConvexError("INVALID_COLLECTOR");
  await assertCollectorMembership(ctx, collector);
  if (collector.installationIdHash && collector.installationIdHash !== installationIdHash) throw new ConvexError("DEVICE_ID_MISMATCH");
  return collector;
}

export const inspectRun = internalQuery({
  args: {
    keyHash: v.string(),
    installationIdHash: v.string(),
    runId: v.string(),
  },
  handler: async (ctx, args) => {
    const collector = await collectorForStatus(ctx, args.keyHash, args.installationIdHash);
    const run = await ctx.db.query("snapshotRuns").withIndex("by_collectorId_and_runId", (q) =>
      q.eq("collectorId", collector._id).eq("runId", args.runId),
    ).unique();
    if (!run) return null;
    return {
      runId: run.runId,
      status: run.status,
      mode: run.mode,
      baselineMode: run.baselineMode ?? null,
      sourceCount: run.sourceCount,
      partitionCount: run.partitionCount,
      acceptedPartitions: run.acceptedPartitions,
      pendingCleanups: run.pendingCleanups ?? 0,
      changedRows: run.changedRows,
      correctionRows: run.correctionRows,
      inventoryComplete: run.inventoryComplete,
      inventoryErrors: run.inventoryErrors,
      inventoryTruncated: run.inventoryTruncated,
      parserCoverageCertified: run.parserCoverageCertified ?? false,
      coverageStartDay: run.coverageStartDay ?? null,
      coverageEndDay: run.coverageEndDay ?? null,
      failureCode: run.failureCode ?? null,
      startedAt: run.startedAt,
      completedAt: run.completedAt ?? null,
      updatedAt: run.updatedAt,
    };
  },
});

function streakMetrics(days: string[], now: number) {
  const ordered = [...new Set(days)].sort();
  let longest = 0;
  let run = 0;
  let previous = Number.NaN;
  for (const day of ordered) {
    const index = Math.floor(Date.parse(`${day}T00:00:00.000Z`) / DAY_MS);
    run = index === previous + 1 ? run + 1 : 1;
    longest = Math.max(longest, run);
    previous = index;
  }
  const latest = ordered.at(-1);
  const latestIndex = latest ? Math.floor(Date.parse(`${latest}T00:00:00.000Z`) / DAY_MS) : Number.NaN;
  const todayIndex = Math.floor(now / DAY_MS);
  return { current: todayIndex - latestIndex <= 1 ? run : 0, longest };
}

type ProjectionDelta = {
  day: string;
  source: string;
  pricingVersion?: string;
  delta: Counters;
  activeDays: number;
};

// Keep each intermediate overflow/underflow check and the original shard key.
// Batching never permits a positive partition to hide an earlier bad correction.
async function updateNetwork(ctx: MutationCtx, collector: Collector, deltas: ProjectionDelta[], sessionDelta: number, now: number) {
  const shard = [...String(collector._id)].reduce((sum, character) => sum + character.charCodeAt(0), 0) % 128;
  const network = await ctx.db.query("networkCounterShards").withIndex("by_shard", (q) => q.eq("shard", shard)).unique();
  // Cleanup continuations carry the original upload time. If another writer
  // already advanced the shard, only the lifetime counters need correction.
  const uploadDay = dayFromTimestamp(now);
  const eventsDay = network && network.eventsDay > uploadDay ? network.eventsDay : uploadDay;
  const counters = {
    totalTokens: network?.totalTokens ?? 0,
    totalCostMicros: network?.totalCostMicros ?? 0,
    totalSessions: nextValue(network?.totalSessions ?? 0, sessionDelta),
    eventsDay,
    eventsToday: network?.eventsDay === eventsDay ? network.eventsToday : 0,
    updatedAt: Math.max(network?.updatedAt ?? 0, now),
  };
  for (const { delta, day } of deltas) {
    counters.totalTokens = nextValue(counters.totalTokens, delta.totalTokens);
    counters.totalCostMicros = nextValue(counters.totalCostMicros, delta.costMicros);
    if (day === eventsDay) counters.eventsToday = nextValue(counters.eventsToday, delta.requests);
  }
  if (network) await ctx.db.patch(network._id, counters);
  else await ctx.db.insert("networkCounterShards", { shard, ...counters, profiles: 0 });
}

async function flushProjections(ctx: MutationCtx, collector: Collector, deltas: ProjectionDelta[], now: number) {
  if (!deltas.length) return;
  const stats = await ctx.db.query("profileStats").withIndex("by_profileId", q => q.eq("profileId", collector.profileId)).unique();
  if (!stats) throw new ConvexError("PROFILE_STATS_NOT_FOUND");
  const sources = new Set(stats.sources);
  const update = {
    totalTokens: stats.totalTokens,
    totalCostMicros: stats.totalCostMicros,
    inputTokens: stats.inputTokens,
    outputTokens: stats.outputTokens,
    cacheReadTokens: stats.cacheReadTokens,
    cacheWriteTokens: stats.cacheWriteTokens ?? 0,
    reasoningTokens: stats.reasoningTokens,
    unclassifiedTokens: stats.unclassifiedTokens ?? 0,
    activeDays: stats.activeDays,
    snapshotSummaryDay: stats.activitySummarySource === "telemetry" ? undefined : stats.snapshotSummaryDay,
  };
  for (const { source, delta, activeDays, day } of deltas) {
    for (const field of ["inputTokens", "outputTokens", "cacheReadTokens", "cacheWriteTokens", "reasoningTokens", "unclassifiedTokens", "totalTokens"] as const) {
      update[field] = nextValue(update[field], delta[field]);
    }
    update.totalCostMicros = nextValue(update.totalCostMicros, delta.costMicros);
    update.activeDays = nextValue(update.activeDays, activeDays);
    sources.add(source);
    // An incomplete run can be superseded by another collector. Invalidate
    // the shared marker in this transaction, never just on run completion.
    if (day !== update.snapshotSummaryDay || activeDays !== 0 || delta.costMicros < 0) {
      update.snapshotSummaryDay = undefined;
    }
  }
  await ctx.db.patch(stats._id, {
    ...update, sources: [...sources].sort(), lastSyncAt: Math.max(stats.lastSyncAt ?? 0, now), syncStatus: "healthy",
    pricingVersion: (stats.lastSyncAt ?? 0) > now ? stats.pricingVersion : deltas.at(-1)?.pricingVersion,
    updatedAt: Math.max(stats.updatedAt, now),
  });
  await updateNetwork(ctx, collector, deltas, 0, now);
}

export const beginRun = internalMutation({
  args: {
    keyHash: v.string(),
    installationIdHash: v.optional(v.string()),
    runId: v.string(),
    mode: v.union(v.literal("incremental"), v.literal("full"), v.literal("archives")),
    requestedBaselineMode: v.optional(v.union(v.literal("apply"), v.literal("adopt-current"))),
    sourceCount: v.number(),
    partitionCount: v.number(),
    inventoryComplete: v.boolean(),
    inventoryErrors: v.number(),
    inventoryTruncated: v.boolean(),
    parserCoverageCertified: v.optional(v.boolean()),
    coverageStartDay: v.optional(v.string()),
    coverageEndDay: v.optional(v.string()),
    now: v.number(),
  },
  handler: async (ctx, args) => {
    const collector = await collectorForKey(ctx, args.keyHash, args.installationIdHash);
    const prior = await ctx.db
      .query("snapshotRuns")
      .withIndex("by_collectorId_and_runId", (q) => q.eq("collectorId", collector._id).eq("runId", args.runId))
      .unique();
    if (prior?.status === "failed") throw new ConvexError("SNAPSHOT_RUN_EXPIRED");
    const manifest = {
      mode: args.mode,
      sourceCount: Math.max(0, Math.round(args.sourceCount)),
      partitionCount: Math.max(0, Math.round(args.partitionCount)),
      inventoryComplete: args.inventoryComplete,
      inventoryErrors: Math.max(0, Math.round(args.inventoryErrors)),
      inventoryTruncated: args.inventoryTruncated,
      coverageStartDay: args.coverageStartDay,
      coverageEndDay: args.coverageEndDay,
    };
    const requestedBaselineMode = args.requestedBaselineMode ?? "apply";
    const parserCoverageCertified = args.parserCoverageCertified ?? false;
    if (prior) {
      // Older runs recorded only the effective baseline, which can differ
      // from the request after the collector's first successful import.
      if (Object.entries(manifest).some(([key, value]) => prior[key as keyof typeof manifest] !== value)
          || (prior.parserCoverageCertified ?? false) !== parserCoverageCertified
          || (prior.requestedBaselineMode !== undefined && prior.requestedBaselineMode !== requestedBaselineMode)) {
        throw new ConvexError("SNAPSHOT_MANIFEST_CONFLICT");
      }
      return { replay: true, status: prior.status, acceptedPartitions: prior.acceptedPartitions };
    }
    await enforceCollectorRateLimit(ctx, String(collector._id));
    const baselineMode = collector.snapshotBaselineMode !== undefined ? "apply" : requestedBaselineMode;
    await ctx.db.insert("snapshotRuns", {
      workspaceId: collector.workspaceId,
      profileId: collector.profileId,
      collectorId: collector._id,
      runId: args.runId,
      ...manifest,
      parserCoverageCertified,
      requestedBaselineMode,
      baselineMode,
      status: "uploading",
      acceptedPartitions: 0,
      changedRows: 0,
      correctionRows: 0,
      startedAt: args.now,
      updatedAt: args.now,
    });
    await ctx.db.patch(collector._id, {
      lastSeenAt: Math.max(collector.lastSeenAt ?? 0, args.now),
      lastSyncRunId: args.runId,
      lastSyncPhase: "uploading",
    });
    return { replay: false, status: "uploading" as const, acceptedPartitions: 0, baselineMode };
  },
});

export const commitSessions = internalMutation({
  args: {
    keyHash: v.string(),
    installationIdHash: v.optional(v.string()),
    runId: v.string(),
    sessions: v.array(sessionValidator),
    now: v.number(),
  },
  handler: async (ctx, args) => {
    const collector = await collectorForKey(ctx, args.keyHash, args.installationIdHash);
    if (args.sessions.length > 250) throw new ConvexError("INVALID_SESSION_BATCH");
    await enforceCollectorRateLimit(ctx, String(collector._id), args.sessions.length);
    const run = await ctx.db.query("snapshotRuns").withIndex("by_collectorId_and_runId", (q) =>
      q.eq("collectorId", collector._id).eq("runId", args.runId),
    ).unique();
    if (!run || run.status === "failed") throw new ConvexError("SNAPSHOT_RUN_EXPIRED");
    // Coalesce before issuing concurrent reads. Two occurrences of a new
    // session must contribute just one insert and retain both time bounds.
    const unique = new Map<string, typeof sessionValidator.type>();
    for (const session of args.sessions) {
      const key = JSON.stringify([session.source, session.sessionKey]);
      const previous = unique.get(key);
      unique.set(key, previous ? {
        ...session,
        firstActivityAt: minOptional(previous.firstActivityAt, session.firstActivityAt),
        lastActivityAt: maxOptional(previous.lastActivityAt, session.lastActivityAt),
      } : session);
    }
    const sessions = [...unique.values()];
    const existing = await Promise.all(sessions.map(session =>
      ctx.db.query("collectorSessions").withIndex("by_collectorId_and_source_and_sessionKey", (q) =>
        q.eq("collectorId", collector._id).eq("source", session.source).eq("sessionKey", session.sessionKey),
      ).unique(),
    ));
    let inserted = 0;
    for (const [index, session] of sessions.entries()) {
      const prior = existing[index];
      if (prior) {
        const firstActivityAt = minOptional(prior.firstActivityAt, session.firstActivityAt);
        const lastActivityAt = maxOptional(prior.lastActivityAt, session.lastActivityAt);
        if (firstActivityAt !== prior.firstActivityAt || lastActivityAt !== prior.lastActivityAt) {
          if (run.status !== "uploading") throw new ConvexError("SNAPSHOT_RUN_CLOSED");
          await ctx.db.patch(prior._id, { firstActivityAt, lastActivityAt, updatedAt: args.now });
        }
      } else {
        if (run.status !== "uploading") throw new ConvexError("SNAPSHOT_RUN_CLOSED");
        await ctx.db.insert("collectorSessions", {
          workspaceId: collector.workspaceId,
          profileId: collector.profileId,
          collectorId: collector._id,
          ...session,
          discoveredAt: args.now,
          updatedAt: args.now,
        });
        inserted += 1;
      }
    }
    if (inserted > 0) {
      const stats = await ctx.db.query("profileStats").withIndex("by_profileId", (q) => q.eq("profileId", collector.profileId)).unique();
      if (stats) await ctx.db.patch(stats._id, { sessions: stats.sessions + inserted, updatedAt: Math.max(stats.updatedAt, args.now) });
      await updateNetwork(ctx, collector, [], inserted, args.now);
    }
    return { accepted: inserted, duplicates: args.sessions.length - inserted };
  },
});

const batchValidator = v.object({
  keyHash: v.string(),
  installationIdHash: v.optional(v.string()),
  runId: v.string(),
  now: v.number(),
});

const partitionValidator = v.object({
  partitionId: v.string(),
  payloadHash: v.string(),
  revision: v.number(),
  source: v.string(),
  day: v.string(),
  complete: v.boolean(),
  pricingVersion: v.optional(v.string()),
  chunkIndex: v.optional(v.number()),
  chunkCount: v.optional(v.number()),
  rows: v.array(rowValidator),
});

type Batch = typeof batchValidator.type;
export type SnapshotPartition = typeof partitionValidator.type;
type Partition = SnapshotPartition & { cleanupCursor?: string | null };
type PartitionState = {
  collector: Collector;
  lookup: ReturnType<typeof priceLookup>;
  run: Doc<"snapshotRuns">;
  deltas: ProjectionDelta[];
  deviceLabel?: string;
};

// The HTTP action batches only chunked uploads with <=100 total input rows.
// A legacy unchunked partition can also remove up to 100 historical rows,
// so it and paginated cleanup continuations must run in isolation.
export const commitPartitionBatch = internalMutation({
  args: { ...batchValidator.fields, partitions: v.array(partitionValidator) },
  returns: v.object({ replays: v.number(), changedRows: v.number(), correctionRows: v.number() }),
  handler: async (ctx, args) => {
    if (args.partitions.length < 1 || args.partitions.length > 20
      || args.partitions.some(p => p.chunkIndex === undefined || p.chunkCount === undefined)
      || args.partitions.reduce((sum, p) => sum + p.rows.length, 0) > 100) {
      throw new ConvexError("INVALID_SNAPSHOT_BATCH");
    }
    return commitBatch(ctx, args, args.partitions);
  },
});

export const commitPartition = internalMutation({
  args: {
    ...batchValidator.fields,
    ...partitionValidator.fields,
    // Internal scheduler-only continuation; never accepted from HTTP input.
    cleanupCursor: v.optional(v.union(v.string(), v.null())),
  },
  returns: v.object({ replay: v.boolean(), changedRows: v.number(), correctionRows: v.number() }),
  handler: async (ctx, args) => {
    const { replays, changedRows, correctionRows } = await commitBatch(ctx, args, [args]);
    return { replay: replays > 0, changedRows, correctionRows };
  },
});

async function commitBatch(ctx: MutationCtx, batch: Batch, partitions: Partition[]) {
  const collector = await collectorForKey(ctx, batch.keyHash, batch.installationIdHash);
  const savedRun = await ctx.db.query("snapshotRuns").withIndex("by_collectorId_and_runId", (q) =>
    q.eq("collectorId", collector._id).eq("runId", batch.runId),
  ).unique();
  if (!savedRun || savedRun.status === "failed") throw new ConvexError("SNAPSHOT_RUN_EXPIRED");
  const run = { ...savedRun };
  const state: PartitionState = { collector, run, deltas: [], lookup: priceLookup(ctx, batch.now) };
  const result = { replays: 0, changedRows: 0, correctionRows: 0 };
  const fresh = new Map<string, { partition: Partition; copies: number }>();
  const receipts = await Promise.all(partitions.map(p =>
    ctx.db.query("snapshotReceipts").withIndex("by_collectorId_and_partitionId", (q) =>
      q.eq("collectorId", collector._id).eq("partitionId", p.partitionId),
    ).unique(),
  ));
  let itemCount = 0;
  for (const [index, partition] of partitions.entries()) {
    const receipt = receipts[index];
    const pending = fresh.get(partition.partitionId);
    if (receipt || pending) {
      // The wire hash covers content, but neither revision nor run identity.
      const prior = receipt ?? pending!.partition;
      if (prior.payloadHash !== partition.payloadHash || prior.revision !== partition.revision
          || (receipt?.runId !== undefined && receipt.runId !== batch.runId)) {
        throw new ConvexError("IDEMPOTENCY_CONFLICT");
      }
      result.replays++;
      if (receipt) {
        result.changedRows += receipt.changedRows;
        result.correctionRows += receipt.correctionRows;
      } else pending!.copies++;
      continue;
    }
    if (run.status !== "uploading") throw new ConvexError("SNAPSHOT_RUN_CLOSED");
    fresh.set(partition.partitionId, { partition, copies: 1 });
    itemCount += Math.max(1, partition.rows.length);
  }
  if (!fresh.size) return result;
  // Limit each newly admitted partition and row as before, in two component
  // calls per transaction. Server-issued cleanup continuations are exempt.
  if (partitions[0].cleanupCursor === undefined) {
    await enforceCollectorRateLimit(ctx, String(collector._id), itemCount, fresh.size);
  }
  for (const { partition, copies } of fresh.values()) {
    const { changedRows, correctionRows } = await applyPartition(ctx, state, {
      keyHash: batch.keyHash, installationIdHash: batch.installationIdHash,
      runId: batch.runId, now: batch.now, ...partition,
    });
    result.changedRows += copies * changedRows;
    result.correctionRows += copies * correctionRows;
  }
  await flushProjections(ctx, collector, state.deltas, batch.now);
  await ctx.db.patch(run._id, {
    acceptedPartitions: run.acceptedPartitions,
    pendingCleanups: run.pendingCleanups,
    changedRows: run.changedRows,
    correctionRows: run.correctionRows,
    updatedAt: Math.max(run.updatedAt, batch.now),
  });
  return result;
}

async function applyPartition(ctx: MutationCtx, state: PartitionState, args: Batch & Partition) {
    const { collector, run } = state;
    const chunked = args.chunkIndex !== undefined || args.chunkCount !== undefined;
    const cleaning = args.cleanupCursor !== undefined;
    let group = chunked || cleaning ? await ctx.db.query("snapshotChunkGroups")
      .withIndex("by_collectorId_and_runId_and_source_and_day", q => q.eq("collectorId", collector._id).eq("runId", args.runId).eq("source", args.source).eq("day", args.day)).unique() : null;
    if (run.parserCoverageCertified && !args.complete) throw new ConvexError("PARSER_CERTIFIED_PARTITION_INCOMPLETE");
    if (chunked && !cleaning) {
      if (!Number.isSafeInteger(args.chunkCount) || !Number.isSafeInteger(args.chunkIndex)
        || args.chunkCount! < 1 || args.chunkCount! > 10000 || args.chunkIndex! < 0 || args.chunkIndex! >= args.chunkCount!) throw new ConvexError("INVALID_SNAPSHOT_CHUNK");
      if (group && (group.revision !== args.revision || group.chunkCount !== args.chunkCount || group.complete !== args.complete || group.pricingVersion !== args.pricingVersion)) throw new ConvexError("SNAPSHOT_MANIFEST_CONFLICT");
      if ((group?.nextChunk ?? 0) !== args.chunkIndex) throw new ConvexError("SNAPSHOT_CHUNK_OUT_OF_ORDER");
    }
    if (cleaning && (!group || group.done || group.nextChunk !== group.chunkCount)) throw new ConvexError("INVALID_SNAPSHOT_CLEANUP");
    const head = await ctx.db.query("snapshotPartitionHeads").withIndex("by_collectorId_and_source_and_day", q => q.eq("collectorId", collector._id).eq("source", args.source).eq("day", args.day)).unique();
    if (head && head.runId !== args.runId && head.revision >= args.revision) {
      if (!cleaning) throw new ConvexError("STALE_SNAPSHOT_REVISION");
      // A newer run superseded this cleanup. Never delete its rows.
      await ctx.db.patch(group!._id, { done: true, updatedAt: args.now });
      run.pendingCleanups = Math.max(0, (run.pendingCleanups ?? 0) - 1);
      return { changedRows: 0, correctionRows: 0 };
    }
    // A completed singleton needs no extra manifest. Its head still prevents a
    // second initial chunk with a different id bypassing the original receipt.
    if (head?.runId === args.runId && !cleaning && (args.chunkIndex ?? 0) === 0) {
      throw new ConvexError("SNAPSHOT_CHUNK_OUT_OF_ORDER");
    }
    // Each fresh chunk consumes one declared slot. A bad final partition
    // rolls back the transaction, including earlier chunks in this batch.
    const chunksRemaining = (args.chunkCount ?? 1) - (args.chunkIndex ?? 0);
    if (!cleaning && run.acceptedPartitions + chunksRemaining > run.partitionCount) throw new ConvexError("SNAPSHOT_MANIFEST_CONFLICT");
    if (!head) await ctx.db.insert("snapshotPartitionHeads", { collectorId: collector._id, source: args.source, day: args.day, runId: args.runId, revision: args.revision });
    else if (head.runId !== args.runId) await ctx.db.patch(head._id, { runId: args.runId, revision: args.revision });
    if (!/^\d{4}-\d{2}-\d{2}$/.test(args.day) || args.rows.length > 100) throw new ConvexError("INVALID_SNAPSHOT_PARTITION");
    const uniqueRows = new Map<string, (typeof args.rows)[number]>();
    for (const row of args.rows) {
      validateCounters(row.previous);
      validateCounters(row.current);
      const key = `${row.provider}\u001f${row.model}`;
      if (uniqueRows.has(key)) throw new ConvexError("DUPLICATE_SNAPSHOT_ROW");
      uniqueRows.set(key, row);
    }
    const partitionQuery = ctx.db.query("collectorUsageSnapshots").withIndex("by_collectorId_and_source_and_day", (q) =>
      q.eq("collectorId", collector._id).eq("source", args.source).eq("day", args.day),
    );
    const cleanupPage = cleaning ? await partitionQuery.paginate({ cursor: args.cleanupCursor!, numItems: 100 }) : null;
    const certified = args.complete && run.parserCoverageCertified
      && run.inventoryComplete && run.inventoryErrors === 0 && !run.inventoryTruncated;
    // Check no more than the incoming size + 1. A previous large partition
    // replaced by one row must still prune omissions in bounded async pages.
    const probe = certified && !cleaning && args.chunkCount === 1
      ? await partitionQuery.take(args.rows.length + 1) : null;
    const completeSet = probe && probe.length <= args.rows.length ? probe : null;
    const priorSnapshots = cleanupPage ? cleanupPage.page.filter(row => row.seenRunId !== args.runId && row.revision <= args.revision)
      : completeSet ? completeSet
      : chunked ? (await Promise.all(args.rows.map(row => ctx.db.query("collectorUsageSnapshots").withIndex("by_collectorId_and_source_and_day_and_provider_and_model", q => q.eq("collectorId", collector._id).eq("source", args.source).eq("day", args.day).eq("provider", row.provider).eq("model", row.model)).unique()))).filter((row): row is Doc<"collectorUsageSnapshots"> => row !== null)
      : await partitionQuery.take(101);
    if (!chunked && !cleaning && priorSnapshots.length > 100) throw new ConvexError("SNAPSHOT_CHUNKING_REQUIRED");
    if (priorSnapshots.some((row) => row.revision > args.revision)) throw new ConvexError("STALE_SNAPSHOT_REVISION");
    const changes: Array<{
      provider: string;
      model: string;
      current: Counters;
      delta: Counters;
      basis: typeof costBasisValidator.type;
      priceCorrection?: Doc<"collectorUsageSnapshots">["priceCorrection"];
      pricingVersion?: string;
      retryPricing?: boolean;
      contentHash: string;
      lastUsedAt: number;
      prior?: (typeof priorSnapshots)[number];
    }> = [];
    for (const row of uniqueRows.values()) {
      const prior = priorSnapshots.find((candidate) => candidate.provider === row.provider && candidate.model === row.model);
      if (prior?.seenRunId === args.runId) throw new ConvexError("DUPLICATE_SNAPSHOT_ROW");
      if (prior?.costBasis === "reported" && row.costBasis !== "reported") continue;
      // A collector predating Devin request IDs sends zero even on a day
      // with new tokens. Preserve the verified count before pricing or
      // comparing usage. Only a certified reconciliation can lower it.
      const knownRequests = prior?.requests ?? row.previous.requests;
      let current = !certified && args.source === "devin" && row.current.requests < knownRequests
        ? { ...row.current, requests: knownRequests } : row.current;
      const base = run.baselineMode === "adopt-current"
        ? current
        : prior
          ? Object.fromEntries(counterFields.map((field) => [field, prior[field]])) as Counters
          : row.previous;
      let basis = row.costBasis;
      let priceCorrection: Doc<"collectorUsageSnapshots">["priceCorrection"];
      let unavailable = false;
      // Older clients cannot disprove a service-tier conflict for this day.
      const pricingVersion = prior?.pricingVersion?.endsWith(":tier-unverified") ? prior.pricingVersion : args.pricingVersion;
      const tierConflict = pricingVersion?.endsWith(":tier-unverified");
      const unchangedUsage = Boolean(prior && counterFields.every((field) => field === "costMicros" || current[field] === prior[field]));
      const restoresOriginal = tierConflict && unchangedUsage && basis === "estimated" && current.costMicros > 0
        && prior?.priceCorrection?.originalCostMicros === current.costMicros;
      if (run.baselineMode !== "adopt-current" && basis !== "reported") {
        const input = {
          ...current, source: args.source, day: args.day, provider: row.provider, model: row.model,
          pricingVersion, costBasis: basis,
        };
        const card = usesCatalog(input)
          ? await state.lookup(row.provider, row.model, args.day, () => { unavailable = true; })
          : undefined;
        const quote = automaticSnapshotPrice(input, card);
        if (quote && quote.costMicros !== current.costMicros) {
          priceCorrection = {
            originalCostMicros: unchangedUsage && prior?.priceCorrection ? prior.priceCorrection.originalCostMicros : current.costMicros,
            rateCardVersion: quote.pricingVersion,
            appliedAt: unchangedUsage && prior?.priceCorrection?.rateCardVersion === quote.pricingVersion
              ? prior.priceCorrection.appliedAt : args.now,
          };
          current = { ...current, costMicros: quote.costMicros };
          basis = quote.costBasis;
        } else if (prior?.priceCorrection && unchangedUsage && !restoresOriginal) {
          // An existing server correction wins over a replay of the same
          // usage counters from an older collector catalog.
          current = { ...current, costMicros: prior.costMicros };
          basis = prior.costBasis;
          priceCorrection = prior.priceCorrection;
        } else if (prior?.priceCorrection && (unavailable || tierConflict) && current.costMicros < prior.costMicros
          && !restoresOriginal && counterFields.every(field => field === "costMicros" || current[field] >= prior[field])) {
          // Retain the known part of the cost while accepting new usage.
          current = { ...current, costMicros: prior.costMicros };
          basis = "unknown";
          priceCorrection = prior.priceCorrection;
        }
      }
      // Incomplete scans may not remove usage. A known rate correction is
      // permitted only when the complete vector agrees with the saved row.
      const costOnlyCorrection = (priceCorrection && unchangedUsage) || restoresOriginal;
      if ((!args.complete || !run.parserCoverageCertified || !run.inventoryComplete || run.inventoryErrors > 0 || run.inventoryTruncated)
        && counterFields.some(field => current[field] < base[field] && (field !== "costMicros" || !costOnlyCorrection))) continue;
      changes.push({
        provider: row.provider,
        model: row.model,
        current,
        delta: subtract(current, base),
        basis,
        priceCorrection,
        pricingVersion,
        retryPricing: unavailable && basis === "unknown" && row.current.costMicros === 0,
        contentHash: row.contentHash,
        lastUsedAt: row.lastUsedAt,
        prior,
      });
    }
    if (args.complete && run.parserCoverageCertified && (!chunked || cleaning)
      && run.inventoryComplete && run.inventoryErrors === 0 && !run.inventoryTruncated) {
      for (const prior of priorSnapshots) {
        if (prior.costBasis === "reported") continue;
        if (uniqueRows.has(`${prior.provider}\u001f${prior.model}`)) continue;
        const current = zeroCounters();
        const base = Object.fromEntries(counterFields.map((field) => [field, prior[field]])) as Counters;
        changes.push({
          provider: prior.provider,
          model: prior.model,
          current,
          delta: subtract(current, base),
          basis: prior.costBasis,
          contentHash: "removed",
          lastUsedAt: prior.lastUsedAt,
          prior,
        });
      }
    }
    const changed = changes.filter((change) => !isZero(change.delta));
    const correctionRows = changed.filter((change) => counterFields.some((field) => change.delta[field] < 0)).length;
    const dayDelta = zeroCounters();
    for (const change of changed) add(dayDelta, change.delta);
    for (const change of changes) {
      if (!isZero(change.delta)) {
        const priorDaily = await ctx.db.query("dailyUsage").withIndex("by_profileId_and_day_and_source_and_provider_and_model", (q) =>
          q.eq("profileId", collector.profileId).eq("day", args.day).eq("source", args.source).eq("provider", change.provider).eq("model", change.model),
        ).unique();
        if (!priorDaily && counterFields.some((field) => change.delta[field] < 0)) throw new ConvexError("PROJECTION_UNDERFLOW");
        const priorSnapshot = change.prior;
        // The whole prior daily row was unpriced if it matches this collector's snapshot.
        const fillsMissingEstimate = (change.basis === "estimated" || change.basis === "api-equivalent") && change.priceCorrection !== undefined
          && priorDaily?.costBasis === "unknown" && priorSnapshot?.costBasis === "unknown"
          && counterFields.every((field) => (priorDaily[field] ?? 0) === priorSnapshot[field]);
        const dailyUpdate = {
          inputTokens: nextValue(priorDaily?.inputTokens ?? 0, change.delta.inputTokens),
          outputTokens: nextValue(priorDaily?.outputTokens ?? 0, change.delta.outputTokens),
          cacheReadTokens: nextValue(priorDaily?.cacheReadTokens ?? 0, change.delta.cacheReadTokens),
          cacheWriteTokens: nextValue(priorDaily?.cacheWriteTokens ?? 0, change.delta.cacheWriteTokens),
          reasoningTokens: nextValue(priorDaily?.reasoningTokens ?? 0, change.delta.reasoningTokens),
          unclassifiedTokens: nextValue(priorDaily?.unclassifiedTokens ?? 0, change.delta.unclassifiedTokens),
          totalTokens: nextValue(priorDaily?.totalTokens ?? 0, change.delta.totalTokens),
          costMicros: nextValue(priorDaily?.costMicros ?? 0, change.delta.costMicros),
          requests: nextValue(priorDaily?.requests ?? 0, change.delta.requests),
          errors: nextValue(priorDaily?.errors ?? 0, change.delta.errors),
          sessions: priorDaily?.sessions ?? 0,
          costBasis: fillsMissingEstimate ? change.basis : mergeBasis(priorDaily?.costBasis, change.basis),
          updatedAt: args.now,
        };
        if (priorDaily) {
          if (dailyUpdate.totalTokens === 0 && dailyUpdate.costMicros === 0) await ctx.db.delete(priorDaily._id);
          else await ctx.db.patch(priorDaily._id, dailyUpdate);
        } else if (dailyUpdate.totalTokens > 0 || dailyUpdate.costMicros > 0) {
          await ctx.db.insert("dailyUsage", {
            workspaceId: collector.workspaceId,
            profileId: collector.profileId,
            day: args.day,
            source: args.source,
            provider: change.provider,
            model: change.model,
            ...dailyUpdate,
          });
        }

        const priorModel = await ctx.db.query("modelTotals").withIndex("by_profileId_and_provider_and_model", (q) =>
          q.eq("profileId", collector.profileId).eq("provider", change.provider).eq("model", change.model),
        ).unique();
        if (!priorModel && counterFields.some((field) => change.delta[field] < 0)) throw new ConvexError("PROJECTION_UNDERFLOW");
        const modelUpdate = {
          totalTokens: nextValue(priorModel?.totalTokens ?? 0, change.delta.totalTokens),
          inputTokens: nextValue(priorModel?.inputTokens ?? 0, change.delta.inputTokens),
          outputTokens: nextValue(priorModel?.outputTokens ?? 0, change.delta.outputTokens),
          cacheReadTokens: nextValue(priorModel?.cacheReadTokens ?? 0, change.delta.cacheReadTokens),
          cacheWriteTokens: nextValue(priorModel?.cacheWriteTokens ?? 0, change.delta.cacheWriteTokens),
          reasoningTokens: nextValue(priorModel?.reasoningTokens ?? 0, change.delta.reasoningTokens),
          unclassifiedTokens: nextValue(priorModel?.unclassifiedTokens ?? 0, change.delta.unclassifiedTokens),
          costMicros: nextValue(priorModel?.costMicros ?? 0, change.delta.costMicros),
          requests: nextValue(priorModel?.requests ?? 0, change.delta.requests),
          errors: nextValue(priorModel?.errors ?? 0, change.delta.errors),
          costBasis: mergeBasis(priorModel?.costBasis, change.basis),
          lastUsedAt: Math.max(priorModel?.lastUsedAt ?? 0, change.lastUsedAt),
        };
        if (priorModel) {
          if (modelUpdate.totalTokens === 0 && modelUpdate.costMicros === 0) await ctx.db.delete(priorModel._id);
          else await ctx.db.patch(priorModel._id, modelUpdate);
        } else if (modelUpdate.totalTokens > 0 || modelUpdate.costMicros > 0) {
          await ctx.db.insert("modelTotals", {
            workspaceId: collector.workspaceId,
            profileId: collector.profileId,
            provider: change.provider,
            model: change.model,
            ...modelUpdate,
          });
        }
      }

      if (isZero(change.current)) {
        if (change.prior) await ctx.db.delete(change.prior._id);
      } else {
        const snapshotValue = {
          ...change.current,
          costBasis: change.basis,
          pricingVersion: change.pricingVersion,
          pricingRetryAt: change.retryPricing ? change.prior?.pricingRetryAt ?? args.now + 3_600_000 : undefined,
          pricingRetryAttempts: change.retryPricing ? change.prior?.pricingRetryAttempts ?? 0 : undefined,
          priceCorrection: change.priceCorrection,
          contentHash: change.contentHash,
          revision: args.revision,
          seenRunId: args.runId,
          lastUsedAt: change.lastUsedAt,
          updatedAt: args.now,
        };
        if (change.prior) await ctx.db.patch(change.prior._id, snapshotValue);
        else await ctx.db.insert("collectorUsageSnapshots", {
          workspaceId: collector.workspaceId,
          profileId: collector.profileId,
          collectorId: collector._id,
          source: args.source,
          day: args.day,
          provider: change.provider,
          model: change.model,
          ...snapshotValue,
        });
      }
    }

    // Pure replays/adoption write snapshot receipts, not every shared rollup.
    if (changed.length) {
    const priorDay = await ctx.db.query("profileDailyTotals").withIndex("by_profileId_and_day", (q) =>
      q.eq("profileId", collector.profileId).eq("day", args.day),
    ).unique();
    const dayWasActive = (priorDay?.totalTokens ?? 0) > 0;
    const dayUpdate = {
      totalTokens: nextValue(priorDay?.totalTokens ?? 0, dayDelta.totalTokens),
      outputTokens: nextValue(priorDay?.outputTokens ?? 0, dayDelta.outputTokens),
      unclassifiedTokens: nextValue(priorDay?.unclassifiedTokens ?? 0, dayDelta.unclassifiedTokens),
      costMicros: nextValue(priorDay?.costMicros ?? 0, dayDelta.costMicros),
      sessions: priorDay?.sessions ?? 0,
      requests: nextValue(priorDay?.requests ?? 0, dayDelta.requests),
      errors: nextValue(priorDay?.errors ?? 0, dayDelta.errors),
      costBasis: mergeBasis(priorDay?.costBasis, changes[0]?.basis),
      updatedAt: args.now,
    };
    if (priorDay) {
      if (dayUpdate.totalTokens === 0 && dayUpdate.costMicros === 0) await ctx.db.delete(priorDay._id);
      else await ctx.db.patch(priorDay._id, dayUpdate);
    } else if (dayUpdate.totalTokens > 0 || dayUpdate.costMicros > 0) {
      await ctx.db.insert("profileDailyTotals", { workspaceId: collector.workspaceId, profileId: collector.profileId, day: args.day, ...dayUpdate });
    }
    const dayIsActive = dayUpdate.totalTokens > 0;

    const sourceDimension = await ctx.db.query("dailyDimensions").withIndex("by_profileId_and_dimension_and_day_and_key", (q) =>
      q.eq("profileId", collector.profileId).eq("dimension", "source").eq("day", args.day).eq("key", args.source),
    ).unique();
    const sourceUpdate = {
      outputTokens: nextValue(sourceDimension?.outputTokens ?? 0, dayDelta.outputTokens),
      unclassifiedTokens: nextValue(sourceDimension?.unclassifiedTokens ?? 0, dayDelta.unclassifiedTokens),
      totalTokens: nextValue(sourceDimension?.totalTokens ?? 0, dayDelta.totalTokens),
      costMicros: nextValue(sourceDimension?.costMicros ?? 0, dayDelta.costMicros),
      sessions: sourceDimension?.sessions ?? 0,
      costBasis: mergeBasis(sourceDimension?.costBasis, changes[0]?.basis) ?? "unknown",
      updatedAt: args.now,
    };
    if (sourceDimension) {
      if (sourceUpdate.totalTokens === 0 && sourceUpdate.costMicros === 0) await ctx.db.delete(sourceDimension._id);
      else await ctx.db.patch(sourceDimension._id, sourceUpdate);
    } else if (sourceUpdate.totalTokens > 0 || sourceUpdate.costMicros > 0) {
      await ctx.db.insert("dailyDimensions", {
        workspaceId: collector.workspaceId,
        profileId: collector.profileId,
        day: args.day,
        dimension: "source",
        key: args.source,
        origin: "first-party",
        ...sourceUpdate,
      });
    }

    const deviceLabel = state.deviceLabel ??= await ensureProfileDevice(ctx, collector, args.now);
    const deviceDimension = await ctx.db.query("dailyDimensions").withIndex("by_profileId_and_dimension_and_day_and_key", (q) =>
      q.eq("profileId", collector.profileId).eq("dimension", "device").eq("day", args.day).eq("key", deviceLabel),
    ).unique();
    const deviceUpdate = {
      outputTokens: nextValue(deviceDimension?.outputTokens ?? 0, dayDelta.outputTokens),
      unclassifiedTokens: nextValue(deviceDimension?.unclassifiedTokens ?? 0, dayDelta.unclassifiedTokens),
      totalTokens: nextValue(deviceDimension?.totalTokens ?? 0, dayDelta.totalTokens),
      costMicros: nextValue(deviceDimension?.costMicros ?? 0, dayDelta.costMicros),
      sessions: deviceDimension?.sessions ?? 0,
      costBasis: mergeBasis(deviceDimension?.costBasis, changes[0]?.basis) ?? "unknown",
      updatedAt: args.now,
    };
    if (deviceDimension) {
      if (deviceUpdate.totalTokens === 0 && deviceUpdate.costMicros === 0) await ctx.db.delete(deviceDimension._id);
      else await ctx.db.patch(deviceDimension._id, deviceUpdate);
    } else if (deviceUpdate.totalTokens > 0 || deviceUpdate.costMicros > 0) {
      await ctx.db.insert("dailyDimensions", {
        workspaceId: collector.workspaceId,
        profileId: collector.profileId,
        day: args.day,
        dimension: "device",
        key: deviceLabel,
        keyHash: collector.installationIdHash ?? String(collector._id),
        origin: `collector:${collector._id}`,
        ...deviceUpdate,
      });
    }

    if (!isZero(dayDelta)) {
      state.deltas.push({
        delta: dayDelta, day: args.day, source: args.source, pricingVersion: args.pricingVersion,
        activeDays: Number(dayIsActive) - Number(dayWasActive),
      });
    }
    }

    await ctx.db.insert("snapshotReceipts", {
      collectorId: collector._id,
      runId: args.runId,
      partitionId: args.partitionId,
      payloadHash: args.payloadHash,
      revision: args.revision,
      changedRows: changed.length,
      correctionRows,
      createdAt: args.now,
    });
    const cleanupNeeded = certified && !(completeSet && completeSet.every(row =>
      uniqueRows.has(`${row.provider}\u001f${row.model}`),
    ));
    const lastChunk = chunked && !cleaning && args.chunkIndex! + 1 === args.chunkCount;
    if (chunked && !group && (!lastChunk || cleanupNeeded)) {
      const id = await ctx.db.insert("snapshotChunkGroups", {
        collectorId: collector._id, runId: args.runId, source: args.source, day: args.day,
        revision: args.revision, chunkCount: args.chunkCount!, nextChunk: 0,
        complete: args.complete, pricingVersion: args.pricingVersion, done: false, updatedAt: args.now,
      });
      group = (await ctx.db.get(id))!;
    }
    if (!cleaning) run.acceptedPartitions++;
    run.pendingCleanups = (run.pendingCleanups ?? 0) + (chunked && !cleaning && args.chunkIndex === 0 ? 1 : 0)
      - ((cleaning && cleanupPage?.isDone) || (lastChunk && !cleanupNeeded) ? 1 : 0);
    run.changedRows += changed.length;
    run.correctionRows += correctionRows;
    if (group) {
      if (cleaning) {
        if (cleanupPage!.isDone) await ctx.db.patch(group._id, { done: true, updatedAt: args.now });
        else await ctx.scheduler.runAfter(0, internal.snapshots.commitPartition, { ...args, cleanupCursor: cleanupPage!.continueCursor, partitionId: `${args.runId}:cleanup:${group._id}:${cleanupPage!.continueCursor}`, now: args.now });
      } else {
        await ctx.db.patch(group._id, { nextChunk: args.chunkIndex! + 1, done: lastChunk && !cleanupNeeded, updatedAt: args.now });
        if (lastChunk && cleanupNeeded) {
          await ctx.scheduler.runAfter(0, internal.snapshots.commitPartition, { ...args, rows: [], cleanupCursor: null, partitionId: `${args.runId}:cleanup:${group._id}:start`, payloadHash: "internal-cleanup", now: args.now });
        }
      }
    }
    return { changedRows: changed.length, correctionRows };
}

async function activitySummary(ctx: MutationCtx, stats: Doc<"profileStats">, now: number) {
  const today = dayFromTimestamp(now);
  const cutoff = dayFromTimestamp(now - 29 * DAY_MS);
  // A same-day increase on an already active day preserves the date set,
  // streaks and historical peak. Only today's spend can set a new peak.
  if (stats.snapshotSummaryDay === today && stats.activitySummarySource !== "telemetry") {
    const recentDays = await ctx.db.query("profileDailyTotals").withIndex("by_profileId_and_day", q =>
      q.eq("profileId", stats.profileId).gte("day", cutoff).lte("day", today),
    ).order("desc").take(30);
    const latest = recentDays[0];
    const newPeak = latest?.day === today && latest.totalTokens > 0 && latest.costMicros > (stats.peakDayCostMicros ?? -1);
    return {
      recentDays,
      activity: {
        activeDays: stats.activeDays,
        ...(newPeak ? { peakDay: today, peakDayCostMicros: latest.costMicros } : {}),
      },
    };
  }

  const activityRows = await ctx.db.query("profileDailyTotals").withIndex("by_profileId_and_day", q =>
    q.eq("profileId", stats.profileId),
  ).order("desc").take(4000);
  const days: string[] = [];
  let peak: Doc<"profileDailyTotals"> | undefined;
  for (const row of activityRows) {
    if (row.totalTokens <= 0) continue;
    days.push(row.day);
    // Newest first. Let the earliest day win ties.
    if (!peak || row.costMicros >= peak.costMicros) peak = row;
  }
  const streaks = streakMetrics(days, now);
  return {
    recentDays: activityRows.filter(row => row.day >= cutoff),
    activity: {
      snapshotSummaryDay: activityRows[0]?.day > today ? undefined : today,
      activitySummarySource: "snapshot" as const,
      activeDays: days.length,
      currentStreakDays: streaks.current,
      longestStreakDays: streaks.longest,
      firstDay: days.at(-1),
      lastDay: days[0],
      peakDay: peak?.day,
      peakDayCostMicros: peak?.costMicros,
    },
  };
}

async function refreshProfileSummary(
  ctx: MutationCtx, stats: Doc<"profileStats">, profile: Doc<"profiles">, now: number,
  preserveSyncStatus = false, completion?: Pick<Doc<"profileStats">, "sessionCoverage" | "lastSyncAt">,
) {
    const profileId = profile._id;
    const summaryAt = Math.max(stats.lastSyncAt ?? 0, now);
    const { activity, recentDays } = await activitySummary(ctx, stats, summaryAt);
    const topByCost = await ctx.db.query("modelTotals").withIndex("by_profileId_and_costMicros", (q) =>
      q.eq("profileId", profileId),
    ).order("desc").first();
    const topModel = (topByCost?.costMicros ?? 0) > 0
      ? topByCost
      : await ctx.db.query("modelTotals").withIndex("by_profileId_and_totalTokens", (q) => q.eq("profileId", profileId)).order("desc").first();
    const nextStats = {
      ...activity,
      ...completion,
      summaryScheduledAt: undefined,
      avgCostPerActiveDayMicros: Math.round(stats.totalCostMicros / Math.max(1, activity.activeDays)),
      topModel: topModel?.model ?? "unknown",
      topModelProvider: topModel?.provider,
      topModelMetric: ((topByCost?.costMicros ?? 0) > 0 ? "spend" : "tokens") as "spend" | "tokens",
      ...(preserveSyncStatus ? {} : { syncStatus: "healthy" as const, syncErrorCode: undefined }),
      updatedAt: summaryAt,
    };
    await ctx.db.patch(stats._id, nextStats);
    const sevenCutoff = dayFromTimestamp(summaryAt - 6 * DAY_MS);
    const periodScores = [
      { period: "all" as const, tokens: stats.totalTokens, spend: stats.totalCostMicros },
      { period: "30d" as const, tokens: recentDays.reduce((sum, row) => sum + row.totalTokens, 0), spend: recentDays.reduce((sum, row) => sum + row.costMicros, 0) },
      { period: "7d" as const, tokens: recentDays.filter((row) => row.day >= sevenCutoff).reduce((sum, row) => sum + row.totalTokens, 0), spend: recentDays.filter((row) => row.day >= sevenCutoff).reduce((sum, row) => sum + row.costMicros, 0) },
    ];
    for (const score of periodScores) {
      for (const metric of ["tokens", "spend"] as const) {
        const prior = await ctx.db.query("leaderboardEntries").withIndex("by_profileId_and_period_and_metric", (q) =>
          q.eq("profileId", profileId).eq("period", score.period).eq("metric", metric),
        ).unique();
        const update = {
          handle: profile.handle,
          displayName: profile.displayName,
          avatarUrl: profile.avatarUrl,
          verification: profile.verification,
          score: metric === "tokens" ? score.tokens : score.spend,
          totalTokens: stats.totalTokens,
          totalCostMicros: stats.totalCostMicros,
          costBasis: stats.costBasis,
          sessions: stats.sessions,
          activeDays: nextStats.activeDays,
          lastEventAt: stats.lastEventAt,
          isPublic: profile.isPublic,
        };
        if (prior) {
          if (Object.entries(update).some(([key, value]) => prior[key as keyof typeof update] !== value)) {
            await ctx.db.patch(prior._id, { ...update, updatedAt: summaryAt });
          }
        } else {
          await ctx.db.insert("leaderboardEntries", {
            workspaceId: profile.workspaceId, profileId, period: score.period, metric, ...update, updatedAt: summaryAt,
          });
        }
      }
    }
}

export const refreshSummary = internalMutation({
  args: { profileId: v.id("profiles"), preserveSyncStatus: v.optional(v.boolean()) },
  returns: v.null(),
  handler: async (ctx, args) => {
    const stats = await ctx.db.query("profileStats").withIndex("by_profileId", q => q.eq("profileId", args.profileId)).unique();
    const profile = await ctx.db.get(args.profileId);
    if (stats && profile) await refreshProfileSummary(ctx, stats, profile, Date.now(), args.preserveSyncStatus);
    return null;
  },
});

export const completeRun = internalMutation({
  args: {
    keyHash: v.string(),
    installationIdHash: v.optional(v.string()),
    runId: v.string(),
    now: v.number(),
  },
  handler: async (ctx, args) => {
    const collector = await collectorForKey(ctx, args.keyHash, args.installationIdHash);
    const run = await ctx.db.query("snapshotRuns").withIndex("by_collectorId_and_runId", (q) =>
      q.eq("collectorId", collector._id).eq("runId", args.runId),
    ).unique();
    if (!run) throw new ConvexError("SNAPSHOT_RUN_EXPIRED");
    if (run.status === "complete") return { replay: true, changedRows: run.changedRows, correctionRows: run.correctionRows };
    if (run.status === "failed") throw new ConvexError("SNAPSHOT_RUN_EXPIRED");
    await enforceCollectorRateLimit(ctx, String(collector._id));
    if (run.acceptedPartitions !== run.partitionCount || (run.pendingCleanups ?? 0) > 0) throw new ConvexError("SNAPSHOT_RUN_INCOMPLETE");
    const stats = await ctx.db.query("profileStats").withIndex("by_profileId", (q) => q.eq("profileId", collector.profileId)).unique();
    const profile = await ctx.db.get(collector.profileId);
    if (!stats || !profile) throw new ConvexError("PROFILE_NOT_FOUND");
    const workspace = await ctx.db.get(collector.workspaceId);
    const coverageStatus = run.mode !== "full" || !run.inventoryComplete || run.inventoryTruncated || run.inventoryErrors > 0
      ? "partial" as const
      : run.parserCoverageCertified ? "complete" as const : "unverified" as const;
    // Cleanup can complete after a newer scan has already begun. Keep the
    // earlier run's totals, without assigning its coverage to the newer run.
    const isLatest = !collector.lastSyncRunId || collector.lastSyncRunId === args.runId;
    const completion = {
      lastSyncAt: Math.max(stats.lastSyncAt ?? 0, args.now),
      sessionCoverage: !isLatest ? stats.sessionCoverage
        : coverageStatus === "complete" ? "complete" as const : "partial" as const,
    };
    if (workspace?.workosOrganizationId || stats.deviceCount > 1) {
      // Every collector keeps its exact completion time. Concurrent devices
      // can share a five-second profile refresh and skip redundant writes.
      // A failed scheduled function must not suppress refreshes forever.
      if (stats.summaryScheduledAt === undefined || args.now - stats.summaryScheduledAt > 60_000) {
        await ctx.db.patch(stats._id, { ...completion, summaryScheduledAt: args.now });
        await ctx.scheduler.runAfter(5_000, internal.snapshots.refreshSummary, { profileId: collector.profileId });
      } else if (stats.sessionCoverage !== completion.sessionCoverage || completion.lastSyncAt - (stats.lastSyncAt ?? 0) >= 5_000) {
        await ctx.db.patch(stats._id, completion);
      }
    } else {
      await refreshProfileSummary(ctx, stats, profile, args.now, false, completion);
    }
    await ctx.db.patch(run._id, { status: "complete", completedAt: args.now, updatedAt: args.now });
    await ctx.db.patch(collector._id, {
      lastSeenAt: Math.max(collector.lastSeenAt ?? 0, args.now),
      lastSuccessAt: Math.max(collector.lastSuccessAt ?? 0, args.now),
      lastFullSyncAt: run.mode === "full" || run.mode === "archives"
        ? Math.max(collector.lastFullSyncAt ?? 0, args.now) : collector.lastFullSyncAt,
      ...(isLatest ? {
        lastSyncRunId: args.runId,
        lastSyncPhase: "complete" as const,
        coverageStatus,
        parserCoverageCertified: run.parserCoverageCertified ?? false,
        coverageStartDay: run.coverageStartDay,
        coverageEndDay: run.coverageEndDay,
        inventoryComplete: run.inventoryComplete,
        inventoryErrors: run.inventoryErrors,
        inventoryTruncated: run.inventoryTruncated,
        sourceCount: run.sourceCount,
        unresolvedCorrections: 0,
      } : {}),
      snapshotBaselineEstablishedAt: collector.snapshotBaselineEstablishedAt ?? args.now,
      snapshotBaselineMode: collector.snapshotBaselineMode ?? (run.baselineMode === "adopt-current" ? "legacy_adopted" : "native"),
    });
    return { replay: false, changedRows: run.changedRows, correctionRows: run.correctionRows, coverageStatus };
  },
});

export const failRun = internalMutation({
  args: { keyHash: v.string(), installationIdHash: v.optional(v.string()), runId: v.string(), failureCode: v.string(), now: v.number() },
  handler: async (ctx, args) => {
    const collector = await collectorForKey(ctx, args.keyHash, args.installationIdHash);
    await enforceCollectorRateLimit(ctx, String(collector._id));
    const run = await ctx.db.query("snapshotRuns").withIndex("by_collectorId_and_runId", (q) =>
      q.eq("collectorId", collector._id).eq("runId", args.runId),
    ).unique();
    if (!run || run.status === "complete" || run.status === "failed") return { recorded: false };
    await ctx.db.patch(run._id, { status: "failed", failureCode: args.failureCode.slice(0, 80), updatedAt: args.now });
    if (!collector.lastSyncRunId || collector.lastSyncRunId === args.runId) {
      await ctx.db.patch(collector._id, {
        lastFailureAt: args.now,
        lastFailureCode: args.failureCode.slice(0, 80),
        lastSyncPhase: "failed",
      });
    }
    return { recorded: true };
  },
});

export const revokeSelf = internalMutation({
  args: { keyHash: v.string(), installationIdHash: v.optional(v.string()), now: v.number() },
  handler: async (ctx, args) => {
    const collector = await collectorForKey(ctx, args.keyHash, args.installationIdHash);
    await enforceCollectorRateLimit(ctx, String(collector._id));
    await ctx.db.patch(collector._id, {
      revokedAt: args.now,
      lastSeenAt: args.now,
      lastSyncPhase: "failed",
      lastFailureCode: "collector_revoked",
    });
    return { revoked: true };
  },
});
