import { expect, test, vi } from "vitest";
import { createGatewayClient, GatewayResponseError, type GatewayReceipt } from "../../packages/gateway-client/src/client";

const token = `umxg_${"c".repeat(64)}`;
function receipt(id: number, model = "synthetic"): GatewayReceipt {
  return {
    schemaVersion: 1, requestId: "req-" + id, revision: 1, model, provider: "example",
    status: "ok", settledAt: 1, currency: "USD", customerChargeNanos: null, providerCostNanos: null,
    providerCostBasis: "unknown", usage: {},
  };
}

function recordingClient() {
  const batches: GatewayReceipt[][] = [];
  const fetchImpl = vi.fn<typeof fetch>(async (url, init) => {
    expect(String(url)).toBe("https://usagemax.com/api/v1/gateway/receipts");
    expect(init?.method).toBe("POST");
    const payload = String(init?.body);
    expect(new TextEncoder().encode(payload).byteLength).toBeLessThanOrEqual(65_536);
    const rows = JSON.parse(payload).receipts as GatewayReceipt[];
    batches.push(rows);
    return Response.json({
      results: rows.map(({ requestId, revision }) => ({
        requestId, revision, status: requestId === "req-2" ? "conflict" : "accepted",
      })),
    });
  });
  return { batches, client: createGatewayClient({ token, fetchImpl }) };
}

test("gateway batching sends lazily in order and returns every per-item outcome", async () => {
  const { batches, client } = recordingClient();
  const rows = Array.from({ length: 102 }, (_, index) => receipt(index));
  let consumed = 0;
  async function* input() {
    for (const row of rows) {
      consumed += 1;
      yield row;
    }
  }
  const writes = client.writeBatches(input());
  expect(consumed).toBe(0);
  expect(await writes.next()).toMatchObject({
    value: { results: expect.arrayContaining([{ requestId: "req-2", revision: 1, status: "conflict" }]) },
  });
  expect(consumed).toBe(50);
  for await (const batch of writes) expect(batch.results.length).toBeGreaterThan(0);
  expect(batches.map(batch => batch.length)).toEqual([50, 50, 2]);
  expect(batches.flat()).toEqual(rows);
  expect((await client.writeBatches([]).next()).done).toBe(true);
  expect(batches).toHaveLength(3);
});

test("gateway batches count multibyte JSON, delimiters and the envelope", async () => {
  const { batches, client } = recordingClient();
  const rows = [receipt(1, "é".repeat(18_000)), receipt(2, "é".repeat(18_000)), receipt(3)];
  for await (const batch of client.writeBatches(rows)) expect(batch.results.length).toBeGreaterThan(0);
  expect(batches.map(batch => batch.length)).toEqual([1, 2]);
  expect(batches.flat()).toEqual(rows);
  await expect(client.writeBatches([receipt(4, "é".repeat(32_768))]).next()).rejects.toThrow("64 KiB");
  expect(batches).toHaveLength(2);
});

test("gateway batching stops on missing, mismatched or malformed receipts without exposing responses", async () => {
  for (const body of [
    "private body", "null", '{"results":[]}',
    '{"results":[{"requestId":"other","revision":1,"status":"accepted"}]}',
    '{"results":[{"requestId":"req-1","revision":1,"status":"unknown"}]}',
  ]) {
    const fetchImpl = vi.fn<typeof fetch>(async () => new Response(body));
    const client = createGatewayClient({ token, fetchImpl });
    const writes = client.writeBatches([receipt(1)]);
    await expect(writes.next()).rejects.toBeInstanceOf(GatewayResponseError);
    expect((await writes.next()).done).toBe(true);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  }
});

test("gateway reports reject invalid dates and limits locally", () => {
  const fetchImpl = vi.fn<typeof fetch>();
  const client = createGatewayClient({ token, fetchImpl });
  for (const range of [
    { from: "2026-01-01", through: "2026-02-01" },
    { from: "2026-02-29", through: "2026-03-01" },
    { from: "2026-03-02", through: "2026-03-01" },
  ]) expect(() => client.operations(range)).toThrow(RangeError);
  for (const limit of [0, 1.5, 101]) {
    expect(() => client.report({ from: "2026-01-01", through: "2026-01-31", limit })).toThrow(RangeError);
  }
  expect(fetchImpl).not.toHaveBeenCalled();
});
