import assert from "node:assert/strict";
import test from "node:test";
import { localSummary, summaryRange } from "./summary.js";

test("offline dates are inclusive UTC days, bounded to one year", () => {
  assert.deepEqual(summaryRange("2", Date.parse("2026-01-01T00:00:00Z")), { since: "2025-12-31", through: "2026-01-01" });
  for (const days of ["", "-1", "0", "1.5", "1e2", "366"]) assert.throws(() => summaryRange(days), /--days/);
});

test("offline summaries count Devin requests, disclose missing rates, and never include session content", () => {
  const row = (period, agent, modelName, extra = {}) => ({
    period, agents: [{ agent, modelBreakdowns: [{ modelName, inputTokens: 100, outputTokens: 20, cacheReadTokens: 10,
      cacheCreationTokens: 8, requests: 1, private: "hidden-sample", ...extra }] }],
  });
  const day = "2026-12-01";
  const report = { daily: [
    row("2026-11-22", "devin", "swe-2.1"), row(day, "devin", "swe-2.0"),
    row(day, "devin", "swe-2.1"), row(day, "devin", "swe-2.0-flash"), row(day, "devin", "swe-2.1-ultrafast"),
    row(day, "codex", "fixture-new", { missingPricing: true }), row(day, "codex", "gpt-5", { cost: 0.0025 }),
    row("2026-12-02", "codex", "ignored"),
  ], session: [{ period: "hidden-sample" }] };
  const result = localSummary(report, { since: "2026-11-22", through: day });
  assert.equal(result.models.length, 6);
  const model = name => result.models.find(item => item.model === name);
  assert.equal(result.totals.totalTokens, 7 * 138);
  assert.equal(result.totals.unpricedTokens, 3 * 138);
  assert.equal(result.totals.estimatedCostMicros, 603 + 402 + 21 + 2500);
  assert.equal(model("swe-2.1").requests, 2);
  assert.equal(model("swe-2.1").unpricedTokens, 138);
  assert.equal(model("swe-2.1-ultrafast").estimatedCostMicros, null);
  assert.equal(model("gpt-5").requests, null);
  assert.doesNotMatch(JSON.stringify(result), /hidden-sample|ignored/);
  assert.equal(localSummary({ daily: [] }, { since: day, through: day }).totals.estimatedCostMicros, null);
});
