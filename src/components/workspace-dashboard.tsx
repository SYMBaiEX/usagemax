"use client";

import { useMemo, useState } from "react";
import Link from "next/link";
import { useQueries } from "convex/react";
import type { FunctionReturnType } from "convex/server";
import { connectComputerHref, connectTelemetryHref, workspaceUsageHref } from "@/lib/product-navigation";
import { api } from "../../convex/_generated/api";
import { DASHBOARD_MAX_DAYS, DASHBOARD_RANK_LIMIT, DAY_MS, MIN_EVENT_TIME, dayFromTimestamp, trailingDayCutoff } from "../../convex/lib";
import { combineDashboard, matchedSpend, unitCost } from "@/lib/dashboard-period";
import { ArrowRight } from "./icons";
import { useUtcDay } from "./use-utc-day";
import { WorkspaceUsageTrend } from "./workspace-usage-trend";
import { WorkspacePageHeader } from "./workspace-page-header";
import styles from "./workspace-dashboard.module.css";

const ranges = [7, 30, 90] as const;
const summaryQueries = { summary: { query: api.personal.summary, args: {} } };
type Dashboard = FunctionReturnType<typeof api.personal.dashboard>;
type Period = Dashboard["current"];
type PersonalSummary = FunctionReturnType<typeof api.personal.summary>;

const exact = new Intl.NumberFormat("en-US");
const compact = new Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 2 });
const usd = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });
const rateUsd = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", maximumFractionDigits: 3 });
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

function formatRange(start: string, end: string) {
  return date.formatRange(Date.parse(start), Date.parse(end));
}

function rateLabel(rate: number | null) {
  if (rate === null) return "—";
  if (rate > 0 && rate < .000001) return "<$0.000001";
  return (rate < .01 ? smallUsd : rateUsd).format(rate);
}

function Metrics({ data }: { data: Dashboard }) {
  const { current, previous, analysis, previousAnalysis, trend, previousTrend } = data;
  const comparable = !current.truncated && !previous.truncated && current.recordedDays > 0 && previous.recordedDays > 0;
  const spend = matchedSpend(trend, previousTrend);
  const matched = spend.count > 0 && (spend.count < current.recordedDays || spend.count < previous.recordedDays);
  const rate = current.recordedRows === null ? null : unitCost(analysis);
  const priorRate = previous.recordedRows === null ? null : unitCost(previousAnalysis);
  const avg = current.activeDays ? compact.format(Math.round(current.totalTokens / current.activeDays)) : null;
  const metrics = [
    { label: "Tokens", value: compact.format(current.totalTokens), full: exact.format(current.totalTokens),
      detail: avg ? `${avg} per active day` : "No active days",
      change: compare(current.totalTokens, previous.totalTokens, comparable) },
    { label: "Tracked spend", value: formatSpend(current.costMicros),
      detail: matched ? `Change on ${spend.count} matched ${spend.count === 1 ? "day" : "days"}`
        : current.costMicros === null ? "No prices reported" : !hasCostCoverage(current) ? "Partial cost coverage" : "Includes priced usage",
      title: matched ? `${formatSpend(spend.cost)} vs ${formatSpend(spend.priorCost)} on matching days with complete costs` : undefined,
      change: compare(spend.cost, spend.priorCost, comparable && spend.count > 0) },
    { label: "Cost / 1M tokens", value: rateLabel(rate),
      detail: rate !== null ? `${compact.format(analysis.pricedTokens)} priced tokens` : "No comparable prices",
      change: compare(rate, priorRate, comparable) },
    { label: "Active days", value: exact.format(current.activeDays),
      detail: current.requests > 0 ? `${exact.format(current.requests)} reported requests` : `${current.recordedDays} ${current.recordedDays === 1 ? "day" : "days"} recorded`,
      change: compare(current.activeDays, previous.activeDays, comparable) },
  ];
  return (
    <dl className={styles.metrics} aria-label="Period totals">
      {metrics.map(({ label, value, full, detail, title, change }) => (
        <div key={label} title={title}>
          <dt>{label}</dt>
          <dd>
            <span className={styles.metricValue} title={value !== full ? full : undefined}>
              {value === "—" ? <span aria-label={`${label} unavailable`}>—</span> : value}
            </span>
            {change && <span className={styles.metricChange}>{change}<span className="sr-only"> versus the previous period</span></span>}
            <span className={styles.metricDetail}>{detail}</span>
          </dd>
        </div>
      ))}
    </dl>
  );
}

