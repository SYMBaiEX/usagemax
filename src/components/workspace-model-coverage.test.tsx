// @vitest-environment node
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, test, vi } from "vitest";
import { PRICING_MAX_AGE_MS } from "../../convex/lib";
import { CatalogHealth, ModelCoverage, ReviewModels, summarizeCoverage } from "./workspace-model-coverage";

const query = vi.hoisted(() => vi.fn());
vi.mock("convex/react", () => ({ useQueries: query }));

const devin = { model: "swe-2.1", source: "devin", provider: "cognition", sourceLabel: "Devin CLI / Local", costMicros: 0 };
const rows = [
  { ...devin, costBasis: "reported" as const },
  { ...devin, costBasis: "unknown" as const },
  { ...devin, model: "priced-at-zero", costBasis: "estimated" as const },
  { ...devin, model: "priced-unknown", costMicros: 150, costBasis: "unknown" as const },
  { ...devin, model: "legacy" },
  { ...devin, model: "partial", costBasis: "mixed" as const, costMicros: 500 },
];

afterEach(() => {
  query.mockReset();
  vi.useRealTimers();
});

test("labels loaded coverage without reading catalog health until expanded", () => {
  const html = renderToStaticMarkup(<ModelCoverage rows={rows} more onFilter={vi.fn()} />);
  expect(html).toContain("4 of 6 loaded rows with costs");
  expect(html).toContain("Review coverage");
  expect(query).not.toHaveBeenCalled();
});

test("distinguishes missing prices, mixed evidence and amounts with no basis, grouping by provider and source", () => {
  const { priced, review } = summarizeCoverage([
    ...rows,
    { ...devin, source: "other", sourceLabel: "other" },
    { ...devin, provider: "other" },
  ]);
  expect(priced).toBe(4);
  expect(review).toHaveLength(6);
  expect(review.filter(item => item.model === devin.model)).toHaveLength(3);
  const html = renderToStaticMarkup(<ReviewModels models={summarizeCoverage(rows).review} onFilter={vi.fn()} />);
  expect(html).toContain("1 of 2 rows unpriced");
  expect(html).toContain("Mixed basis");
  expect(html).toContain("Unknown basis");
  expect(html).toContain("Filter history by swe-2.1 and Devin CLI / Local");
  expect(html).not.toContain("priced-at-zero");
});

test("flags legacy unattributed estimates without discarding a reported zero", () => {
  const { priced, review } = summarizeCoverage([
    { ...devin, model: "unattributed", costBasis: "estimated" },
    { ...devin, model: "unattributed", costBasis: "reported" },
    { ...devin, model: "mixed", costBasis: "estimated", costMicros: 100 },
  ]);
  expect(priced).toBe(2);
  const html = renderToStaticMarkup(<ReviewModels models={review} onFilter={vi.fn()} />);
  expect(html).toContain("Model not identified");
  expect(html).toContain("1 of 2 rows unpriced");
});

test("catalogs distinguish new, current, failed and stale data, including scheduled retry times", () => {
  const now = Date.parse("2026-12-12T12:00:00Z");
  vi.useFakeTimers();
  vi.setSystemTime(now);
  query.mockReturnValue({ catalogs: [
    { provider: "openai", supplemental: false, lastSuccessAt: now, modelCount: 27 },
    { provider: "cognition", supplemental: false },
    { provider: "anthropic", supplemental: false, lastSuccessAt: now - PRICING_MAX_AGE_MS - 1 },
    { provider: "deepseek", supplemental: true, lastCheckAt: now, lastSuccessAt: now - 1000,
      lastError: "invalid_source", nextRetryAt: now + 60000, modelCount: 4 },
  ] });
  const html = renderToStaticMarkup(<CatalogHealth />);
  expect(html).toContain("every 6 hours and models.dev daily");
  expect(html).toContain("next UTC day");
  expect(html).toContain("Provider price lists");
  expect(html).toContain("1 of 3 current");
  expect(html).toContain("OpenAI");
  expect(html).toContain("27 models");
  expect(html).toContain("Awaiting first check");
  expect(html).toContain("Stale");
  expect(html).toContain("Supplemental rates from models.dev");
  expect(html).toContain("DeepSeek");
  expect(html).toContain("Invalid update");
  expect(html).toContain("Retry Dec 12, 2026, 12:01 PM UTC");
});

test("catalog errors remain contained and omit backend diagnostics", () => {
  query.mockReturnValue({ catalogs: new Error("hidden backend failure") });
  const html = renderToStaticMarkup(<CatalogHealth />);
  expect(html).toContain("Catalog status is unavailable");
  expect(html).not.toContain("hidden backend failure");
});
