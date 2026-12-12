import { expect, test } from "vitest";
import { matchedSpend, unitCost } from "./dashboard-period";

test("matched spend keeps aligned zeroes but excludes missing, partial and unmatched days", () => {
  const point = (costMicros: number | null, partialCost = false) => ({
    day: "2026-11-28", totalTokens: 80, requests: 1, costMicros, partialCost,
  });
  expect(matchedSpend(
    [point(0), point(30), point(40, true), point(50), point(null), point(200)],
    [point(10), point(20), point(30), point(20, true), point(60)],
  )).toEqual({ count: 2, cost: 30, priorCost: 30 });
  expect(matchedSpend([point(null)], [point(0)])).toEqual({ count: 0, cost: 0, priorCost: 0 });
});

test("cost per million uses only priced token volume", () => {
  expect(unitCost({ pricedCost: 48_250_000, pricedTokens: 200_000_000 })).toBe(.24125);
  expect(unitCost({ pricedCost: 0, pricedTokens: 80 })).toBe(0);
  expect(unitCost({ pricedCost: 100, pricedTokens: 0 })).toBeNull();
});
