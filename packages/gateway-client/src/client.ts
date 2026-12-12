import type { components } from "./schema";

const MAX_RECEIPTS = 50;
const MAX_BODY_BYTES = 65_536;
const encoder = new TextEncoder();
const BATCH_PREFIX = '{"receipts":[';
const BATCH_SUFFIX = "]}";
const ENVELOPE_BYTES = BATCH_PREFIX.length + BATCH_SUFFIX.length;

export type GatewayReceipt = components["schemas"]["GatewayReceipt"];
export type GatewayOperations = components["schemas"]["GatewayOperations"];
export type GatewayReport = components["schemas"]["GatewayReport"];
export type GatewayWriteResult = components["schemas"]["GatewayWriteResult"];
export type GatewayReceiptValidation = components["schemas"]["GatewayReceiptValidation"];
export type GatewayStatus = components["schemas"]["GatewayStatus"];
export type GatewayEvalRun = components["schemas"]["GatewayEvalRun"];
export type GatewayEvalReceipt = components["schemas"]["GatewayEvalReceipt"];
export type GatewayEvalHistory = components["schemas"]["GatewayEvalHistory"];

export class GatewayError extends Error {
  constructor(readonly status: number, readonly retryAfter: string | null) {
    super(`UsageMax gateway request failed (HTTP ${status}).`);
  }
}

export class GatewayResponseError extends Error {
  constructor() {
    super("The UsageMax gateway returned an invalid response.");
  }
}

function reportParams(from: string, through: string, limit?: number) {
  if (![from, through].every(day => /^\d{4}-\d{2}-\d{2}$/.test(day)
    && day >= "2024-01-01" && Number.isFinite(Date.parse(day)) && new Date(day).toISOString().slice(0, 10) === day)
    || from > through || Date.parse(through) - Date.parse(from) >= 31 * 86_400_000) {
    throw new RangeError("Gateway reports require 1 to 31 inclusive UTC days from 2024 onward.");
  }
  const params = new URLSearchParams({ from, through });
  if (limit !== undefined) {
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new RangeError("Gateway report limit must be 1 to 100.");
    params.set("limit", String(limit));
  }
  return params;
}

export function createGatewayClient({
  token,
  origin = "https://usagemax.com",
  fetchImpl = fetch,
}: {
  token: string;
  origin?: string;
  fetchImpl?: typeof fetch;
}) {
  if (!/^umxg_[a-f0-9]{64}$/.test(token)) throw new TypeError("A valid UsageMax project gateway key is required.");
  const base = new URL(origin);
  if (base.protocol !== "https:" || base.username || base.password || base.pathname !== "/" || base.search || base.hash) {
    throw new TypeError("The UsageMax gateway origin must be a bare HTTPS origin.");
  }

  async function request<Response>(path: string, payload?: string): Promise<Response> {
    if (payload && (payload.length > MAX_BODY_BYTES || encoder.encode(payload).byteLength > MAX_BODY_BYTES)) {
      throw new RangeError("Gateway request exceeds the 64 KiB limit.");
    }
    const response = await fetchImpl(new URL(path, base), {
      method: payload === undefined ? "GET" : "POST",
      headers: { authorization: `Bearer ${token}`, ...(payload === undefined ? {} : { "content-type": "application/json" }) },
      body: payload,
      cache: "no-store",
      redirect: "error",
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      throw new GatewayError(response.status, response.headers.get("retry-after"));
    }
    const result: unknown = await response.json().catch(() => null);
    if (!result || typeof result !== "object" || Array.isArray(result)) throw new GatewayResponseError();
    return result as Response;
  }

  async function receiptBatch<Response>(path: string, receipts: readonly unknown[]) {
    if (!Array.isArray(receipts) || receipts.length < 1 || receipts.length > MAX_RECEIPTS) {
      throw new RangeError("A gateway batch must contain 1 to 50 receipts.");
    }
    return request<Response>(path, JSON.stringify({ receipts }));
  }

  return {
    write(receipts: readonly GatewayReceipt[]) {
      return receiptBatch<GatewayWriteResult>("/api/v1/gateway/receipts", receipts);
    },
    /** Stream receipts in order, yielding a checked write result for each bounded batch. */
    async *writeBatches(receipts: Iterable<GatewayReceipt> | AsyncIterable<GatewayReceipt>) {
      const items: string[] = [];
      const expected: Pick<GatewayReceipt, "requestId" | "revision">[] = [];
      let bytes = ENVELOPE_BYTES;
      async function flush() {
        const body = BATCH_PREFIX + items.join(",") + BATCH_SUFFIX;
        const result = await request<GatewayWriteResult>("/api/v1/gateway/receipts", body);
        if (!Array.isArray(result.results) || result.results.length !== expected.length
          || !result.results.every((row, i) => row?.requestId === expected[i].requestId
            && row.revision === expected[i].revision && ["accepted", "replay", "stale", "conflict"].includes(row.status))) {
          throw new GatewayResponseError();
        }
        items.length = 0;
        expected.length = 0;
        bytes = ENVELOPE_BYTES;
        return result;
      }
      for await (const receipt of receipts) {
        if (typeof receipt?.requestId !== "string" || !Number.isSafeInteger(receipt.revision)) {
          throw new TypeError("Each receipt must include a request ID and revision.");
        }
        const item = JSON.stringify(receipt);
        if (!item || item.length + ENVELOPE_BYTES > MAX_BODY_BYTES) throw new RangeError("Receipt exceeds the 64 KiB limit.");
        const size = encoder.encode(item).byteLength;
        if (size + ENVELOPE_BYTES > MAX_BODY_BYTES) throw new RangeError("Receipt exceeds the 64 KiB limit.");
        const identity = { requestId: receipt.requestId, revision: receipt.revision };
        if (items.length && bytes + 1 + size > MAX_BODY_BYTES) yield await flush();
        bytes += size + (items.length ? 1 : 0);
        items.push(item);
        expected.push(identity);
        if (items.length === MAX_RECEIPTS || bytes === MAX_BODY_BYTES) yield await flush();
      }
      if (items.length) yield await flush();
    },
    validateReceipts(receipts: readonly unknown[]) {
      return receiptBatch<GatewayReceiptValidation>("/api/v1/gateway/receipt-validation", receipts);
    },
    report({ from, through, limit }: { from: string; through: string; limit?: number }) {
      const params = reportParams(from, through, limit);
      return request<GatewayReport>(`/api/v1/gateway/receipts?${params}`);
    },
    operations({ from, through }: { from: string; through: string }) {
      return request<GatewayOperations>("/api/v1/gateway/operations?" + reportParams(from, through));
    },
    publishEval(run: GatewayEvalRun) {
      return request<GatewayEvalReceipt>("/api/v1/gateway/evals", JSON.stringify(run));
    },
    evals() {
      return request<GatewayEvalHistory>("/api/v1/gateway/evals");
    },
    get(requestId: string) {
      if (!/^[A-Za-z0-9_-][A-Za-z0-9_.:-]{0,119}$/.test(requestId)) throw new TypeError("Invalid gateway request ID.");
      return request<{ receipt: GatewayReceipt }>(`/api/v1/gateway/receipts/${encodeURIComponent(requestId)}`);
    },
    status() {
      return request<GatewayStatus>("/api/v1/gateway/status");
    },
  };
}
