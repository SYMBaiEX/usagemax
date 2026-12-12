// The facade and direct Convex HTTP actions enforce the same byte limits.
// Content-Length is only an early rejection, never proof of actual size.
export async function boundedBody(request: Request, maxBytes: number): Promise<ArrayBuffer | null> {
  const declared = request.headers.get("content-length");
  if (declared !== null && (!/^\d+$/.test(declared) || Number(declared) > maxBytes)) return null;
  const reader = request.body?.getReader();
  if (!reader) return new ArrayBuffer(0);
  let buffer = new Uint8Array(0);
  let size = 0;
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) return size === buffer.length ? buffer.buffer : buffer.buffer.slice(0, size);
      const next = size + chunk.value.byteLength;
      if (next > maxBytes) {
        await reader.cancel().catch(() => {});
        return null;
      }
      if (next > buffer.length) {
        const grown = new Uint8Array(Math.min(maxBytes, Math.max(next, buffer.length * 2, 512)));
        grown.set(buffer);
        buffer = grown;
      }
      buffer.set(chunk.value, size);
      size = next;
    }
  } finally {
    reader.releaseLock();
  }
}
