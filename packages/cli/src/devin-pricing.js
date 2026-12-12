// Reviewed USD per million tokens from https://docs.devin.ai/desktop/models
// Standard value from launch, independent of subscriptions and promotions.
// https://cognition.com/blog/swe-2
// https://cognition.com/blog/swe-2-flash
// https://cognition.com/blog/swe-2-1
export const devinRates = [
  { model: "swe-2.0", from: "2026-09-10", input: 3, output: 15, cacheRead: 0.3, flatCacheWrite: 0 },
  { model: "swe-2.0-flash", from: "2026-11-04", input: 0.1, output: 0.5, cacheRead: 0.01, flatCacheWrite: 0.125 },
  { model: "swe-2.1", from: "2026-11-24", input: 2, output: 10, cacheRead: 0.2, flatCacheWrite: 0 },
];
