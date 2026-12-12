import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { ConvexHttpClient } from "convex/browser";

// Only the disposable local backend may create synthetic users or use an admin key.
// Neither host can be supplied through a flag, credentials file or environment.
export const LOCAL = {
  convex: "http://127.0.0.1:43210",
  endpoint: "http://127.0.0.1:43211/v2/usage/snapshots",
};

export function localProfiles(count) {
  const prefix = "lab-" + randomUUID().slice(0, 8) + "-";
  return Array.from({ length: count }, (_, i) => prefix + (i % 100 < 10 ? "hot-" + Math.floor(i / 100) : i));
}

export async function provisionLocal(env, plan) {
  const key = env.CONVEX_SELF_HOSTED_ADMIN_KEY;
  if (env.USAGEMAX_LOADTEST_CONFIRM !== "disposable-loopback" || env.CONVEX_SELF_HOSTED_URL !== LOCAL.convex
    || !key || /^(prod|dev|preview|project):/.test(key) || env.CONVEX_DEPLOY_KEY || env.CONVEX_DEPLOYMENT
    || env.USAGEMAX_LOADTEST_URL || env.USAGEMAX_LOADTEST_CREDENTIALS_FILE || env.USAGEMAX_LOADTEST_TOKEN || env.USAGEMAX_LOADTEST_CONVEX_URL) {
    throw new Error("Local mode requires CONFIRM=disposable-loopback, an isolated self-hosted backend on 127.0.0.1:43210/43211 and only its local key.");
  }
  if (!plan.withinHttpBudget) throw new Error("Check the local HTTP budget first.");
  const assignments = localProfiles(plan.scenarios);
  const profiles = [...new Set(assignments)];
  const viewers = profiles.slice(0, 20).map(profile => ({ profile }));
  const clients = new Map();
  let sent = 0, signupRetries = 0;
  const authenticate = (client, profile) => client.setAdminAuth(key, { subject: "user_" + profile, issuer: "https://api.workos.com/" });
  const localFetch = (input, options) => {
    if (new URL(input).origin !== LOCAL.convex || ++sent > plan.localHttpRequests + signupRetries) throw new Error("Local request outside budget.");
    return fetch(input, { ...options, redirect: "error", signal: AbortSignal.timeout(30_000) });
  };
  async function pool(items, task) {
    let next = 0;
    await Promise.all(Array.from({ length: plan.concurrency }, async () => {
      while (next < items.length) {
        const index = next++;
        await task(items[index], index);
      }
    }));
  }
  const collectors = [];
  await pool(profiles, async profile => {
    const client = new ConvexHttpClient(LOCAL.convex, { logger: false, fetch: localFetch });
    authenticate(client, profile);
    for (let attempt = 1; ; attempt++) {
      try {
        const result = await client.mutation("account:ensureProfile", { handle: profile });
        if (!result.created || result.handle !== profile) throw new Error("Expected a new isolated profile.");
        break;
      } catch (error) {
        // A definitive OCC rejection committed nothing. Never replay an ambiguous signup or token issuance.
        if (!String(error).includes("OptimisticConcurrencyControlFailure") || attempt >= plan.attempts
          || signupRetries >= plan.retryBudget) throw error;
        signupRetries++;
        await sleep(100 * attempt);
      }
    }
    clients.set(profile, client);
  });
  // Provision credentials in order within each tenant. This avoids races
  // against the same device quota before the concurrent upload test starts.
  const byProfile = new Map(profiles.map(profile => [profile, []]));
  assignments.forEach((profile, i) => byProfile.get(profile).push(i));
  await pool(profiles, async profile => {
    for (const i of byProfile.get(profile)) {
      const { token } = await clients.get(profile).action("account:createCollector", { name: "loadtest-" + i });
      collectors[i] = { token, deviceId: randomUUID(), profile };
    }
  });
  const days = plan.localMixed ? 90 : 30;
  return {
    authenticate, viewers, collectors, days, signupRetries, requests: () => sent,
    async verify(expected, endDay) {
      let verified = 0;
      await pool(profiles, async profile => {
        // Cross-check every profile using a separate, single-shot dashboard read.
        const { current } = await clients.get(profile).query("personal:dashboard", { days, endDay });
        const target = expected.get(profile);
        if (target && !current.truncated && current.totalTokens === target.tokens && current.costMicros === target.cost) verified++;
      });
      return verified;
    },
  };
}
