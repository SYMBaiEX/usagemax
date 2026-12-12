"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { accountOnboardingHref, gatewayHref, signInHref, workspaceHref } from "@/lib/product-navigation";
import { AuthNavigation } from "./auth-navigation";
import { useEffect, useRef, useState, useTransition } from "react";
import type { FormEvent } from "react";
import { Authenticated, AuthLoading, Unauthenticated, useAction, useMutation, usePaginatedQuery, useQuery } from "convex/react";
import type { FunctionReturnType } from "convex/server";

import { api } from "../../convex/_generated/api";
import type { Id } from "../../convex/_generated/dataModel";
import { CopyButton } from "./copy-button";
import { getWorkspaceNavigation, WorkspaceNavigation } from "./workspace-navigation";
import { WorkspacePageHeader } from "./workspace-page-header";
import styles from "./workspace.module.css";
import gateway from "./gateway-workspace.module.css";

type GatewayProps = { projectHint: string | null; receiptHint: string | null; today: string };
type Overview = FunctionReturnType<typeof api.workspaces.overview>;
type Report = FunctionReturnType<typeof api.gatewayOperations.workspaceReport>;
type Receipt = FunctionReturnType<typeof api.gatewayReceipts.list>["receipts"][number];
type Credential = FunctionReturnType<typeof api.gatewayCredentials.list>["credentials"][number];
type KeyScope = Credential["scope"];

const dayMs = 86_400_000;
const nanosPerDollar = BigInt(1_000_000_000);
const integer = new Intl.NumberFormat("en-US");
const dateTime = new Intl.DateTimeFormat("en-US", { dateStyle: "medium", timeStyle: "short", timeZone: "UTC" });
const states = { ok: "Succeeded", error: "Failed", cancelled: "Cancelled" };
const costBases = {
  provider_reported: "Provider reported",
  invoice_confirmed: "Invoice confirmed",
  estimated: "Estimated",
  unknown: "Unknown",
};
const counterLabels = {
  inputTokens: "Input",
  outputTokens: "Output",
  cacheReadTokens: "Cache read",
  cacheWriteTokens: "Cache write",
  reasoningTokens: "Reasoning",
  reportedTotalTokens: "Reported total",
  unclassifiedTokens: "Unclassified",
} satisfies Record<keyof Receipt["usage"], string>;

function utc(value: number | null | undefined) {
  return value == null ? "Unavailable" : `${dateTime.format(value)} UTC`;
}

function usdNanos(value: number | string | null) {
  if (value === null) return "Unavailable";
  const amount = BigInt(value);
  const nanos = amount < BigInt(0) ? -amount : amount;
  const dollars = nanos / nanosPerDollar;
  const remainder = (nanos % nanosPerDollar).toString().padStart(9, "0");
  const decimal = remainder.replace(/0+$/, "").padEnd(2, "0");
  return `${amount < BigInt(0) ? "−" : ""}$${integer.format(dollars)}.${decimal}`;
}

function scopeLabel(scope: KeyScope) {
  return scope === "ingest" ? "Ingest · write only" : "Reporting · read only";
}

function isRequestId(value: string) {
  return /^[A-Za-z0-9_-][A-Za-z0-9_.:-]{0,119}$/.test(value);
}

export function GatewayWorkspace(props: GatewayProps) {
  return (
    <div className={`shell ${styles.workspace} ${styles.appWorkspace}`}>
      <header className={`${styles.header} ${styles.appHeader} ${gateway.header}`}>
        <h1>Inference gateway</h1>
        <Link className="button button-outline" href="/workspace">Back to workspace</Link>
      </header>
      <AuthLoading><p role="status">Opening your workspace…</p></AuthLoading>
      <Unauthenticated>
        <AuthNavigation className="button button-primary" href={signInHref(gatewayHref(props.projectHint, props.receiptHint))}>Sign in</AuthNavigation>
      </Unauthenticated>
      <Authenticated><GatewayAccess {...props} /></Authenticated>
    </div>
  );
}

function GatewayAccess(props: GatewayProps) {
  const account = useQuery(api.account.session, {});
  const overview = useQuery(api.workspaces.overview, account?.profile ? { section: "shell" } : "skip");

  if (account === undefined || (account?.profile && overview === undefined)) {
    return <p role="status">Checking workspace access…</p>;
  }
  if (!account?.profile || !overview) {
    return (
      <section className={styles.panel}>
        <h2>Set up your workspace</h2>
        <p className={styles.hint}>Create a workspace profile before connecting a gateway.</p>
        <Link className="button button-primary" href={accountOnboardingHref(gatewayHref(props.projectHint, props.receiptHint))}>Set up your account</Link>
      </section>
    );
  }
  if (!overview.capabilities["finance:read"] && !overview.capabilities["collectors:manage"]) {
    return (
      <section className={styles.panel}>
        <h2>Gateway access required</h2>
        <p className={styles.hint}>Contact your workspace administrator for reporting or key management access.</p>
      </section>
    );
  }
  return (
    <div className={styles.appLayout}>
      <WorkspaceNavigation {...getWorkspaceNavigation(overview)} selected="Gateway" />
      <div className={styles.appContent}>
        <GatewayProjects key={overview.workspace.id} overview={overview} {...props} />
      </div>
    </div>
  );
}

