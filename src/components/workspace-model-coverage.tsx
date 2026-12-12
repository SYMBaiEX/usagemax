"use client";

import { useEffect, useState } from "react";
import { useQueries } from "convex/react";
import type { FunctionReturnType } from "convex/server";
import { api } from "../../convex/_generated/api";
import type { Doc } from "../../convex/_generated/dataModel";
import { PRICING_MAX_AGE_MS } from "../../convex/lib";
import { ChevronDown } from "./icons";
import styles from "./workspace-model-coverage.module.css";

type Usage = Pick<Doc<"dailyUsage">, "provider" | "model" | "source" | "costMicros" | "costBasis"> & { sourceLabel: string };
type Catalogs = FunctionReturnType<typeof api.modelCoverage.catalogs>;
const catalogQuery = { catalogs: { query: api.modelCoverage.catalogs, args: {} } };
const date = new Intl.DateTimeFormat("en", { timeZone: "UTC", dateStyle: "medium", timeStyle: "short" });
const providerNames: Record<string, string> = {
  openai: "OpenAI", anthropic: "Anthropic", cognition: "Cognition", xai: "xAI", google: "Google",
  deepseek: "DeepSeek", moonshot: "Moonshot AI", mistral: "Mistral", opencode: "OpenCode",
  openrouter: "OpenRouter", alibaba: "Alibaba", minimax: "MiniMax", zai: "Z.ai", groq: "Groq",
  cerebras: "Cerebras", fireworks: "Fireworks AI", together: "Together AI", cohere: "Cohere",
};

type Model = Pick<Usage, "model" | "source" | "sourceLabel" | "provider"> & {
  count: number; missing: number; mixed: number; unspecified: number; unattributed: boolean;
};

// Compute from the loaded history only. Filtering or paging never starts a
// second scan of a user's usage. A reported zero counts as a recorded price.
export function summarizeCoverage(rows: Usage[]) {
  const models = new Map<string, Model>();
  let missing = 0;
  for (const { provider, model, source, sourceLabel, costMicros, costBasis } of rows) {
    const key = JSON.stringify([provider, model, source]);
    const unattributed = ["unknown", "mixed", "unattributed"].includes(model.toLowerCase());
    const item = models.get(key) ?? { provider, model, source, sourceLabel, count: 0, missing: 0, mixed: 0, unspecified: 0, unattributed };
    item.count++;
    // Older collectors marked unattributed remainders as estimated even
    // when no model could be priced. A real reported zero remains valid.
    if (unattributed && costMicros === 0 && costBasis !== "reported") {
      item.missing++;
      missing++;
    } else if (!costBasis || costBasis === "unknown") {
      if (costMicros === 0) {
        item.missing++;
        missing++;
      } else item.unspecified++;
    } else if (costBasis === "mixed") item.mixed++;
    models.set(key, item);
  }
  const review = [...models.values()].filter(m => m.unattributed || m.missing || m.mixed || m.unspecified)
    .sort((a, b) => b.missing - a.missing || b.mixed + b.unspecified - a.mixed - a.unspecified);
  return { priced: rows.length - missing, review };
}

function modelStatus(item: Model) {
  return [
    item.unattributed && "Model not identified",
    item.missing > 0 && (item.missing === item.count ? "Unpriced" : `${item.missing} of ${item.count} rows unpriced`),
    item.mixed > 0 && "Mixed basis",
    item.unspecified > 0 && "Unknown basis",
  ].filter(Boolean).join(" · ");
}

function catalogStatus(row: Catalogs[number], now: number) {
  const stale = row.lastSuccessAt !== undefined && now - row.lastSuccessAt > PRICING_MAX_AGE_MS;
  const error = row.lastError === "invalid_source" ? "Invalid update" : row.lastError ? "Check failed" : "";
  if (stale) return error ? `Stale · ${error}` : "Stale";
  return error || (row.lastSuccessAt === undefined ? "Awaiting first check" : "Current");
}