function TokenMix({ data: { analysis, current } }: { data: Dashboard }) {
  const { input, cacheRead, cacheWrite, output, reasoning, other } = analysis;
  const prompt = input + cacheRead + cacheWrite;
  const mix = [
    { label: "Input", value: input, color: "var(--chart-token)" },
    { label: "Cache reads", value: cacheRead, color: "var(--chart-series-2)" },
    { label: "Cache writes", value: cacheWrite, color: "var(--chart-series-4)" },
    { label: "Output", value: output, color: "var(--chart-series-3)" },
    { label: "Reasoning", value: reasoning, color: "var(--chart-hero)" },
    { label: "Unclassified", value: other, color: "var(--chart-other)" },
  ];
  const available = current.recordedRows !== null && current.totalTokens > 0;
  return (
    <section className={styles.panel} aria-labelledby="dashboard-tokens">
      <div className={styles.panelHeader}><h3 id="dashboard-tokens">Token mix</h3>
        {available && <p>{compact.format(current.totalTokens)} total</p>}
      </div>
      {!available ? <p className={styles.panelEmpty}>{current.totalTokens ? "Select a shorter period to see the full mix." : "No tokens recorded."}</p> : <>
        <div className={styles.stack} aria-hidden="true">
          {mix.map(({ value, color, label }) => value > 0 && <span key={label} style={{ flex: value, background: color }} />)}
        </div>
        <dl className={styles.mix}>
          {mix.map(({ label, value, color }) => (
            <div key={label}>
              <dt><i style={{ background: color }} />{label}</dt>
              <dd title={exact.format(value)}>{compact.format(value)}</dd>
              <dd>{sharePercent.format(value / current.totalTokens)}</dd>
            </div>
          ))}
        </dl>
        <p className={styles.coverageNote}>{prompt > 0 && cacheRead > 0
          ? <>Cache reads account for <strong>{sharePercent.format(cacheRead / prompt)}</strong> of classified input, including cache writes.</>
          : "The split uses counts supplied by each source. Missing or overlapping detail stays unclassified."}</p>
      </>}
    </section>
  );
}

type Sort = "totalTokens" | "costMicros";
type Group = Dashboard["models"][number] | Dashboard["sources"][number];

function groupName(row: Group) {
  return "model" in row ? row.model : row.source;
}

