import { describe, expect, test } from "vitest";
import { parseOfficialRateCatalog } from "./officialPriceCatalog";
import { verifiedEstimatedCost } from "./verifiedModelPricing";

const openAiSol = "| gpt-5.6-sol | $4.00 | $20.00 | $0.40 | $5.00 | $10.00 | $8.00 | $30.00 | $0.80 | $10.00 | $20.00 |";
const openAiPro = "| gpt-5.2-pro | $21.00 | $168.00 | - |";
const openAiPromotion = "GPT-5.6 Sol’s promotional pricing is available until November 30, 2026.";
const openAiDocument = [
  "# Pricing",
  "Prices per 1M tokens.",
  "### Standard pricing data",
  "| Model | Short context input | Short context output | Short context cached input | Short context 30m write | Short context 12h write | Long context input | Long context output | Long context cached input | Long context 30m write | Long context 12h write |",
  "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |",
  openAiSol,
  "| gpt-5.5 (<272K context length) | $5.00 | $30.00 | $0.50 | - | - | $10.00 | $45.00 | $1.00 | - | - |",
  "",
  "| Model | Input | Output | Cached input |",
  "| --- | --- | --- | --- |",
  openAiPro,
  "| gpt-5.4-mini | $0.75 | $4.50 | $0.075 |",
  "",
  "### Batch pricing data",
  "| Model | Input | Output | Cached input |",
  "| --- | --- | --- | --- |",
  "| gpt-5.4-mini | $0.375 | $2.25 | $0.0375 |",
  "",
  "Short context: ≤272K input tokens. Long context: >272K input tokens.",
  openAiPromotion,
].join("\n");

const anthropicHaikuShort = "| Claude Haiku 5.5 (for prompts up to 100,000 tokens) | $0.10 / MTok | $0.125 / MTok | $0.20 / MTok | $0.01 / MTok | $0.50 / MTok |";
const anthropicHaikuLong = "| Claude Haiku 5.5 (for prompts over 100,000 tokens) | $0.50 / MTok | $0.625 / MTok | $1 / MTok | $0.05 / MTok | $2.50 / MTok |";
const anthropicDocument = [
  "# Pricing",
  "All prices are in USD.",
  "## Model pricing",
  "| Model | Base input tokens | 5m cache writes | 1h cache writes | Cache hits and refreshes | Output tokens |",
  "| :---- | :---- | :---- | :---- | :---- | :---- |",
  "| Claude Mythos 5.2 ([limited availability](https://support.claude.com/en/articles/14604842)) | $8 / MTok | $10 / MTok | $16 / MTok | $0.20 / MTok<sup>1</sup> | $40 / MTok |",
  "| Claude Sonnet 4.5 | $3 / MTok | $3.75 / MTok | $6 / MTok | $0.30 / MTok | $15 / MTok |",
  "| Claude Opus 4 ([retired, except on Claude Models on Google Cloud (Google managed)](https://platform.claude.com/docs/en/about-claude/model-deprecations)) | $15 / MTok | $18.75 / MTok | $30 / MTok | $1.50 / MTok | $75 / MTok |",
  anthropicHaikuLong,
  anthropicHaikuShort,
  "",
  "## Cloud platform pricing",
  "| Model | Base input tokens | 5m cache writes | 1h cache writes | Cache hits and refreshes | Output tokens |",
  "| :---- | :---- | :---- | :---- | :---- | :---- |",
  "| Claude Sonnet 4.5 | $9 / MTok | $9 / MTok | $9 / MTok | $9 / MTok | $9 / MTok |",
].join("\n");