function GatewayProjects({ overview, projectHint, receiptHint, today }: GatewayProps & { overview: Overview }) {
  const router = useRouter();
  const projects = usePaginatedQuery(api.gatewayCredentials.projects, {}, { initialNumItems: 50 });
  const [pending, setPending] = useState(false);
  const [navigating, startNavigation] = useTransition();
  const locked = pending || navigating;
  const active = projects.results.filter((project) => project.archivedAt === undefined);
  const lookupProject = projectHint !== null && !active.some((project) => project._id === projectHint);
  const linkedProject = useQuery(api.gatewayCredentials.project, lookupProject ? { projectId: projectHint } : "skip");
  const options = linkedProject ? [linkedProject, ...active] : active;
  const project = projectHint ? options.find((item) => item._id === projectHint) : options[0];
  const loading = !project && (projects.status === "LoadingFirstPage" || (lookupProject && linkedProject === undefined));
  const canReport = overview.capabilities["finance:read"];
  const canManageKeys = overview.capabilities["collectors:manage"];

  function selectProject(id: string) {
    if (locked || id === project?._id || !options.some((item) => item._id === id)) return;
    startNavigation(() => router.push(gatewayHref(id, null), { scroll: false }));
  }

  return (
    <div className={styles.body}>
      <section className={`${styles.panel} ${gateway.projectPanel}`} aria-labelledby="gateway-project-title">
        <WorkspacePageHeader
          id="gateway-project-title"
          title="Gateway project"
          description={overview.workspace.name}
          action={!loading && options.length > 0 && (
            <div className={`${styles.form} ${gateway.touchForm} ${gateway.projectPicker}`}>
              <label>
                Project
                <select value={project?._id ?? ""} onChange={(event) => selectProject(event.target.value)} disabled={locked}>
                  <option value="" disabled>Select a project</option>
                  {options.map((item) => <option key={item._id} value={item._id}>{item.name}</option>)}
                </select>
              </label>
            </div>
          )}
        />
        {loading ? (
          <p role="status" className={styles.hint}>Loading projects…</p>
        ) : (
          <>
            {navigating && <p className={styles.hint} role="status">Switching projects…</p>}
            {projectHint && !project && (
              <p className={styles.hint} role="status">
                The linked project is unavailable in this workspace. {options.length ? "Choose an active project or " : ""}
                <Link href="/workspace">switch workspaces</Link>.
              </p>
            )}
            {!options.length && projects.status === "Exhausted" && (
              <>
                <p className={styles.hint}>
                  {overview.capabilities["members:manage"]
                    ? "Create a project to start collecting gateway receipts."
                    : "Ask a workspace admin to create an active project for gateway receipts."}
                </p>
                <Link className="button button-outline" href={workspaceHref("Teams", overview.capabilities["members:manage"] || overview.capabilities["finance:read"] ? "projects" : undefined)}>
                  {overview.capabilities["members:manage"] ? "Create a project" : "View workspace teams"}
                </Link>
              </>
            )}
            {(projects.status === "CanLoadMore" || projects.status === "LoadingMore") && (
              <button className={`button button-outline ${gateway.more}`} type="button" onClick={() => projects.loadMore(50)} disabled={projects.status === "LoadingMore"}>
                {projects.status === "LoadingMore" ? "Loading projects…" : "Load more projects"}
              </button>
            )}
            {project && (
              <nav className={gateway.sectionNav} aria-label="Gateway project sections">
                {canReport && <>
                  <a href="#gateway-receipts">Receipts</a>
                  <a href="#gateway-analytics">Analytics</a>
                  <a href="#gateway-evals">Evaluations</a>
                </>}
                {canManageKeys && <a href="#gateway-keys">Keys</a>}
              </nav>
            )}
          </>
        )}
      </section>
      {project && canReport && (
        <>
          <GatewayReceipts
            key={`${project._id}:${receiptHint ?? ""}`}
            projectId={project._id}
            receiptHint={!projectHint || projectHint === project._id ? receiptHint : null}
            today={today}
            canExport={overview.capabilities["data:export"]}
          />
          <GatewayEvalRuns key={project._id} projectId={project._id} />
        </>
      )}
      {project && receiptHint && !canReport && (
        <section className={styles.panel}>
          <h2>Reporting access required</h2>
          <p className={styles.hint}>Contact your workspace administrator to view this receipt.</p>
        </section>
      )}
      {project && canManageKeys && (
        <GatewayCredentials
          key={`${project._id}:${canReport}`}
          projectId={project._id}
          canReport={canReport}
          locked={locked}
          setProjectPending={setPending}
        />
      )}
    </div>
  );
}