function Breakdown({ data, models = false }: { data: Dashboard; models?: boolean }) {
  const [order, setOrder] = useState<Sort>("totalTokens");
  const [expanded, setExpanded] = useState(false);
  const { current, previous, previousGroups, breakdownTruncated } = data;
  const rows: Group[] = models ? data.models : data.sources;
  const total = models ? data.modelCount : data.sourceCount;
  const prior: Group[] = models ? previousGroups.models : previousGroups.sources;
  const priorCount = models ? previousGroups.modelCount : previousGroups.sourceCount;
  const priorMap = new Map(prior.map(row => [groupName(row), row]));
  const limited = total > rows.length;
  const sorted = [...rows].sort((a, b) => (b[order] ?? -1) - (a[order] ?? -1) || groupName(a).localeCompare(groupName(b)))
    .slice(0, limited ? DASHBOARD_RANK_LIMIT : rows.length);
  const comparing = !breakdownTruncated && previous.recordedRows !== null && previous.recordedDays > 0;
  const filters = { from: current.startDay, through: current.endDay };
  const id = models ? "dashboard-models" : "dashboard-sources";
  const label = models ? "models" : "sources";
  const cap = 6;
  return (
    <section className={styles.panel} aria-labelledby={id}>
      <div className={styles.panelHeader}>
        <h3 id={id}>{models ? "Top models" : "Usage by source"}</h3>
        <div className={styles.ranges} role="group" aria-label={`Rank ${label} by`}>
          <button type="button" aria-pressed={order === "totalTokens"} onClick={() => setOrder("totalTokens")}>Tokens</button>
          <button type="button" aria-pressed={order === "costMicros"} onClick={() => setOrder("costMicros")}>Spend</button>
        </div>
      </div>
      {(breakdownTruncated || limited) && <p className={styles.coverageNote}>
        {breakdownTruncated ? "Partial ranking. Narrow the period for more detail." : `Top ${sorted.length} of ${total} ${label} by ${order === "totalTokens" ? "tokens" : "spend"}.`}
      </p>}
      {rows.length ? (
        <table className={styles.breakdown}>
          <thead><tr>
            <th scope="col">{models ? "Model" : "Source"}</th>
            <th scope="col" aria-sort={order === "totalTokens" ? "descending" : undefined}>Tokens</th>
            <th scope="col" aria-sort={order === "costMicros" ? "descending" : undefined}>Spend</th>
            {models && <th scope="col" className={styles.wide}>USD / 1M</th>}
            {models && comparing && <th scope="col" className={styles.wide}>{order === "totalTokens" ? "Token" : "Spend"} change</th>}
          </tr></thead>
          <tbody>
            {sorted.slice(0, expanded ? sorted.length : cap).map(row => {
              const name = groupName(row);
              const earlier = priorMap.get(name);
              const known = order === "totalTokens" || !(row.partialCost || earlier?.partialCost);
              const change = earlier ? compare(row[order], earlier[order], known)
                : prior.length === priorCount && known && (row[order] ?? 0) > 0 ? "New" : null;
              const href = workspaceUsageHref({ ...filters, ...("model" in row ? { model: name } : { source: name }) });
              const value = row[order];
              const rate = row.partialCost || row.costMicros === null ? null : unitCost({ pricedTokens: row.totalTokens, pricedCost: row.pricedCost });
              const denominator = current[order];
              const share = !breakdownTruncated && denominator && value !== null && value <= denominator ? value / denominator : null;
              return (
                <tr key={name}>
                  <th scope="row">
                    <Link href={href} prefetch={false}>{"model" in row || !Object.hasOwn(sourceLabels, name) ? name : sourceLabels[name]}</Link>
                    <small>{"model" in row && <>{row.provider ?? "Multiple providers"} · </>}{row.activeDays} {row.activeDays === 1 ? "day" : "days"}</small>
                    {models && rate !== null && <small className={styles.narrow}>{rateLabel(rate)} / 1M</small>}
                    {models && comparing && change && <small className={styles.narrow}>{order === "totalTokens" ? "Tokens" : "Spend"} {change}</small>}
                  </th>
                  <td title={exact.format(row.totalTokens)}>
                    {compact.format(row.totalTokens)}
                    {order === "totalTokens" && <Share share={share} unit="tokens" />}
                  </td>
                  <td>
                    {row.costMicros === null ? <span aria-label="Spend unavailable">—</span> : formatSpend(row.costMicros)}
                    {row.partialCost && row.costMicros !== null && <small>Partial</small>}
                    {order === "costMicros" && <Share share={share} unit="spend" />}
                  </td>
                  {models && <td className={styles.wide}>{rateLabel(rate)}</td>}
                  {models && comparing && <td className={styles.wide}>{change ?? "—"}</td>}
                </tr>
              );
            })}
          </tbody>
        </table>
      ) : <p className={styles.panelEmpty}>No breakdown data in this period.</p>}
      <div className={styles.tableActions}>
        {sorted.length > cap && <button type="button" className={styles.panelLink} aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
          {expanded ? "Show fewer" : `Show ${limited ? "" : "all "}${sorted.length} ${label}`}
        </button>}
        {models && <Link className={styles.panelLink} href={workspaceUsageHref(filters)}>Browse models <ArrowRight size={14} /></Link>}
      </div>
    </section>
  );
}

