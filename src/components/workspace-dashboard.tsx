"use client";

import { useMemo, useState } from "react";
import Link from "next/link";
import { useQueries } from "convex/react";
import type { FunctionReturnType } from "convex/server";
import { connectComputerHref, connectTelemetryHref, workspaceUsageHref } from "@/lib/product-navigation";
import { api } from "../../convex/_generated/api";
import { combineDashboard } from "@/lib/dashboard-period";
import { ArrowRight } from "./icons";
import { useUtcDay } from "./use-utc-day";
import { WorkspaceUsageTrend } from "./workspace-usage-trend";
import { WorkspacePageHeader } from "./workspace-page-header";
import styles from "./workspace-dashboard.module.css";

const ranges = [7, 30, 90] as const;
const summaryQueries = { summary: { query: api.personal.summary, args: {} } };
type Range = typeof ranges[number];
type Dashboard = FunctionReturnType<typeof api.personal.dashboard>;
type Period = Dashboard["current"];
type PersonalSummary = FunctionReturnType<typeof api.personal.summary>;

const exact = new Intl.NumberFormat("en-US");
const compact = new Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 2 });
const usd = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });
const smallUsd = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", maximumFractionDigits: 6 });
const date = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" });
const dateRange = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
const signedPercent = new Intl.NumberFormat("en-US", { style: "percent", maximumFractionDigits: 1, signDisplay: "exceptZero" });
const sharePercent = new Intl.NumberFormat("en-US", { style: "percent", maximumFractionDigits: 1 });

const sourceLabels: Record<string, string> = {
  claude: "Claude Code",
  codex: "Codex",
  copilot: "GitHub Copilot",
  cursor: "Cursor",
  devin: "Devin CLI / Local",
  gemini: "Gemini CLI",
  opencode: "OpenCode",
  telemetry: "Telemetry",
  windsurf: "Windsurf / Devin Desktop",
};

function formatSpend(costMicros: number | null) {
  if (costMicros === null) return "—";
  const formatter = costMicros !== 0 && Math.abs(costMicros) < 10_000 ? smallUsd : usd;
  return formatter.format(costMicros / 1_000_000);
}

function compare(current: number | null, previous: number | null, allowed: boolean) {
  if (!allowed || current === null || previous === null) return null;
  if (current === previous) return "Flat";
  if (previous === 0) return "New activity";
  return signedPercent.format((current - previous) / Math.abs(previous));
}

function hasCostCoverage(period: Period) {
  return period.recordedRows !== null && period.costTrackedRows === period.recordedRows && period.uncertainCostRows === 0;
}

function Metrics({ current, previous }: Pick<Dashboard, "current" | "previous">) {
  const comparable = !current.truncated && !previous.truncated && current.recordedDays > 0 && previous.recordedDays > 0;
  const metrics = [
    { label: "Tokens", value: current.recordedDays ? compact.format(current.totalTokens) : "—", full: exact.format(current.totalTokens), change: compare(current.totalTokens, previous.totalTokens, comparable) },
    { label: "Tracked spend", value: formatSpend(current.costMicros), change: compare(current.costMicros, previous.costMicros, comparable && hasCostCoverage(current) && hasCostCoverage(previous)) },
    { label: "Reported requests", value: current.requests ? compact.format(current.requests) : "—", full: exact.format(current.requests), change: compare(current.requests, previous.requests, comparable && current.requests > 0 && previous.requests > 0) },
    { label: "Active days", value: exact.format(current.activeDays), change: compare(current.activeDays, previous.activeDays, comparable) },
  ];
  return (
    <dl className={styles.metrics} aria-label="Period totals">
      {metrics.map(({ label, value, full, change }) => (
        <div key={label}>
          <dt>{label}</dt>
          <dd>
            <span className={styles.metricValue} title={value !== full && value !== "—" ? full : undefined}>
              {value === "—" ? <span aria-label={`${label} unavailable`}>—</span> : value}
            </span>
            <span className={styles.metricChange} data-available={change !== null}>{change ?? "—"}<span className="sr-only">{change ? " versus the previous period" : " comparison unavailable"}</span></span>
          </dd>
        </div>
      ))}
    </dl>
  );
}

