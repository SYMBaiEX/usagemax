# UsageMax gateway client

This private TypeScript workspace package sends settled receipts and reads gateway reports. Use a project ingest key for writes and a separate report key for reads. Keep both on the server.

## Send receipts

For a single request, call `write(receipts)` with 1 to 50 receipts and a JSON body up to 64 KiB. Use `validateReceipts(candidates)` to check a batch before sending it.

For larger collections, `writeBatches` accepts a finite iterable or async iterable. It sends one request at a time, splitting batches by receipt count and encoded UTF-8 body size. The final partial batch goes out when the input ends.

```ts
import { createGatewayClient, type GatewayReceipt } from "@usagemax/gateway-client";

async function send(token: string, receipts: AsyncIterable<GatewayReceipt>) {
  const client = createGatewayClient({ token });
  for await (const { results } of client.writeBatches(receipts)) {
    for (const { requestId, revision, status } of results) {
      if (status === "conflict" || status === "stale") {
        console.warn("Check receipt revision", { requestId, revision, status });
      }
    }
  }
}
```

Persist progress after each acknowledged batch. Earlier batches can succeed before a later error. A retry must reuse the same request ID, revision and receipt fields. The client never retries automatically. `writeBatches` checks that every submitted item has an ordered result matching its request ID and revision. A missing or malformed acknowledgment raises `GatewayResponseError`. An HTTP rejection raises `GatewayError` with `status` and `retryAfter`.

## Read reports

`report({ from, through, limit })` returns up to 100 receipts and a `truncated` flag. `operations({ from, through })` returns aggregate metrics. Both take inclusive UTC dates in YYYY-MM-DD format, covering at most 31 days from January 2024 onward.
