import { convexTest } from "convex-test";
import { afterEach, expect, test, vi } from "vitest";
import { api, internal } from "./_generated/api";
import { PRIOR_CLI_VERSION, SUPPORTED_CLI_VERSION } from "./lib";
import schema from "./schema";

const modules = import.meta.glob("./**/*.ts");
const integrity = "sha512-" + "A".repeat(86) + "==";
function metadata(version: string) {
  return {
    name: "usagemax", version, bin: { usagemax: "src/cli.js" },
    dist: { integrity, tarball: `https://registry.npmjs.org/usagemax/-/usagemax-${version}.tgz` },
  };
}
afterEach(() => { vi.unstubAllGlobals(); });

test("production advertises a prepared release only after npm publishes it", async () => {
  const t = convexTest(schema, modules);
  const capabilities = () => t.query(api.public.collectorCapabilities, {});
  expect((await capabilities()).recommendedCliVersion).toBe(PRIOR_CLI_VERSION);
  const fetchRegistry = vi.fn().mockImplementation(async () => Response.json(metadata(SUPPORTED_CLI_VERSION)));
  vi.stubGlobal("fetch", fetchRegistry);
  expect(await t.action(internal.cliRelease.refresh, {})).toBe(SUPPORTED_CLI_VERSION);
  expect(fetchRegistry).toHaveBeenCalledWith("https://registry.npmjs.org/usagemax/latest", expect.objectContaining({ redirect: "error" }));
  expect((await capabilities()).recommendedCliVersion).toBe(SUPPORTED_CLI_VERSION);
  await t.action(internal.cliRelease.refresh, {});
  expect(await t.run(ctx => ctx.db.query("cliReleases").take(2))).toHaveLength(1);
  for (const bad of [{}, metadata("9.9.9"), { ...metadata(PRIOR_CLI_VERSION), dist: { integrity, tarball: "https://example.org" } }]) {
    fetchRegistry.mockResolvedValueOnce(Response.json(bad));
    await expect(t.action(internal.cliRelease.refresh, {})).rejects.toThrow(/metadata/);
  }
  fetchRegistry.mockResolvedValueOnce(new Response(null, { status: 503 }));
  await expect(t.action(internal.cliRelease.refresh, {})).rejects.toThrow(/unavailable/);
  await t.mutation(internal.cliRelease.recordPublished, { version: PRIOR_CLI_VERSION, observedAt: 1, integrity });
  expect((await capabilities()).recommendedCliVersion).toBe(SUPPORTED_CLI_VERSION);
  await t.mutation(internal.cliRelease.recordPublished, { version: PRIOR_CLI_VERSION, observedAt: Date.now() + 100, integrity });
  expect((await capabilities()).recommendedCliVersion).toBe(PRIOR_CLI_VERSION);
});
