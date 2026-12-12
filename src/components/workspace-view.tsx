"use client";

/* Export links intentionally use full-document downloads, not the Next router. */
/* eslint-disable @next/next/no-html-link-for-pages */

import Link from "next/link";
import { accountOnboardingHref, billingAccountHref, connectComputerHref, connectTelemetryHref, gatewayHref, signInHref, workspaceHref, workspaceUsageHref, type WorkspaceTab, type WorkspaceUsageFilters } from "@/lib/product-navigation";
import { createContext, useContext, useDeferredValue, useEffect, useId, useRef, useState } from "react";
import type { FormEvent, ReactNode } from "react";
import {
  Authenticated,
  AuthLoading,
  Unauthenticated,
  useAction,
  useMutation,
  usePaginatedQuery,
  useQueries,
  useQuery,
} from "convex/react";
import { useAuth } from "@workos-inc/authkit-nextjs/components";
import type { FunctionReturnType } from "convex/server";
import { api } from "../../convex/_generated/api";
import type { Doc, Id } from "../../convex/_generated/dataModel";
import { dayFromTimestamp, isValidHistoricalDay, MIN_EVENT_TIME, trackedCost, trailingDayCutoff } from "../../convex/lib";
import { AuthNavigation } from "./auth-navigation";
import { useUtcDay } from "./use-utc-day";
import { WorkspaceDashboard } from "./workspace-dashboard";
import { ModelCoverage } from "./workspace-model-coverage";
import { getWorkspaceNavigation, WorkspaceNavigation } from "./workspace-navigation";
import { WorkspacePageHeader } from "./workspace-page-header";
import financeStyles from "./workspace-finance.module.css";
import settings from "./workspace-settings.module.css";
import styles from "./workspace.module.css";

