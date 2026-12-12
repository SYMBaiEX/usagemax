import { afterEach, expect, test, vi } from "vitest";
import { GET, POST } from "@/app/api/v1/gateway/evals/route";
import { POST as validateReceiptBatch } from "@/app/api/v1/gateway/receipt-validation/route";
import { createGatewayClient, GatewayError, type GatewayEvalRun, type GatewayReceipt } from "../../packages/gateway-client/src/client";
import { forwardGatewayRequest } from "./gateway-api";

const key = `umxg_${"b".repeat(64)}`;

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

test("gateway facade restricts auth and forwards only the private gateway bearer", async () => {
  vi.stubEnv("NEXT_PUBLIC_CONVEX_SITE_URL", "https://convex.example");
  const send = vi.fn<(url: URL, init?: RequestInit) => Promise<Response>>(async () => new Response(JSON.stringify({ error: "gateway_scope_required" }), {
    status: 403, headers: { "content-type": "application/json" },
  }));
  vi.stubGlobal("fetch", send);
  const origin = "https://usagemax.com/api/v1/gateway/receipts";
  const path = "/v1/gateway/receipts";
  const unauthenticated = await forwardGatewayRequest(new Request(origin), path);
  expect(unauthenticated.status).toBe(401);
  expect(send).not.toHaveBeenCalled();
  const result = await forwardGatewayRequest(new Request(origin, {
    headers: { authorization: `Bearer ${key}`, cookie: "ignore=test" },
  }), path);
  expect(result.status).toBe(403);
  const [[url, init]] = send.mock.calls;
  expect(url.href).toBe("https://convex.example/v1/gateway/receipts");
  expect(new Headers(init?.headers).has("cookie")).toBe(false);
  expect(result.headers.get("cache-control")).toBe("private, no-store");
});

test("the TypeScript client sends a bounded report query and exposes retry guidance", async () => {
  const fetchImpl = vi.fn<typeof fetch>(async () =>
    new Response(null, { status: 429, headers: { "retry-after": "9" } }));
  const client = createGatewayClient({ token: key, fetchImpl });
  const query = client.report({ from: "2026-11-21", through: "2026-11-21", limit: 10 });
  await expect(query).rejects.toBeInstanceOf(GatewayError);
  await expect(query).rejects.toMatchObject({ status: 429, retryAfter: "9" });
  const [[url, options]] = fetchImpl.mock.calls;
  expect(String(url)).toBe("https://usagemax.com/api/v1/gateway/receipts?from=2026-11-21&through=2026-11-21&limit=10");
  expect(new Headers(options?.headers).get("authorization")).toBe(`Bearer ${key}`);
  expect(options?.redirect).toBe("error");
});

test("the TypeScript client bounds receipt counts and UTF-8 bytes before sending", async () => {
  const fetchImpl = vi.fn<typeof fetch>(async () => Response.json({}));
  const client = createGatewayClient({ token: key, fetchImpl });
  const receipt: GatewayReceipt = {
    schemaVersion: 1, requestId: "sample", revision: 1, model: "synthetic", provider: "example",
    status: "ok", settledAt: 1, currency: "USD", customerChargeNanos: null, providerCostNanos: null,
    providerCostBasis: "unknown", usage: {},
  };
  for (const send of [client.write, client.validateReceipts]) {
    await expect(send([])).rejects.toThrow("1 to 50");
    await expect(send(Array(51).fill(receipt))).rejects.toThrow("1 to 50");
    await expect(send([{ ...receipt, model: "é".repeat(32_768) }])).rejects.toThrow("64 KiB");
  }
  expect(fetchImpl).not.toHaveBeenCalled();
  const prefixBytes = new TextEncoder().encode(JSON.stringify({ receipts: [""] })).length;
  const exact = "x".repeat(65_536 - prefixBytes);
  await client.validateReceipts([exact]);
  await expect(client.validateReceipts([exact + "x"])).rejects.toThrow("64 KiB");
  await client.write(Array.from({ length: 50 }, (_, i) => ({ ...receipt, requestId: "r" + i })));
  expect(fetchImpl).toHaveBeenCalledTimes(2);
});

test("the TypeScript client sends receipt candidates through the private validation facade", async () => {
  vi.stubEnv("NEXT_PUBLIC_CONVEX_SITE_URL", "https://convex.example");
  const result = {
    valid: false,
    results: [{ index: 0, valid: false, error: "invalid_gateway_receipt" }],
  };
  const send = vi.fn<(url: URL, init?: RequestInit) => Promise<Response>>(async () => Response.json(result));
  vi.stubGlobal("fetch", send);
  const client = createGatewayClient({
    token: key,
    fetchImpl: (input, init) => validateReceiptBatch(new Request(input, init)),
  });
  const candidates = [null];
  await expect(client.validateReceipts(candidates)).resolves.toEqual(result);
  const [[url, init]] = send.mock.calls;
  expect(url.href).toBe("https://convex.example/v1/gateway/receipt-validation");
  expect(init?.method).toBe("POST");
  expect(new Headers(init?.headers).get("authorization")).toBe(`Bearer ${key}`);
  expect(JSON.parse(new TextDecoder().decode(init?.body as ArrayBuffer))).toEqual({ receipts: candidates });
});

test("the TypeScript client publishes and reads hosted evals through the API facade", async () => {
  vi.stubEnv("NEXT_PUBLIC_CONVEX_SITE_URL", "https://convex.example");
  const run: GatewayEvalRun = {
    runId: "candidate",
    report: {
      mode: "fixture", dataset: "smoke", datasetVersion: "1", evaluator: "exact",
      routes: ["alpha", "beta"].map((id) => ({
        id, provider: id, model: "example", passed: 1, total: 1,
        results: [{ caseId: "case-1", passed: true, inputTokens: 1, outputTokens: 1, chargedMicrousd: 5, latencyMs: 1 }],
      })),
    },
  };
  const send = vi.fn(async (_url: URL, options?: RequestInit) => options?.method === "POST"
    ? Response.json({ runId: run.runId, status: "accepted", gate: null })
    : Response.json({ runs: [{ ...run, createdAt: 1, gate: null }] }));
  vi.stubGlobal("fetch", send);
  const client = createGatewayClient({
    token: key,
    fetchImpl: async (input, init) => init?.method === "POST"
      ? POST(new Request(input, init))
      : GET(new Request(input, init)),
  });
  await expect(client.publishEval({ ...run, runId: "x".repeat(65_536) })).rejects.toThrow("64 KiB");
  expect(send).not.toHaveBeenCalled();
  await expect(client.publishEval(run)).resolves.toEqual({ runId: run.runId, status: "accepted", gate: null });
  await expect(client.evals()).resolves.toEqual({ runs: [{ ...run, createdAt: 1, gate: null }] });
  expect(send.mock.calls.map(([url, options]) => [url.href, options?.method])).toEqual([
    ["https://convex.example/v1/gateway/evals", "POST"],
    ["https://convex.example/v1/gateway/evals", "GET"],
  ]);
  expect(JSON.parse(new TextDecoder().decode(send.mock.calls[0][1]?.body as ArrayBuffer))).toEqual(run);
  const invalid = await GET(new Request("https://usagemax.com/api/v1/gateway/evals?projectId=other", {
    headers: { authorization: `Bearer ${key}` },
  }));
  expect(invalid.status).toBe(400);
  expect(send).toHaveBeenCalledTimes(2);
});
