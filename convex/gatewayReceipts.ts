import { paginationOptsValidator, paginationResultValidator, type PaginationOptions } from "convex/server";
import { ConvexError, v } from "convex/values";

import type { Id } from "./_generated/dataModel";
import { internalMutation, query } from "./_generated/server";
import type { QueryCtx } from "./_generated/server";
import { requireWorkspaceAccess } from "./account";
import { gatewayLimits, gatewayPage, gatewayRange, gatewayReceipt, gatewayResult, isGatewayRequestId, validateGatewayRange } from "./gatewayContract";
import { authenticateGateway, consumeGatewayQuota, requireGatewayProject } from "./gatewayCredentials";
import { DAY_MS } from "./lib";

const hashedReceipt = v.object({ receipt: gatewayReceipt, payloadHash: v.string() });
type Result = typeof gatewayResult.type;

export const gatewayExportRange = v.object({ projectId: v.string(), from: v.string(), through: v.string() });

function retentionCutoff(retentionDays: number, now: number) {
  return now - Math.max(1, Math.min(365, retentionDays)) * DAY_MS;
}

export async function gatewayReceiptExportPage(
  ctx: QueryCtx,
  workspace: { _id: Id<"workspaces">; retentionDays: number },
  filters: typeof gatewayExportRange.type,
  paginationOpts: PaginationOptions,
) {
  const projectId = ctx.db.normalizeId("projects", filters.projectId);
  if (!projectId) throw new ConvexError("GATEWAY_PROJECT_NOT_FOUND");
  await requireGatewayProject(ctx, projectId, workspace._id);
  const { from, through } = validateGatewayRange(filters);
  const start = Date.parse(from);
  const end = Date.parse(through) + DAY_MS;
  const cutoff = retentionCutoff(workspace.retentionDays, Date.now());
  if (end <= cutoff) return { page: [], isDone: true, continueCursor: "" };
  const result = await ctx.db.query("gatewayReceipts")
    .withIndex("by_projectId_and_historyAt", (q) => q.eq("projectId", projectId).gte("historyAt", start).lt("historyAt", end))
    .order("desc")
    .paginate({
      ...paginationOpts,
      numItems: Math.min(paginationOpts.numItems, 100),
      maximumRowsRead: Math.min(paginationOpts.maximumRowsRead ?? 200, 200),
      maximumBytesRead: Math.min(paginationOpts.maximumBytesRead ?? 2_000_000, 2_000_000),
    });
  return {
    ...result,
    // The range stays stable for cursors while the cutoff moves. In descending
    // order no retained receipts can follow the first expired one.
    isDone: result.isDone || result.page.some(row => row.historyAt < cutoff),
    page: result.page.filter((row) => row.workspaceId === workspace._id && row.historyAt >= cutoff).map(({ receipt }) => receipt),
  };
}

async function receiptsForProject(
  ctx: QueryCtx,
  projectId: Id<"projects">,
  workspaceId: Id<"workspaces">,
  cutoff: number,
  { from, through, limit }: ReturnType<typeof validateGatewayRange>,
) {
  const start = Math.max(Date.parse(from), cutoff);
  const end = Date.parse(through) + DAY_MS;
  if (start >= end) return { receipts: [], truncated: false };
  const rows = await ctx.db.query("gatewayReceipts")
    .withIndex("by_projectId_and_historyAt", (q) => q.eq("projectId", projectId).gte("historyAt", start).lt("historyAt", end))
    .order("desc").take(limit + 1);
  return {
    receipts: rows.slice(0, limit).filter((row) => row.workspaceId === workspaceId).map(({ receipt }) => receipt),
    truncated: rows.length > limit,
  };
}

async function byRequest(ctx: QueryCtx, projectId: Id<"projects">, requestId: string) {
  return ctx.db.query("gatewayReceipts")
    .withIndex("by_projectId_and_requestId", (q) => q.eq("projectId", projectId).eq("requestId", requestId)).unique();
}