type Overview = FunctionReturnType<typeof api.workspaces.overview>;
type Role = "admin" | "finance" | "manager" | "member" | "auditor" | "viewer";
type Runner = (
  operation: () => Promise<unknown>,
  message?: string,
) => Promise<boolean>;
const Operations = createContext<{ run: Runner; busy: boolean }>({
  run: async () => false,
  busy: false,
});
const Timezone = createContext("UTC");
const numeric = new Intl.NumberFormat("en", {
  notation: "compact",
  maximumFractionDigits: 2,
});
function money(value: number | undefined | null, currency = "USD") {
  return value == null
    ? "—"
    : new Intl.NumberFormat("en", {
        style: "currency",
        currency,
        maximumFractionDigits: 2,
      }).format(value / 1e6);
}
function micros(value: FormDataEntryValue | null) {
  const text = String(value ?? "").trim();
  if (!/^-?\d+(\.\d{1,6})?$/.test(text))
    throw new Error("Enter an amount with up to six decimal places.");
  const amount = Math.round(Number(text) * 1e6);
  if (!Number.isSafeInteger(amount)) throw new Error("Amount is too large.");
  return amount;
}
function useDateTime() {
  const timezone = useContext(Timezone);
  return (value?: number) =>
    value
      ? new Intl.DateTimeFormat("en", {
          timeZone: timezone,
          dateStyle: "medium",
          timeStyle: "short",
        }).format(value)
      : "Not yet synced";
}
function text(data: FormData, key: string) {
  return String(data.get(key) ?? "");
}
function readableError(error: unknown) {
  const value = String(error);
  const known: Record<string, string> = {
    FORBIDDEN: "Your role does not allow this action.",
    SESSION_REFRESH_REQUIRED:
      "Your access changed. Sign out and back in to refresh it.",
    ENTERPRISE_REQUIRED:
      "This workspace needs an enterprise agreement for this feature.",
    PROVIDER_VAULT_NOT_CONFIGURED:
      "Provider connections are awaiting secure vault configuration by the UsageMax operator.",
    ORGANIZATION_SERVICE_NOT_CONFIGURED:
      "Organization administration is awaiting WorkOS configuration.",
    INVITATION_ALREADY_PENDING:
      "An invitation is already pending for this address.",
    INVITATION_NOT_PENDING:
      "This invitation is no longer pending. Check the member list before sending a new one.",
    FREE_WORKSPACE_MEMBER_LIMIT:
      "Free workspaces support 10 members, including pending invitations.",
    TEAM_WORKSPACE_MEMBER_LIMIT:
      "Team workspaces support 100 members, including pending invitations.",
    TRANSFER_OWNERSHIP_FIRST:
      "The workspace owner cannot be removed. Contact support for an ownership transfer.",
    MEASUREMENT_AND_BASELINE_REQUIRED:
      "Move the action to measuring and record a baseline, result evidence and observed savings first.",
    LEDGER_ENTRY_CHANGED: "This entry changed while you were editing. Cancel and reopen it to review the latest version.",
    LEDGER_ID_IN_USE: "That record ID is already in use. Edit the existing record or choose a new ID.",
    INVALID_ENTRY: "Check the record ID, provider and invoice details.",
    MANUAL_ENTRY_NOT_FOUND: "This manual entry is no longer available. Choose another ledger entry.",
    CREDIT_MUST_BE_NEGATIVE: "Enter credits as a negative amount.",
    INVALID_CURRENCY: "Enter a three-letter currency code such as USD or EUR.",
    INVALID_AMOUNT: "Only credits and adjustments can be negative. Check the amount and try again.",
    INVALID_DAY: "Enter a date from January 1, 2024 through today.",
    INVALID_BUDGET: "Enter a positive monthly amount, a valid currency and a whole percentage from 1 to 100.",
    BUDGET_LIMIT: "This workspace has reached its budget limit. Edit an existing budget or remove one first.",
    INVALID_SAVINGS_EVIDENCE: "Check the currency, potential amount and evidence for this proposal.",
    "Enter an amount with up to six decimal places.": "Enter an amount with up to six decimal places.",
    MANAGED_BY_IDENTITY_PROVIDER:
      "Manage this member in your identity provider.",
    INVITATION_SEND_FAILED:
      "The invitation result is uncertain. Check WorkOS before sending another invitation.",
    OWNER_REQUIRED: "Only the workspace owner can manage administrators.",
    SAVED_VIEW_LIMIT: "Remove a saved view before adding another (30 maximum).",
    TEAM_LIMIT_REACHED: "This workspace has reached its team limit.",
    TEAM_NAME_TAKEN: "A team with that name already exists.",
    TEAM_ARCHIVED: "Choose an active team, or remove the team assignment.",
  };
  for (const [key, message] of Object.entries(known))
    if (value.includes(key)) return message;
  return "That change could not be saved. Check the fields and try again.";
}
function Button({
  children,
  ...props
}: React.ButtonHTMLAttributes<HTMLButtonElement>) {
  const { busy } = useContext(Operations);
  return (
    <button
      className="button button-primary"
      {...props}
      aria-busy={busy || undefined}
      disabled={busy || props.disabled}
    >
      {children}
    </button>
  );
}
function Field({
  label,
  children,
  wide,
}: {
  label: string;
  children: ReactNode;
  wide?: boolean;
}) {
  return (
    <label className={wide ? styles.wide : undefined}>
      {label}
      {children}
    </label>
  );
}
function Form({
  children,
  submit,
  resetOnSuccess = true,
}: {
  children: ReactNode;
  submit: (data: FormData) => Promise<unknown>;
  resetOnSuccess?: boolean;
}) {
  const { run } = useContext(Operations);
  return (
    <form
      className={styles.form}
      onSubmit={(event: FormEvent<HTMLFormElement>) => {
        event.preventDefault();
        const form = event.currentTarget;
        const data = new FormData(form);
        void run(() => submit(data)).then((ok) => {
          if (ok && resetOnSuccess) form.reset();
        });
      }}
    >
      {children}
    </form>
  );
}
function Panel({
  title,
  children,
  action,
  eyebrow,
  id,
}: {
  title: string;
  id?: string;
  children: ReactNode;
  action?: ReactNode;
  eyebrow?: string;
}) {
  const section = useRef<HTMLElement>(null);
  useEffect(() => {
    if (id && window.location.hash === `#${id}`) section.current?.scrollIntoView();
  }, [id]);
  return (
    <section className={styles.panel} id={id} ref={section} aria-labelledby={id ? `${id}-heading` : undefined}>
      <div className={styles.sectionHeader}>
        <div className={styles.panelTitle}>
          {eyebrow && <span className={styles.panelEyebrow}>{eyebrow}</span>}
          <h2 id={id ? `${id}-heading` : undefined} tabIndex={id ? -1 : undefined}>{title}</h2>
        </div>
        {action}
      </div>
      {children}
    </section>
  );
}
function LoadingState({ label }: { label: string }) {
  return (
    <div className={styles.loadingState} role="status">
      <span className={styles.loadingStateMark} aria-hidden="true" />
      <span>{label}</span>
    </div>
  );
}
function Empty({ children }: { children: ReactNode }) {
  return (
    <div className={styles.empty} role="status">
      <span className={styles.emptyMark} aria-hidden="true">
        —
      </span>
      <p>{children}</p>
    </div>
  );
}
function More({ status, load }: { status: string; load: (n: number) => void }) {
  return status === "CanLoadMore" ? (
    <button className="button button-outline" onClick={() => load(40)}>
      Load more
    </button>
  ) : status === "LoadingMore" ? (
    <p className={styles.loadingNote} role="status">
      <span aria-hidden="true" />
      Loading more…
    </p>
  ) : null;
}
function Table({
  headings,
  children,
  label,
}: {
  headings: string[];
  children: ReactNode;
  label: string;
}) {
  const scroll = useRef<HTMLDivElement>(null);
  const hintId = useId();
  const [overflowing, setOverflowing] = useState(false);

  useEffect(() => {
    const region = scroll.current;
    const table = region?.firstElementChild;
    if (!region || !table) return;
    const observer = new ResizeObserver(() => {
      setOverflowing(region.clientWidth > 0 && region.scrollWidth > region.clientWidth);
    });
    observer.observe(region);
    observer.observe(table);
    return () => observer.disconnect();
  }, []);

  return (
    <div className={styles.tableFrame}>
      {overflowing && <p id={hintId} className={styles.scrollHint}>Scroll for more columns</p>}
      <div
        className={styles.scroll}
        ref={scroll}
        tabIndex={overflowing ? 0 : undefined}
        role="region"
        aria-label={label}
        aria-describedby={overflowing ? hintId : undefined}
      >
        <table className={styles.table}>
          <thead>
            <tr>
              {headings.map((h) => (
                <th scope="col" key={h}>
                  {h}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>{children}</tbody>
        </table>
      </div>
    </div>
  );
}

type WorkspaceSelection = { tab?: WorkspaceTab; billingStatus?: string; usageFilters?: WorkspaceUsageFilters };

export function WorkspaceView({ tab = "Overview", billingStatus, usageFilters }: WorkspaceSelection) {
  return (
    <div className={`shell ${styles.workspace} ${styles.appWorkspace}`}>
      <AuthLoading>
        <LoadingState label="Opening your workspace…" />
      </AuthLoading>
      <Unauthenticated>
        <AuthNavigation href={signInHref(usageFilters ? workspaceUsageHref(usageFilters) : workspaceHref(tab))} className="button button-primary">
          Sign in
        </AuthNavigation>
      </Unauthenticated>
      <Authenticated>
        <WorkspaceGate tab={tab} billingStatus={billingStatus} usageFilters={usageFilters} />
      </Authenticated>
    </div>
  );
}
function WorkspaceGate({ tab = "Overview", billingStatus, usageFilters }: WorkspaceSelection) {
  const account = useQuery(api.account.session, {});
  const bootstrap = useMutation(api.workspaces.bootstrap);
  const [error, setError] = useState("");
  useEffect(() => {
    void bootstrap({}).catch((e) => setError(readableError(e)));
  }, [bootstrap]);
  if (error)
    return (
      <div role="alert">
        {error} <Link href="/account">Account settings</Link>
      </div>
    );
  if (account === undefined)
    return (
      <div className={styles.loadingShell} role="status">
        <span />
        <span />
        <span />
      </div>
    );
  const destination = usageFilters ? workspaceUsageHref(usageFilters) : workspaceHref(tab);
  if (account === null)
    return <p role="alert">Workspace access could not be confirmed. <Link href={accountOnboardingHref(destination)}>Open your account</Link></p>;
  if (!account.profile)
    return (
      <Panel title="Your private workspace">
        <p className={styles.hint}>
          Choose a profile handle to start. Your history and devices remain
          free.
        </p>
        <Link className="button button-primary" href={accountOnboardingHref(destination)}>
          Set up your account
        </Link>
      </Panel>
    );
  return <Workspace tab={tab} billingStatus={billingStatus} usageFilters={usageFilters} />;
}
export function Workspace({ tab = "Overview", billingStatus, usageFilters }: WorkspaceSelection) {
  const preferences = useQuery(api.personal.preferences, {});
  const overview = useQuery(api.workspaces.overview, {
    section: tab === "Teams" ? "teams" : tab === "Billing" ? "billing" : "shell",
  });
  const workspaces = useQuery(api.workspaces.list, {});
  const create = useAction(api.organizationActions.create);
  const selectPersonal = useMutation(api.workspaces.selectPersonal);
  const { switchToOrganization } = useAuth();
  const [message, setMessage] = useState("");
  const [error, setError] = useState(false);
  const [busy, setBusy] = useState(false);
  const [creating, setCreating] = useState(false);
  const [requestId, setRequestId] = useState("");
  const run: Runner = async (operation, success = "Saved.") => {
    if (busy) return false;
    setBusy(true);
    setMessage("");
    setError(false);
    try {
      await operation();
      setMessage(success);
      return true;
    } catch (e) {
      setError(true);
      setMessage(readableError(e));
      return false;
    } finally {
      setBusy(false);
    }
  };
  if (!overview)
    return (
      <div className={styles.loadingShell} role="status">
        <span />
        <span />
        <span />
      </div>
    );
  const cap = overview.capabilities;
  const canLink = !overview.deletionPending && Boolean(cap["collectors:self"] || cap["collectors:manage"]);
  const tierLabel = overview.policy.enterprise
    ? "Enterprise"
    : overview.policy.tier === "team" ? "Team operations" : "Free workspace";
  const initials = overview.workspace.name
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((part) => part[0]?.toUpperCase())
    .join("") || "U";
  const navigation = getWorkspaceNavigation(overview);
  const selected = navigation.tabs.includes(tab) ? tab : "Overview";
  return (
    <Timezone.Provider value={preferences?.timezone ?? "UTC"}>
      <Operations.Provider value={{ run, busy }}>
        <header className={`${styles.header} ${styles.appHeader}`}>
          <div className={styles.headerCopy}>
            <div className={styles.titleLine}>
              <span className={styles.workspaceAvatar} aria-hidden="true">{initials}</span>
              <div>
                <h1>{overview.workspace.name}</h1>
                <p>{overview.workspace.organizationId ? "Company workspace" : "Personal workspace"} · {tierLabel}</p>
              </div>
            </div>
          </div>
          <div className={`${styles.toolbar} ${styles.headerActions}`}>
            {(workspaces?.filter((w) => w.organizationId).length ?? 0) > 0 && (
              <label>
                <span className="sr-only">Switch workspace</span>
                <select
                  aria-label="Switch workspace"
                  value={overview.workspace.organizationId ?? "personal"}
                  onChange={(event) => {
                    const id = event.target.value;
                    if (id)
                      void run(async () => {
                        await selectPersonal({ personal: id === "personal" });
                        if (id !== "personal")
                          await switchToOrganization(id, {
                            returnTo: usageFilters ? workspaceUsageHref(usageFilters) : workspaceHref(selected),
                          });
                      }, "Workspace switched.");
                  }}
                >
                  <option value="personal">Personal workspace</option>
                  {workspaces
                    ?.filter((w) => w.organizationId)
                    .map((w) => (
                      <option key={w.id} value={w.organizationId!}>
                        {w.name}
                      </option>
                    ))}
                </select>
              </label>
            )}
            {cap["workspace:manage"] && (
              <button
                className="button button-outline"
                onClick={() => {
                  setCreating(!creating);
                  if (!requestId) setRequestId(crypto.randomUUID());
                }}
              >
                {creating ? "Close" : "New workspace"}
              </button>
            )}
          </div>
        </header>
        {creating && (
          <Panel title="Create a company workspace">
            <p className={styles.hint}>
              Start free with up to 10 members. Personal history is not copied
              into a company.
            </p>
            <Form
              submit={async (data) => {
                const result = await create({
                  name: text(data, "name"),
                  requestId,
                });
                await selectPersonal({ personal: false });
                await switchToOrganization(result.organizationId, {
                  returnTo: workspaceHref("Teams"),
                });
              }}
            >
              <Field label="Company name">
                <input name="name" required maxLength={80} />
              </Field>
              <Button>Create workspace</Button>
            </Form>
          </Panel>
        )}
        <div className={styles.appLayout}>
          <WorkspaceNavigation {...navigation} selected={selected} onNavigate={() => setMessage("")} />
          <div className={styles.appContent}>
            {tab !== selected && (
              <p className={styles.notice} role="status">
                {tab} is unavailable for your current workspace plan or role.
                {tab === "Connections" && <> <Link href="/enterprise">Explore enterprise connections</Link>.</>}
              </p>
            )}
            {message && (
              <p
                className={styles.notice}
                data-error={error}
                role={error ? "alert" : "status"}
              >
                {message}
              </p>
            )}
            <div
              className={styles.body}
              key={`${overview.workspace.id}:${selected}:${usageFilters ? workspaceUsageHref(usageFilters) : ""}`}
            >
              {selected === "Usage" && <Usage canLink={canLink} canExport={cap["data:export"]} initialFilters={usageFilters} />}
              {selected === "Overview" && (
                cap["finance:read"] ? (
                  <>
                    <WorkspaceDashboard
                      canLink={canLink}
                      defaultRange={preferences?.defaultRange}
                      retentionDays={overview.workspace.retentionDays}
                      personal={!overview.workspace.organizationId}
                      canExport={cap["data:export"]}
                    />
                    <WorkspaceUpdates overview={overview} />
                    <WorkspaceRecentActivity />
                  </>
                ) : (
                  <>
                    <WorkspacePageHeader title="My workspace" description="Usage and spend require a role with finance read access."
                      action={<>
                        <Link className="button button-outline" href={workspaceHref("Teams")}>View teams</Link>
                        <Link className="button button-outline" href={workspaceHref("Settings")}>Preferences</Link>
                      </>} />
                    <WorkspaceUpdates overview={overview} />
                  </>
                )
              )}
              {selected === "Activity" && <Activity />}
              {selected === "Teams" && <Teams overview={overview} />}
              {selected === "Ledger" && <Ledger overview={overview} />}
              {selected === "Budgets" && (
                <Budgets editable={cap["finance:manage"]} />
              )}
              {selected === "Savings" && (
                <Savings editable={cap["finance:manage"]} />
              )}
              {selected === "Connections" && <Connections />}
              {selected === "Billing" && <Billing overview={overview} status={billingStatus} />}
              {selected === "Settings" && <Settings overview={overview} />}
            </div>
          </div>
        </div>
      </Operations.Provider>
    </Timezone.Provider>
  );
}

const overviewUpdates = { updates: { query: api.personal.overviewUpdates, args: {} } };

function WorkspaceUpdates({ overview: { capabilities, deletionPending } }: { overview: Overview }) {
  const { updates } = useQueries(overviewUpdates) as {
    updates?: FunctionReturnType<typeof api.personal.overviewUpdates> | Error;
  };
  const dateTime = useDateTime();
  const month = useUtcDay().slice(0, 7);
  const { run, busy } = useContext(Operations);
  const read = useMutation(api.personal.readNotification);
  const finance = capabilities["finance:read"];
  const inbox = "/workspace?tab=settings#settings-notifications";
  if (updates instanceof Error) return <p className={styles.hint}>Workspace updates are unavailable. <Link className={styles.textButton} href={inbox}>Open notifications</Link></p>;
  if (!updates) return <LoadingState label="Loading workspace updates…" />;
  return (
    <>
      {(!finance || updates.notices.length > 0) && (
        <Panel title="Latest unread notifications" action={<Link className={styles.textButton} href={inbox}>All notifications</Link>}>
          {updates.notices.length ? <ul className={settings.inbox}>
            {updates.notices.map(notice => (
              <li className={settings.notification} key={notice.id}>
                <div>
                  <Link className={styles.textButton} href={notice.kind === "budget" ? workspaceHref("Budgets") : notice.kind === "coverage" ? "/account#account-devices" : inbox}>
                    {notice.title}
                  </Link>
                  <time dateTime={new Date(notice.createdAt).toISOString()}>{dateTime(notice.createdAt)}</time>
                </div>
                <button type="button" disabled={busy} className={styles.textButton} aria-label={`Mark ${notice.title} as read`}
                  onClick={() => void run(() => read({ id: notice.id }), "Marked as read.")}>Mark as read</button>
              </li>
            ))}
          </ul> : <p className={styles.hint}>No unread notifications.</p>}
        </Panel>
      )}
      {!finance && !deletionPending && (capabilities["collectors:self"] || capabilities["collectors:manage"]) && (
        <Panel title="My computers" action={<Link className={styles.textButton} href={connectComputerHref}>Link a computer</Link>}>
          {updates.devices.length ? <>
            <p className={styles.hint}>Up to five recently linked devices. <Link className={styles.textButton} href="/account#account-devices">Manage devices</Link></p>
            <ul className={settings.inbox}>{updates.devices.map(device => (
              <li key={device.id} className={settings.notification}>
                <div><strong>{device.name}</strong><p>{device.syncedAt ? "Last successful sync · " + dateTime(device.syncedAt) : "Waiting for first sync"}</p></div>
                {device.failed && <Link href="/account#account-devices" className={styles.textButton}>Review failed sync</Link>}
              </li>
            ))}</ul>
          </> : <p className={styles.hint}>Link your computer to contribute usage to this workspace and see sync status here.</p>}
        </Panel>
      )}
      {finance && updates.budgets.length > 0 && (
        <Panel title="Monthly budgets" action={<Link className={styles.textButton} href={workspaceHref("Budgets")}>All budgets</Link>}>
          <p className={styles.hint}>Newest active budgets for {month} UTC. Unpriced usage is excluded.</p>
          <ul className={settings.inbox}>{updates.budgets.map(budget => {
            const amount = budget.month === month ? budget.observedMicros : undefined;
            const crossed = amount !== undefined && amount >= budget.limitMicros * budget.thresholdPercent / 100;
            return (
              <li key={budget.id} className={settings.notification}>
                <div><strong>{budget.name}</strong><p>{budget.source} · {budget.thresholdPercent}% alert</p></div>
                <span>{amount !== undefined ? `${financeMoney(amount, budget.currency)} of ` : "No current amount · Limit "}
                  {financeMoney(budget.limitMicros, budget.currency)}{crossed && <strong> · Threshold reached</strong>}</span>
              </li>
            );
          })}</ul>
        </Panel>
      )}
    </>
  );
}

function WorkspaceRecentActivity() {
  const agents = usePaginatedQuery(api.activity.agents, {}, { initialNumItems: 4 });
  const [since] = useState(() => Date.now() - 7 * 86_400_000);
  const outcomes = usePaginatedQuery(api.activity.outcomes, { startAt: since }, { initialNumItems: 4 });
  const dateTime = useDateTime();
  const loading = agents.status === "LoadingFirstPage" || outcomes.status === "LoadingFirstPage";
  return (
    <Panel title="Recent telemetry" action={<Link className={styles.textButton} href={workspaceHref("Activity")}>View activity</Link>}>
      {loading ? <LoadingState label="Loading recent telemetry…" /> : agents.results.length || outcomes.results.length ? (
        <div className={styles.activityGrid}>
          <div>
            <h3>Agents</h3>
            {agents.results.length ? (
              <ul className={styles.recentList}>
                {agents.results.slice(0, 4).map((agent) => (
                  <li className={styles.recentRow} key={agent._id}>
                    <span className={styles.recentCopy}>
                      <strong>{agent.name}</strong>
                      <small>{agent.task || agent.externalId} · {agent.state}</small>
                    </span>
                    <time dateTime={new Date(agent.updatedAt).toISOString()}>{dateTime(agent.updatedAt)}</time>
                  </li>
                ))}
              </ul>
            ) : <p className={styles.hint}>No agent activity reported.</p>}
          </div>
          <div>
            <h3>Outcomes in the last 7 days</h3>
            {outcomes.results.length ? (
              <ul className={styles.recentList}>
                {outcomes.results.slice(0, 4).map((row) => (
                  <li className={styles.recentRow} key={row._id}>
                    <span className={styles.recentCopy}>
                      <strong>{row.outcome}</strong>
                      <small>{row.logicalRequestId}</small>
                    </span>
                    <time dateTime={new Date(row.occurredAt).toISOString()}>{dateTime(row.occurredAt)}</time>
                  </li>
                ))}
              </ul>
            ) : <p className={styles.hint}>No recent outcomes reported.</p>}
          </div>
        </div>
      ) : (
        <p className={styles.hint}>
          <a href="https://docs.usagemax.com/telemetry#set-up-agent-and-outcome-tracking">Set up telemetry</a> to see agent states and request outcomes here.
        </p>
      )}
    </Panel>
  );
}

function FinanceMetrics({ label, items }: {
  label: string;
  items: readonly { label: string; value: ReactNode; detail?: string }[];
}) {
  return (
    <dl className={financeStyles.metrics} aria-label={label}>
      {items.map((item) => (
        <div key={item.label}>
          <dt>{item.label}</dt>
          <dd><strong>{item.value}</strong></dd>
          {item.detail && <dd className={financeStyles.metricDetail}>{item.detail}</dd>}
        </div>
      ))}
    </dl>
  );
}

function financeMoney(value: number | null | undefined, currency = "USD") {
  if (value == null || !Number.isSafeInteger(value)) return "Unavailable";
  return new Intl.NumberFormat("en", { style: "currency", currency, maximumFractionDigits: 6 }).format(value / 1e6);
}

function Billing({ overview, status }: { overview: Overview; status?: string }) {
  const canManage = overview.capabilities["billing:manage"];
  const { billing, policy, deletionPending } = overview;
  const team = policy.tier === "team";
  const active = billing?.status === "active" || billing?.status === "trialing";
  const checkoutPending = status === "success" && !deletionPending && policy.tier === "free" && (!billing || billing.status === "inactive");
  const messages = new Map([
    ["success", checkoutPending ? "Stripe returned you to UsageMax. Your plan will update after payment is confirmed." : team && active ? "Your Team plan is active." : undefined],
    ["cancelled", "Checkout was closed. You can start it again from this page."],
    ["account_deletion_pending", "A new subscription cannot start while account deletion is pending."],
    ["billing_workspace_changed", "Your active workspace changed. Check the workspace name before managing billing."],
    ["billing_already_started", "A subscription already exists for this workspace. Use Manage billing to review it."],
    ["billing_access_required", "A workspace owner or billing administrator can manage this subscription."],
    ["billing_not_started", "There is no billing account for this workspace yet."],
    ["billing_portal_unavailable", "The billing portal is temporarily unavailable. Try again or contact billing support."],
    ["billing_not_configured", "Checkout is unavailable. Contact billing support to start a plan."],
    ["billing_plan_not_configured", "Checkout is unavailable. Contact billing support to start a plan."],
    ["checkout_unavailable", "Stripe did not return a checkout link. Try again or contact billing support."],
    ["checkout_failed", "Checkout could not be started. Try again or contact billing support."],
  ]);
  const notice = status && !deletionPending ? messages.get(status) : undefined;
  const canOpenPortal = canManage && Boolean(billing?.stripeCustomerId);
  const canStartCheckout = canManage && policy.tier === "free" && !policy.enterprise && !deletionPending && !checkoutPending &&
    (!billing || billing.status === "inactive" || billing.status === "canceled");
  const period = billing?.currentPeriodEnd
    ? new Intl.DateTimeFormat("en", { dateStyle: "medium", timeZone: "UTC" }).format(billing.currentPeriodEnd)
    : "Unavailable";
  const billingState = checkoutPending
    ? "Awaiting confirmation"
    : billing
      ? billing.status.replaceAll("_", " ").replace(/^./, (first) => first.toUpperCase())
      : policy.enterprise ? "Contract" : "Not started";
  const issue = new Map([
    ["past_due", "Payment failed."],
    ["unpaid", "The subscription is unpaid."],
    ["incomplete", "Checkout needs another payment step."],
    ["paused", "The subscription is paused."],
  ]).get(billing?.status ?? "");
  return (
    <>
      <WorkspacePageHeader title="Billing" description="Review your plan, renewal, and subscription status." action={canOpenPortal || canStartCheckout ? (
        <>
          {canOpenPortal && (
            <form method="post" action={`/api/billing/portal?flow=workspace&workspace=${overview.workspace.id}`}>
              <button className={`button ${canStartCheckout ? "button-outline" : "button-primary"}`} type="submit">Manage billing</button>
            </form>
          )}
          {canStartCheckout && (
            <form method="post" action={`/api/billing/checkout?plan=team&flow=workspace&workspace=${overview.workspace.id}`}>
              <button className="button button-primary" type="submit">Start Team plan</button>
            </form>
          )}
        </>
      ) : undefined} />
      {notice && <p className={financeStyles.status} data-tone={status === "success" ? "neutral" : "attention"} role="status">{notice}</p>}
      {deletionPending && (
        <p className={financeStyles.status} data-tone="attention" role="status">
          Account deletion is pending. New subscriptions are disabled. <Link href={billingAccountHref}>Review account deletion</Link>
        </p>
      )}
      {issue && (
        <p className={financeStyles.status} data-tone="attention" role="status">
          {issue} {canOpenPortal ? "Use Manage billing to review or update your payment method." : "A workspace billing administrator can review the subscription."}
        </p>
      )}
      <FinanceMetrics label="Subscription details" items={[
        { label: "Workspace plan", value: policy.enterprise ? "Enterprise" : team ? "Team" : "Free" },
        { label: "Billing status", value: billingState },
        ...(active ? [{ label: billing.cancelAtPeriodEnd ? "Access ends" : billing.status === "trialing" ? "Trial ends" : "Renewal", value: period }] : []),
        { label: "Detailed retention", value: `${overview.workspace.retentionDays} days`, detail: overview.workspace.retentionDays > policy.maxRetentionDays ? "Existing period preserved" : `Up to ${policy.maxRetentionDays} days` },
      ]} />
      <FinanceMetrics label="Current plan limits" items={[
        { label: "Member limit", value: policy.members.toLocaleString("en") },
        { label: "Device limit", value: policy.devices.toLocaleString("en") },
        { label: "Project limit", value: policy.projects.toLocaleString("en") },
        { label: "Budget limit", value: policy.budgets.toLocaleString("en") },
      ]} />
      <Panel title="Billing resources">
        {!policy.enterprise && <p className={styles.hint}>Team is a flat workspace subscription. Member counts and model cost estimates do not affect your UsageMax bill.</p>}
        <p className={styles.hint}>{canManage
          ? "Open the Stripe billing portal to view invoices or update your payment method when a billing account is available."
          : "A workspace owner or billing administrator can access invoices and payment settings."}</p>
        <div className={styles.toolbar}>
          {overview.capabilities["workspace:manage"] && <Link className="button button-outline" href={`${workspaceHref("Settings")}#settings-workspace`}>Manage retention</Link>}
          <Link className="button button-outline" href="/enterprise">Enterprise controls</Link>
          <a className="button button-outline" href="mailto:hello@usagemax.com">Billing support</a>
        </div>
      </Panel>
    </>
  );
}

function Usage({ canLink, canExport, initialFilters }: { canLink: boolean; canExport: boolean; initialFilters?: WorkspaceUsageFilters }) {
  const preferences = useQuery(api.personal.preferences, {});
  return (
    <>
      <WorkspacePageHeader title="Usage" description="Filter recorded model usage and review provider-reported meters." action={
        <>
          <a className={styles.usageAction} href="#usage-history">History</a>
          <a className={styles.usageAction} href="#provider-usage">Provider usage</a>
          <a className={styles.usageAction} href="#saved-usage-views">Saved views</a>
        </>
      } />
      {preferences ? <UsageHistory canLink={canLink} defaultRange={preferences.defaultRange} canExport={canExport} initialFilters={initialFilters} />
        : <LoadingState label="Loading preferences…" />}
    </>
  );
}

const providerReportLabels = {
  "devin-sessions": ["Devin", "Sessions · UTC"],
  "devin-consumption": ["Devin", "Enterprise consumption · UTC−08:00"],
  "cursor-team": ["Cursor", "Team usage · UTC"],
  "windsurf-analytics": ["Windsurf / Devin Desktop", "Team analytics · provider day"],
};
const providerMeterColumns = [
  ["tokens", "Tokens"], ["acus", "ACUs"], ["promptCredits", "Prompt credits"],
  ["flexCredits", "Flex credits"], ["chargeMicros", "Reported charges"],
] as const;
const meterNumber = new Intl.NumberFormat("en", { maximumFractionDigits: 6 });
const smallCharge = new Intl.NumberFormat("en", {
  style: "currency",
  currency: "USD",
  maximumFractionDigits: 6,
});
const firstSupportedDay = dayFromTimestamp(MIN_EVENT_TIME);
const usagePeriods = [7, 30, 90, "all"] as const;
const devinGuide = "https://docs.usagemax.com/supported-agents#devin-local-and-cli";
const historyCostBasis = {
  estimated: "Estimated",
  reported: "Reported",
  "api-equivalent": "API equivalent",
  mixed: "Mixed",
  unknown: "Unknown",
};

function historySource(source: string) {
  return source === "devin" ? "Devin CLI / Local" : source;
}

function usageCharge(amount: number) {
  return amount !== 0 && Math.abs(amount) < 10_000 ? smallCharge.format(amount / 1_000_000) : money(amount);
}

function ProviderUsage({ from, through, validRange, canExport }: { from: string; through: string; validRange: boolean; canExport: boolean }) {
  const rows = usePaginatedQuery(api.providerUsage.history, validRange ? { from, through } : "skip", { initialNumItems: 30 });
  const entries = rows.results.map(({ id, report, account, day, meters }) => {
    const [name, scope] = providerReportLabels[report];
    const values = providerMeterColumns.map(([key, label]) => ({
      label, value: meters[key] === undefined ? undefined : key === "chargeMicros" ? usageCharge(meters[key]) : meterNumber.format(meters[key]),
    }));
    return { id, name, scope, account, day, values };
  });
  const exportSearch = new URLSearchParams({ dataset: "provider-usage", from, through });
  return (
    <Panel title="Provider usage" id="provider-usage"
      action={canExport && validRange ? <div className={styles.toolbar}>
        <a className={styles.usageAction} href={`/api/workspace/export?${exportSearch}&format=csv`}>Export CSV</a>
        <a className={styles.usageAction} href={`/api/workspace/export?${exportSearch}`}>Export provider usage</a>
      </div> : undefined}>
      <p className={styles.hint}>Provider reports follow the dates in History. Devin Cloud charges cover on-demand sessions. <a href="#usage-history">History</a> shows local SWE model tokens and list-rate cost estimates. <a href={devinGuide}>Devin CLI and Local setup</a></p>
      {!validRange ? <Empty>Choose a valid date range in History above.</Empty>
        : rows.status === "LoadingFirstPage" ? <LoadingState label="Loading provider usage…" />
          : entries.length === 0 ? (
            <Empty>
              No provider usage in this date range. Use <code>usagemax provider</code> with <code>--sync --account &lt;label&gt;</code> to import daily totals. <a href="https://docs.usagemax.com/supported-agents#provider-api-reports">Provider setup</a>
            </Empty>
          ) : (
            <>
              <div className={styles.usageTable}>
                <Table label="Provider usage by day" headings={["Date", "Provider / account", ...providerMeterColumns.map(([, label]) => label)]}>
                  {entries.map(({ id, name, scope, account, day, values }) => (
                    <tr key={id}>
                      <td>{day}</td>
                      <td>{name} · {account}<small>{scope}</small></td>
                      {values.map(({ label, value }) => <td key={label}>{value ?? "—"}</td>)}
                    </tr>
                  ))}
                </Table>
              </div>
              <ul className={styles.usageList} aria-label="Provider usage by day">
                {entries.map(({ id, name, scope, account, day, values }) => (
                  <li key={id}>
                    <div className={styles.usageListHeading}>
                      <strong>{name} · {account}</strong>
                      <time dateTime={day}>{day}</time>
                    </div>
                    <small>{scope}</small>
                    <dl>
                      {values.filter(({ value }) => value !== undefined).map(({ label, value }) => (
                        <div key={label}><dt>{label}</dt><dd>{value}</dd></div>
                      ))}
                    </dl>
                  </li>
                ))}
              </ul>
            </>
          )}
      {validRange && <More status={rows.status} load={rows.loadMore} />}
    </Panel>
  );
}

function UsageHistory({
  canLink,
  defaultRange,
  canExport,
  initialFilters,
}: {
  canLink: boolean;
  canExport: boolean;
  defaultRange: "7d" | "30d" | "90d" | "all";
  initialFilters?: WorkspaceUsageFilters;
}) {
  const summary = useQuery(api.personal.summary, {});
  const today = useUtcDay();
  const defaultStart = defaultRange === "all" ? firstSupportedDay : trailingDayCutoff(Date.parse(today), Number.parseInt(defaultRange, 10));
  const [start, setStart] = useState(initialFilters?.from ?? defaultStart);
  const [end, setEnd] = useState(initialFilters?.through ?? today);
  const [modelInput, setModel] = useState(initialFilters?.model ?? "");
  const model = useDeferredValue(modelInput.trim());
  const [source, setSource] = useState(initialFilters?.source ?? "");
  const validRange = isValidHistoricalDay(start) && isValidHistoricalDay(end) && start <= end && end <= today;
  const updating = model !== modelInput.trim();
  const rows = usePaginatedQuery(
    api.personal.usage,
    validRange
      ? {
          startDay: start,
          endDay: end,
          model: model || undefined,
          source: source || undefined,
        }
      : "skip",
    { initialNumItems: 40 },
  );
  const views = useQuery(api.personal.savedViews, {});
  const save = useMutation(api.personal.saveView);
  const remove = useMutation(api.personal.removeView);
  const { run } = useContext(Operations);
  const stats = summary?.stats;
  const sources = [...new Set([...(stats?.sources ?? []), source].filter(Boolean))];
  const hasFilters = start !== defaultStart || end !== today || Boolean(modelInput || source);
  const entries = rows.results.map((row) => ({
    ...row,
    sourceLabel: historySource(row.source),
    tokensLabel: meterNumber.format(row.totalTokens),
    costLabel: trackedCost(row) === null ? "—" : usageCharge(row.costMicros),
    basisLabel: row.costBasis ? historyCostBasis[row.costBasis] : "Unspecified",
    requestsLabel: row.requests === 0 && row.totalTokens > 0 ? "—" : meterNumber.format(row.requests),
  }));
  const exportSearch = new URLSearchParams({ dataset: "daily", from: start, through: end });
  if (model) exportSearch.set("model", model);
  if (source) exportSearch.set("source", source);

  function resetFilters() {
    setStart(defaultStart);
    setEnd(today);
    setModel("");
    setSource("");
  }

  return (
    <>
      <Panel
        title="History"
        id="usage-history"
        action={
          <div className={styles.toolbar}>
            {canExport && validRange && !updating && (
              <>
                <a className={styles.usageAction} href={`/api/workspace/export?${exportSearch}&format=csv`}>Export CSV</a>
                <a className={styles.usageAction} href={`/api/workspace/export?${exportSearch}`}>Export filtered history</a>
              </>
            )}
          </div>
        }
      >
        <div className={styles.historyPresets} role="group" aria-label="History date range">
          {usagePeriods.map((period) => {
            const from = period === "all" ? firstSupportedDay : trailingDayCutoff(Date.parse(today), period);
            return <button type="button" key={period} aria-pressed={start === from && end === today} onClick={() => { setStart(from); setEnd(today); }}>
              {period === "all" ? "All dates" : `Last ${period} days`}
            </button>;
          })}
        </div>
        <div className={`${styles.form} ${styles.historyFilters}`}>
          <Field label="From (UTC)">
            <input
              type="date"
              value={start}
              min={firstSupportedDay}
              max={end || today}
              aria-describedby={validRange ? undefined : "usage-range-error"}
              aria-invalid={!validRange || undefined}
              onChange={(e) => setStart(e.target.value)}
            />
          </Field>
          <Field label="Through (UTC)">
            <input
              type="date"
              value={end}
              min={start || firstSupportedDay}
              max={today}
              aria-describedby={validRange ? undefined : "usage-range-error"}
              aria-invalid={!validRange || undefined}
              onChange={(e) => setEnd(e.target.value)}
            />
          </Field>
          <Field label="Model">
            <input
              list="usage-models"
              maxLength={200}
              placeholder="Exact model ID"
              value={modelInput}
              onChange={(e) => setModel(e.target.value)}
            />
            <datalist id="usage-models">
              {[...new Set(summary?.models.map((row) => row.model))].map((name) => <option key={name} value={name} />)}
            </datalist>
          </Field>
          <Field label="Source">
            <select value={source} onChange={(e) => setSource(e.target.value)}>
              <option value="">All sources</option>
              {sources.map((s) => (
                <option key={s} value={s}>{historySource(s)}</option>
              ))}
            </select>
          </Field>
          <button className="button button-outline" type="button" onClick={resetFilters} disabled={!hasFilters}>
            Reset filters
          </button>
        </div>
        {summary?.moreModels && <p className={styles.hint}>Search the 100 most-used models or enter any exact model ID.</p>}
        {validRange && !updating && rows.status !== "LoadingFirstPage" && (
          <ModelCoverage rows={entries} more={rows.status !== "Exhausted"} onFilter={(name, selectedSource) => {
            setModel(name);
            setSource(selectedSource);
            document.getElementById("usage-history-heading")?.focus();
          }} />
        )}
        {!validRange ? (
          <p className={styles.notice} id="usage-range-error" role="alert">Choose dates from {firstSupportedDay} through {today}, with the start on or before the end.</p>
        ) : updating || rows.status === "LoadingFirstPage" || (!entries.length && summary === undefined) ? (
          <LoadingState label={updating ? "Updating filters…" : "Loading history…"} />
        ) : entries.length ? (
          <>
            <div className={styles.usageTable}>
              <Table label="Model usage by day" headings={["Date", "Model / source", "Tokens", "Tracked cost", "Basis", "Requests"]}>
                {entries.map((row) => (
                  <tr key={row._id}>
                    <td><time dateTime={row.day}>{row.day}</time></td>
                    <td className={styles.usageModel}>{row.model}<small>{row.sourceLabel}</small></td>
                    <td>{row.tokensLabel}</td>
                    <td>{row.costLabel}</td>
                    <td>{row.basisLabel}</td>
                    <td>{row.requestsLabel}</td>
                  </tr>
                ))}
              </Table>
            </div>
            <ul className={styles.usageList} aria-label="Model usage by day">
              {entries.map((row) => (
                <li key={row._id}>
                  <div className={styles.usageListHeading}>
                    <strong>{row.model}</strong>
                    <time dateTime={row.day}>{row.day}</time>
                  </div>
                  <small>{row.sourceLabel}</small>
                  <dl>
                    <div><dt>Tokens</dt><dd>{row.tokensLabel}</dd></div>
                    <div><dt>Tracked cost</dt><dd>{row.costLabel === "—" ? "Unknown" : row.costLabel}{row.costLabel !== "—" && <small>{row.basisLabel}</small>}</dd></div>
                    <div><dt>Requests</dt><dd>{row.requestsLabel === "—" ? "Unknown" : row.requestsLabel}</dd></div>
                  </dl>
                </li>
              ))}
            </ul>
          </>
        ) : (
          <Empty>
            {stats?.firstDay ? "No model usage matches these filters. Try a wider date range or reset the filters." : !canLink ? "No model usage has arrived yet. Ask a workspace administrator to check connected sources." : <>No model usage has arrived yet. <Link href={connectComputerHref}>Link a computer</Link> or <Link href={connectTelemetryHref}>connect a telemetry source</Link>.</>}
          </Empty>
        )}
        {validRange && !updating && <More status={rows.status} load={rows.loadMore} />}
        <p className={styles.hint}>
          Daily buckets remain UTC for consistent accounting. Coverage starts{" "}
          {stats?.firstDay ?? "after your first upload"}.{" "}
          {stats?.sessionCoverage === "complete"
            ? "Session coverage reported complete."
            : "Session coverage is partial or unconfirmed."}{" "}
          Provider invoices are separate.
        </p>
      </Panel>
      <ProviderUsage from={start} through={end} validRange={validRange} canExport={canExport} />
      <Panel title="Saved views" id="saved-usage-views">
        {views?.length ? <div className={styles.toolbar}>
          {views?.map((view) => (
            <span key={view._id}>
              <button
                className={styles.textButton}
                onClick={() => {
                  setStart(view.startDay);
                  setEnd(view.endDay);
                  setModel(view.model ?? "");
                  setSource(view.source ?? "");
                  document.getElementById("usage-history-heading")?.focus();
                }}
              >
                {view.name}
              </button>
              <button
                className={styles.textButton}
                aria-label={`Delete ${view.name}`}
                onClick={() => void run(() => remove({ id: view._id }))}
              >
                ×
              </button>
            </span>
          ))}
        </div> : null}
        <Form
          submit={(data) =>
            save({
              name: text(data, "name"),
              startDay: start,
              endDay: end,
              model: modelInput.trim() || undefined,
              source: source || undefined,
            })
          }
        >
          <Field label="Save these filters as">
            <input name="name" required maxLength={60} />
          </Field>
          <Button disabled={!validRange || updating}>Save view</Button>
        </Form>
      </Panel>
    </>
  );
}

function Activity() {
  const dateTime = useDateTime();
  const agents = usePaginatedQuery(
    api.activity.agents,
    {},
    { initialNumItems: 40 },
  );
  const [since] = useState(() => Date.now() - 30 * 86400000);
  const outcomes = usePaginatedQuery(
    api.activity.outcomes,
    { startAt: since },
    { initialNumItems: 30 },
  );
  const docs = "https://docs.usagemax.com/telemetry#set-up-agent-and-outcome-tracking";
  return (
    <>
      <WorkspacePageHeader title="Activity" description="Review reported agent states and request outcomes." action={<a className={styles.usageAction} href={docs}>Telemetry setup</a>} />
      <Panel title="Agents" id="activity-agents" action={agents.results.length > 0 ? <span className={styles.panelMeta}>{agents.results.length} shown</span> : undefined}>
        {agents.status === "LoadingFirstPage" ? <LoadingState label="Loading agent activity…" /> : !agents.results.length ? (
          <Empty>No agent telemetry received. <a href={docs}>Set up agent tracking</a>.</Empty>
        ) : <Table
          label="Agent activity"
          headings={[
            "Agent",
            "Parent",
            "Model",
            "Last state",
            "Tokens",
            "Tools / errors",
            "Last observed",
          ]}
        >
          {agents.results.map((agent) => (
            <tr key={agent._id}>
              <td>
                {agent.name}
                <small>{agent.task || agent.externalId}</small>
              </td>
              <td>{agent.parentExternalId ?? "—"}</td>
              <td>{agent.model}</td>
              <td>
                {agent.state}
              </td>
              <td>{numeric.format(agent.totalTokens)}</td>
              <td>
                {agent.toolCalls} / {agent.errorCount}
              </td>
              <td><time dateTime={new Date(agent.updatedAt).toISOString()}>{dateTime(agent.updatedAt)}</time></td>
            </tr>
          ))}
        </Table>}
        {agents.results.length > 0 && <p className={styles.hint}>States reflect the last observation. Agent token counts are separate from workspace totals.</p>}
        <More status={agents.status} load={agents.loadMore} />
      </Panel>
      <Panel title="Outcomes" id="activity-outcomes" action={<span className={styles.panelMeta}>Last 30 days</span>}>
        {outcomes.status === "LoadingFirstPage" ? <LoadingState label="Loading outcomes…" /> : !outcomes.results.length ? (
          <Empty>No outcomes received in the last 30 days. <a href={docs}>Send outcome events</a>.</Empty>
        ) : <Table label="Request outcomes" headings={["Request", "Outcome", "Observed"]}>
          {outcomes.results.map((row) => (
            <tr key={row._id}>
              <td>{row.logicalRequestId}</td>
              <td>{row.outcome}</td>
              <td><time dateTime={new Date(row.occurredAt).toISOString()}>{dateTime(row.occurredAt)}</time></td>
            </tr>
          ))}
        </Table>}
        <More status={outcomes.status} load={outcomes.loadMore} />
      </Panel>
    </>
  );
}

export function Teams({ overview }: { overview: Overview }) {
  const canManage = overview.capabilities["members:manage"];
  const members = usePaginatedQuery(
    api.workspaces.members,
    canManage ? {} : "skip",
    { initialNumItems: 40 },
  );
  const invitations = usePaginatedQuery(
    api.workspaces.invitations,
    canManage ? {} : "skip",
    { initialNumItems: 20 },
  );
  const createTeam = useMutation(api.workspaces.createTeam);
  const saveProject = useMutation(api.workspaces.saveProject);
  const invite = useAction(api.organizationActions.invite);
  const manageInvite = useAction(api.organizationActions.manageInvitation);
  const changeMember = useAction(api.organizationActions.changeMember);
  const { run } = useContext(Operations);
  const [teamSelection, setTeamSelection] = useState<{
    workspaceId: string;
    teamId: Id<"teams">;
  } | null>(null);
  const selectedTeam =
    teamSelection?.workspaceId === overview.workspace.id &&
    overview.teams.some((team) => team._id === teamSelection.teamId)
      ? teamSelection.teamId
      : overview.teams.find((team) => !team.archivedAt)?._id ?? null;
  const activeTeams = overview.teams.filter((team) => !team.archivedAt);
  const canReadProjects = canManage || overview.capabilities["finance:read"];
  const projectRows = usePaginatedQuery(
    api.workspaces.projects,
    canReadProjects ? {} : "skip",
    { initialNumItems: 40 },
  );
  return (
    <>
      <WorkspacePageHeader title="Teams" description="Organize workspace members, project assignments, and cost centers." action={
        <>
          {canReadProjects && <a className={styles.usageAction} href="#projects">Projects</a>}
          {canManage && <a className={styles.usageAction} href="#workspace-people">People</a>}
        </>
      } />
      <div className={styles.split}>
        <Panel
          title="Team directory"
          action={
            <span className={styles.panelMeta}>
              {canManage ? `${overview.teams.length} of ${overview.policy.teams} team slots used` : `${activeTeams.length} active`}
            </span>
          }
        >
          <div className={styles.list}>
            {overview.teams
              .map((team) => (
                <button
                  className={`${styles.teamCard} ${selectedTeam === team._id ? styles.teamCardSelected : ""}`}
                  key={team._id}
                  onClick={() =>
                    setTeamSelection({
                      workspaceId: overview.workspace.id,
                      teamId: team._id,
                    })
                  }
                  aria-pressed={selectedTeam === team._id}
                >
                  <span className={styles.teamCardMain}>
                    <span className={styles.teamGlyph} aria-hidden="true">
                      {team.name.trim().slice(0, 1).toUpperCase() || "T"}
                    </span>
                    <span className={styles.teamCardCopy}>
                      <span className={styles.teamName}>{team.name}</span>
                      <span className={styles.teamDescription}>
                        {team.description}
                      </span>
                    </span>
                  </span>
                  <span className={styles.teamCardMeta}>
                  <span className={team.archivedAt ? styles.archivedBadge : styles.teamStatus}>
                    {team.archivedAt ? "Archived" : "Active"}
                    </span>
                  </span>
                </button>
              ))}
          </div>
          {!overview.teams.length && (
            <Empty>Create a team to group people and allocate costs.</Empty>
          )}
          {canManage && (
            <Form
              submit={(data) =>
                createTeam({
                  name: text(data, "name"),
                  description: text(data, "description"),
                })
              }
            >
              <Field label="Team name">
                <input name="name" required maxLength={80} />
              </Field>
              <Field label="Description">
                <input name="description" maxLength={300} />
              </Field>
              <Button>Create team</Button>
            </Form>
          )}
        </Panel>
        {canReadProjects && (
          <Panel id="projects" title="Projects & cost centers">
            {projectRows.status === "LoadingFirstPage" ? (
              <LoadingState label="Loading projects…" />
            ) : !projectRows.results.length ? (
              <Empty>
                {canManage
                  ? "Add a project to connect teams with cost centers."
                  : "No projects have been added to this workspace yet."}
              </Empty>
            ) : null}
            {projectRows.results.map((p) => {
              const assignedTeam = overview.teams.find(
                (team) => team._id === p.teamId,
              );
              return (
                <details className={`${styles.item} ${styles.projectItem}`} key={p._id}>
                  <summary className={styles.projectSummary}>
                    <span className={styles.projectSummaryCopy}>
                      <span className={styles.projectName}>{p.name}</span>
                      <small>
                        {p.key} · {p.costCenter || "No cost center"} · Team: {assignedTeam?.name ?? "Unassigned"}
                        {assignedTeam?.archivedAt ? " (archived)" : ""}
                        {p.archivedAt ? " · Archived" : ""}
                      </small>
                    </span>
                    {canManage && (
                      <span className={styles.projectActionHint}>
                        {p.archivedAt ? "Edit or restore" : "Edit or archive"}
                      </span>
                    )}
                  </summary>
                  {!p.archivedAt && (overview.capabilities["finance:read"] || overview.capabilities["collectors:manage"]) && (
                    <Link className="button button-outline" href={gatewayHref(p._id, null)}>Open gateway report</Link>
                  )}
                  {canManage && (
                    <Form
                      resetOnSuccess={false}
                      submit={(data) =>
                        saveProject({
                          projectId: p._id,
                          name: text(data, "name"),
                          key: text(data, "key"),
                          costCenter: text(data, "costCenter"),
                          teamId: text(data, "team").startsWith("keep-archived:")
                            ? p.teamId
                            : (text(data, "team") || undefined) as Id<"teams"> | undefined,
                          archived: data.get("archived") === "on",
                        })
                      }
                    >
                      <Field label="Project name">
                        <input name="name" required maxLength={80} defaultValue={p.name} />
                      </Field>
                      <Field label="Key">
                        <input name="key" required pattern="[a-z0-9][a-z0-9_-]{0,63}" defaultValue={p.key} />
                      </Field>
                      <Field label="Cost center">
                        <input name="costCenter" maxLength={80} defaultValue={p.costCenter} />
                      </Field>
                      <Field label="Team">
                        <select name="team" defaultValue={
                          assignedTeam?.archivedAt ? `keep-archived:${assignedTeam._id}` : p.teamId ?? ""
                        }>
                          {assignedTeam?.archivedAt ? (
                            <>
                              <option value={`keep-archived:${assignedTeam._id}`}>
                                Keep current: {assignedTeam.name} (archived)
                              </option>
                              <option value="">Unassigned</option>
                            </>
                          ) : <option value="">Unassigned</option>}
                          {activeTeams.map((team) => (
                            <option key={team._id} value={team._id}>
                              {team.name}
                            </option>
                          ))}
                        </select>
                      </Field>
                      <label className={styles.archiveControl}>
                        <input name="archived" type="checkbox" defaultChecked={Boolean(p.archivedAt)} />
                        Archive this project
                      </label>
                      <Button>Save project</Button>
                    </Form>
                  )}
                </details>
              );
            })}
            {canManage && (
              <Form
                submit={(data) =>
                  saveProject({
                    name: text(data, "name"),
                    key: text(data, "key"),
                    costCenter: text(data, "costCenter"),
                    teamId: (text(data, "team") || undefined) as
                      Id<"teams"> | undefined,
                    archived: false,
                  })
                }
              >
                <Field label="Project name">
                  <input name="name" required maxLength={80} />
                </Field>
                <Field label="Key">
                  <input name="key" required pattern="[a-z0-9][a-z0-9_-]{0,63}" />
                </Field>
                <Field label="Cost center">
                  <input name="costCenter" maxLength={80} />
                </Field>
                <Field label="Team">
                  <select name="team">
                    <option value="">Unassigned</option>
                    {activeTeams.map((t) => (
                      <option key={t._id} value={t._id}>
                        {t.name}
                      </option>
                    ))}
                  </select>
                </Field>
                <Button>Add project</Button>
              </Form>
            )}
            <More status={projectRows.status} load={projectRows.loadMore} />
          </Panel>
        )}
      </div>
      {selectedTeam && (
        <TeamMembers
          teamId={selectedTeam}
          overview={overview}
        />
      )}
      {canManage && (
        <Panel
          title="People"
          id="workspace-people"
          action={
            <span className={styles.panelMeta}>
              {members.status === "LoadingFirstPage"
                ? "Loading members…"
                : `${members.results.length}${members.status === "CanLoadMore" ? "+" : ""} shown`}
            </span>
          }
        >
          {members.status === "LoadingFirstPage" ? (
            <LoadingState label="Loading workspace members…" />
          ) : members.results.length ? (
          <Table label="Workspace members" headings={["Member", "Role", "Status", "Access"]}>
            {members.results.map((m) => (
              <tr key={m.id}>
                <td>
                  {m.name}
                  <small>{m.email}</small>
                </td>
                <td>{m.role}</td>
                <td>
                  {m.status}
                  {m.source === "directory" ? " · Directory managed" : ""}
                </td>
                <td>
                  {m.userId !== overview.userId &&
                    m.status === "active" &&
                    m.role !== "owner" &&
                    m.source !== "directory" && (
                      <>
                        <select
                          aria-label={`Role for ${m.name}`}
                          value={m.role}
                          onChange={(e) =>
                            void run(
                              () =>
                                changeMember({
                                  userId: m.userId,
                                  role: e.target.value as Role,
                                  remove: false,
                                }),
                              "Role updated. This member must refresh their session.",
                            )
                          }
                        >
                          {[
                            "admin",
                            "finance",
                            "manager",
                            "member",
                            "auditor",
                            "viewer",
                          ].map((role) => (
                            <option key={role}>{role}</option>
                          ))}
                        </select>
                        <button
                          onClick={() => {
                            if (
                              window.confirm(
                                `Remove ${m.name} from this workspace and revoke their devices?`,
                              )
                            )
                              void run(() =>
                                changeMember({
                                  userId: m.userId,
                                  role: "member",
                                  remove: true,
                                }),
                              );
                          }}
                        >
                          Remove
                        </button>
                      </>
                    )}
                </td>
              </tr>
            ))}
          </Table>
          ) : (
            <Empty>No members have joined this workspace yet.</Empty>
          )}
          <More status={members.status} load={members.loadMore} />
          {overview.workspace.organizationId ? (
            <Form
              submit={(data) =>
                invite({
                  email: text(data, "email"),
                  role: text(data, "role") as Role,
                  teamId: (text(data, "team") || undefined) as
                    Id<"teams"> | undefined,
                })
              }
            >
              <Field label="Email">
                <input name="email" type="email" required maxLength={254} />
              </Field>
              <Field label="Role">
                <select name="role" defaultValue="member">
                  {[
                    "member",
                    "manager",
                    "finance",
                    "auditor",
                    "viewer",
                    "admin",
                  ].map((role) => (
                    <option key={role}>{role}</option>
                  ))}
                </select>
              </Field>
              <Field label="Initial team">
                <select name="team">
                  <option value="">None</option>
                  {activeTeams.map((t) => (
                    <option key={t._id} value={t._id}>
                      {t.name}
                    </option>
                  ))}
                </select>
              </Field>
              <Button>Send invitation</Button>
            </Form>
          ) : (
            <p className={styles.hint}>
              Create a company workspace to invite people. Your personal data
              stays here.
            </p>
          )}
          <div className={styles.invitationSection}>
            <div className={styles.subsectionHeader}>
              <h3>Invitations</h3>
              <span className={styles.panelMeta}>
                {invitations.status === "LoadingFirstPage"
                  ? "Loading"
                  : `${invitations.results.length}${invitations.status === "CanLoadMore" ? "+" : ""} shown`}
              </span>
            </div>
          {invitations.status === "LoadingFirstPage" ? (
            <LoadingState label="Loading invitations…" />
          ) : !invitations.results.length ? (
            <Empty>Invitations will appear here after you send one.</Empty>
          ) : invitations.results.map((invitation) => (
            <div className={styles.item} key={invitation._id}>
              <span>
                {invitation.email} · {invitation.role} · {invitation.state}
              </span>
              {invitation.externalId.startsWith("pending:") && (
                <button
                  className={styles.textButton}
                  onClick={() =>
                    void run(
                      () =>
                        manageInvite({
                          id: invitation._id,
                          operation: "reconcile",
                        }),
                      "Invitation status refreshed.",
                    )
                  }
                >
                  Check delivery status
                </button>
              )}
              {invitation.state === "pending" &&
                !invitation.externalId.startsWith("pending:") && (
                  <div>
                    <button
                      className={styles.textButton}
                      onClick={() =>
                        void run(() =>
                          manageInvite({
                            id: invitation._id,
                            operation: "resend",
                          }),
                        )
                      }
                    >
                      Resend
                    </button>
                    <button
                      className={styles.textButton}
                      onClick={() =>
                        void run(() =>
                          manageInvite({
                            id: invitation._id,
                            operation: "revoke",
                          }),
                        )
                      }
                    >
                      Revoke
                    </button>
                  </div>
              )}
            </div>
          ))}
          <More status={invitations.status} load={invitations.loadMore} />
          </div>
        </Panel>
      )}
    </>
  );
}
function TeamMembers({
  teamId,
  overview,
}: {
  teamId: Id<"teams">;
  overview: Overview;
}) {
  const dateTime = useDateTime();
  const rows = usePaginatedQuery(
    api.workspaces.teamMembers,
    { teamId },
    { initialNumItems: 40 },
  );
  const team = overview.teams.find((item) => item._id === teamId);
  const canManageRoster = overview.capabilities["teams:manage"] && team?.canManageRoster && !team.archivedAt;
  const candidates = usePaginatedQuery(
    api.workspaces.teamCandidates,
    canManageRoster ? { teamId } : "skip",
    { initialNumItems: 40 },
  );
  const setMember = useMutation(api.workspaces.setTeamMember);
  const updateTeam = useMutation(api.workspaces.updateTeam);
  const { run } = useContext(Operations);
  return (
    <Panel
      title={`${team?.name ?? "Team"} members`}
      eyebrow="TEAM DETAILS"
    >
      {team?.description && <p className={styles.teamDetailDescription}>{team.description}</p>}
      {!canManageRoster && !team?.archivedAt && (
        <p className={styles.hint}>Only this team’s managers and workspace administrators can change its membership.</p>
      )}
      {overview.capabilities["members:manage"] && team && (
        <details className={styles.teamSettings}>
          <summary>{team.archivedAt ? "Restore team" : "Edit team settings"}</summary>
          <Form
            submit={(data) =>
              updateTeam({
                teamId,
                name: text(data, "name"),
                description: text(data, "description"),
                archived: text(data, "archived") === "on",
              })
            }
          >
            <Field label="Team name">
              <input name="name" required maxLength={80} defaultValue={team.name} />
            </Field>
            <Field label="Description">
              <input name="description" maxLength={300} defaultValue={team.description} />
            </Field>
            <Field label="Archived">
              <input name="archived" type="checkbox" defaultChecked={Boolean(team.archivedAt)} />
            </Field>
            <Button>Save team</Button>
          </Form>
        </details>
      )}
      {rows.status === "LoadingFirstPage" ? (
        <LoadingState label="Loading team members…" />
      ) : rows.results.length ? (
      <Table label={`${team?.name ?? "Team"} members`} headings={["Name", "Team role", "Joined", ""]}>
        {rows.results.map((row) => (
          <tr key={row._id}>
            <td>{row.name}</td>
            <td>{row.manager ? "Manager" : "Member"}</td>
            <td>{dateTime(row.joinedAt)}</td>
            <td>
              {canManageRoster && (!row.manager || overview.capabilities["members:manage"]) && (
                <button
                  aria-label={`Remove ${row.name} from ${team.name}`}
                  onClick={() =>
                    void run(() =>
                      setMember({
                        teamId,
                        memberUserId: row.userId,
                        manager: false,
                        remove: true,
                      }),
                    )
                  }
                >
                  Remove from team
                </button>
              )}
            </td>
          </tr>
        ))}
      </Table>
      ) : (
        <Empty>This team has no active members yet.</Empty>
      )}
      <More status={rows.status} load={rows.loadMore} />
      {canManageRoster && (
        <Form
          submit={(data) =>
            setMember({
              teamId,
              memberUserId: text(data, "member") as Id<"users">,
              manager: text(data, "manager") === "on",
              remove: false,
            })
          }
        >
          <Field label="Member">
            <select name="member" required>
              {(candidates.status === "LoadingFirstPage" ||
                candidates.status === "LoadingMore") &&
                !candidates.results.length && (
                <option value="" disabled>
                  Loading eligible members…
                </option>
              )}
              {candidates.status === "CanLoadMore" && !candidates.results.length && (
                <option value="" disabled>
                  No eligible members on this page; load more below
                </option>
              )}
              {candidates.status === "Exhausted" &&
                !candidates.results.length && (
                <option value="" disabled>
                  No eligible members available
                </option>
                )}
              {candidates.results.map((member) => (
                  <option key={member.userId} value={member.userId}>
                    {member.name} · {member.email}
                  </option>
              ))}
            </select>
          </Field>
          {overview.capabilities["members:manage"] && (
            <Field label="Team manager">
              <input name="manager" type="checkbox" />
            </Field>
          )}
          <Button disabled={!candidates.results.length}>Add to team</Button>
        </Form>
      )}
      {canManageRoster && (
        <More status={candidates.status} load={candidates.loadMore} />
      )}
    </Panel>
  );
}

type LedgerRow = FunctionReturnType<typeof api.finance.entries>["page"][number];

function useFinanceEditor<T>(heading: string) {
  const [item, setItem] = useState<T | null>(null);
  const trigger = useRef<HTMLButtonElement | null>(null);
  const { busy } = useContext(Operations);
  useEffect(() => {
    if (item) document.getElementById(heading)?.focus();
  }, [item, heading]);
  useEffect(() => {
    if (!item && !busy && trigger.current) {
      trigger.current.focus();
      trigger.current = null;
    }
  }, [item, busy]);
  return {
    item, close: () => setItem(null),
    open: (next: T, button: HTMLButtonElement) => {
      trigger.current = button;
      setItem(next);
    },
  };
}

function LedgerProjectPicker({ row, close }: { row: LedgerRow; close: () => void }) {
  const [keyPrefix, setKeyPrefix] = useState("");
  const projects = usePaginatedQuery(api.workspaces.projects, { keyPrefix }, { initialNumItems: 40 });
  const allocate = useMutation(api.finance.allocate);
  const { run, busy } = useContext(Operations);
  const assignedOutsidePage = row.projectId && !projects.results.some((project) => project._id === row.projectId);
  return (
    <div className={`${styles.form} ${financeStyles.projectPicker}`} role="group" aria-label="Project allocation">
      {(keyPrefix || projects.status === "CanLoadMore" || projects.results.length > 40) && (
        <form onSubmit={(event) => {
          event.preventDefault();
          setKeyPrefix(text(new FormData(event.currentTarget), "prefix").toLowerCase());
        }}>
          <input
            type="search" name="prefix" placeholder="Project key prefix" defaultValue={keyPrefix}
            aria-label="Project key prefix" title="Filter by the beginning of a project key" pattern="[a-zA-Z0-9][a-zA-Z0-9_\-]{0,63}" maxLength={64}
          />
          <button type="submit">Filter</button>
        </form>
      )}
      <select
        aria-label={`Project for ${row.provider} on ${row.day}`}
        value={row.projectId ?? ""}
        disabled={busy || projects.status === "LoadingFirstPage"}
        onChange={(event) => {
          const id = event.target.value;
          const project = projects.results.find((item) => item._id === id);
          if (id && !project) return;
          void run(() => allocate({ entryId: row._id, projectId: project?._id, teamId: project?.teamId }))
            .then((saved) => { if (saved) close(); });
        }}
      >
        <option value="">Unallocated</option>
        {assignedOutsidePage && <option value={row.projectId}>{row.projectName ?? "Project unavailable"}</option>}
        {projects.results.map((project) => (
          <option key={project._id} value={project._id}>
            {project.name} · {project.key}{project.archivedAt ? " (archived)" : ""}
          </option>
        ))}
      </select>
      {projects.status === "LoadingFirstPage" ? <small role="status">Loading projects…</small>
        : !projects.results.length && <small role="status">{keyPrefix ? "No matching projects" : "No projects"}</small>}
      <More status={projects.status} load={projects.loadMore} />
    </div>
  );
}

export function Ledger({ overview }: { overview: Overview }) {
  const today = useUtcDay();
  const [selectedMonth, setMonth] = useState<string>();
  const month = selectedMonth ?? today.slice(0, 7);
  const summary = useQuery(api.finance.summary, { month });
  const [selection, setCurrency] = useState("USD");
  const currencies = [...new Set(summary?.totals.map(total => total.currency))];
  const currency = currencies.includes(selection) ? selection : currencies[0] ?? "USD";
  const reconciliation = useQuery(api.finance.reconciliation, summary ? { month, currency } : "skip");
  const rows = usePaginatedQuery(
    api.finance.entries,
    { startDay: `${month}-01`, endDay: `${month}-31` },
    { initialNumItems: 40 },
  );
  const record = useMutation(api.finance.record);
  const correct = useMutation(api.finance.correct);
  const remove = useMutation(api.finance.remove);
  const editor = useFinanceEditor<LedgerRow>("ledger-record-heading");
  const charge = editor.item;
  const [editing, setEditing] = useState<Id<"financialEntries"> | null>(null);
  const { run, busy } = useContext(Operations);
  const editable = overview.capabilities["finance:manage"];
  const exportable = overview.capabilities["data:export"];
  const reconciliationStatus = {
    missing_evidence: "Missing evidence",
    needs_review: "Difference needs review",
    totals_match: "Monthly totals match",
  };
  return (
    <>
      <WorkspacePageHeader title="Ledger" description="Review financial records by month, currency, and evidence basis." action={editable || exportable ? (
        <>
          {exportable && <>
            <a className="button button-outline" href="/api/workspace/export?dataset=ledger">Export full ledger</a>
            <a className="button button-outline" href="/api/workspace/export?dataset=ledger&format=csv">Full ledger CSV</a>
          </>}
          {editable && !charge && <a className="button button-primary" href="#ledger-record">Record a charge</a>}
        </>
      ) : undefined} />
      <Panel title="Ledger entries" action={
        <div className={`${styles.form} ${financeStyles.monthFilter}`}>
          <Field label="Month (UTC)">
            <input
              type="month"
              required
              min="2024-01"
              max={today.slice(0, 7)}
              disabled={busy || !!charge}
              value={month}
              onChange={(e) => {
                if (/^\d{4}-(0[1-9]|1[0-2])$/.test(e.target.value) && e.target.validity.valid) {
                  setEditing(null);
                  setMonth(e.target.value);
                }
              }}
            />
          </Field>
        </div>
      }>
        {summary ? (
          <>
            {summary.totals.length > 0 && <FinanceMetrics label="Monthly ledger totals by basis and currency" items={summary.totals.map((total) => ({
              label: `${total.basis[0].toUpperCase()}${total.basis.slice(1)} · ${total.currency}`,
              value: financeMoney(total.amountMicros, total.currency),
            }))} />}
            <p className={styles.hint}>{summary.explanation}</p>
            {summary.truncated && <p className={financeStyles.status} data-tone="attention" role="status">The summary shows up to 600 currency and evidence groups.</p>}
          </>
        ) : <LoadingState label="Loading monthly totals…" />}
        {rows.status === "LoadingFirstPage" ? <LoadingState label="Loading ledger entries…" /> : rows.results.length > 0 ? <Table
          label="Ledger entries"
          headings={[
            "Provider / account",
            "Amount",
            "Basis",
            "Date",
            "Kind",
            "Project",
            ...(editable ? ["Actions"] : []),
          ]}
        >
          {rows.results.map((row) => (
            <tr key={row._id}>
              <td>
                {row.provider}
                <small>
                  {row.account} {row.invoiceId && `· ${row.invoiceId}`}
                </small>
                  {(row.note || row.model || row.person || row.source === "manual") && (
                    <details className={financeStyles.evidence}>
                      <summary>Record details</summary>
                      {row.source === "manual" && <p>Record ID · {row.externalKey.replace(/^manual:/, "")}</p>}
                      {row.model && <p>Model · {row.model}</p>}
                      {row.person && <p>Person · {row.person}</p>}
                      {row.note && <p>{row.note}</p>}
                    </details>
                  )}
              </td>
              <td className={financeStyles.tableAmount}>{financeMoney(row.amountMicros, row.currency)}</td>
              <td>{row.basis}</td>
              <td><time dateTime={row.day}>{row.day}</time></td>
              <td>{row.kind}</td>
              <td>
                {editable ? (
                  <>
                    <button
                      type="button"
                      aria-label={`Change project for ${row.provider} on ${row.day}, ${row.projectName ?? (row.projectId ? "project unavailable" : "unallocated")}`}
                      aria-expanded={editing === row._id}
                      disabled={busy || !!charge}
                      onClick={() => setEditing(editing === row._id ? null : row._id)}
                    >
                      {row.projectName ?? (row.projectId ? "Project unavailable" : "Unallocated")}
                    </button>
                    {editing === row._id && (
                      <LedgerProjectPicker row={row} close={() => setEditing((id) => id === row._id ? null : id)} />
                    )}
                  </>
                ) : row.projectName ?? (row.projectId ? "Project unavailable" : "—")}
              </td>
              {editable && <td>
                {row.source === "manual" && (
                  <>
                  <button
                    type="button" disabled={busy || !!charge}
                    aria-label={`Edit ${row.provider} record on ${row.day}`}
                    onClick={event => {
                      setEditing(null);
                      editor.open(row, event.currentTarget);
                    }}
                  >Edit</button>
                  <button
                    type="button" disabled={busy || !!charge}
                    aria-label={`Remove ${row.provider} record on ${row.day}`}
                    onClick={() => {
                      if (confirm("Remove this manual financial record?"))
                        void run(() => remove({ entryId: row._id }));
                    }}
                  >
                    Remove
                  </button>
                  </>
                )}
              </td>}
            </tr>
          ))}
        </Table> : (
          <Empty>
            {editable
              ? "No financial records for this month. Try another month or record a charge."
              : "No financial records for this month. Try another month."}
          </Empty>
        )}
        <More status={rows.status} load={rows.loadMore} />
      </Panel>
      <div className={styles.split}>
        <Panel title={`Reconciliation · ${currency}`} action={currencies.length > 1 && (
          <div className={styles.form}>
            <Field label="Compare currency">
              <select value={currency} onChange={event => setCurrency(event.target.value)}>
                {currencies.map(code => <option key={code}>{code}</option>)}
              </select>
            </Field>
          </div>
        )}>
          {reconciliation ? <div className={financeStyles.reconciliation}>
            <p className={financeStyles.status} data-tone={reconciliation.status === "needs_review" ? "attention" : "neutral"}>
              {reconciliationStatus[reconciliation.status]}
            </p>
            <dl>
              <div><dt>Billed</dt><dd>{financeMoney(reconciliation.billedMicros, currency)}</dd></div>
              <div><dt>Reported</dt><dd>{financeMoney(reconciliation.reportedMicros, currency)}</dd></div>
              <div><dt>Billed minus reported</dt><dd>{financeMoney(reconciliation.differenceMicros, currency)}</dd></div>
            </dl>
            <p className={styles.hint}>{reconciliation.note}</p>
          </div> : <LoadingState label="Loading reconciliation…" />}
        </Panel>
        {editable && (
          <Panel title={charge ? "Edit manual record" : "Record a charge or invoice"} id="ledger-record">
            <Form
              key={charge?._id ?? "new"}
              submit={async data => {
                const fields = {
                  provider: text(data, "provider"),
                  account: text(data, "account"),
                  day: text(data, "day"),
                  currency: text(data, "currency").toUpperCase(),
                  amountMicros: micros(data.get("amount")),
                  kind: text(data, "kind") as LedgerRow["kind"],
                  basis: text(data, "basis") as LedgerRow["basis"],
                  invoiceId: text(data, "invoice") || undefined,
                  note: text(data, "note"),
                };
                if (charge) {
                  await correct({ entryId: charge._id, expectedUpdatedAt: charge.updatedAt, fields });
                  editor.close();
                } else {
                  await record({ entries: [{ ...fields, externalKey: text(data, "key") }], createOnly: true });
                }
                setMonth(fields.day.slice(0, 7));
                setCurrency(fields.currency);
              }}
            >
              <Field label={charge ? "Record ID" : "Unique record ID"}>
                <input name="key" required maxLength={180} readOnly={!!charge} defaultValue={charge?.externalKey.replace(/^manual:/, "")} />
              </Field>
              <Field label="Provider">
                <input name="provider" required maxLength={80} defaultValue={charge?.provider} />
              </Field>
              <Field label="Account">
                <input name="account" maxLength={100} defaultValue={charge?.account} />
              </Field>
              <Field label="Date">
                <input type="date" name="day" required min={firstSupportedDay} max={today} defaultValue={charge?.day} />
              </Field>
              <Field label="Amount">
                <input name="amount" inputMode="decimal" required defaultValue={charge ? charge.amountMicros / 1e6 : undefined} />
              </Field>
              <Field label="Currency">
                <input
                  name="currency"
                  defaultValue={charge?.currency ?? currency}
                  pattern="[A-Za-z]{3}"
                  required
                />
              </Field>
              <Field label="Kind">
                <select name="kind" defaultValue={charge?.kind}>
                  {["usage", "subscription", "credit", "adjustment"].map(
                    (k) => (
                      <option key={k}>{k}</option>
                    ),
                  )}
                </select>
              </Field>
              <Field label="Evidence basis">
                <select name="basis" defaultValue={charge?.basis ?? "billed"}>
                  {["billed", "reported", "estimated"].map((k) => (
                    <option key={k}>{k}</option>
                  ))}
                </select>
              </Field>
              <Field label="Invoice reference">
                <input name="invoice" maxLength={100} defaultValue={charge?.invoiceId} />
              </Field>
              <Field label="Note">
                <input name="note" maxLength={500} defaultValue={charge?.note} />
              </Field>
              <Button>{charge ? "Save correction" : "Save record"}</Button>
              {charge && <button type="button" className="button button-outline" disabled={busy} onClick={editor.close}>Cancel</button>}
            </Form>
          </Panel>
        )}
      </div>
    </>
  );
}

export function Budgets({ editable }: { editable: boolean }) {
  const dateTime = useDateTime();
  const month = useUtcDay().slice(0, 7);
  const rows = useQuery(api.budgets.list, {});
  const save = useMutation(api.budgets.save);
  const remove = useMutation(api.budgets.remove);
  const { run, busy } = useContext(Operations);
  const editor = useFinanceEditor<Doc<"budgets">>("budget-create-heading");
  const budget = editor.item;
  const enabled = rows?.filter((row) => row.enabled) ?? [];
  const currentEvidence = (row: Doc<"budgets">) => row.enabled && row.lastEvaluatedMonth === month ? row.observedMicros : undefined;
  const trackedThresholds = enabled.flatMap((row) => {
    const observed = currentEvidence(row);
    return observed === undefined ? [] : [observed >= (row.limitMicros * row.thresholdPercent) / 100];
  });
  return (
    <>
      <WorkspacePageHeader title="Budgets" description="Track monthly spending targets with in-app threshold alerts." action={editable && !budget ? (
        <a className="button button-primary" href="#budget-create">Create budget</a>
      ) : undefined} />
      {rows && rows.length > 0 && <FinanceMetrics label="Budget status" items={[
        { label: "Enabled", value: enabled.length },
        { label: "Paused", value: rows.length - enabled.length },
        {
          label: "At threshold this month",
          value: trackedThresholds.length || enabled.length === 0 ? trackedThresholds.filter(Boolean).length : "Unavailable",
          detail: trackedThresholds.length < enabled.length ? `${trackedThresholds.length} of ${enabled.length} have current evidence` : undefined,
        },
      ]} />}
      <Panel title="Monthly budgets">
        <p className={styles.hint}>UsageMax checks every 30 minutes and sends at most one alert per budget each UTC month. Unpriced usage is excluded. Alerts do not stop spending.</p>
        {rows === undefined ? <LoadingState label="Loading budgets…" /> : rows.length > 0 ? (
          <ul className={financeStyles.budgetList}>
            {rows.map((row) => {
              const observed = currentEvidence(row);
              const remaining = observed === undefined ? null : row.limitMicros - observed;
              const crossed = observed !== undefined && observed >= row.limitMicros * row.thresholdPercent / 100;
              return (
                  <li className={financeStyles.budgetRow} key={row._id} data-enabled={row.enabled}>
                    <div className={financeStyles.budgetHeader}>
                      <strong>{row.name}</strong>
                      <span className={financeStyles.budgetAmount}>
                        {observed !== undefined ? `${financeMoney(observed, row.currency)} of ` : "Monthly limit "}
                        {financeMoney(row.limitMicros, row.currency)}
                      </span>
                    </div>
                    {observed !== undefined && <progress
                      aria-label={`${row.name} budget used`}
                      max={row.limitMicros}
                      value={Math.max(0, observed)}
                    />}
                    <div className={financeStyles.budgetMeta}>
                      <span>{row.source === "tracked" ? "Tracked usage" : `${row.basis[0].toUpperCase()}${row.basis.slice(1)} ledger`}</span>
                      {remaining !== null && (
                        <strong data-attention={crossed}>
                          {financeMoney(Math.abs(remaining), row.currency)} {remaining < 0 ? "over limit" : "remaining"}
                        </strong>
                      )}
                      <span>{crossed ? "Threshold reached" : "Alert at"} {row.thresholdPercent}%</span>
                      <span>{row.enabled ? "Enabled" : "Paused"}</span>
                      {row.enabled && row.evaluatedAt ? <time dateTime={new Date(row.evaluatedAt).toISOString()}>Last updated {dateTime(row.evaluatedAt)}</time> : null}
                    </div>
                    {row.enabled && observed === undefined && <p className={financeStyles.budgetMeta}>Spending evidence for this month is unavailable.</p>}
                    {editable && (
                      <div className={financeStyles.budgetActions}>
                        <button type="button" className={styles.textButton}
                          aria-label={`Edit ${row.name}`} disabled={busy || !!budget}
                          onClick={event => editor.open(row, event.currentTarget)}>
                          Edit
                        </button>
                        <button
                          type="button"
                          className={styles.textButton}
                          aria-label={`${row.enabled ? "Pause" : "Resume"} ${row.name}`}
                          disabled={busy || !!budget}
                          onClick={() =>
                            void run(() =>
                              save({
                                id: row._id,
                                name: row.name,
                                limitMicros: row.limitMicros,
                                currency: row.currency,
                                source: row.source,
                                basis: row.basis,
                                thresholdPercent: row.thresholdPercent,
                                enabled: !row.enabled,
                              }),
                            )
                          }
                        >
                          {row.enabled ? "Pause" : "Resume"}
                        </button>
                        <button
                          type="button"
                          className={styles.textButton}
                          aria-label={`Delete ${row.name}`}
                          disabled={busy || !!budget}
                          onClick={() => {
                            if (confirm(`Delete “${row.name}” and stop its alerts?`))
                              void run(() => remove({ id: row._id }));
                          }}
                        >
                          Delete
                        </button>
                      </div>
                    )}
                  </li>
              );
            })}
          </ul>
        ) : <Empty>{editable ? "Create a budget to track a monthly target and set an alert threshold." : "No monthly budgets have been set for this workspace."}</Empty>}
      </Panel>
      {editable && (
        <Panel title={budget ? "Edit budget" : "Create a budget"} id="budget-create">
          <BudgetForm key={budget?._id ?? "new"} budget={budget} close={editor.close} />
        </Panel>
      )}
    </>
  );
}

function BudgetForm({ budget, close }: { budget: Doc<"budgets"> | null; close: () => void }) {
  const save = useMutation(api.budgets.save);
  const { busy } = useContext(Operations);
  const initial = budget?.source === "ledger" ? budget.basis : "tracked";
  const [source, setSource] = useState<string>(initial);
  return (
    <Form submit={async data => {
      await save({
        id: budget?._id,
        name: text(data, "name"),
        limitMicros: micros(data.get("amount")),
        currency: source === "tracked" ? "USD" : text(data, "currency").toUpperCase(),
        source: source === "tracked" ? "tracked" : "ledger",
        basis: source === "tracked" ? "estimated" : source as Doc<"budgets">["basis"],
        thresholdPercent: Number(data.get("threshold")),
        enabled: budget?.enabled ?? true,
      });
      setSource("tracked");
      close();
    }}>
      <Field label="Budget name">
        <input name="name" required maxLength={80} defaultValue={budget?.name} />
      </Field>
      <Field label="Monthly amount">
        <input name="amount" required inputMode="decimal" defaultValue={budget ? budget.limitMicros / 1e6 : undefined} />
      </Field>
      <Field label="Cost source">
        <select className={financeStyles.budgetSource} name="source" value={source} onChange={event => setSource(event.target.value)}>
          <option value="tracked">Tracked usage (USD)</option>
          <option value="reported">Provider-reported ledger</option>
          <option value="billed">Billed ledger</option>
          <option value="estimated">Estimated ledger</option>
        </select>
      </Field>
      <Field label="Currency">
        {source === "tracked" ? <input key="tracked" name="currency" value="USD" readOnly /> : (
          <input key="ledger" name="currency" defaultValue={budget?.currency ?? "USD"} required pattern="[A-Za-z]{3}" maxLength={3} />
        )}
      </Field>
      <Field label="Alert at (%)">
        <input name="threshold" type="number" min={1} max={100} defaultValue={budget?.thresholdPercent ?? 80} required />
      </Field>
      <Button>{budget ? "Save changes" : "Create budget"}</Button>
      {budget && <button type="button" className="button button-outline" disabled={busy} onClick={close}>Cancel</button>}
    </Form>
  );
}

function Savings({ editable }: { editable: boolean }) {
  const rows = usePaginatedQuery(api.savings.list, {}, { initialNumItems: 30 });
  const save = useMutation(api.savings.save);
  const { busy } = useContext(Operations);
  const editor = useFinanceEditor<Doc<"savingsActions">>("savings-editor-heading");
  const editing = editor.item;
  type SavingsState = Doc<"savingsActions">["state"];
  const [state, setState] = useState<SavingsState>("proposed");
  const canVerify = editing?.state === "measuring" || editing?.state === "verified";
  const close = () => {
    setState("proposed");
    editor.close();
  };
  const totals = new Map<string, { open: number; verified?: number }>();
  for (const row of rows.results) {
    if (row.state === "dismissed") continue;
    const total = totals.get(row.currency) ?? { open: 0 };
    if (row.state === "verified") {
      if (row.observedMicros !== undefined)
        total.verified = (total.verified ?? 0) + row.observedMicros;
    } else total.open += row.potentialMicros;
    totals.set(row.currency, total);
  }
  const stateLabel = {
    proposed: "Proposed",
    approved: "Approved",
    measuring: "Measuring",
    verified: "Verified",
    dismissed: "Dismissed",
  };
  return (
    <>
      <WorkspacePageHeader title="Savings" description="Track proposed improvements and verify measured savings against a baseline." action={editable && !editing ? (
        <a className="button button-primary" href="#savings-editor">New proposal</a>
      ) : undefined} />
      {rows.results.length > 0 && <FinanceMetrics label="Loaded savings actions" items={[
        { label: rows.status === "Exhausted" ? "Actions" : "Loaded actions", value: rows.results.length },
        { label: "Measuring", value: rows.results.filter((row) => row.state === "measuring").length },
        { label: "Verified", value: rows.results.filter((row) => row.state === "verified").length },
      ]} />}
      <Panel title="Savings register">
        {totals.size > 0 && <>
          <Table label="Savings by currency" headings={["Currency", "Open potential", "Verified savings"]}>
            {[...totals].map(([currency, total]) => (
              <tr key={currency}>
                <td>{currency}</td>
                <td className={financeStyles.tableAmount}>{financeMoney(total.open, currency)}</td>
                <td className={financeStyles.tableAmount}>{financeMoney(total.verified, currency)}</td>
              </tr>
            ))}
          </Table>
          <p className={styles.hint}>
            {rows.status !== "Exhausted" && "Totals cover loaded actions only. "}
            Open potential excludes dismissed and verified actions. Verified savings use observed amounts.
          </p>
        </>}
        {rows.status === "LoadingFirstPage" ? <LoadingState label="Loading savings actions…" /> : rows.results.length ? (
          <Table label="Savings actions" headings={["Action", "State", "Potential", "Observed", ...(editable ? ["Actions"] : [])]}>
            {rows.results.map((row) => (
              <tr key={row._id}>
                <td>
                  {row.title}
                  <details className={financeStyles.evidence}>
                    <summary>Evidence</summary>
                    {row.description && <p>{row.description}</p>}
                    <p>Source · {row.evidence}</p>
                    {row.baseline && <p>Baseline · {row.baseline}</p>}
                    {row.resultEvidence && <p>Result · {row.resultEvidence}</p>}
                  </details>
                </td>
                <td>{stateLabel[row.state]}</td>
                <td>{financeMoney(row.potentialMicros, row.currency)}</td>
                <td>
                  {row.state === "verified"
                    ? financeMoney(row.observedMicros, row.currency)
                    : row.state === "dismissed" ? "Dismissed" : "Awaiting verification"}
                </td>
                {editable && <td>
                  <button type="button" disabled={busy || !!editing} aria-label={`Update ${row.title}`} onClick={(event) => {
                    setState(row.state);
                    editor.open(row, event.currentTarget);
                  }}>Update</button>
                </td>}
              </tr>
            ))}
          </Table>
        ) : <Empty>{editable ? "Add a proposal to begin tracking an improvement." : "No savings actions have been recorded for this workspace."}</Empty>}
        <More status={rows.status} load={rows.loadMore} />
      </Panel>
      {editable && (
        <Panel title={editing ? "Update measurement" : "Propose an improvement"} id="savings-editor">
          {editing && <p className={styles.hint}>
            {canVerify
              ? "Verification requires a baseline, an observed amount and evidence of the result."
              : "Save this action as Measuring before you can verify savings."}
          </p>}
          <Form
            key={editing?._id ?? "new"}
            submit={async (data) => {
              await save({
                id: editing?._id,
                title: text(data, "title"),
                description: text(data, "description"),
                evidence: text(data, "evidence"),
                currency: text(data, "currency"),
                potentialMicros: micros(data.get("potential")),
                observedMicros: text(data, "observed")
                  ? micros(data.get("observed"))
                  : undefined,
                baseline: text(data, "baseline") || undefined,
                resultEvidence: text(data, "result") || undefined,
                state,
              });
              close();
            }}
          >
            <Field label="Action">
              <input
                name="title"
                required
                maxLength={100}
                defaultValue={editing?.title}
              />
            </Field>
            <Field label="Potential amount">
              <input
                name="potential"
                required
                inputMode="decimal"
                defaultValue={(editing?.potentialMicros ?? 0) / 1e6}
              />
            </Field>
            <Field label="Currency">
              <input
                name="currency"
                pattern="[A-Z]{3}"
                defaultValue={editing?.currency ?? "USD"}
                required
              />
            </Field>
            <Field label="State">
              <select name="state" value={state} onChange={event => setState(event.target.value as SavingsState)}>
                {Object.entries(stateLabel)
                  .filter(([key]) => editing ? key !== "verified" || canVerify : key === "proposed")
                  .map(([key, label]) => <option key={key} value={key}>{label}</option>)}
              </select>
            </Field>
            <Field label="Description" wide>
              <input
                name="description"
                maxLength={1000}
                defaultValue={editing?.description}
              />
            </Field>
            <Field label="Evidence / source" wide>
              <input
                name="evidence"
                required
                maxLength={1000}
                defaultValue={editing?.evidence}
              />
            </Field>
            {editing && (
              <>
                <Field label="Baseline">
                  <input
                    name="baseline"
                    required={state === "verified"}
                    maxLength={1000}
                    defaultValue={editing.baseline}
                  />
                </Field>
                <Field label="Observed amount">
                  <input
                    name="observed"
                    required={state === "verified"}
                    inputMode="decimal"
                    defaultValue={
                      editing.observedMicros === undefined
                        ? ""
                        : editing.observedMicros / 1e6
                    }
                  />
                </Field>
                <Field label="Result evidence">
                  <input
                    name="result"
                    required={state === "verified"}
                    maxLength={1000}
                    defaultValue={editing.resultEvidence}
                  />
                </Field>
              </>
            )}
            <Button>{editing ? "Save measurement" : "Add proposal"}</Button>
            {editing && (
              <button
                type="button"
                className="button button-outline"
                disabled={busy}
                onClick={close}
              >
                Cancel
              </button>
            )}
          </Form>
        </Panel>
      )}
    </>
  );
}

function Connections() {
  const dateTime = useDateTime();
  const rows = useQuery(api.connections.list, {});
  const connect = useAction(api.providerActions.connect);
  const disconnect = useMutation(api.connections.disconnect);
  const { run } = useContext(Operations);
  return (
    <>
      <Panel title="Provider connections" eyebrow="SOURCES">
        <p className={styles.hint}>
          One server-side import per connection. Credentials are encrypted,
          never returned to the browser, and removed on disconnect. Imports are
          separate from collector token totals.
        </p>
        {!rows ? (
          <LoadingState label="Loading connections…" />
        ) : (
          <div className={styles.list}>
            {rows.map((row) => (
              <div className={styles.item} key={row.id}>
                <div className={styles.sectionHeader}>
                  <strong>
                    {row.name} · {row.provider}
                  </strong>
                  <span className={styles.badge}>{row.state}</span>
                </div>
                <p>{row.coverageNote}</p>
                <small>
                  Coverage {row.coverageStartDay ?? "pending"} →{" "}
                  {row.coverageEndDay ?? "pending"} · Last success{" "}
                  {dateTime(row.lastSuccessAt)}
                  {row.reportedSeats !== undefined &&
                    ` · ${row.reportedSeats} reported seats`}
                </small>
                {row.lastError && (
                  <p role="alert">
                    {row.lastError.replaceAll("_", " ")}. Reconnect to retry.
                  </p>
                )}
                <button
                  className={styles.textButton}
                  onClick={() => {
                    if (
                      confirm(
                        `Disconnect ${row.name} and remove its stored credential?`,
                      )
                    )
                      void run(() => disconnect({ id: row.id }));
                  }}
                >
                  Disconnect
                </button>
              </div>
            ))}
          </div>
        )}
      </Panel>
      <Panel title="Connect or replace a credential" eyebrow="ADD SOURCE">
        <Form
          submit={(data) =>
            connect({
              provider: text(data, "provider") as "anthropic",
              name: text(data, "name"),
              accountId: text(data, "account"),
              startDay: text(data, "start"),
              credential: text(data, "credential"),
            })
          }
        >
          <Field label="Provider">
            <select name="provider">
              <option value="anthropic">Anthropic Console cost report</option>
              <option value="cursor">Cursor chargeable usage</option>
              <option value="github">GitHub Copilot seat inventory</option>
            </select>
          </Field>
          <Field label="Connection name">
            <input name="name" required maxLength={80} />
          </Field>
          <Field label="Account identifier (GitHub: organization slug)">
            <input name="account" required maxLength={100} />
          </Field>
          <Field label="Import from">
            <input
              name="start"
              type="date"
              required
              max={new Date().toISOString().slice(0, 10)}
            />
          </Field>
          <Field label="Authorized read-only API credential" wide>
            <input
              name="credential"
              type="password"
              autoComplete="new-password"
              required
              maxLength={4096}
            />
          </Field>
          <Button>Connect securely</Button>
        </Form>
        <p className={styles.hint}>
          Use the same provider and account identifier to rotate credentials.
          Historical imports advance in bounded daily jobs. API scope and
          retained history determine coverage; a connection is not a guarantee
          of complete billing data.
        </p>
      </Panel>
    </>
  );
}

function Settings({ overview }: { overview: Overview }) {
  const dateTime = useDateTime();
  const preferences = useQuery(api.personal.preferences, {});
  const savePreferences = useMutation(api.personal.savePreferences);
  const configure = useMutation(api.workspaces.configureWorkspace);
  const admin = useAction(api.organizationActions.adminPortal);
  const notices = usePaginatedQuery(api.personal.notifications, {}, { initialNumItems: 20 });
  const read = useMutation(api.personal.readNotification);
  const { run, busy } = useContext(Operations);
  const { capabilities, policy, workspace } = overview;
  const exports = capabilities["data:export"] ? [
    ...(capabilities["finance:read"] ? [
      { key: "daily", title: "Daily usage", detail: "Tokens and tracked cost by UTC day" },
      { key: "provider-usage", title: "Provider usage", detail: "Meter readings imported from providers" },
      { key: "models", title: "Models", detail: "Usage totals grouped by model" },
      { key: "ledger", title: "Ledger", detail: "Recorded financial entries" },
      { key: "telemetry", title: "Telemetry", detail: "Retained request and usage events" },
      { key: "agents", title: "Agents", detail: "Reported agent states" },
      { key: "outcomes", title: "Outcomes", detail: "Reported request outcomes" },
    ] : []),
    ...(capabilities["audit:read"] ? [
      { key: "audit", title: "Audit log", detail: "Recorded workspace administrative activity" },
    ] : []),
  ] : [];
  return (
    <>
      <WorkspacePageHeader title="Settings" description="Manage display preferences, workspace data, and notifications." />
      <div className={settings.columns}>
        <div className={settings.column}>
          <Panel title="Preferences" id="settings-preferences">
            {preferences ? (
              <Form
                resetOnSuccess={false}
                submit={(data) =>
                  savePreferences({
                    timezone: text(data, "timezone").trim(),
                    weekStartsOn: preferences.weekStartsOn,
                    defaultRange: text(data, "range") as typeof preferences.defaultRange,
                    notificationBudgets: text(data, "budgets") === "on",
                    notificationCoverage: text(data, "coverage") === "on",
                  })
                }
              >
                <Field label="Timezone (IANA)">
                  <input name="timezone" defaultValue={preferences.timezone} required maxLength={80} spellCheck={false} />
                </Field>
                <Field label="Default history range">
                  <select name="range" defaultValue={preferences.defaultRange}>
                    <option value="7d">7 days</option>
                    <option value="30d">30 days</option>
                    <option value="90d">90 days</option>
                    <option value="all">All history</option>
                  </select>
                </Field>
                <p className={settings.formHelp}>History and budget dates use UTC. Other timestamps use your selected timezone.</p>
                <fieldset className={settings.alertPreferences}>
                  <legend>Notify me about</legend>
                  <label className={settings.notificationPreference}>
                    <span>Budget notifications</span>
                    <input type="checkbox" name="budgets" defaultChecked={preferences.notificationBudgets} />
                  </label>
                  <label className={settings.notificationPreference}>
                    <span>Coverage notifications</span>
                    <input type="checkbox" name="coverage" defaultChecked={preferences.notificationCoverage} />
                  </label>
                </fieldset>
                <Button>Save preferences</Button>
              </Form>
            ) : (
              <LoadingState label="Loading preferences…" />
            )}
          </Panel>
          {capabilities["workspace:manage"] && (
            <Panel title="Workspace settings" id="settings-workspace">
              <Form
                resetOnSuccess={false}
                submit={(data) =>
                  configure({
                    name: text(data, "name"),
                    retentionDays: Number(data.get("days")),
                  })
                }
              >
                <Field label="Workspace name">
                  <input name="name" defaultValue={workspace.name} maxLength={80} required />
                </Field>
                <Field label="Detailed telemetry retention (days)">
                  {workspace.retentionDays > policy.maxRetentionDays ? (
                    <select name="days" defaultValue={workspace.retentionDays} aria-describedby="retention-help">
                      <option value={workspace.retentionDays}>Keep {workspace.retentionDays} days</option>
                      {Array.from({ length: policy.maxRetentionDays }, (_, i) => <option key={i} value={i + 1}>{i + 1}</option>)}
                    </select>
                  ) : (
                    <input name="days" type="number" min={1} max={policy.maxRetentionDays} defaultValue={workspace.retentionDays} aria-describedby="retention-help" required />
                  )}
                </Field>
                <p className={settings.formHelp} id="retention-help">
                  {workspace.retentionDays > policy.maxRetentionDays
                    ? `Keep the existing period or choose 1–${policy.maxRetentionDays} days. Your current plan cannot restore a longer period.`
                    : `Choose 1–${policy.maxRetentionDays} days.`} Shortening retention can permanently remove older detail. Historical daily totals are kept separately from detailed telemetry.
                </p>
                <Button>Save settings</Button>
              </Form>
              {policy.enterprise && (
                <div className={settings.identity}>
                  <h3>Identity and access</h3>
                  <div className={styles.toolbar}>
                    {(["sso", "dsync", "domain_verification"] as const).map((intent) => (
                      <button
                        className="button button-outline"
                        key={intent}
                        type="button"
                        disabled={busy}
                        onClick={() =>
                          void run(async () => {
                            const result = await admin({ intent });
                            window.location.assign(result.url);
                          }, "Opening secure administration…")
                        }
                      >
                        {intent === "sso" ? "Configure SSO" : intent === "dsync" ? "Directory sync" : "Verify domains"}
                      </button>
                    ))}
                  </div>
                </div>
              )}
            </Panel>
          )}
        </div>
        <div className={settings.column}>
          <Panel title="Data exports" id="settings-exports">
            {exports.length ? (
              <>
                <p className={settings.description}>Choose CSV for spreadsheets or NDJSON for a download with a completion record. Exports use live data.</p>
                <ul className={settings.exportList}>
                  {exports.map(({ key, title, detail }) => (
                    <li key={key}>
                      <span><strong>{title}</strong><small>{detail}</small></span>
                      {["daily", "provider-usage", "models", "ledger"].includes(key) &&
                        <a href={`/api/workspace/export?dataset=${key}&format=csv`} aria-label={`Download ${title} as CSV`}>CSV</a>}
                      <a href={`/api/workspace/export?dataset=${key}`} aria-label={`Download ${title} as NDJSON`}>NDJSON</a>
                    </li>
                  ))}
                </ul>
              </>
            ) : <Empty>Your role has no available workspace exports.</Empty>}
            <div className={settings.privacy}>
              <Link className="button button-outline" href="/account">Privacy &amp; deletion</Link>
            </div>
          </Panel>
          <Panel title="Notifications" id="settings-notifications">
            {notices.status === "LoadingFirstPage" ? (
              <LoadingState label="Loading notifications…" />
            ) : notices.results.length ? (
              <ul className={settings.inbox}>
                {notices.results.map((notice) => (
                  <li className={settings.notification} key={notice._id}>
                    <div>
                      <strong>{notice.title}</strong>
                      <p>{notice.detail}</p>
                      <time dateTime={new Date(notice.createdAt).toISOString()}>{dateTime(notice.createdAt)}</time>
                    </div>
                    {!notice.readAt && (
                      <button
                        className={styles.textButton}
                        type="button"
                        disabled={busy}
                        aria-label={`Mark ${notice.title} as read`}
                        onClick={() => void run(() => read({ id: notice._id }), "Marked as read.")}
                      >
                        Mark as read
                      </button>
                    )}
                  </li>
                ))}
              </ul>
            ) : <Empty>{notices.status === "Exhausted" ? "You’re all caught up." : "Load more to check earlier notifications."}</Empty>}
            <More status={notices.status} load={notices.loadMore} />
          </Panel>
        </div>
      </div>
    </>
  );
}
