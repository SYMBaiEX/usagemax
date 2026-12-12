import { convexTest } from "convex-test";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { internal } from "./_generated/api";
import { PRICING_MAX_AGE_MS } from "./lib";
import { officialPricingSources } from "./officialPriceCatalog";
import { officialCatalogForDay, officialRateCard } from "./officialPricingLookup";
import { catalogProviders, primaryProviders } from "./officialPricingSchema";
import { readPricingFeeds } from "./pricingFeeds";
import schema from "./schema";
import { automaticSnapshotPrice } from "./snapshotPricing";
import { supplementalRates, supplementalUrl } from "./supplementalPriceCatalog";

const modules = import.meta.glob("./**/*.ts");
const observedAt = Date.parse("2026-12-12T04:11:00Z");
const effectiveDay = "2026-12-13";
const refresh = internal.refreshOfficialPricing.refresh;
const { recordFailure, recordObservation, retryDue, status } = internal.officialPricing;
const cost = { input: 0.1, output: 0.5 };
const standard = { ...cost, cacheRead: null };
const text = { input: ["text"], output: ["text"] };

function entry(id: string, ...names: string[]) {
  const models = Object.fromEntries(names.map(key => [key, { id: key, modalities: text, cost }]));
  return { id, models };
}

function markdown(body: BodyInit, headers = {}) {
  return new Response(body, { headers: { "content-type": "text/markdown; charset=utf-8", ...headers } });
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("supplemental catalog", () => {
  test.each([
    ["moonshot", "moonshotai"], ["fireworks", "fireworks-ai"], ["together", "togetherai"],
  ] as const)("reads %s through its registry alias and sorts exact model IDs", (provider, id) => {
    expect(supplementalRates({ [id]: entry(id, "org/new-v2:fast", "abc") }, provider)).toEqual([
      { model: "abc", standard }, { model: "org/new-v2:fast", standard },
    ]);
  });

  test("preserves cache pricing and an explicit context threshold alongside legacy data", () => {
    const tier = { type: "context", size: 128_000 };
    const model = {
      id: "tiered", modalities: text,
      cost: {
        ...cost, reasoning: cost.output, cache_read: 0.0001, cache_write: 0,
        tiers: [{ input: 1, output: 4, cache_read: 0.01, cache_write: 1.2, tier }],
        context_over_200k: { input: 2, output: 8 },
      },
    };
    expect(supplementalRates({ groq: { id: "groq", models: { tiered: model } } }, "groq")).toEqual([{
      model: "tiered", standard: { ...cost, cacheRead: 0.0001, flatCacheWrite: 0 },
      context: { shortMax: 128_000, long: { input: 1, output: 4, cacheRead: 0.01, flatCacheWrite: 1.2 } },
    }]);
  });

  test("skips unsupported rows independently without inventing a flat text price", () => {
    const invalid = [
      { id: "different" }, { status: "deprecated" }, { modalities: { ...text, output: ["text", "image"] } },
      { modalities: { ...text, input: ["audio"] } },
      ...[
        { input: 0 }, { output: "1" }, { input: 0.00001 }, { input: 10_001 }, { output: Infinity },
        { cache_read: -1 }, { cache_write: null }, { reasoning: 1 }, { audio: 1 }, { context_over_200k: cost },
        { tiers: [] }, { tiers: [{ ...cost, tier: { type: "context", size: -1 } }] },
        { tiers: [{ ...cost, tier: { type: "time", size: 1 } }] },
      ].map(modifier => ({ cost: { ...cost, ...modifier } })),
    ];
    const models = {
      ...entry("groq", "valid", "bad id", "x".repeat(121)).models,
      ...Object.fromEntries(invalid.map((row, i) => ["m" + i, { id: "m" + i, modalities: text, cost, ...row }])),
    };
    expect(supplementalRates({ groq: { id: "groq", models } }, "groq")).toEqual([{ model: "valid", standard }]);
  });

  test("rejects missing, mismatched, empty or oversized providers", () => {
    for (const groq of [null, entry("other", "model"), entry("groq")]) {
      expect(() => supplementalRates({ groq }, "groq")).toThrow("INVALID_REGISTRY");
    }
    const groq = entry("groq", ...Array.from({ length: 1_001 }, (_, i) => "m" + i));
    expect(() => supplementalRates({ groq }, "groq")).toThrow("INVALID_REGISTRY_SIZE");
  });
});

describe("pricing feed requests", () => {
  test("fetches at most one document per official site and one shared registry per refresh", async () => {
    const fetchMock = vi.fn<typeof fetch>(async url => url === supplementalUrl
      ? Response.json({ groq: entry("groq", "new-model"), moonshotai: entry("moonshotai", "other") })
      : markdown("# Table missing"));
    vi.stubGlobal("fetch", fetchMock);
    const results = await readPricingFeeds([...catalogProviders, "groq", "openai"], effectiveDay);
    expect(results.map(row => row.provider)).toEqual(catalogProviders);
    expect(results).toContainEqual({ provider: "groq", models: [{ model: "new-model", standard }] });
    expect(results).toContainEqual({ provider: "moonshot", models: [{ model: "other", standard }] });
    expect(results).toContainEqual({ provider: "deepseek", error: "invalid_source" });
    expect(fetchMock).toHaveBeenCalledTimes(primaryProviders.length + 1);
    for (const url of [...primaryProviders.map(p => officialPricingSources[p].markdownUrl), supplementalUrl]) {
      expect(fetchMock).toHaveBeenCalledWith(url, expect.objectContaining({
        redirect: "error", signal: expect.any(AbortSignal),
        headers: { accept: url === supplementalUrl ? "application/json" : "text/markdown" },
      }));
    }
  });

  test.each([
    ["invalid_source", () => new Response("{", { headers: { "content-type": "application/json" } })],
    ["source_unavailable", () => new Response("rate limited", { status: 429 })],
    ["source_unavailable", () => new Response("HTML", { headers: { "content-type": "text/html" } })],
    ["source_unavailable", () => Response.json({}, { headers: { "content-length": String(14 * 1024 * 1024 + 1) } })],
    ["source_unavailable", () => { throw new Error("timeout"); }],
  ] as const)("classifies shared registry failures once per run (%#)", async (error, response) => {
    const fetchMock = vi.fn(async () => response());
    vi.stubGlobal("fetch", fetchMock);
    expect(await readPricingFeeds(["groq", "mistral"], effectiveDay)).toEqual([
      { provider: "groq", error }, { provider: "mistral", error },
    ]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  test("stops an oversized stream even with a false content length and rejects invalid UTF-8", async () => {
    const cancel = vi.fn();
    const body = new ReadableStream({
      pull(controller) { controller.enqueue(new Uint8Array(128_001)); }, cancel,
    });
    vi.stubGlobal("fetch", vi.fn<typeof fetch>()
      .mockResolvedValueOnce(markdown(body, { "content-length": "1" }))
      .mockResolvedValueOnce(markdown(new Uint8Array([0xff]))));
    expect(await readPricingFeeds(["openai", "anthropic"], effectiveDay)).toEqual([
      { provider: "openai", error: "source_unavailable" }, { provider: "anthropic", error: "source_unavailable" },
    ]);
    expect(cancel).toHaveBeenCalledOnce();
  });
});

describe("automated pricing refresh", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(observedAt);
    vi.spyOn(console, "warn").mockImplementation(() => {});
  });

  test("isolates bad feeds, publishes discovered rates and renews unchanged catalogs without rewriting", async () => {
    const t = convexTest(schema, modules);
    const grok = [
      "All prices are in USD.", "### Text API Pricing",
      "| Model | Context | Input / 1M tokens | Cached input / 1M tokens | Output / 1M tokens |",
      "| --- | --- | --- | --- | --- |", "| grok-5 | 500k | $1 | $0.50 | $4 |", "### Image & Video Pricing",
    ].join("\n");
    vi.stubGlobal("fetch", vi.fn<typeof fetch>(async url => {
      if (url === supplementalUrl) return Response.json({ moonshotai: entry("moonshotai", "new-model") });
      if (url === officialPricingSources.xai.markdownUrl) return markdown(grok);
      if (url === officialPricingSources.openai.markdownUrl) return markdown("Missing price table");
      throw new Error("network offline");
    }));
    expect(await t.action(refresh, { providers: ["xai", "openai", "google", "moonshot"] })).toEqual([
      { provider: "xai", changed: true, modelCount: 1 },
      { provider: "openai", changed: false, error: "invalid_source" },
      { provider: "google", changed: false, error: "source_unavailable" },
      { provider: "moonshot", changed: true, modelCount: 1 },
    ]);
    const catalogs = () => t.run(ctx => ctx.db.query("officialPricingCatalogs").take(3));
    const saved = await catalogs();
    expect(saved).toHaveLength(2);
    const lookup = () => t.run(ctx => officialCatalogForDay(ctx, "moonshot", effectiveDay, Date.now()));
    vi.setSystemTime(observedAt + PRICING_MAX_AGE_MS + 1);
    expect(await lookup()).toBeNull();
    expect(await t.action(refresh, { providers: ["xai", "moonshot"] })).toEqual([
      { provider: "xai", changed: false, modelCount: 1 },
      { provider: "moonshot", changed: false, modelCount: 1 },
    ]);
    expect(await catalogs()).toEqual(saved);
    const card = officialRateCard(await lookup(), "moonshotai/new-model", effectiveDay);
    expect(card).toMatchObject({
      standard, pricingSource: supplementalUrl, pricingVersion: expect.stringMatching(/^models-dev-v1:moonshot:2026-12-13:[a-f0-9]{16}$/),
    });
    const snapshot = {
      source: "opencode", provider: "moonshot", model: "moonshotai/new-model", day: effectiveDay,
      pricingVersion: "ccusage@20.1.0:bundled:direct-v1", costBasis: "unknown" as const, costMicros: 0,
      inputTokens: 100, outputTokens: 40, cacheReadTokens: 0, cacheWriteTokens: 0,
      reasoningTokens: 0, unclassifiedTokens: 0, totalTokens: 140,
    };
    expect(automaticSnapshotPrice(snapshot, card)).toMatchObject({
      costBasis: "estimated", costMicros: 30, pricingSource: supplementalUrl,
    });
    expect(automaticSnapshotPrice({ ...snapshot, model: "new-model" }, card)).toBeNull();
    expect(automaticSnapshotPrice({ ...snapshot, costBasis: "reported" }, card)).toBeNull();
  });

  test("rejects duplicate model IDs before publishing a new provider", async () => {
    const t = convexTest(schema, modules);
    const model = { model: "duplicate", standard };
    await expect(t.mutation(recordObservation, {
      provider: "groq", observedAt, revision: "a".repeat(64), models: [model, model],
    })).rejects.toThrow("INVALID_PRICING_OBSERVATION");
    expect(await t.query(status, {})).toEqual([]);
    expect(await t.run(ctx => ctx.db.query("officialPricingCatalogs").first())).toBeNull();
  });

  test("rejects a truncated feed without erasing good rates and ignores out-of-order writes", async () => {
    const t = convexTest(schema, modules);
    const provider = "groq";
    const run = async (at: number, ...models: string[]) => {
      vi.setSystemTime(at);
      vi.stubGlobal("fetch", async () => Response.json({ groq: entry(provider, ...models) }));
      return t.action(refresh, { providers: [provider] });
    };
    await run(observedAt, "a", "b", "c", "d");
    const catalog = () => t.run(ctx => ctx.db.query("officialPricingCatalogs").unique());
    const saved = await catalog();
    expect(await run(observedAt + 2, "a", "b")).toEqual([{ provider, error: "invalid_source", changed: false }]);
    expect(await t.mutation(recordObservation, {
      provider, revision: "b".repeat(64), observedAt: observedAt + 1, models: saved!.models,
    })).toBe(false);
    expect(await catalog()).toEqual(saved);
    expect(await t.query(status, {})).toMatchObject([{
      provider, lastSuccessAt: observedAt, lastCheckAt: observedAt + 2, modelCount: 4, lastError: "invalid_source", failures: 1,
    }]);
    expect(await run(observedAt + 3, "a", "b", "c")).toEqual([{ provider, modelCount: 3, changed: true }]);
    await t.mutation(recordFailure, { provider, observedAt: observedAt + 3, reason: "invalid_source" });
    expect(await t.query(status, {})).toEqual([{
      provider, lastSuccessAt: observedAt + 3, lastCheckAt: observedAt + 3, modelCount: 3, effectiveDay,
    }]);
    expect(await catalog()).toMatchObject({ _id: saved!._id, models: saved!.models.slice(0, 3) });
  });

  test("batches only due providers at the sweep, then clears retries after success", async () => {
    const t = convexTest(schema, modules);
    const fetchMock = vi.fn(async () => Response.json({ groq: entry("groq", "a"), mistral: entry("mistral", "b") }));
    vi.stubGlobal("fetch", fetchMock);
    for (const provider of ["groq", "mistral", "google"] as const) {
      await t.mutation(recordFailure, {
        provider, observedAt: observedAt + (provider === "google" ? 16 * 60_000 : 0), reason: "source_unavailable",
      });
    }
    const jobs = () => t.run(ctx => ctx.db.system.query("_scheduled_functions").take(2));
    const due = Date.parse("2026-12-12T04:41:00Z");
    vi.setSystemTime(due - 1);
    await t.mutation(retryDue, {});
    expect(await jobs()).toEqual([]);
    vi.setSystemTime(due);
    await t.mutation(retryDue, {});
    expect(await jobs()).toMatchObject([{ name: "refreshOfficialPricing:refresh", args: [{ providers: ["groq", "mistral"] }] }]);
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(await t.query(status, {})).toMatchObject([
      { provider: "google", failures: 1, nextRetryAt: due + 3_600_000 },
      { provider: "mistral", lastSuccessAt: due }, { provider: "groq", lastSuccessAt: due },
    ]);
    await t.mutation(retryDue, {});
    expect(await jobs()).toHaveLength(1);
  });

  test("backs off for three retries and then defers to the regular schedule", async () => {
    const t = convexTest(schema, modules);
    const times = ["04:11", "04:41", "06:41", "10:41", "22:11"].map(time => Date.parse("2026-12-12T" + time + ":00Z"));
    for (const [i, at] of times.entries()) {
      await t.mutation(recordFailure, { provider: "google", observedAt: at, reason: "source_unavailable" });
      const [health] = await t.query(status, {});
      expect(health.failures).toBe(Math.min(i + 1, 4));
      expect(health.nextRetryAt).toBe(i < 3 ? times[i + 1] : undefined);
    }
  });
});