function Share({ share, unit }: { share: number | null; unit: "tokens" | "spend" }) {
  if (share === null) return null;
  const value = share > 0 && share < .001 ? "<0.1%" : sharePercent.format(share);
  return (
    <span className={styles.share}>
      <span className={styles.shareTrack} aria-hidden="true"><span style={{ width: `${share * 100}%`, background: unit === "spend" ? "var(--chart-cost)" : undefined }} /></span>
      <span aria-label={`${value} of period ${unit}`}>{value}</span>
    </span>
  );
}

function SpendDetails({ data: { current, analysis }, providerUsage }: { data: Dashboard; providerUsage: string }) {
  const { reported, estimated, equivalent, uncertain, gaps } = analysis;
  const basis = [
    ["Reported", reported], ["Estimated", estimated], ["API equivalent", equivalent], ["Mixed or unknown", uncertain],
  ] as const;
  return (
    <section className={styles.panel} aria-labelledby="dashboard-basis">
      <div className={styles.panelHeader}>
        <h3 id="dashboard-basis">Spend breakdown</h3>
        <Link className={styles.panelLink} href={providerUsage}>Provider charges <ArrowRight size={14} /></Link>
      </div>
      {current.recordedRows === null ? <p className={styles.panelEmpty}>Shorten the period to see complete pricing detail.</p> : <>
        {current.costMicros !== null && <dl className={styles.basis}>
          {basis.map(([label, amount]) => <div key={label}><dt>{label}</dt><dd>{formatSpend(amount)}</dd></div>)}
        </dl>}
        <p className={styles.coverageNote}>Tracked spend includes estimates at list rates for subscription usage. Provider charges show actual billing separately.</p>
        {gaps.length > 0 && <>
          <h4 className={styles.gapHeading}>Largest pricing gaps by tokens</h4>
          {gaps.map(({ day, model, source, provider, missing, totalTokens }, index) => (
            <Link key={JSON.stringify([day, model, source, provider, index])} className={styles.gap} prefetch={false}
              href={workspaceUsageHref({ from: day, through: day, model, source })}>
              <time dateTime={day}>{dateRange.format(Date.parse(day))}</time>
              <span>{model}<small>{source} · {provider}</small></span>
              <span>{compact.format(totalTokens)}<small>{missing ? "Unpriced" : "Basis unclear"}</small></span>
              <ArrowRight size={14} />
            </Link>
          ))}
        </>}
      </>}
    </section>
  );
}