describe("official OpenAI pricing", () => {
  test("stops at the next pricing tab even when Fast and Ultrafast precede Batch", () => {
    const speed = [
      "### Fast pricing data",
      "| Model | Input | Output | Cached input |", "| --- | --- | --- | --- |",
      "| gpt-5.4-mini | $1.50 | $9.00 | $0.15 |",
      "### Ultrafast pricing data",
      "| Model | Input | Output | Cached input |", "| --- | --- | --- | --- |",
      "| gpt-5.4-mini | $3.00 | $18.00 | $0.30 |",
      "### Batch pricing data",
    ].join("\n");
    const updated = openAiDocument.replace("### Batch pricing data", speed);
    expect(parseOfficialRateCatalog("openai", updated)).toEqual(parseOfficialRateCatalog("openai", openAiDocument));
    const incomplete = updated.slice(0, updated.indexOf("| Model | Input |")) + updated.slice(updated.indexOf("### Fast pricing data"));
    expect(() => parseOfficialRateCatalog("openai", incomplete)).toThrow("INVALID_OFFICIAL_PRICE_CATALOG");
  });

  test("caps all listed promotional categories including newly discovered model IDs", () => {
    const document = [
      openAiDocument, "Specialized models", "Standard",
      "| Category | Model | Input | Output | Cached input | 30m write | 12h write |",
      "| --- | --- | --- | --- | --- | --- | --- |",
      '| <a id="health"></a>Healthcare model configurations | gpt-8-astra-healthcare (short context) | $7 | $33 | $0.3 | - | - |',
      "| Healthcare model configurations | gpt-8-astra-healthcare (long context) | $14 | $66 | $0.6 | - | - |",
      "| Legal model configurations | gpt-8-astra-law | $7 | $33 | $0.3 | - | - |",
      "For GPT-8 Astra for Law, and the Healthcare model configurations listed here, promotional pricing is available at least through February 20, 2027.",
      "Fast",
    ].join("\n");
    const models = parseOfficialRateCatalog("openai", document).filter(m => m.model.startsWith("gpt-8"));
    expect(models.map(m => m.through)).toEqual(["2027-02-19", "2027-02-19"]);
  });

  test("uses both Standard tables without importing a cheaper service tier", () => {
    const rows = parseOfficialRateCatalog("openai", openAiDocument);
    expect(rows.map(({ model }) => model)).toEqual(["gpt-5.2-pro", "gpt-5.4-mini", "gpt-5.5", "gpt-5.6-sol"]);
    expect(rows[0].standard.cacheRead).toBeNull();
    expect(rows[1].standard).toEqual({ input: 0.75, output: 4.5, cacheRead: 0.075 });
    expect(rows[2].context).toEqual({ shortMax: 272_000, long: { input: 10, output: 45, cacheRead: 1 } });
    expect(rows[3]).toEqual({
      model: "gpt-5.6-sol",
      through: "2026-11-29",
      standard: { input: 4, output: 20, cacheRead: 0.4, cacheWrite: { "30m": 5, "12h": 10 } },
      context: {
        shortMax: 272_000,
        long: { input: 8, output: 30, cacheRead: 0.8, cacheWrite: { "30m": 10, "12h": 20 } },
      },
    });
  });

  test("includes specialized Standard rates, promotion dates, and explicitly unpriced long tiers", () => {
    const specialized = [
      "Specialized models",
      "Standard",
      "| Category | Model | Input | Output | Cached input | 30m write | 12h write |",
      "| --- | --- | --- | --- | --- | --- | --- |",
      "| Legal model configurations | gpt-6.2-astra-law (short context) | $8.00 | $40.00 | $0.40 | $10.00 | $20.00 |",
      "| Legal model configurations | gpt-6.2-astra-law (long context) | $16.00 | $60.00 | $0.80 | $20.00 | $40.00 |",
      "| Legal model configurations | gpt-6-astra-law (short context) | $10.00 | $50.00 | $1.00 | - | - |",
      "| Legal model configurations | gpt-6-astra-law (long context) | - | - | - | - | - |",
      "| Codex | gpt-5.3-codex | $1.75 | $14.00 | $0.175 | - | - |",
      "",
      "GPT-6 Astra for Law and GPT-6.2 Astra for Law promotional pricing is available at least through December 31, 2026.",
      "Fast",
      "| Category | Model | Input | Output | Cached input |",
      "| --- | --- | --- | --- | --- |",
      "| Codex | gpt-5.3-codex | $3.50 | $28.00 | $0.35 |",
    ].join("\n");
    const rows = parseOfficialRateCatalog("openai", openAiDocument + "\n" + specialized);
    expect(rows.find(({ model }) => model === "gpt-5.3-codex")?.standard.input).toBe(1.75);
    expect(rows.find(({ model }) => model === "gpt-6.2-astra-law")).toMatchObject({
      through: "2026-12-30", context: { shortMax: 272_000, long: { input: 16, output: 60 } },
    });
    const entry = rows.find(({ model }) => model === "gpt-6-astra-law")!;
    expect(entry.context).toEqual({ shortMax: 272_000, long: null });
    const card = { ...entry, from: "2026-11-24", pricingSource: "official", pricingVersion: "fixture" };
    const quote = (tokens: number) => verifiedEstimatedCost({
      model: entry.model, provider: "openai", day: card.from, costBasis: "estimated",
      evidence: { standardGlobalText: true, singleRequest: true },
      inputTokens: tokens, outputTokens: 0, cacheReadTokens: 0, totalTokens: tokens,
    }, card);
    expect(quote(10)?.costMicros).toBe(100);
    expect(quote(272_001)).toBeNull();
  });

  test("keeps a known promotion bounded if the note disappears, until the rate changes", () => {
    const withoutNotice = openAiDocument.replace(openAiPromotion, "");
    expect(parseOfficialRateCatalog("openai", withoutNotice).find(({ model }) => model === "gpt-5.6-sol")?.through)
      .toBe("2026-11-29");
    const superseded = withoutNotice.replace("| gpt-5.6-sol | $4.00", "| gpt-5.6-sol | $5.00");
    expect(parseOfficialRateCatalog("openai", superseded).find(({ model }) => model === "gpt-5.6-sol")?.through)
      .toBeUndefined();
  });

  test.each([
    "",
    openAiDocument.replace("### Batch pricing data", ""),
    openAiDocument.replace("Short context: ≤272K input tokens. Long context: >272K input tokens.", ""),
    openAiDocument.replace("Cached input |", "Discounted amount |"),
    openAiDocument.replace(openAiPro, openAiPro + "\n" + openAiPro),
    openAiDocument.replace("$0.075", "€0.075"),
    openAiDocument.replace("$0.075 |", "$0.075"),
    openAiDocument.replace("November 30, 2026", "November 31, 2026"),
  ])("rejects incomplete, duplicate or invalid source %#", (document) => {
    expect(() => parseOfficialRateCatalog("openai", document)).toThrow("INVALID_OFFICIAL_PRICE_CATALOG");
  });
});

