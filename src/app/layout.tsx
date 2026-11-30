import type { Metadata, Viewport } from "next";
import { Geist_Mono, Instrument_Sans } from "next/font/google";

import { Providers } from "@/components/providers";
import { SiteFooter, SiteHeader, WorkspaceHeader } from "@/components/site-shell";
import { SiteFrame } from "@/components/site-frame";
import "./globals.css";
import { themeBootstrap } from "@/lib/theme";
import { usageMaxStructuredData } from "@/lib/structured-data";
import { webmcpBootstrap } from "@/lib/webmcp-bootstrap";

const instrumentSans = Instrument_Sans({
  variable: "--font-instrument-sans",
  subsets: ["latin"],
});

const geistMono = Geist_Mono({
  variable: "--font-geist-mono",
  subsets: ["latin"],
});

export const metadata: Metadata = {
  metadataBase: new URL("https://usagemax.com"),
  title: {
    default: "UsageMax — AI usage observability for builders",
    template: "%s · UsageMax",
  },
  description: "UsageMax is privacy-first AI usage observability for models, agents, and tools across connected computers.",
  applicationName: "UsageMax",
  keywords: ["AI telemetry", "agent observability", "LLM usage", "AI usage analytics", "OpenTelemetry"],
  authors: [{ name: "UsageMax" }],
  creator: "UsageMax",
  publisher: "UsageMax",
  alternates: { canonical: "https://usagemax.com", types: { "text/plain": "https://usagemax.com/llms.txt", "application/json": "https://usagemax.com/.well-known/ard.json" } },
  openGraph: {
    images: [{ url: "/brand/social-card.png", width: 1200, height: 630, alt: "UsageMax — Your AI work, on the record." }],
    type: "website",
    url: "https://usagemax.com",
    siteName: "UsageMax",
    title: "UsageMax — AI usage observability for builders",
    description: "Privacy-first observability for AI models, agents, and tools across connected computers.",
  },
  twitter: {
    images: ["/brand/social-card.png"],
    card: "summary_large_image",
    title: "UsageMax — AI usage observability for builders",
    description: "Privacy-first observability for AI models, agents, and tools across connected computers.",
  },
  robots: { index: true, follow: true },
};

export const viewport: Viewport = {
  themeColor: [{ media: "(prefers-color-scheme: light)", color: "#f7f7f8" }, { media: "(prefers-color-scheme: dark)", color: "#121212" }],
};

export default function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  return (
    <html lang="en" className={`${instrumentSans.variable} ${geistMono.variable}`} suppressHydrationWarning>
      <head>
        <script dangerouslySetInnerHTML={{ __html: themeBootstrap }} />
        <script id="usagemax-webmcp-bootstrap" dangerouslySetInnerHTML={{ __html: webmcpBootstrap }} />
        <script id="usagemax-structured-data" type="application/ld+json" dangerouslySetInnerHTML={{ __html: JSON.stringify(usageMaxStructuredData) }} />
        <link rel="ard" href="/.well-known/ard.json" />
        <link rel="alternate" type="application/json" href="/.well-known/ai-catalog.json" title="UsageMax AI Catalog" />
        <link rel="alternate" type="application/json" href="/.well-known/agent-card.json" title="UsageMax A2A agent card" />
        <link rel="alternate" type="application/json" href="/.well-known/mcp/server-card.json" title="UsageMax MCP server card" />
        <link rel="alternate" type="application/linkset+json" href="/.well-known/api-catalog" title="UsageMax API catalog" />
        <link rel="service-desc" type="application/vnd.oai.openapi+json" href="/openapi.json" title="UsageMax OpenAPI contract" />
        <link rel="alternate" type="text/plain" href="/llms.txt" title="UsageMax agent guide" />
        <link rel="alternate" type="text/plain" href="/docs/llms.txt" title="UsageMax documentation agent guide" />
        <link rel="alternate" type="text/plain" href="/api/llms.txt" title="UsageMax API agent guide" />
        <link rel="alternate" type="text/plain" href="/developers/llms.txt" title="UsageMax developer agent guide" />
        <link rel="alternate" type="text/plain" href="/enterprise/llms.txt" title="UsageMax enterprise agent guide" />
        <link rel="alternate" type="text/plain" href="/integrations/llms.txt" title="UsageMax integrations agent guide" />
        <link rel="alternate" type="application/json" href="/.well-known/agent-skills/index.json" title="UsageMax agent skills" />
        <link rel="alternate" type="application/json" href="/agent.json" title="UsageMax agent capability index" />
        <link rel="alternate" type="application/json" href="https://registry.modelcontextprotocol.io/v0.1/servers/io.github.SYMBaiEX%2Fusagemax/versions/latest" title="UsageMax MCP Registry listing" />
        <link rel="service" type="application/json" href="https://registry.modelcontextprotocol.io/v0.1/servers/io.github.SYMBaiEX%2Fusagemax/versions/latest" title="UsageMax official MCP Registry service" />
        <link rel="nlweb" href="/ask" title="Ask UsageMax" />
      </head>
      <body className="site-body">
        <Providers>
          <a className="skip-link" href="#main-content">Skip to main content</a>
          <SiteFrame header={<SiteHeader />} footer={<SiteFooter />} workspaceHeader={<WorkspaceHeader />}>
            {children}
          </SiteFrame>
        </Providers>
      </body>
    </html>
  );
}
