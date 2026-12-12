import { describe, expect, it, vi } from "vitest";
import { NextRequest, NextResponse } from "next/server";
import proxy from "./proxy";
import { agentHomepage } from "@/lib/agent-index";
import { requestsMarkdown, requestsMachineReadable } from "./lib/markdown-negotiation";

vi.mock("@workos-inc/authkit-nextjs", () => ({
  authkit: vi.fn().mockResolvedValue({ session: { user: null }, headers: new Headers() }),
  handleAuthkitHeaders: (request: NextRequest, headers: Headers, options?: { redirect: string }) =>
    options ? NextResponse.redirect(new URL(options.redirect, request.url), { headers, status: 307 }) : NextResponse.next(),
  partitionAuthkitHeaders: () => ({ requestHeaders: new Headers(), responseHeaders: new Headers() }),
  applyResponseHeaders: (response: NextResponse) => response,
}));

describe("signed-out product redirects", () => {
  it.each([
    ["/account?setup=computer", "/account?setup=computer#link-computer"],
    ["/account?setup=telemetry", "/account?setup=telemetry#custom-telemetry"],
    ["/account?next=%2Fworkspace%3Ftab%3Dbilling", "/account?next=%2Fworkspace%3Ftab%3Dbilling"],
    ["/account?next=%2F%2Fevil.example", "/account"],
    ["/workspace?tab=billing", "/workspace?tab=billing"],
    ["/workspace?tab=billing&tab=settings", "/workspace"],
    ["/workspace/gateway?projectId=project1&requestId=request%3A123", "/workspace/gateway?projectId=project1&requestId=request%3A123"],
  ])("preserves the allowed continuation from %s", async (path, expected) => {
    const response = await proxy(new NextRequest(`https://usagemax.com${path}`));
    expect(response.status).toBe(307);
    const location = new URL(response.headers.get("location")!);
    expect(location.origin + location.pathname).toBe("https://usagemax.com/sign-in");
    expect(location.searchParams.get("returnTo")).toBe(expected);
  });
});

const request = (headers: Record<string, string>) => ({ headers: new Headers(headers) });