describe("official Grok pricing", () => {
  const document = [
    "All prices are in USD.", "### Text API Pricing",
    "| Model | Context | Input / 1M tokens | Cached input / 1M tokens | Output / 1M tokens |",
    "| --- | --- | --- | --- | --- |",
    "| grok-4.7 (< 200k prompt tokens) | 500k | $2 | $0.50 | $6 |",
    "| grok-4.7 (≥ 200k prompt tokens) | 500k | $4 | $1 | $12 |",
    "| grok-5 | 500k | $1 | $0.50 | $4 |",
    "### Image & Video Pricing", "| grok-imagine-image | $0.02 / image |",
  ].join("\n");
  test("charges the higher tier starting with the threshold itself", () => {
    expect(parseOfficialRateCatalog("xai", document)).toEqual([
      {
        model: "grok-4.7", standard: { input: 2, output: 6, cacheRead: 0.5 },
        context: { shortMax: 199999, long: { input: 4, output: 12, cacheRead: 1 } },
      },
      { model: "grok-5", standard: { input: 1, output: 4, cacheRead: 0.5 } },
    ]);
  });
  test.each([
    document.replace("≥ 200k", "≥ 300k"),
    document.replace("≥ 200k", "> 200k"),
    document.replace(/\| grok-4.7 \(≥[^\n]*\n/, ""),
    document.replace("Cached input / 1M", "Input / 1M"),
  ])("rejects conflicting or incomplete Grok pricing %#", value => {
    expect(() => parseOfficialRateCatalog("xai", value)).toThrow("INVALID_OFFICIAL_PRICE_CATALOG");
  });
});

describe("official Devin pricing", () => {
  const flash = "SWE-2 Flash is free on some plans. On Free (Medium only) and trial plans, it costs $0.10 per million input tokens, $0.01 per million cache reads, $0.125 per million cache writes, and $0.50 per million output tokens.";
  const list = "SWE-2 is free on some plans. After the $0.50/1M input trial, list pricing ($3/1M input, $15/1M output, $0.30/1M cache reads) applies.";
  const document = [
    "[tab] Self-serve", "[!NOTE] " + flash, "> " + list,
    "> SWE-2.1 is free during trial and then uses list pricing ($2/1M input, $10/1M output, $0.2/1M cache reads).",
    "[tab] Enterprise (ACUs)", list.replace("$3/1M", "$9/1M"),
    "SWE-2.1 Ultrafast runs the same model at higher speed and costs $5 per million input tokens, $25 per million output tokens, and $0.50 per million cache reads.",
  ].map(line => "\\> " + line.replaceAll("[", "\\[").replaceAll("$", "\\$")).join("\r\n");
  test("extracts regular amounts from escaped notes while keeping speed variants separate", () => {
    expect(parseOfficialRateCatalog("cognition", document)).toEqual([
      { model: "swe-2.0", standard: { input: 3, output: 15, cacheRead: 0.3, flatCacheWrite: 0 } },
      { model: "swe-2.0-flash", standard: { input: 0.1, output: 0.5, cacheRead: 0.01, flatCacheWrite: 0.125 } },
      { model: "swe-2.1", standard: { input: 2, output: 10, cacheRead: 0.2, flatCacheWrite: 0 } },
      { model: "swe-2.1-ultrafast", standard: { input: 5, output: 25, cacheRead: 0.5 } },
    ]);
  });
  test.each([
    document.replace("list pricing", "trial pricing"),
    document.replace("per million cache writes", "per thousand cache writes"),
    document.replace("Self-serve", "Legacy"),
    document.replace("SWE-2.1 is", "SWE-2 is"),
    document.replace("cache reads)", "cache hits)"),
  ])("never falls back to a trial or enterprise amount %#", value => {
    expect(() => parseOfficialRateCatalog("cognition", value)).toThrow("INVALID_OFFICIAL_PRICE_CATALOG");
  });
});

describe("official Google Gemini pricing", () => {
  function document(input: string, output: string, cache: string) {
    const model = "gemini-5-argon";
    return [
      "# Gemini Developer API pricing", '## Gemini 5 Argon  {% id="' + model + '" %}',
      "[`" + model + "`](/docs/models/" + model + ")",
      '{% tab title="Standard" %}', "{% table %}",
      "* Feature", "* Free Tier", "* Paid Tier, per 1M tokens in USD",
      "---", "* Input price", "* Free of charge", "* " + input,
      "---", "* Output price (including thinking tokens)", "* Free of charge", "* " + output,
      "---", "* Context caching price", "* Not available", "* " + cache,
      "{% /table %}", "{% /tab %}",
      '{% tab title="Batch" %}', "{% table %}", "* $0.01", "{% /table %}", "{% /tab %}",
      '## Gemini 5 Flash Image {% id="gemini-5-flash-image" %}',
    ].join("\n");
  }
  test("extracts text rates without charging for audio, cache storage or the Batch tier", () => {
    const markdown = document("$0.50 (text / image / video)\n$1 (audio)", "$3", "$0.05\n$1 / 1,000,000 tokens per hour (storage price)");
    expect(parseOfficialRateCatalog("google", markdown)).toEqual([
      { model: "gemini-5-argon", standard: { input: 0.5, output: 3, cacheRead: 0.05 } },
    ]);
  });
  test("validates consistent short and long prompt prices", () => {
    const price = (short: string, long: string) => short + ", prompts <= 200k tokens\n" + long + ", prompts > 200k tokens";
    const markdown = document(price("$2", "$4"), price("$12", "$18"), price("$0.20", "$0.40"));
    expect(parseOfficialRateCatalog("google", markdown)[0].context)
      .toEqual({ shortMax: 200000, long: { input: 4, output: 18, cacheRead: 0.4 } });
    expect(() => parseOfficialRateCatalog("google", markdown.replace("200k", "100k"))).toThrow("INVALID_OFFICIAL_PRICE_CATALOG");
  });
  test("switches complete scheduled prices by effective day", () => {
    const price = (early: string, late: string) => early + " through December 31, 2026.\n" + late + " starting January 1, 2027.";
    const markdown = document(price("$0.75", "$1.50"), price("$3.75", "$7.50"), price("$0.075", "$0.15"));
    expect(parseOfficialRateCatalog("google", markdown, "2026-12-13")[0]).toMatchObject({
      standard: { input: 0.75, output: 3.75, cacheRead: 0.075 }, through: "2026-12-30",
    });
    expect(parseOfficialRateCatalog("google", markdown, "2027-01-01")[0]).toEqual({
      model: "gemini-5-argon", standard: { input: 1.5, output: 7.5, cacheRead: 0.15 },
    });
    expect(() => parseOfficialRateCatalog("google", markdown.replace("January 1", "January 2"))).toThrow("INVALID_OFFICIAL_PRICE_CATALOG");
    expect(() => parseOfficialRateCatalog("google", markdown, "2027-02-30")).toThrow("INVALID_OFFICIAL_PRICE_CATALOG");
  });
  test.each([
    document("$1", "$2", "$3").replace("1M tokens", "1K tokens"),
    document("$1", "$2", "$3").replace("Standard", "Priority"),
    document("$1", "$2", "$3").replace("/docs/models/gemini-5-argon", "/docs/models/gemini-5-other"),
    document("$1 (audio)", "$2", "$3"),
    document("$1", "$2", "$3 through a promotional window"),
  ])("rejects unverified Gemini pricing %#", value => {
    expect(() => parseOfficialRateCatalog("google", value)).toThrow("INVALID_OFFICIAL_PRICE_CATALOG");
  });
});

describe("official Anthropic pricing", () => {
  test("maps pinned model IDs, pairs prompt tiers, and skips retired/cloud rows", () => {
    const rows = parseOfficialRateCatalog("anthropic", anthropicDocument.replaceAll("\n", "\r\n"));
    expect(rows).toEqual([
      {
        model: "claude-haiku-5-5",
        standard: { input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: { "5m": 0.125, "1h": 0.2 } },
        context: {
          shortMax: 100_000,
          long: { input: 0.5, output: 2.5, cacheRead: 0.05, cacheWrite: { "5m": 0.625, "1h": 1 } },
        },
      },
      {
        model: "claude-mythos-5-2",
        standard: { input: 8, output: 40, cacheRead: 0.2, cacheWrite: { "5m": 10, "1h": 16 } },
      },
      {
        model: "claude-sonnet-4-5-20250929",
        standard: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: { "5m": 3.75, "1h": 6 } },
        through: "2026-11-29",
      },
    ]);
  });

  test.each([
    anthropicDocument.replace("## Cloud platform pricing", ""),
    anthropicDocument.replace("All prices are in USD.", "All prices are in EUR."),
    anthropicDocument.replace(anthropicHaikuShort, ""),
    anthropicDocument.replace(anthropicHaikuLong, anthropicHaikuLong.replace("100,000", "200,000")),
    anthropicDocument.replace(anthropicHaikuShort, anthropicHaikuShort + "\n" + anthropicHaikuShort),
    anthropicDocument.replace("$8 / MTok", "$8 / KTok"),
  ])("rejects incomplete, duplicate or invalid source %#", (document) => {
    expect(() => parseOfficialRateCatalog("anthropic", document)).toThrow("INVALID_OFFICIAL_PRICE_CATALOG");
  });
});