export const receive = internalMutation({
  args: { keyHash: v.string(), receipts: v.array(hashedReceipt) },
  returns: v.object({ results: v.array(gatewayResult) }),
  handler: async (ctx, { keyHash, receipts }) => {
    const { credential, workspace } = await authenticateGateway(ctx, keyHash, "ingest");
    const { workspaceId, projectId } = credential;
    if (!receipts.length || receipts.length > gatewayLimits.batch) throw new ConvexError("INVALID_GATEWAY_BATCH");
    await consumeGatewayQuota(ctx, credential._id, "ingest");
    const now = Date.now();
    const cutoff = retentionCutoff(workspace.retentionDays, now);
    const results: Result[] = [];
    for (const { receipt, payloadHash } of receipts) {
      const { requestId, revision } = receipt;
      const existing = await byRequest(ctx, projectId, requestId);
      if (existing && existing.workspaceId !== workspaceId) throw new ConvexError("INVALID_GATEWAY_CREDENTIAL");
      let status: Result["status"];
      if ((existing?.historyAt ?? receipt.settledAt) < cutoff || (existing && revision < existing.receipt.revision)) {
        status = "stale";
      } else if (existing && revision === existing.receipt.revision) {
        status = existing.payloadHash === payloadHash ? "replay" : "conflict";
      } else if (existing && existing.historyAt !== receipt.settledAt) {
        status = "conflict";
      } else {
        const billingPending = receipt.trace?.billingStatus === "pending" ? true : undefined;
        if (existing) {
          // The first accepted receipt fixes the request's reporting date and retention horizon.
          await ctx.db.patch("gatewayReceipts", existing._id, { receipt, payloadHash, billingPending });
        } else {
          await ctx.db.insert("gatewayReceipts", {
            workspaceId, projectId, requestId, historyAt: receipt.settledAt, receipt, payloadHash, ...(billingPending ? { billingPending } : {}),
          });
        }
        status = "accepted";
      }
      results.push({ requestId, revision, status });
    }
    if (results.some(({ status }) => status === "accepted")) {
      // Register only the first batch after inactivity. An open project has
      // one queue entry regardless of its request rate or number of keys.
      const check = await ctx.db.query("gatewayAlertChecks")
        .withIndex("by_projectId", q => q.eq("projectId", projectId)).unique();
      if (!check) {
        await ctx.db.insert("gatewayAlertChecks", { projectId, workspaceId, evaluatedAt: 0, truncated: false });
      } else if (check.idle) {
        await ctx.db.patch(check._id, { idle: undefined });
      }
    }
    if (results.some(({ status }) => status === "accepted" || status === "replay")) {
      await ctx.db.patch("gatewayCredentials", credential._id, { lastSuccessAt: now });
    }
    return { results };
  },
});

// Keep the fixed-size API response compatible. The signed-in table can page
// through the same retained data without subscribing to full traces for every row.
export const history = query({
  args: { projectId: v.id("projects"), from: v.string(), through: v.string(), paginationOpts: paginationOptsValidator },
  returns: paginationResultValidator(gatewayReceipt.pick("requestId", "model", "resolvedModel", "provider", "settledAt", "status")),
  handler: async (ctx, { paginationOpts, ...filters }) => {
    const { workspace } = await requireWorkspaceAccess(ctx, "finance:read");
    const result = await gatewayReceiptExportPage(ctx, workspace, filters, paginationOpts);
    return {
      ...result,
      page: result.page.map(({ requestId, model, resolvedModel, provider, settledAt, status }) =>
        ({ requestId, model, resolvedModel, provider, settledAt, status })),
    };
  },
});

export const list = query({
  args: { projectId: v.id("projects"), ...gatewayRange },
  returns: gatewayPage,
  handler: async (ctx, { projectId, ...args }) => {
    const access = await requireWorkspaceAccess(ctx, "finance:read");
    await requireGatewayProject(ctx, projectId, access.workspace._id);
    return receiptsForProject(ctx, projectId, access.workspace._id, retentionCutoff(access.workspace.retentionDays, Date.now()), validateGatewayRange(args));
  },
});

export const get = query({
  args: { projectId: v.id("projects"), requestId: v.string() },
  returns: v.union(gatewayReceipt, v.null()),
  handler: async (ctx, { projectId, requestId }) => {
    const access = await requireWorkspaceAccess(ctx, "finance:read");
    await requireGatewayProject(ctx, projectId, access.workspace._id);
    if (!isGatewayRequestId(requestId)) return null;
    const row = await byRequest(ctx, projectId, requestId);
    return row?.workspaceId === access.workspace._id && row.historyAt >= retentionCutoff(access.workspace.retentionDays, Date.now())
      ? row.receipt : null;
  },
});

export const report = internalMutation({
  args: { keyHash: v.string(), ...gatewayRange },
  returns: gatewayPage,
  handler: async (ctx, { keyHash, ...args }) => {
    const { credential, workspace } = await authenticateGateway(ctx, keyHash, "report");
    await consumeGatewayQuota(ctx, credential._id, "report");
    const now = Date.now();
    const results = await receiptsForProject(ctx, credential.projectId, credential.workspaceId, retentionCutoff(workspace.retentionDays, now), validateGatewayRange(args));
    await ctx.db.patch("gatewayCredentials", credential._id, { lastSuccessAt: now });
    return results;
  },
});

export const detail = internalMutation({
  args: { keyHash: v.string(), requestId: v.string() },
  returns: v.union(v.object({ receipt: gatewayReceipt }), v.null()),
  handler: async (ctx, { keyHash, requestId }) => {
    const { credential, workspace } = await authenticateGateway(ctx, keyHash, "report");
    await consumeGatewayQuota(ctx, credential._id, "report");
    const row = await byRequest(ctx, credential.projectId, requestId);
    const now = Date.now();
    if (!row || row.workspaceId !== credential.workspaceId || row.historyAt < retentionCutoff(workspace.retentionDays, now)) return null;
    await ctx.db.patch("gatewayCredentials", credential._id, { lastSuccessAt: now });
    return { receipt: row.receipt };
  },
});
