import { v } from "convex/values";
import { internal } from "./_generated/api";
import { internalAction, internalMutation } from "./_generated/server";
import { PRIOR_CLI_VERSION, SUPPORTED_CLI_VERSION } from "./lib";

export const recordPublished = internalMutation({
  args: { version: v.string(), integrity: v.string(), observedAt: v.number() },
  returns: v.null(),
  handler: async (ctx, { version, integrity, observedAt }) => {
    if (version !== SUPPORTED_CLI_VERSION && version !== PRIOR_CLI_VERSION) return null;
    const previous = await ctx.db.query("cliReleases")
      .withIndex("by_channel", q => q.eq("channel", "latest")).unique();
    if (previous && (previous.observedAt >= observedAt || previous.version === version)) return null;
    const row = { channel: "latest" as const, version, integrity, observedAt };
    if (previous) await ctx.db.replace(previous._id, row);
    else await ctx.db.insert("cliReleases", row);
    return null;
  },
});

// One registry lookup for the whole deployment. Linking and ingestion never
// depend on npm availability or send workspace data to the package registry.
export const refresh = internalAction({
  args: {},
  returns: v.string(),
  handler: async (ctx): Promise<string> => {
    const observedAt = Date.now();
    const response = await fetch("https://registry.npmjs.org/usagemax/latest", {
      signal: AbortSignal.timeout(15_000), redirect: "error",
      headers: { accept: "application/json", "cache-control": "no-cache" },
    });
    if (!response.ok) throw new Error("CLI registry unavailable");
    const pkg = await response.json();
    const { version, dist } = pkg ?? {};
    if (pkg?.name !== "usagemax" || pkg.bin?.usagemax !== "src/cli.js"
        || ![PRIOR_CLI_VERSION, SUPPORTED_CLI_VERSION].includes(version)
        || dist?.tarball !== `https://registry.npmjs.org/usagemax/-/usagemax-${version}.tgz`
        || !/^sha512-[A-Za-z0-9+/]{86}==$/.test(dist?.integrity ?? "")) {
      throw new Error("Unexpected CLI distribution metadata");
    }
    await ctx.runMutation(internal.cliRelease.recordPublished, { version, integrity: dist.integrity, observedAt });
    return version;
  },
});
