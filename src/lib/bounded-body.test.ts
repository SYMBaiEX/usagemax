// @vitest-environment node
import { expect, test, vi } from "vitest";
import { boundedBody } from "./bounded-body";

function requestWith(chunks: Uint8Array[], length?: string) {
  const cancel = vi.fn();
  const body = new ReadableStream({
    pull(controller) {
      const next = chunks.shift();
      if (next) controller.enqueue(next);
      else controller.close();
    },
    cancel,
  });
  const headers = new Headers(length ? { "content-length": length } : undefined);
  return { request: { headers, body } as Request, cancel };
}

test("rejects chunked multibyte overflow even if the declared length is too small", async () => {
  const bytes = new TextEncoder().encode("😀");
  const { request, cancel } = requestWith([bytes, bytes, bytes, bytes], "4");
  expect(await boundedBody(request, 7)).toBeNull();
  expect(cancel).toHaveBeenCalledOnce();
  expect(request.body?.locked).toBe(false);
});

test("allows the exact byte budget and reconstructs fragmented bodies", async () => {
  const chunks = [new Uint8Array(500).fill(1), new Uint8Array(500).fill(2), new Uint8Array([3])];
  const { request } = requestWith(chunks);
  const body = new Uint8Array((await boundedBody(request, 1001))!);
  expect(body.length).toBe(1001);
  expect([body[499], body[500], body[999], body[1000]]).toEqual([1, 2, 2, 3]);
});