function GatewayEvalRuns({ projectId }: { projectId: Id<"projects"> }) {
  const page = useQuery(api.gatewayEvals.list, { projectId });
  return (
    <section className={`${styles.panel} ${gateway.section}`} id="gateway-evals" aria-labelledby="gateway-evals-title">
      <h2 id="gateway-evals-title">Hosted eval runs</h2>
      {page === undefined ? (
        <p role="status" className={styles.hint}>Loading eval runs…</p>
      ) : page.runs.length === 0 ? (
        <>
          <p className={styles.hint}>Publish a fixture run with a project ingest key to see quality, token usage, and latency here.</p>
          <a className="button button-outline" href="https://docs.usagemax.com/gateway#hosted-evaluation-runs">Set up eval publication</a>
        </>
      ) : (
        <div className={styles.body}>
          {page.runs.map((run) => <GatewayEvalRun key={run.runId} run={run} />)}
        </div>
      )}
    </section>
  );
}

function GatewayEvalRun({ run }: { run: FunctionReturnType<typeof api.gatewayEvals.list>["runs"][number] }) {
  const { report, gate } = run;
  const results = report.routes.flatMap((route) => route.results);
  const passed = report.routes.reduce((sum, route) => sum + route.passed, 0);
  const input = results.reduce((sum, item) => sum + BigInt(item.inputTokens), BigInt(0));
  const output = results.reduce((sum, item) => sum + BigInt(item.outputTokens), BigInt(0));
  const chargeNanos = results.reduce((sum, item) => sum + BigInt(item.chargedMicrousd) * BigInt(1000), BigInt(0));
  const latencies = results.map((item) => item.latencyMs).sort((a, b) => a - b);
  const p95 = latencies[Math.ceil(latencies.length * 0.95) - 1];
  const fixture = report.mode === "fixture";
  const comparison = gate === null ? "Baseline comparison skipped" : gate.passed ? "Baseline passed" : "Quality regression";

  return (
    <details className={`${styles.item} ${gateway.disclosure}`}>
      <summary>{run.runId} · {fixture ? "Fixture" : "Live Sonnely"} · {passed}/{results.length} cases passed · {comparison}</summary>
      <p className={styles.hint}>{report.dataset} {report.datasetVersion} · {report.evaluator} · <time dateTime={new Date(run.createdAt).toISOString()}>{utc(run.createdAt)}</time></p>
      <dl className={gateway.facts}>
        <div><dt>Input / output tokens</dt><dd>{integer.format(input)} / {integer.format(output)}</dd></div>
        <div><dt>{fixture ? "Simulated charge" : "Recorded customer charge"}</dt><dd>{usdNanos(chargeNanos.toString())}</dd></div>
        <div><dt>P95 latency</dt><dd>{p95 === undefined ? "—" : `${integer.format(p95)} ms`}</dd></div>
        {run.baselineRunId && <div><dt>Baseline run</dt><dd>{run.baselineRunId}</dd></div>}
      </dl>
      <div className={`${styles.scroll} ${gateway.scrollRegion}`} role="region" aria-label="Evaluation routes" tabIndex={0}>
        <table className={`${styles.table} ${gateway.metricsTable}`}>
          <thead><tr><th scope="col">Route</th><th scope="col">Provider</th><th scope="col">Model</th><th scope="col">Cases passed</th></tr></thead>
          <tbody>{report.routes.map((route) => (
            <tr key={route.id}>
              <th scope="row">{route.id}</th><td>{route.provider}</td><td>{route.model}</td><td>{route.passed}/{route.total}</td>
            </tr>
          ))}</tbody>
        </table>
      </div>
      {gate && gate.regressions.length > 0 && <>
        <h3>Regressed cases</h3>
        <ul>{gate.regressions.map(({ routeId, caseId }) => <li key={`${routeId}/${caseId}`}>{routeId} / {caseId}</li>)}</ul>
      </>}
    </details>
  );
}