function Collection({ current, collection, days, retentionDays, errors }: {
  current: Period; collection: Dashboard["collection"]; days: number; errors: number; retentionDays: number;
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
        {current.requests > 0 && <div><dt>Reported requests</dt><dd>{exact.format(current.requests)}</dd></div>}
        {current.recordedRows !== null && (current.requests > 0 || errors > 0) && <div><dt>Reported errors</dt><dd>{exact.format(errors)}</dd></div>}
        <div><dt>Devices · all time</dt><dd>{deviceCount ? exact.format(deviceCount) : "None recorded"}</dd></div>
        <div><dt>Last usage · all time</dt><dd>{lastDay ? <time dateTime={lastDay}>{date.format(Date.parse(lastDay))}</time> : "No data"}</dd></div>
        {collection.lastSyncAt && <div><dt>Last sync</dt><dd><time dateTime={new Date(collection.lastSyncAt).toISOString()}>{new Date(collection.lastSyncAt).toISOString().slice(0, 16).replace("T", " ")} UTC</time></dd></div>}
        <div><dt>Detailed data retention</dt><dd>{retentionDays} days</dd></div>
      </dl>
      <p className={styles.coverageNote}>
        Days without a report appear as gaps. Request counts depend on the source.
        {uncertainCostRows ? " Some amounts have mixed or unknown cost basis." : ""}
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

function useDashboard(days: number, endDay: string) {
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

type Selection = { days: number; endDay?: string };

function CustomPeriod({ from, through, today, onApply, onClose }: {
  from: string; through: string; today: string; onApply: (value: Selection) => void; onClose: () => void;
}) {
  const [start, setStart] = useState(from);
  const [end, setEnd] = useState(through);
  const days = (Date.parse(end) - Date.parse(start)) / DAY_MS + 1;
  const valid = Number.isInteger(days) && days >= 1 && days <= DASHBOARD_MAX_DAYS && end <= today && start >= dayFromTimestamp(MIN_EVENT_TIME);
  return (
    <form id="dashboard-dates" className={styles.dateForm} onSubmit={event => {
      event.preventDefault();
      if (valid) onApply({ days, endDay: end });
    }}>
      <label>From (UTC)<input type="date" required min={dayFromTimestamp(MIN_EVENT_TIME)} max={today} value={start} onChange={e => setStart(e.target.value)} /></label>
      <label>Through (UTC)<input type="date" required min={dayFromTimestamp(MIN_EVENT_TIME)} max={today} value={end} onChange={e => setEnd(e.target.value)} /></label>
      <span role="status">{valid ? `${days} ${days === 1 ? "day" : "days"} selected` : "Choose 1–90 days through today."}</span>
      <button type="submit" className="button button-primary" disabled={!valid}>Apply dates</button>
      <button type="button" onClick={onClose} className={styles.panelLink}>Cancel</button>
    </form>
  );
}

function DailyTrend({ data: { trend, previousTrend, previous }, history }: { data: Dashboard; history: string }) {
  const [compare, setCompare] = useState(false);
  const asDays = (rows: Dashboard["trend"]) => rows.map(({ day, totalTokens, costMicros, partialCost }) => ({
    day, tokens: totalTokens ?? 0, costMicros, reported: totalTokens !== null, partialCost,
  }));
  return (
    <section className={styles.panel} aria-labelledby="dashboard-trend">
      <div className={styles.panelHeader}>
        <h3 id="dashboard-trend">Daily usage and spend</h3>
        <div className={styles.actions}>
          {previous.recordedDays > 0 && !previous.truncated && <label className={styles.compare}>
            <input type="checkbox" checked={compare} onChange={e => setCompare(e.target.checked)} /> Compare
          </label>}
          <Link className={styles.panelLink} href={history}>History <ArrowRight size={14} /></Link>
        </div>
      </div>
      <WorkspaceUsageTrend days={asDays(trend)} previous={compare && previous.recordedDays && !previous.truncated ? asDays(previousTrend) : undefined} drillDown />
    </section>
  );
}

export function WorkspaceDashboard({ defaultRange, retentionDays, personal, canExport, canLink }: {
  canLink: boolean;
  defaultRange?: "7d" | "30d" | "90d" | "all"; retentionDays: number; personal: boolean; canExport: boolean;
}) {
  const [selection, setSelection] = useState<Selection | null>(null);
  const [editing, setEditing] = useState(false);
  const today = useUtcDay();
  const days = selection?.days ?? (defaultRange === "7d" ? 7 : defaultRange === "90d" || defaultRange === "all" ? 90 : 30);
  const endDay = selection?.endDay ?? today;
  const startDay = trailingDayCutoff(Date.parse(endDay), days);
  const result = useDashboard(days, endDay);
  const unavailable = result instanceof Error;
  const dashboard = unavailable ? undefined : result;
  const period = dashboard?.current;
  const filters = { from: period?.startDay ?? startDay, through: period?.endDay ?? endDay };
  const history = workspaceUsageHref(filters);
  const providerUsage = workspaceUsageHref({ ...filters, section: "provider-usage" });
  const exportHref = canExport && (period?.recordedDays || period?.truncated)
    ? `/api/workspace/export?${new URLSearchParams({ dataset: "daily", ...filters })}` : null;
  function select(value: Selection) {
    setSelection(value);
    setEditing(false);
  }

  return (
    <section className={styles.dashboard} aria-labelledby="dashboard-heading">
      <WorkspacePageHeader id="dashboard-heading" title="Usage overview"
        description={<>{personal ? "Personal usage" : "Workspace usage"} · {formatRange(filters.from, filters.through)} UTC</>}
        action={<>
          <div className={styles.ranges} role="group" aria-label="Usage period">
            <button type="button" aria-label="Previous period" disabled={Date.parse(startDay) - days * DAY_MS < MIN_EVENT_TIME}
              onClick={() => select({ days, endDay: dayFromTimestamp(Date.parse(startDay) - DAY_MS) })}>
              <ArrowRight className={styles.reverse} size={14} />
            </button>
            {ranges.map(item => <button type="button" key={item} aria-pressed={!selection?.endDay && days === item}
              aria-label={`Last ${item} days`} onClick={() => select({ days: item })}>{item}d</button>)}
            <button type="button" aria-pressed={!!selection?.endDay} aria-expanded={editing}
              aria-controls={editing ? "dashboard-dates" : undefined} onClick={() => setEditing(!editing)}>Custom</button>
            <button type="button" aria-label="Next period" disabled={endDay >= today}
              onClick={() => select({ days, endDay: dayFromTimestamp(Math.min(Date.parse(today), Date.parse(endDay) + days * DAY_MS)) })}>
              <ArrowRight size={14} />
            </button>
          </div>
          {exportHref && <div className={styles.downloads}>
            <a className={styles.export} href={`${exportHref}&format=csv`}>Export CSV</a>
            <a className={styles.export} href={exportHref}>Export NDJSON</a>
          </div>}
        </>} />
      {editing && <CustomPeriod from={startDay} through={endDay} today={today} onApply={select} onClose={() => setEditing(false)} />}
      {dashboard ? (
        <>
          {dashboard.current.truncated && !dashboard.current.recordedDays ? (
            <section className={`${styles.panel} ${styles.empty}`} aria-labelledby="dashboard-incomplete">
              <h3 id="dashboard-incomplete">Period totals are incomplete</h3>
              <p>This window exceeds the detail limit and has no complete daily totals. Check History for individual records.</p>
              <Link className={styles.panelLink} href={history}>View history <ArrowRight size={14} /></Link>
            </section>
          ) : dashboard.current.recordedDays > 0 ? (
            <>
              <Metrics data={dashboard} />
              <div className={styles.periodNote}>
                <span>
                  {dashboard.current.truncated || dashboard.previous.truncated ? "Some days are incomplete. Narrow the period for comparisons."
                    : !dashboard.previous.recordedDays ? "No recorded data in the preceding period."
                    : <>Compared with {formatRange(dashboard.previous.startDay, dashboard.previous.endDay)} UTC. Spend changes use matching days with complete prices.</>}
                </span>
                <Link className={styles.panelLink} href="#dashboard-collection">Check coverage <ArrowRight size={14} /></Link>
              </div>
              <div className={styles.analysisGrid}>
                <DailyTrend data={dashboard} history={history} />
                <TokenMix data={dashboard} />
              </div>
              <div className={styles.analysisGrid}>
                <Breakdown data={dashboard} models />
                <Breakdown data={dashboard} />
              </div>
              <div className={styles.analysisGrid}>
                <SpendDetails data={dashboard} providerUsage={providerUsage} />
                <Collection current={dashboard.current} collection={dashboard.collection} days={days}
                  retentionDays={retentionDays} errors={dashboard.analysis.errors} />
              </div>
            </>
          ) : (
            <section className={`${styles.panel} ${styles.empty}`} aria-labelledby="dashboard-empty">
              <h3 id="dashboard-empty">{dashboard.collection.firstDay ? "No usage in this period" : canLink ? "Connect your first usage source" : "Waiting for workspace usage"}</h3>
              {dashboard.collection.firstDay ? (
                <div>
                  <p>Try a longer range or open History to choose earlier dates.</p>
                  <Link className={styles.panelLink} href="/workspace?tab=usage#usage-history">View all history <ArrowRight size={14} /></Link>
                </div>
              ) : !canLink ? (
                <p>Ask a workspace administrator to check connected sources. Analytics will appear here after the first upload.</p>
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
