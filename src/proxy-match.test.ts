// @vitest-environment node
import { expect, test, vi } from "vitest";
import { unstable_doesMiddlewareMatch } from "next/experimental/testing/server";
import { config } from "./proxy";

vi.mock("@workos-inc/authkit-nextjs", () => ({}));

test.each([
  "/api/stats", "/api/leaderboard?limit=5", "/api/profiles/user/daily",
  "/api/v2/usage/snapshots", "/api/v2/usage/snapshots/run", "/api/v2/usage/providers",
  "/api/v1/telemetry/llm", "/api/v1/devices/link", "/api/v1/gateway/receipts",
])("%s skips browser session middleware", url => {
  expect(unstable_doesMiddlewareMatch({ config, nextConfig: {}, url })).toBe(false);
});

test.each([
  "/account", "/workspace", "/workspace/gateway", "/api/workspace/export", "/api/billing/checkout",
  "/api/v1/agent/workspace", "/api/stats-private", "/api/v2/usage-internal",
])("%s retains browser session middleware", url => {
  expect(unstable_doesMiddlewareMatch({ config, nextConfig: {}, url })).toBe(true);
});