type BreakdownRow = { key: string; label: string; detail?: string; href: string; tokens: number; cost: number | null };

function Breakdown({ id, title, total, rows, totalTokens, partial, history }: {
  id: string; title: string; total: number; rows: BreakdownRow[]; totalTokens: number; partial: boolean; history?: string;
}) {
  return (
    <section className={styles.panel} aria-labelledby={id}>
      <div className={styles.panelHeader}>
        <h3 id={id}>{title}</h3>
        <div className={styles.breakdownActions}>
          <p>{partial ? "Partial ranking" : total > rows.length ? `Top ${rows.length} of ${total} by tokens` : "Ranked by tokens"}</p>
          {history && <Link className={styles.panelLink} href={history}>Browse models <ArrowRight size={14} /></Link>}
        </div>
      </div>
      {rows.length ? (
        <table className={styles.breakdown}>
          <thead><tr><th scope="col">{id === "dashboard-models" ? "Model" : "Source"}</th><th scope="col">Tokens</th><th scope="col">Spend</th></tr></thead>
          <tbody>
            {rows.map((row) => {
              const share = totalTokens > 0 && row.tokens > 0 && row.tokens <= totalTokens ? row.tokens / totalTokens : null;
              return (
                <tr key={row.key}>
                  <th scope="row">
                    <Link href={row.href}>{row.label}</Link>
                    {row.detail && <small>{row.detail}</small>}
                  </th>
                  <td title={exact.format(row.tokens)}>
                    {compact.format(row.tokens)}
                    {share !== null && (
                      <span className={styles.share}>
                        <span className={styles.shareTrack} aria-hidden="true"><span style={{ width: `${share * 100}%` }} /></span>
                        <span aria-label={`${sharePercent.format(share)} of period tokens`}>{sharePercent.format(share)}</span>
                      </span>
                    )}
                  </td>
                  <td>{row.cost === null ? <span aria-label="Spend unavailable">—</span> : formatSpend(row.cost)}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      ) : <p className={styles.panelEmpty}>No breakdown data in this period.</p>}
    </section>
  );
}

function Collection({ current, collection, days, retentionDays }: {
  current: Period; collection: Dashboard["collection"]; days: number; retentionDays: number;
}) {
  const { deviceCount, lastDay } = collection;
  const { recordedDays, recordedRows, costTrackedRows, uncertainCostRows, costTrackedDays } = current;
  const spendCoverage = recordedRows !== null && costTrackedRows !== null && recordedRows > 0
    ? `${exact.format(costTrackedRows)} / ${exact.format(recordedRows)} usage rows`
    : `${costTrackedDays} / ${recordedDays} recorded days`;
  return (
    <section className={styles.panel} aria-labelledby="dashboard-collection">
      <div className={styles.panelHeader}>
        <h3 id="dashboard-collection">Data coverage</h3>
        <Link className={styles.panelLink} href="/account#account-devices">Manage devices <ArrowRight size={14} /></Link>
      </div>
      <dl className={styles.coverage}>
        <div><dt>Recorded days</dt><dd>{recordedDays} / {days}</dd></div>
        <div><dt>Tracked spend coverage</dt><dd>{recordedDays ? spendCoverage : "No data"}</dd></div>
        <div><dt>Devices that sent data</dt><dd>{deviceCount ? exact.format(deviceCount) : "None recorded"}</dd></div>
        <div><dt>Latest recorded day</dt><dd>{lastDay ? <time dateTime={lastDay}>{date.format(Date.parse(lastDay))}</time> : "No data"}</dd></div>
        <div><dt>Detailed data retention</dt><dd>{retentionDays} days</dd></div>
      </dl>
      <p className={styles.coverageNote}>
        Tracked spend can include list-rate estimates for subscription usage. View provider charges separately.
        {uncertainCostRows ? " Some tracked amounts have mixed or unknown cost basis." : ""}
        {recordedDays > 0 && !hasCostCoverage(current) ? " Full cost coverage is needed to compare spend." : ""}
      </p>
    </section>
  );
}

function LoadingDashboard() {
  return (
    <>
      <p role="status" className="sr-only">Loading usage overview…</p>
      <div className={styles.skeletonMetrics} aria-hidden="true"><i /><i /><i /><i /></div>
      <div className={styles.analysisGrid} aria-hidden="true">
        <div className={styles.skeletonPanel} /><div className={styles.skeletonPanel} />
      </div>
    </>
  );
}

function UnavailableDashboard() {
  const { summary } = useQueries(summaryQueries) as {
    summary: PersonalSummary | Error | undefined;
  };
  const stats = summary instanceof Error ? undefined : summary?.stats;
  const totals = stats && [
    ["Tokens", compact.format(stats.totalTokens)],
    ["Tracked spend", stats.totalCostMicros > 0 ? formatSpend(stats.totalCostMicros) : "—"],
    ["Active days", exact.format(stats.activeDays)],
    ["Devices that sent data", exact.format(stats.deviceCount)],
  ];
  return (
    <section className={`${styles.panel} ${styles.empty}`} aria-labelledby="dashboard-unavailable">
      <h3 id="dashboard-unavailable" role="alert">Period analytics are unavailable</h3>
      {totals && (
        <dl className={styles.metrics} aria-label="Lifetime totals">
          {totals.map(([label, value]) => <div key={label}><dt>{label}</dt><dd className={styles.metricValue}>{value}</dd></div>)}
        </dl>
      )}
      <Link className={styles.panelLink} href="/workspace?tab=usage#usage-history">Open History <ArrowRight size={14} /></Link>
    </section>
  );
}

function useDashboard(days: Range, endDay: string) {
  // Keep one stable subscription set and retire both split reads if a large
  // workspace needs the single-query fallback for this date range.
  const [fallbackRange, setFallbackRange] = useState<string | null>(null);
  const range = `${days}:${endDay}`;
  const fallback = fallbackRange === range;
  const queries = useMemo((): Parameters<typeof useQueries>[0] => {
    if (fallback) return { dashboard: { query: api.personal.dashboard, args: { days, endDay } } };
    return {
      history: { query: api.personal.dashboardHistory, args: { days, endDay } },
      latest: { query: api.personal.dashboardLatest, args: { endDay } },
    };
  }, [days, endDay, fallback]);
  const { history, latest, dashboard } = useQueries(queries) as {
    history?: FunctionReturnType<typeof api.personal.dashboardHistory> | Error;
    latest?: FunctionReturnType<typeof api.personal.dashboardLatest> | Error;
    dashboard?: Dashboard | Error;
  };
  if (fallback) return dashboard;
  if (history instanceof Error || latest instanceof Error) {
    setFallbackRange(range);
    return undefined;
  }
  if (!history || !latest) return undefined;
  const combined = combineDashboard(history, latest);
  if (!combined) setFallbackRange(range);
  return combined ?? undefined;
}

export function WorkspaceDashboard({ defaultRange, retentionDays, personal, canExport }: {
  defaultRange?: "7d" | "30d" | "90d" | "all"; retentionDays: number; personal: boolean; canExport: boolean;
}) {
  const [range, setRange] = useState<Range | null>(null);
  const days = range ?? (defaultRange === "7d" ? 7 : defaultRange === "90d" ? 90 : 30);
  const endDay = useUtcDay();
  const result = useDashboard(days, endDay);
  const unavailable = result instanceof Error;
  const dashboard = unavailable ? undefined : result;
  const period = dashboard?.current;
  const filters = { from: period?.startDay ?? endDay, through: period?.endDay ?? endDay };
  const history = workspaceUsageHref(filters);
  const providerUsage = workspaceUsageHref({ ...filters, section: "provider-usage" });
  const exportHref = canExport && period?.recordedDays
    ? `/api/workspace/export?${new URLSearchParams({ dataset: "daily", ...filters })}` : null;

  return (
    <section className={styles.dashboard} aria-labelledby="dashboard-heading">
      <WorkspacePageHeader id="dashboard-heading" title="Usage overview"
        description={<>
            {personal ? "Personal usage" : "Workspace usage"}
            {period && <> · {(period.startDay.slice(0, 4) === period.endDay.slice(0, 4) ? dateRange : date)
              .formatRange(Date.parse(period.startDay), Date.parse(period.endDay))} UTC</>}
        </>}
        action={<>
          {!unavailable && (
            <div className={styles.ranges} role="group" aria-label="Usage period">
              {ranges.map((item) => <button type="button" key={item} aria-pressed={days === item} aria-label={`Last ${item} days`} onClick={() => setRange(item)}>{item}d</button>)}
            </div>
          )}
          {exportHref && <a className={styles.export} href={exportHref}>Export NDJSON</a>}
        </>} />
      {dashboard ? (
        <>
          <Metrics current={dashboard.current} previous={dashboard.previous} />
          <div className={styles.periodNote}>
            <span>
              {dashboard.current.truncated || dashboard.previous.truncated ? "Some rows could not be included in period comparisons."
                : !dashboard.previous.recordedDays ? "No recorded data in the preceding period."
                : `Changes compare with the preceding ${days} days.`}
            </span>
            <Link className={styles.panelLink} href={providerUsage}>Provider charges <ArrowRight size={14} /></Link>
          </div>
          {dashboard.current.recordedDays > 0 ? (
            <div className={styles.analysisGrid}>
              <section className={styles.panel} aria-labelledby="dashboard-trend">
                <div className={styles.panelHeader}>
                  <h3 id="dashboard-trend">Daily usage and spend</h3>
                  <Link className={styles.panelLink} href={history}>View history <ArrowRight size={14} /></Link>
                </div>
                <WorkspaceUsageTrend days={dashboard.trend.map(({ day, totalTokens, costMicros }) => ({
                  day, tokens: totalTokens ?? 0, costMicros, reported: totalTokens !== null,
                }))} />
              </section>
              <Breakdown
                id="dashboard-models" title="Top models" total={dashboard.modelCount}
                totalTokens={dashboard.current.totalTokens} partial={dashboard.breakdownTruncated} history={history}
                rows={dashboard.models.slice(0, 6).map((row) => ({
                  key: row.model, label: row.model, detail: row.provider ?? "Multiple providers",
                  href: workspaceUsageHref({ ...filters, model: row.model }),
                  tokens: row.totalTokens, cost: row.costMicros,
                }))}
              />
              <Breakdown
                id="dashboard-sources" title="Usage by source" total={dashboard.sourceCount}
                totalTokens={dashboard.current.totalTokens} partial={dashboard.breakdownTruncated}
                rows={dashboard.sources.map((row) => ({
                  key: row.source, label: Object.hasOwn(sourceLabels, row.source) ? sourceLabels[row.source] : row.source,
                  href: workspaceUsageHref({ ...filters, source: row.source }),
                  tokens: row.totalTokens, cost: row.costMicros,
                }))}
              />
              <Collection current={dashboard.current} collection={dashboard.collection} days={days} retentionDays={retentionDays} />
            </div>
          ) : (
            <section className={`${styles.panel} ${styles.empty}`} aria-labelledby="dashboard-empty">
              <h3 id="dashboard-empty">{dashboard.collection.firstDay ? "No usage in this period" : "Connect your first usage source"}</h3>
              {dashboard.collection.firstDay ? (
                <div>
                  <p>Try a longer range or open History to choose earlier dates.</p>
                  <Link className={styles.panelLink} href="/workspace?tab=usage#usage-history">View all history <ArrowRight size={14} /></Link>
                </div>
              ) : (
                <div>
                  <p>Link a computer to collect model usage from Devin, Codex, Claude Code and other supported tools.</p>
                  <div className={styles.actions}>
                    <Link className="button button-primary" href={connectComputerHref}>Link a computer</Link>
                    <Link className={styles.panelLink} href={connectTelemetryHref}>Connect telemetry <ArrowRight size={14} /></Link>
                  </div>
                </div>
              )}
            </section>
          )}
        </>
      ) : unavailable ? <UnavailableDashboard /> : <LoadingDashboard />}
    </section>
  );
}
