import { safeReturnTo, type AuthSearch } from "./auth-flow";

export const workspaceTabs = [
  "Overview", "Usage", "Activity", "Teams", "Ledger", "Budgets",
  "Savings", "Connections", "Billing", "Settings",
] as const;

export type WorkspaceTab = (typeof workspaceTabs)[number];

export function readWorkspaceTab(value: unknown): WorkspaceTab {
  return workspaceTabs.find((tab) => tab.toLowerCase() === value) ?? "Overview";
}

export function workspaceHref(tab: WorkspaceTab = "Overview", section?: "projects"): string {
  return `/workspace${tab === "Overview" ? "" : `?tab=${tab.toLowerCase()}`}${section ? `#${section}` : ""}`;
}

export type WorkspaceUsageFilters = { from: string; through: string; model?: string; source?: string; section?: "provider-usage" };

export function readWorkspaceUsageFilters(search: AuthSearch): WorkspaceUsageFilters | undefined {
  const { from, through, model, source, section } = search;
  if (typeof from !== "string" || typeof through !== "string" ||
      !/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(through) || from > through) return undefined;
  return {
    from, through,
    ...(typeof model === "string" && model.trim() && model.length <= 200 ? { model: model.trim() } : {}),
    ...(typeof source === "string" && source.trim() && source.length <= 80 ? { source: source.trim() } : {}),
    ...(section === "provider-usage" ? { section } : {}),
  };
}

export function workspaceUsageHref(filters: WorkspaceUsageFilters): string {
  const params = new URLSearchParams({ tab: "usage", from: filters.from, through: filters.through });
  if (filters.model) params.set("model", filters.model);
  if (filters.source) params.set("source", filters.source);
  if (filters.section) params.set("section", filters.section);
  return `/workspace?${params}#${filters.section ?? "usage-history"}`;
}

export function workspaceRoute(search: AuthSearch) {
  const tab = readWorkspaceTab(search.tab);
  const usageFilters = tab === "Usage" ? readWorkspaceUsageFilters(search) : undefined;
  return { tab, usageFilters, href: usageFilters ? workspaceUsageHref(usageFilters) : workspaceHref(tab) };
}

export const connectComputerHref = "/account?setup=computer#link-computer";
export const connectTelemetryHref = "/account?setup=telemetry#custom-telemetry";

export const billingAccountHref = "/account?billing=manage#account-billing";

export function accountRoute(search: AuthSearch) {
  const { setup, next, billing } = search;
  const destination = readWorkspaceReturn(next);
  let href = "/account";
  if (destination) href = accountOnboardingHref(destination);
  else if (billing === "manage") href = billingAccountHref;
  else if (setup === "computer") href = connectComputerHref;
  else if (setup === "telemetry") href = connectTelemetryHref;
  return {
    href,
    destination,
    billing: typeof billing === "string" ? billing : undefined,
    setup: setup === "computer" || setup === "telemetry" ? setup : undefined,
  } as const;
}

export function readWorkspaceReturn(value: unknown): string | undefined {
  const path = safeReturnTo(value);
  return /^\/workspace(?:\/gateway)?(?:[?#]|$)/.test(path) ? path : undefined;
}

export function accountOnboardingHref(destination: string): string {
  return `/account?${new URLSearchParams({ next: destination })}`;
}

export function signInHref(destination: string): `/sign-in?${string}` {
  return `/sign-in?${new URLSearchParams({ returnTo: safeReturnTo(destination) })}`;
}

export function gatewayHref(project: string | null, receipt: string | null): string {
  const query = new URLSearchParams();
  if (project) query.set("projectId", project);
  if (receipt) query.set("requestId", receipt);
  return `/workspace/gateway${query.size ? `?${query}` : ""}`;
}

export function gatewayRoute(search: AuthSearch) {
  const { projectId, requestId } = search;
  const projectHint = typeof projectId === "string" && /^[a-z0-9]{1,80}$/.test(projectId) ? projectId : null;
  const receiptHint = typeof requestId === "string" && /^[A-Za-z0-9_-][A-Za-z0-9_.:-]{0,119}$/.test(requestId) ? requestId : null;
  return { projectHint, receiptHint, href: gatewayHref(projectHint, receiptHint) };
}
