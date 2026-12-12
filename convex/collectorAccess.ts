import { ConvexError } from "convex/values";
import type { Doc } from "./_generated/dataModel";
import type { QueryCtx } from "./_generated/server";

// Membership checks close ingestion immediately; queued cleanup is not an auth boundary.
export async function assertCollectorMembership(
  ctx: Pick<QueryCtx, "db">,
  collector: Doc<"collectors">,
) {
  const workspace = await ctx.db.get(collector.workspaceId);
  if (!workspace || workspace.accessDisabledAt)
    throw new ConvexError("INVALID_COLLECTOR");
  if (!workspace.workosOrganizationId || !collector.ownerUserId) return;
  const member = await ctx.db
    .query("workspaceMemberships")
    .withIndex("by_userId_and_workspaceId", (q) =>
      q.eq("userId", collector.ownerUserId!).eq("workspaceId", workspace._id),
    )
    .unique();
  if (member?.status !== "active") throw new ConvexError("INVALID_COLLECTOR");
}

export function isWriteConflict(error: unknown) {
  const message = String(error);
  return message.includes("OptimisticConcurrencyControlFailure")
    || /Documents read from or written to the "[^"]+" table changed while this mutation was being run and on every subsequent retry/.test(message);
}

// Convex already retries optimistic conflicts. Allow one extra jittered attempt
// per request. Only an explicit transaction conflict guarantees no commit.
// Never replay credential issuance on an ambiguous error or timeout.
export function collectorWriter() {
  let retried = false;
  return async <T>(write: () => Promise<T>): Promise<T> => {
    try {
      return await write();
    } catch (error) {
      if (retried || !isWriteConflict(error)) throw error;
      retried = true;
      await new Promise(resolve => setTimeout(resolve, 50 + Math.floor(Math.random() * 150)));
      return write();
    }
  };
}