function CatalogGroup({ name, entries, now }: { name: string; entries: Catalogs; now: number }) {
  const rows = entries.map(row => ({ ...row, status: catalogStatus(row, now) }));
  if (!rows.length) return null;
  const current = rows.filter(row => row.status === "Current").length;
  return (
    <details className={styles.group}>
      <summary>{name} <span data-issue={current < rows.length}>{current} of {rows.length} current</span></summary>
      <ul>
        {rows.map(row => (
          <li key={row.provider}>
            <div>
              <strong>{providerNames[row.provider] ?? row.provider}</strong>
              {row.modelCount !== undefined && <span> · {row.modelCount} {row.modelCount === 1 ? "model" : "models"}</span>}
              <span className={styles.status} data-issue={row.status !== "Current"}>{row.status}</span>
            </div>
            <div>
              {row.lastSuccessAt !== undefined && <span>Last success {date.format(row.lastSuccessAt)} UTC</span>}
              {row.lastError && row.lastCheckAt !== undefined && <span>Last attempt {date.format(row.lastCheckAt)} UTC</span>}
              {row.nextRetryAt !== undefined && row.nextRetryAt > now && <span>Retry {date.format(row.nextRetryAt)} UTC</span>}
            </div>
          </li>
        ))}
      </ul>
    </details>
  );
}

export function CatalogHealth() {
  const { catalogs } = useQueries(catalogQuery) as { catalogs?: Catalogs | Error };
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    // A missed refresh may leave the database unchanged as the rates age.
    const timer = window.setInterval(() => setNow(Date.now()), 60_000);
    return () => window.clearInterval(timer);
  }, []);
  if (catalogs instanceof Error || catalogs?.length === 0) return <p role="status">Catalog status is unavailable.</p>;
  if (!catalogs) return <p role="status">Checking price catalogs…</p>;
  return (
    <>
      <p>UsageMax checks provider prices every 6 hours and models.dev daily. New rates apply from the next UTC day. Estimates need a matching rate and enough token detail.</p>
      <CatalogGroup name="Provider price lists" entries={catalogs.filter(row => !row.supplemental)} now={now} />
      <CatalogGroup name="Supplemental rates from models.dev" entries={catalogs.filter(row => row.supplemental)} now={now} />
    </>
  );
}

type Filter = (model: string, source: string) => void;

export function ReviewModels({ models, onFilter }: { models: Model[]; onFilter: Filter }) {
  const [limit, setLimit] = useState(5);
  if (!models.length) return null;
  return (
    <>
      <ul aria-label="Models with missing prices or uncertain cost basis">
        {models.slice(0, limit).map(item => (
          <li key={JSON.stringify([item.provider, item.model, item.source])}>
            <div>
              <strong>{item.model}</strong>
              <span> · {item.sourceLabel}{item.provider && <> / {item.provider}</>}</span>
              <span className={styles.status}>{modelStatus(item)}</span>
            </div>
            <button type="button" onClick={() => onFilter(item.model, item.source)}
              aria-label={`Filter history by ${item.model} and ${item.sourceLabel}`}>Filter history</button>
          </li>
        ))}
      </ul>
      {models.length > limit && <button type="button" onClick={() => setLimit(limit + 10)}>Show more models</button>}
    </>
  );
}

export function ModelCoverage({ rows, more, onFilter }: { rows: Usage[]; more: boolean; onFilter: Filter }) {
  const [expanded, setExpanded] = useState(false);
  const { priced, review } = summarizeCoverage(rows);
  return (
    <details className={styles.panel} onToggle={event => setExpanded(event.currentTarget.open)}>
      <summary>
        <span><strong>Model pricing</strong>
          {rows.length > 0 && <span>{priced} of {rows.length} {more ? "loaded " : ""}{rows.length === 1 ? "row" : "rows"} with costs</span>}
        </span>
        <span data-issue={review.length > 0}>
          {review.length ? "Review coverage" : "Price catalogs"} <ChevronDown />
        </span>
      </summary>
      {expanded && (
        <div className={styles.details}>
          {more && <p>Only loaded rows are included. Load more history below to extend coverage.</p>}
          <ReviewModels models={review} onFilter={onFilter} />
          <CatalogHealth />
        </div>
      )}
    </details>
  );
}