function GatewayOperations({ projectId, from, through }: { projectId: Id<"projects">; from: string; through: string }) {
  const report = useQuery(api.gatewayOperations.workspaceReport, { projectId, from, through });
  if (!report) return (
    <section className={`${styles.panel} ${gateway.section}`} id="gateway-analytics" aria-labelledby="gateway-analytics-title" tabIndex={-1}>
      <h2 id="gateway-analytics-title">Gateway analytics</h2>
      <p className={styles.hint} role="status">Loading gateway analytics…</p>
    </section>
  );
  const { overall, alerts } = report;
  const { chargeCovered, requests } = overall;
  const legacyChargeTotal = chargeCovered === undefined && overall.customerChargeNanos !== "0";
  let customerCharge = "—";
  if (requests > 0) {
    if (chargeCovered === 0) customerCharge = "Unreported";
    else if (chargeCovered === undefined && !legacyChargeTotal) customerCharge = "Coverage unavailable";
    else customerCharge = usdNanos(overall.customerChargeNanos);
  }
  const partialChargeCoverage = chargeCovered !== undefined && chargeCovered > 0 && chargeCovered < requests;
  const rules = { provider_errors: "Provider errors", slow_provider: "Slow provider", billing_pending: "Pending billing" };
  return <section className={`${styles.panel} ${gateway.section}`} id="gateway-analytics" aria-labelledby="gateway-analytics-title" tabIndex={-1}>
    <div className={gateway.analyticsHeading}>
      <h2 id="gateway-analytics-title">Gateway analytics</h2>
      <p className={styles.hint}>{from} to {through} UTC</p>
    </div>
    <dl className={gateway.analyticsMetrics}>
      <div><dt>Requests</dt><dd>{integer.format(overall.requests)}</dd></div>
      <div><dt>Failed requests</dt><dd>{integer.format(overall.errors)}</dd></div>
      <div><dt>P95 time to settlement</dt><dd>{milliseconds(overall.latency)}</dd></div>
      <div><dt>P95 time to first token</dt><dd>{milliseconds(overall.firstToken)}</dd></div>
    </dl>
    <dl className={`${gateway.facts} ${gateway.analyticsFacts}`}>
      <div><dt>Provider attempts</dt><dd>{integer.format(overall.providerAttempts)}</dd></div>
      <div><dt>Traced requests</dt><dd>{integer.format(overall.traces)}</dd></div>
      <div><dt>Input / output tokens</dt><dd>{integer.format(overall.inputTokens)} / {integer.format(overall.outputTokens)}</dd></div>
      <div><dt>Cached input tokens</dt><dd>{integer.format(overall.cachedTokens)}</dd></div>
      <div>
        <dt>Recorded customer charges</dt>
        <dd>
          {customerCharge}
          {partialChargeCoverage && <small className={styles.hint}> ({integer.format(chargeCovered)} of {integer.format(requests)} receipts)</small>}
          {legacyChargeTotal && <small className={styles.hint}> (coverage unavailable)</small>}
        </dd>
      </div>
      <div><dt>Known provider cost</dt><dd>{overall.costCovered ? usdNanos(overall.knownProviderCostNanos) : "—"}</dd></div>
      <div><dt>Margin on covered requests</dt><dd>{overall.marginCovered ? usdNanos(overall.coveredMarginNanos) : "—"}</dd></div>
      <div><dt>Invoice-confirmed receipts</dt><dd>{integer.format(overall.invoiceConfirmed)}</dd></div>
    </dl>
    <p className={styles.hint}>
      Provider cost is available for {integer.format(overall.costCovered)} of {integer.format(overall.requests)} receipts.
      The report covers up to {integer.format(report.limit)} recent retained receipts. Latency percentiles use receipts with timestamps.
    </p>
    {report.truncated && <p className={styles.hint}>This report reached its receipt limit. Choose a shorter date range to see more detail.</p>}
    {report.groupsTruncated && <p className={styles.hint}>Showing up to 100 providers and 100 models.</p>}
    {alerts.truncated && (
      <p className={styles.hint} role="status">
        <strong>Limited alert coverage.</strong> Provider checks use up to the latest 1,000 receipts per hour. Alerts or pending charges may be incomplete.
      </p>
    )}
    <div className={gateway.breakdowns}>
      <GatewayBreakdown label="Daily activity" rows={report.daily} />
      <GatewayBreakdown label="Provider breakdown" rows={report.providers} />
      <GatewayBreakdown label="Model breakdown" rows={report.models} />
      <details className={`${styles.item} ${gateway.disclosure}`}>
        <summary>Operational alerts</summary>
        <p className={styles.hint}>{alerts.evaluatedAt === null
          ? "Alert evaluation pending."
          : `Last evaluated ${utc(alerts.evaluatedAt)}. Up to 50 project alerts appear here, with open alerts first.`}</p>
        {alerts.items.length ? <ul>{alerts.items.map((alert) => (
          <li key={`${alert.key}:${alert.openedAt}`}>
            {rules[alert.rule]} · {alert.provider} · {alert.resolvedAt === undefined ? "Open" : "Resolved"} · {utc(alert.updatedAt)}
            <p className={styles.hint}>
              {alert.rule === "provider_errors"
                ? `${integer.format(alert.observed)}% errors across ${integer.format(alert.samples)} attempts`
                : alert.rule === "slow_provider"
                  ? `P95 ${integer.format(alert.observed)} ms across ${integer.format(alert.samples)} samples`
                  : `${integer.format(alert.observed)} pending ${alert.observed === 1 ? "receipt" : "receipts"}`}
            </p>
          </li>
        ))}</ul> : alerts.evaluatedAt !== null && !alerts.truncated ? <p>No alerts have been recorded for this project.</p> : null}
      </details>
    </div>
  </section>;
}