describe("public markdown negotiation", () => {
  it.each(["GPTBot/1.0", "OAI-SearchBot", "ClaudeBot", "anthropic-ai", "ChatGPT-User", "PerplexityBot", "Google-Extended", "Google-CloudVertexBot", "Applebot-Extended", "Bytespider", "CCBot", "FacebookBot", "PetalBot", "YouBot", "cohere-ai", "ora-agent", "DeepSeekBot"]) ("serves markdown to %s", (userAgent) => {
    expect(requestsMarkdown(request({ "user-agent": userAgent }))).toBe(true);
  });

  it("keeps ordinary HTML requests unchanged", () => {
    expect(requestsMarkdown(request({ "user-agent": "Mozilla/5.0", accept: "text/html" }))).toBe(false);
  });

  it("still honors an explicit markdown accept header", () => {
    expect(requestsMarkdown(request({ accept: "text/markdown" }))).toBe(true);
  });

  it("respects an explicit zero-quality markdown preference", () => {
    expect(requestsMarkdown(request({ accept: "text/markdown;q=0, text/html" }))).toBe(false);
    expect(requestsMarkdown(request({ accept: "text/markdown; q=0" }))).toBe(false);
  });

  it("uses the highest explicit markdown quality when repeated", () => {
    expect(requestsMarkdown(request({ accept: "text/markdown;q=0, text/markdown;q=0.4" }))).toBe(true);
  });

  it("recognizes MCP surfaces as markdown-negotiated content pages", () => {
    expect(requestsMarkdown(request({ "user-agent": "ClaudeBot/1.0", accept: "text/html" }))).toBe(true);
  });

  it("keeps generic fetch clients eligible for machine-readable recovery", () => {
    expect(requestsMachineReadable(request({ accept: "*/*" }))).toBe(true);
    expect(requestsMachineReadable(request({ accept: "text/html" }))).toBe(false);
  });

  it.each([
    { mode: "prefetch", headers: new Headers({ rsc: "1", accept: "*/*", "next-router-prefetch": "1" }) },
    { mode: "navigation", headers: new Headers({ rsc: "1", accept: "*/*" }) },
    { mode: "an explicit markdown request from a bot", headers: new Headers({ rsc: "1", accept: "text/markdown", "user-agent": "GPTBot/1.0" }) },
  ])("keeps the React Server Component route for $mode", async ({ headers }) => {
    const response = await proxy(new NextRequest("https://usagemax.com/sample-builder?_rsc=fixture", { headers }));
    expect(response.headers.get("x-middleware-rewrite")).toBeNull();
    expect(response.headers.get("x-middleware-next")).toBe("1");
  });

  it("continues to route HTML, explicit markdown, and generic recovery requests", async () => {
    const html = await proxy(new NextRequest("https://usagemax.com/sample-builder", { headers: { accept: "text/html" } }));
    expect(html.headers.get("x-middleware-next")).toBe("1");
    const markdown = await proxy(new NextRequest("https://usagemax.com/leaderboard", { headers: { accept: "text/markdown" } }));
    expect(markdown.headers.get("x-middleware-rewrite")).toBe("https://usagemax.com/leaderboard.md");
    const recovery = await proxy(new NextRequest("https://usagemax.com/missing/route", { headers: { accept: "*/*" } }));
    expect(recovery.headers.get("x-middleware-rewrite")).toBe("https://usagemax.com/not-found.md");
  });

  it.each([
    ["/builder", "text/markdown"],
    ["/@builder.md", "text/html"],
    ["/builder", "*/*"],
  ])("routes %s directly to the profile handler with %s", async (path, accept) => {
    const probe = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("unexpected probe"));
    try {
      const response = await proxy(new NextRequest("https://usagemax.com" + path, { headers: { accept } }));
      expect(response.headers.get("x-middleware-rewrite")).toBe("https://usagemax.com/profile.md?handle=builder");
      expect(response.headers.get("cache-control")).toBe("public, max-age=0, s-maxage=5, must-revalidate");
      expect(probe).not.toHaveBeenCalled();
    } finally {
      probe.mockRestore();
    }
  });

  it.each(["not-found.md", "profile.md", "AGENTS.md"])("preserves the canonical %s endpoint", async (path) => {
    const response = await proxy(new NextRequest("https://usagemax.com/" + path, { headers: { accept: "*/*" } }));
    expect(response.headers.get("x-middleware-rewrite")).toBeNull();
  });

  it("keeps signed-out workspace navigation behind the auth gate", async () => {
    const response = await proxy(new NextRequest("https://usagemax.com/workspace?tab=usage&_rsc=fixture", { headers: { rsc: "1", accept: "*/*" } }));
    expect(response.status).toBe(307);
    expect(new URL(response.headers.get("location")!).searchParams.get("returnTo")).toBe("/workspace?tab=usage");
  });
});

describe("agent homepage contract", () => {
  it("identifies itself as a stable machine-readable discovery view", () => {
    const view = agentHomepage();

    expect(view).toMatchObject({
      schemaVersion: "1.0",
      version: "1.0.0",
      mode: "agent",
      agentMode: true,
      mediaType: "application/json",
      machineReadable: true,
      type: "agent-capability-index",
      name: "UsageMax",
    });
    expect(view.brand).toMatchObject({ name: "UsageMax", url: "https://usagemax.com", logo: "https://usagemax.com/brand/icon-192.png" });
    expect(view.discovery).toMatchObject({
      llms: "https://usagemax.com/llms.txt",
      openapi: "https://usagemax.com/openapi.json",
      mcp: "https://usagemax.com/.well-known/mcp/server-card.json",
      a2a: "https://usagemax.com/.well-known/agent-card.json",
    });
    expect(view.endpoints.map((endpoint) => endpoint.path)).toContain("/api/v1/devices/status");
    expect(view.api).toMatchObject({
      baseUrl: "https://usagemax.com/api",
      openapi: "https://usagemax.com/openapi.json",
      sandbox: "https://usagemax.com/api/v1/sandbox/validate",
    });
    expect(view.tools.length).toBeGreaterThanOrEqual(4);
    expect(view.developerResources.map((resource) => resource.url)).toContain("https://usagemax.com/auth.md");
    expect(view.developerResources.map((resource) => resource.url)).toContain("https://registry.modelcontextprotocol.io/v0.1/servers/io.github.SYMBaiEX%2Fusagemax/versions/latest");
  });
});
