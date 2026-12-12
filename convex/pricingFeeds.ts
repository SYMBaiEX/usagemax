import { officialPricingSources, parseOfficialRateCatalog, type ObservedModelRate } from "./officialPriceCatalog";
import { isSupplemental, type PricingProvider } from "./officialPricingSchema";
import { supplementalRates, supplementalUrl } from "./supplementalPriceCatalog";

export type FeedResult =
  | { provider: PricingProvider; models: ObservedModelRate[] }
  | { provider: PricingProvider; error: "source_unavailable" | "invalid_source" };

async function readDocument(url: string, format: "application/json" | "text/markdown") {
  const maxBytes = format === "text/markdown" ? 256_000 : 14 * 1024 * 1024;
  const response = await fetch(url, {
    signal: AbortSignal.timeout(20_000), redirect: "error", headers: { accept: format },
  });
  if (!response.ok || response.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== format
    || Number(response.headers.get("content-length") ?? 0) > maxBytes || !response.body) {
    await response.body?.cancel().catch(() => {});
    throw new Error("pricing_document_unavailable");
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let body = "", bytes = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return body + decoder.decode();
      bytes += value.byteLength;
      if (bytes > maxBytes) throw new Error("pricing_document_too_large");
      body += decoder.decode(value, { stream: true });
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
}

// Fetch a fixed set of public URLs, independent of the number of customers.
// The shared registry is fetched and decoded once, even on a partial retry.
export async function readPricingFeeds(providers: readonly PricingProvider[], effectiveDay: string): Promise<FeedResult[]> {
  let registry: Promise<unknown> | undefined;
  return Promise.all([...new Set(providers)].map(async (provider): Promise<FeedResult> => {
    try {
      if (isSupplemental(provider)) {
        registry ??= readDocument(supplementalUrl, "application/json").then(body => JSON.parse(body) as unknown);
        const data = await registry;
        try {
          return { provider, models: supplementalRates(data, provider) };
        } catch {
          return { provider, error: "invalid_source" };
        }
      }
      const markdown = await readDocument(officialPricingSources[provider].markdownUrl, "text/markdown");
      try {
        return { provider, models: parseOfficialRateCatalog(provider, markdown, effectiveDay) };
      } catch {
        return { provider, error: "invalid_source" };
      }
    } catch (error) {
      return { provider, error: error instanceof SyntaxError ? "invalid_source" : "source_unavailable" };
    }
  }));
}
