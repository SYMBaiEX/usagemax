import { convexTest } from "convex-test";
import { expect, test } from "vitest";
import { api } from "./_generated/api";
import { catalogProviders, supplementalProviders } from "./officialPricingSchema";
import schema from "./schema";

const modules = import.meta.glob("./**/*.ts");
const owner = { issuer: "https://api.workos.com/", subject: "user_owner", role: "owner", org_id: "org_coverage" };

test("catalog health follows the finance permission of the selected workspace", async () => {
  const t = convexTest(schema, modules);
  await expect(t.query(api.modelCoverage.catalogs, {})).rejects.toThrow("AUTH_REQUIRED");
  const org = t.withIdentity(owner);
  await org.mutation(api.account.ensureProfile, { handle: "coverage-team" });
  const member = t.withIdentity({ ...owner, subject: "user_member", role: "member" });
  await member.mutation(api.workspaces.bootstrap, {});
  await expect(member.query(api.modelCoverage.catalogs, {})).rejects.toThrow("FORBIDDEN");
  expect(await org.query(api.modelCoverage.catalogs, {})).toEqual(catalogProviders.map(provider => ({
    provider, supplemental: supplementalProviders.some(key => key === provider),
  })));
});

test("reports the previous successful catalog even during a failed refresh without exposing the rates", async () => {
  const t = convexTest(schema, modules);
  const org = t.withIdentity(owner);
  await org.mutation(api.account.ensureProfile, { handle: "coverage-check" });
  const status = {
    provider: "openai" as const, modelCount: 16, lastCheckAt: 2000, lastSuccessAt: 1000,
    lastError: "invalid_source" as const, nextRetryAt: 3000,
  };
  await t.run(ctx => ctx.db.insert("officialPricingHealth", status));
  const catalogs = await org.query(api.modelCoverage.catalogs, {});
  expect(catalogs.find(row => row.provider === status.provider)).toEqual({ ...status, supplemental: false });
});