function milliseconds(sample: Report["overall"]["latency"]) {
  return sample ? `${integer.format(sample.p95)} ms` : "—";
}

function GatewayBreakdown({ label, rows }: { label: string; rows: Report["daily"] }) {
  if (!rows.length) return null;
  return (
    <details className={`${styles.item} ${gateway.disclosure}`}>
      <summary>{label}</summary>
      <div className={`${styles.scroll} ${gateway.scrollRegion}`} role="region" aria-label={label} tabIndex={0}>
        <table className={`${styles.table} ${gateway.metricsTable}`}>
          <thead><tr>
            <th scope="col">Name</th><th scope="col">Requests</th><th scope="col">Attempts</th>
            <th scope="col">P95 settlement</th><th scope="col">Known provider cost</th>
          </tr></thead>
          <tbody>{rows.map((row) => <tr key={row.key}>
            <th scope="row">{row.key}</th><td>{integer.format(row.requests)}</td>
            <td>{integer.format(row.providerAttempts)}</td><td>{milliseconds(row.latency)}</td>
            <td>{row.costCovered ? usdNanos(row.knownProviderCostNanos) : "—"}</td>
          </tr>)}</tbody>
        </table>
      </div>
    </details>
  );
}

function GatewayReceipts({ projectId, receiptHint, today, canExport }: {
  projectId: Id<"projects">; receiptHint: string | null; today: string; canExport: boolean;
}) {
  const lastWeek = new Date(Date.parse(today) - 6 * dayMs).toISOString().slice(0, 10);
  const [range, setRange] = useState({ from: lastWeek, through: today });
  const { from, through } = range;
  const exportSearch = new URLSearchParams({ dataset: "gateway-receipts", projectId, from, through });
  const history = usePaginatedQuery(api.gatewayReceipts.history, { projectId, ...range }, { initialNumItems: 50 });
  const [requested, selectReceipt] = useState(receiptHint);
  const [search, setSearch] = useState(receiptHint ?? "");
  const [searchError, setSearchError] = useState(false);
  const detail = useRef<HTMLDivElement>(null);
  const focusNext = useRef(false);
  const receipt = useQuery(api.gatewayReceipts.get, requested ? { projectId, requestId: requested } : "skip");

  useEffect(() => {
    if (focusNext.current && receipt !== undefined) {
      detail.current?.focus();
      focusNext.current = false;
    }
  }, [receipt, requested]);

  function openReceipt(requestId: string) {
    setSearchError(false);
    if (requested === requestId) {
      detail.current?.focus();
      return;
    }
    focusNext.current = true;
    selectReceipt(requestId);
  }

  function applyRange(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    const from = String(data.get("gateway-from"));
    const through = String(data.get("gateway-through"));
    const elapsed = Date.parse(through) - Date.parse(from);
    if (!Number.isFinite(elapsed) || elapsed < 0 || elapsed >= 31 * dayMs || through > today || from < "2024-01-01") {
      const field = event.currentTarget.elements.namedItem("gateway-through") as HTMLInputElement;
      field.setCustomValidity("Choose a start and end date within 31 days.");
      field.reportValidity();
      return;
    }
    setRange({ from, through });
  }

  function findReceipt(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const requestId = search.trim();
    if (!isRequestId(requestId)) {
      setSearchError(true);
      return;
    }
    openReceipt(requestId);
  }

  function chooseRecentReceipt(requestId: string) {
    setSearch(requestId);
    openReceipt(requestId);
  }

  return <>
    <section className={`${styles.panel} ${gateway.section}`} id="gateway-receipts" aria-labelledby="gateway-receipts-title">
      <h2 id="gateway-receipts-title">Request receipts</h2>
      <form className={`${styles.form} ${gateway.touchForm} ${gateway.stackForm}`} onSubmit={findReceipt}>
        <label>
          Request ID
          <input
            value={search}
            onChange={(event) => { setSearch(event.target.value); setSearchError(false); }}
            maxLength={120}
            required
            spellCheck={false}
            autoCapitalize="none"
            aria-invalid={searchError || undefined}
            aria-describedby={searchError ? "gateway-search-error" : undefined}
            placeholder="Paste a request ID"
          />
        </label>
        <button className="button button-outline" type="submit">Find receipt</button>
      </form>
      {searchError && <p id="gateway-search-error" className={styles.notice} data-error="true" role="alert">The request ID format is invalid. Try copying it directly from your gateway logs.</p>}
      {requested && (
        <div id="selected-gateway-receipt" ref={detail} className={gateway.detail} role="region" aria-label="Selected receipt" tabIndex={-1}>
          {receipt === undefined ? <p role="status">Loading receipt…</p> : receipt ? <ReceiptDetail receipt={receipt} projectId={projectId} /> : (
            <div className={styles.empty}><p>This receipt is unavailable in the selected project.</p></div>
          )}
        </div>
      )}
      <h3 className={gateway.rangeHeading}>Settlement dates</h3>
      <form className={`${styles.form} ${gateway.touchForm} ${gateway.dates}`} aria-label="Settlement dates" onSubmit={applyRange} onChange={(event) => {
        const field = event.currentTarget.elements.namedItem("gateway-through") as HTMLInputElement;
        field.setCustomValidity("");
      }}>
        <label>From (UTC)<input name="gateway-from" type="date" required defaultValue={lastWeek} min="2024-01-01" max={today} /></label>
        <label>Through (UTC)<input name="gateway-through" type="date" required defaultValue={today} min="2024-01-01" max={today} /></label>
        <button className="button button-outline" type="submit">Apply dates</button>
      </form>
      <div className={gateway.appliedRange}>
        <p className={styles.hint} role="status">Settlements from {from} through {through} UTC.</p>
        {canExport && <a className="button button-outline" href={`/api/workspace/export?${exportSearch}`}>Export these dates</a>}
      </div>
      <h3 className={gateway.rangeHeading}>Recent receipts</h3>
      {history.status === "LoadingFirstPage" ? (
        <p className={styles.hint} role="status">Loading settlements…</p>
      ) : history.results.length === 0 && history.status === "Exhausted" ? (
        <div className={styles.empty}><p>No receipts for this project in this range. Change the dates or find a retained receipt by request ID.</p></div>
      ) : (
        <>
          <p className={styles.hint} role="status">{integer.format(history.results.length)} {history.results.length === 1 ? "receipt" : "receipts"} loaded · Newest first</p>
          <div className={`${styles.scroll} ${gateway.desktopTable} ${gateway.receiptsTable} ${gateway.scrollRegion}`} role="region" aria-label="Recent gateway receipts" tabIndex={0}>
            <table className={styles.table}>
              <thead>
                <tr>
                  <th scope="col">Request</th>
                  <th scope="col">Provider</th>
                  <th scope="col">Settled</th>
                  <th scope="col">Status</th>
                </tr>
              </thead>
              <tbody>
                {history.results.map((row) => (
                  <tr key={row.requestId}>
                    <td>
                      <ReceiptButton requestId={row.requestId} selected={requested === row.requestId} onSelect={chooseRecentReceipt} />
                      <small>{row.resolvedModel ?? row.model}</small>
                    </td>
                    <td>{row.provider}</td>
                    <td>{utc(row.settledAt)}</td>
                    <td>{states[row.status]}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <ul className={gateway.mobileRecords} role="list" aria-label="Recent gateway receipts">
            {history.results.map((row) => (
              <li key={row.requestId}>
                <ReceiptButton requestId={row.requestId} selected={requested === row.requestId} onSelect={chooseRecentReceipt} />
                <p className={gateway.recordMeta}>{row.resolvedModel ?? row.model} · {row.provider}</p>
                <p className={gateway.receiptStatus}>
                  <time dateTime={new Date(row.settledAt).toISOString()}>{utc(row.settledAt)}</time>
                  <span>{states[row.status]}</span>
                </p>
              </li>
            ))}
          </ul>
          {history.status !== "Exhausted" && (
            <button type="button" className="button button-outline" disabled={history.status === "LoadingMore"}
              onClick={() => history.loadMore(50)}>
              {history.status === "LoadingMore" ? "Loading receipts…" : "Load older receipts"}
            </button>
          )}
        </>
      )}
    </section>
    <GatewayOperations projectId={projectId} from={from} through={through} />
  </>;
}

function ReceiptButton({ requestId, selected, onSelect }: { requestId: string; selected: boolean; onSelect: (requestId: string) => void }) {
  return (
    <button className={gateway.receiptButton} type="button" onClick={() => onSelect(requestId)} aria-pressed={selected} aria-label={`View receipt ${requestId}`}>
      {requestId}
    </button>
  );
}

function ReceiptDetail({ receipt, projectId }: { receipt: Receipt; projectId: Id<"projects"> }) {
  const query = new URLSearchParams({ projectId, requestId: receipt.requestId });
  return (
    <article className={styles.item}>
      <header className={gateway.detailHeader}>
        <div>
          <h3>{receipt.resolvedModel ?? receipt.model}</h3>
          <p className={styles.hint}>{receipt.provider} · {states[receipt.status]} · Revision {receipt.revision}</p>
        </div>
        <Link className="button button-outline" href={`/workspace/gateway?${query}#gateway-receipts`}>Open receipt link</Link>
      </header>
      <dl className={gateway.facts}>
        <div><dt>Request ID</dt><dd><code>{receipt.requestId}</code></dd></div>
        <div><dt>Trace ID</dt><dd>{receipt.traceId ? <code>{receipt.traceId}</code> : "Unavailable"}</dd></div>
        <div><dt>Requested model</dt><dd>{receipt.model}</dd></div>
        <div><dt>Resolved model</dt><dd>{receipt.resolvedModel ?? "Unavailable"}</dd></div>
        <div><dt>Started</dt><dd>{utc(receipt.startedAt)}</dd></div>
        <div><dt>First token</dt><dd>{utc(receipt.firstTokenAt)}</dd></div>
        <div><dt>Settled</dt><dd>{utc(receipt.settledAt)}</dd></div>
        <div><dt>Streaming</dt><dd>{receipt.stream === undefined ? "Unavailable" : receipt.stream ? "Yes" : "No"}</dd></div>
      </dl>
      {receipt.trace && <>
        <h4>Request spans</h4>
        <p className={styles.hint}>{receipt.trace.billingStatus === "pending" ? "Billing pending" : "Billing final"}</p>
        <ol>
          {receipt.trace.spans.map((span) => (
            <li key={span.spanId}>
              {span.kind} · {span.endedAt - span.startedAt} ms · {span.status}
              {span.provider && ` · ${span.provider}`}{span.httpStatus && ` · HTTP ${span.httpStatus}`}
              {span.outcome && ` · ${span.outcome.replaceAll("_", " ")}`}
            </li>
          ))}
        </ol>
      </>}
      <h4>Accounting</h4>
      <dl className={gateway.facts}>
        <div><dt>Customer charge (USD)</dt><dd>{usdNanos(receipt.customerChargeNanos)}</dd></div>
        <div><dt>Provider cost (USD)</dt><dd>{usdNanos(receipt.providerCostNanos)}</dd></div>
        <div><dt>Provider cost evidence</dt><dd>{costBases[receipt.providerCostBasis]}</dd></div>
      </dl>
      <h4>Tokens</h4>
      <dl className={gateway.facts}>
        {(Object.keys(counterLabels) as Array<keyof Receipt["usage"]>).map((counter) => (
          <div key={counter}>
            <dt>{counterLabels[counter]}</dt>
            <dd>{receipt.usage[counter] === undefined ? "Unreported" : integer.format(receipt.usage[counter])}</dd>
          </div>
        ))}
      </dl>
    </article>
  );
}

function GatewayCredentials({ projectId, canReport, locked, setProjectPending }: {
  projectId: Id<"projects">;
  canReport: boolean;
  locked: boolean;
  setProjectPending: (pending: boolean) => void;
}) {
  const page = useQuery(api.gatewayCredentials.list, { projectId });
  const issue = useAction(api.gatewayCredentials.issue);
  const rotate = useAction(api.gatewayCredentials.rotate);
  const revoke = useMutation(api.gatewayCredentials.revoke);
  const [copyKey, setCopyKey] = useState<string | null>(null);
  const [status, setStatus] = useState("");
  const [error, setError] = useState("");

  async function run(task: () => Promise<{ token?: string }>, success: string) {
    if (locked) return;
    setProjectPending(true);
    setCopyKey(null);
    setError("");
    setStatus("");
    try {
      const result = await task();
      setCopyKey(result.token ?? null);
      setStatus(success);
    } catch {
      setError("The gateway key could not be updated. Check your access or try again.");
    } finally {
      setProjectPending(false);
    }
  }

  function createKey(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (locked) return;
    const form = event.currentTarget;
    const data = new FormData(form);
    const name = String(data.get("name") ?? "").trim();
    const scope = data.get("scope") === "report" ? "report" : "ingest";
    if (!name || (scope === "report" && !canReport)) return;
    void run(async () => {
      const result = await issue({ projectId, name, scope });
      form.reset();
      return result;
    }, "Gateway key created.");
  }

  function manageKey(key: Credential, operation: "rotate" | "revoke") {
    if (locked || key.revokedAt !== null || (key.scope === "report" && !canReport)) return;
    const question = operation === "rotate"
      ? `Rotate “${key.name}”? The current key stops working immediately. Save the replacement when it appears.`
      : `Revoke “${key.name}”? Its current key stops working immediately.`;
    if (!window.confirm(question)) return;
    if (operation === "rotate") void run(() => rotate({ credentialId: key._id }), "Gateway key rotated.");
    else void run(async () => { await revoke({ credentialId: key._id }); return {}; }, "Gateway key revoked.");
  }

  return (
    <section className={`${styles.panel} ${gateway.section}`} id="gateway-keys" aria-labelledby="gateway-keys-title" aria-busy={locked}>
      <h2 id="gateway-keys-title">Gateway keys</h2>
      <form className={`${styles.form} ${gateway.touchForm} ${gateway.stackForm}`} onSubmit={createKey}>
        <label>Key name<input name="name" required maxLength={80} placeholder="Production gateway" disabled={locked} /></label>
        <label>
          Scope
          <select name="scope" defaultValue="ingest" disabled={locked}>
            <option value="ingest">{scopeLabel("ingest")}</option>
            {canReport && <option value="report">{scopeLabel("report")}</option>}
          </select>
        </label>
        <button className="button button-primary" type="submit" disabled={locked}>Create key</button>
      </form>
      {error && <p className={styles.notice} data-error="true" role="alert">{error}</p>}
      {status && <p className={styles.hint} role="status">{status}</p>}
      {copyKey && (
        <div className={`${styles.item} ${gateway.detail}`}>
          <h3>Copy your gateway key</h3>
          <p id="new-gateway-key-hint" className={styles.hint}>Save it in your gateway’s secret manager. It is shown once.</p>
          <div className={styles.toolbar}>
            <CopyButton value={copyKey} />
            <button className="button button-outline" type="button" onClick={() => setCopyKey(null)}>Dismiss key</button>
          </div>
          <input
            className={gateway.secret}
            type="text"
            aria-label="New gateway key"
            aria-describedby="new-gateway-key-hint"
            value={copyKey}
            readOnly
            spellCheck={false}
            onFocus={(event) => event.currentTarget.select()}
          />
        </div>
      )}
      {page === undefined ? (
        <p role="status" className={styles.hint}>Loading gateway keys…</p>
      ) : page.credentials.length === 0 ? (
        <div className={styles.empty}><p>No keys available for this project.</p></div>
      ) : (
        <>
          {page.truncated && <p className={styles.hint}>Key history is truncated.</p>}
          <div className={`${styles.scroll} ${gateway.desktopTable} ${gateway.scrollRegion}`} role="region" aria-label="Project gateway keys" tabIndex={0}>
            <table className={styles.table}>
              <thead><tr><th scope="col">Name</th><th scope="col">Scope</th><th scope="col">Last success</th><th scope="col">Actions</th></tr></thead>
              <tbody>
                {page.credentials.map((key) => (
                  <tr key={key._id}>
                    <td>{key.name}<small>{key.keyPrefix}… · {key.revokedAt === null ? "Active" : "Revoked"}</small></td>
                    <td>{scopeLabel(key.scope)}</td>
                    <td>{key.lastSuccessAt === null ? "Never" : utc(key.lastSuccessAt)}</td>
                    <td>
                      <CredentialActions credential={key} canReport={canReport} locked={locked} onManage={manageKey} />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <ul className={gateway.mobileRecords} role="list" aria-label="Project gateway keys">
            {page.credentials.map((key) => (
              <li key={key._id}>
                <strong className={gateway.recordName}>{key.name}</strong>
                <p className={gateway.recordMeta}>{key.keyPrefix}… · {key.revokedAt === null ? "Active" : "Revoked"}</p>
                <dl className={gateway.recordFacts}>
                  <div><dt>Scope</dt><dd>{scopeLabel(key.scope)}</dd></div>
                  <div><dt>Last success</dt><dd>{key.lastSuccessAt === null ? "Never" : utc(key.lastSuccessAt)}</dd></div>
                </dl>
                <CredentialActions credential={key} canReport={canReport} locked={locked} onManage={manageKey} />
              </li>
            ))}
          </ul>
        </>
      )}
    </section>
  );
}

function CredentialActions({ credential, canReport, locked, onManage }: {
  credential: Credential; canReport: boolean; locked: boolean;
  onManage: (credential: Credential, operation: "rotate" | "revoke") => void;
}) {
  if (credential.revokedAt !== null || (credential.scope === "report" && !canReport)) return null;
  return (
    <div className={gateway.keyActions}>
      <button type="button" disabled={locked} onClick={() => onManage(credential, "rotate")} aria-label={`Rotate ${credential.name}`}>Rotate</button>
      <button type="button" disabled={locked} onClick={() => onManage(credential, "revoke")} aria-label={`Revoke ${credential.name}`}>Revoke</button>
    </div>
  );
}
