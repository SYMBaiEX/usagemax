"use client";

import Link from "next/link";
import { signInHref, workspaceHref } from "@/lib/product-navigation";
import { useAuth } from "@workos-inc/authkit-nextjs/components";
import { useEffect, useState } from "react";
import type { FormEvent } from "react";
import { AuthLoading, Authenticated, Unauthenticated, useAction, useMutation, usePaginatedQuery, useQuery } from "convex/react";

import type { FunctionReturnType } from "convex/server";
import { absoluteTime, AutomaticSync, CollectorHealth, Coverage, launchers, PairingCommand, type Launcher } from "./account-collector";
import { api } from "../../convex/_generated/api";
import type { Id } from "../../convex/_generated/dataModel";
import { AuthNavigation } from "./auth-navigation";
import { ArrowUpRight } from "./icons";

function friendlyError(error: unknown) {
  const message = String(error);
  if (message.includes("PROFILE_UNAVAILABLE")) return "That handle is already in use.";
  if (message.includes("INVALID_HANDLE")) return "Use 1–39 letters, numbers, or hyphens, without a leading or trailing hyphen.";
  if (message.includes("DISPLAY_NAME_REQUIRED")) return "Add a display name before saving.";
  if (message.includes("COLLECTOR_NAME_REQUIRED")) return "Add a name for this collector.";
  if (message.includes("COLLECTOR_LIMIT_REACHED")) return "This workspace has reached its active collector limit.";
  if (message.includes("COLLECTOR_NOT_FOUND")) return "That collector is no longer active.";
  if (message.includes("COLLECTOR_REVOKE_LIMIT_EXCEEDED")) return "This workspace exceeds the emergency revocation limit. Contact support.";
  if (message.includes("LINK_CODE_LIMIT_REACHED")) return "Cancel an unused command below or wait for one to expire.";
  if (message.includes("LINK_UNAVAILABLE")) return "This command was already used or cancelled. Check the device list below.";
  if (message.includes("ORGANIZATION_NOT_PROVISIONED")) return "An organization admin must provision this UsageMax workspace first.";
  if (message.includes("SESSION_REFRESH_REQUIRED")) return "Your organization access changed. Sign out, then sign in again to refresh it.";
  if (message.includes("FORBIDDEN")) return "Your organization role does not permit that action.";
  if (message.includes("PERSONAL_WORKSPACE_ONLY")) return "Organization workspaces use administrator-managed retention and deletion.";
  if (message.includes("CONFIRMATION_REQUIRED")) return "Type “delete my account” exactly to schedule deletion.";
  if (message.includes("ACCOUNT_DELETION_PENDING")) return "Cancel account deletion before making this change.";
  if (message.includes("ACCOUNT_ERASURE_STARTED")) return "Account erasure has started and can no longer be canceled.";
  if (message.includes("PROFILE_REQUIRED")) return "Create your private profile before linking a computer.";
  return "We could not save that change. Please try again.";
}

function relativeTime(value: number) {
  const minutes = Math.max(0, Math.round((Date.now() - value) / 60_000));
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 48) return `${hours}h ago`;
  return `${Math.round(hours / 24)}d ago`;
}

function collectorStatus(lastSuccessAt?: number, revokedAt?: number, phase?: string) {
  if (revokedAt) return "Revoked";
  if (phase === "scanning") return "Reading retained usage";
  if (phase === "uploading") return "Uploading reconciliation";
  if (phase === "failed") return "Last sync interrupted";
  if (!lastSuccessAt) return "Waiting for first upload";
  return `Last upload ${relativeTime(lastSuccessAt)}`;
}

function suggestHandle(name?: string, email?: string) {
  const seed = name || email?.split("@")[0] || "";
  return seed.normalize("NFKD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 39);
}

function platformLabel(value?: string) {
  if (value === "darwin") return "macOS computer";
  if (value === "win32") return "Windows computer";
  if (value === "linux") return "Linux / WSL computer";
  return "Custom integration";
}

type AccountDestination = { billing?: string; href?: string; destination?: string; setup?: "computer" | "telemetry" };

function AccountPanel(props: AccountDestination) {
  const account = useQuery(api.account.current, {});
  // Reset one-time credentials, drafts and paginated results on an identity or workspace change.
  const scope = [account?.user.workosUserId, account?.workspace?.id, account?.deletionRequest?.requestedAt,
    account?.capabilities["collectors:self"], account?.capabilities["collectors:manage"]].join(":");
  return <AccountSettings key={scope} account={account} {...props} />;
}

function AccountSettings({ account, billing, href = "/account", destination, setup }: AccountDestination & {
  account: FunctionReturnType<typeof api.account.current> | undefined;
}) {
  const auditEvents = usePaginatedQuery(
    api.account.auditLog,
    account?.capabilities["audit:read"] === true ? {} : "skip",
    { initialNumItems: 12 },
  );
  const collectorPage = usePaginatedQuery(
    api.account.listCollectors,
    account?.profile ? {} : "skip",
    { initialNumItems: 20 },
  );
  const ensureProfile = useMutation(api.account.ensureProfile);
  const setVisibility = useMutation(api.account.setProfileVisibility);
  const updateProfile = useMutation(api.account.updateProfile);
  const renameCollector = useMutation(api.account.renameCollector);
  const requestDeletion = useMutation(api.account.requestAccountDeletion);
  const cancelDeletion = useMutation(api.account.cancelAccountDeletion);
  const exportAccount = useAction(api.account.exportAccount);
  const createDeviceLink = useAction(api.account.createDeviceLink);
  const cancelDeviceLink = useMutation(api.account.cancelDeviceLink);
  const [runner, setRunner] = useState<Launcher>("npm");
  const createCollector = useAction(api.account.createCollector);
  const rotateCollector = useAction(api.account.rotateCollector);
  const revokeCollector = useMutation(api.account.revokeCollector);
  const revokeAllCollectors = useMutation(api.account.revokeAllCollectors);
  const { signOut } = useAuth();
  const [handle, setHandle] = useState("");
  const [operation, setOperation] = useState("");
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [deviceName, setDeviceName] = useState("");
  const [collectorName, setCollectorName] = useState("");
  const [linkCode, setLinkCode] = useState<{ code: string; expiresAt: number; linkId: Id<"deviceLinkCodes"> } | null>(null);
  const linkStatus = useQuery(api.account.deviceLinkStatus, linkCode ? { linkId: linkCode.linkId } : "skip");
  const [issuedToken, setIssuedToken] = useState<{ collectorId: Id<"collectors">; isNew?: boolean; token: string } | null>(null);
  const [copied, setCopied] = useState("");
  const [copyFallback, setCopyFallback] = useState("");
  const [editingProfile, setEditingProfile] = useState(false);
  const [displayName, setDisplayName] = useState("");
  const [bio, setBio] = useState("");
  const [renaming, setRenaming] = useState<Id<"collectors"> | null>(null);
  const [renameValue, setRenameValue] = useState("");
  const [deleteConfirmation, setDeleteConfirmation] = useState("");
  const [now, setNow] = useState(Date.now());

  const pendingLinks = (account?.pendingLinks ?? []).filter(link => link.expiresAt > now);
  const linkExpired = Boolean(linkCode && now >= linkCode.expiresAt && !linkStatus?.redeemedAt);
  const nextExpiry = Math.min(...pendingLinks.map(link => link.expiresAt), linkCode && !linkExpired && !linkStatus?.redeemedAt ? linkCode.expiresAt : Infinity);

  useEffect(() => {
    const refresh = () => setNow(Date.now());
    const timer = window.setTimeout(refresh, Math.max(1, Math.min(60_000, nextExpiry - Date.now())));
    window.addEventListener("focus", refresh);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener("focus", refresh);
    };
  }, [now, nextExpiry]);

  const hasProfile = Boolean(account?.profile);
  useEffect(() => {
    if (!hasProfile || (!setup && !billing)) return;
    const id = setup === "computer" ? "link-computer" : setup === "telemetry" ? "custom-telemetry" : "account-billing";
    const section = document.getElementById(id);
    section?.scrollIntoView({ block: "start" });
    section?.focus({ preventScroll: true });
  }, [billing, hasProfile, setup]);

  async function downloadExport() {
    const exportData = await run("data-export", () => exportAccount({}));
    if (!exportData) return;
    const url = URL.createObjectURL(new Blob([`${JSON.stringify(exportData, null, 2)}\n`], { type: "application/json" }));
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = `usagemax-${exportData.profile.handle}-${new Date().toISOString().slice(0, 10)}.json`;
    anchor.click();
    URL.revokeObjectURL(url);
  }

  async function run<T>(key: string, action: () => Promise<T>) {
    setErrors((current) => ({ ...current, [key]: "" }));
    setOperation(key);
    try {
      return await action();
    } catch (error) {
      setErrors((current) => ({ ...current, [key]: friendlyError(error) }));
      return undefined;
    } finally {
      setOperation("");
    }
  }

  async function createProfile(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    await run("profile-create", () => ensureProfile({ handle }));
  }

  async function saveProfile(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const result = await run("profile-edit", () => updateProfile({ displayName, bio }));
    if (result) setEditingProfile(false);
  }

  async function makeDeviceLink(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const result = await run("device-link", () => createDeviceLink({ name: deviceName || "My computer" }));
    if (result) {
      setCopied("");
      setCopyFallback("");
      setLinkCode(result);
    }
  }

  async function cancelLink(linkId: Id<"deviceLinkCodes">) {
    const result = await run("cancel-link", () => cancelDeviceLink({ linkId }));
    if (result && linkCode?.linkId === linkId) setLinkCode(null);
  }

  async function addCollector(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const result = await run("collector-create", () => createCollector({ name: collectorName || "Custom integration" }));
    if (result) {
      setIssuedToken({ collectorId: result.collectorId, isNew: true, token: result.token });
      setCollectorName("");
    }
  }

  async function rotate(id: Id<"collectors">) {
    if (!window.confirm("Rotate this collector key now? The old key will stop working immediately.")) return;
    const result = await run(`rotate-${id}`, () => rotateCollector({ collectorId: id }));
    if (result) setIssuedToken({ collectorId: id, token: result.token });
  }

  async function revoke(id: Id<"collectors">, name: string) {
    if (!window.confirm(`Revoke ${name}? Future uploads will stop, but existing totals remain.`)) return;
    const result = await run(`revoke-${id}`, () => revokeCollector({ collectorId: id }));
    if (result && issuedToken?.collectorId === id) setIssuedToken(null);
  }

  async function revokeAll() {
    if (!window.confirm("Revoke every active collector and unused link command in this workspace? All uploads will stop immediately. Existing totals remain.")) return;
    if (await run("revoke-all", () => revokeAllCollectors({}))) {
      setLinkCode(null);
      setIssuedToken(null);
    }
  }

  async function saveCollectorName(id: Id<"collectors">) {
    const result = await run(`rename-${id}`, () => renameCollector({ collectorId: id, name: renameValue }));
    if (result) setRenaming(null);
  }

  async function copy(value: string, key: string) {
    try {
      await navigator.clipboard.writeText(value);
      setCopyFallback("");
      setCopied(key);
      window.setTimeout(() => setCopied(""), 1800);
    } catch {
      setCopyFallback(key);
    }
  }

  if (account === undefined) return <div aria-busy="true" className="account-loading" role="status">Loading your workspace…</div>;
  if (!account) return (
    <div className="account-loading">
      <p role="alert">Your secure session could not be confirmed.</p>
      <button className="button button-outline" onClick={() => void signOut({ returnTo: signInHref(href) })} type="button">Sign in again</button>
    </div>
  );

  const collectors = collectorPage.status === "LoadingFirstPage" ? account.collectors : collectorPage.results;
  const visibleKey = issuedToken && collectors.some(row => row.id === issuedToken.collectorId &&
    !row.revokedAt && issuedToken.token.startsWith(row.keyPrefix)) ? issuedToken : null;
  const computers = collectors.filter((collector) => collector.platform && !collector.revokedAt);
  const firstSyncConfirmed = computers.some((collector) => Boolean(collector.lastSuccessAt));
  const handleSuggestion = suggestHandle(account.user.name, account.user.email) || "your-handle";
  const canManageProfile = account.capabilities["profile:manage"] === true;
  const canManageCollectors = !account.deletionRequest && account.capabilities["collectors:manage"] === true;
  const canManageOwnCollectors = !account.deletionRequest && (account.capabilities["collectors:self"] === true || canManageCollectors);
  const canExport = account.capabilities["data:export"] === true;
  const canDelete = account.capabilities["workspace:delete"] === true && account.workspace?.kind === "personal";

  return <div className="account-layout"><aside className="account-sidebar"><span className="section-index">Your workspace</span><nav aria-label="Workspace sections"><a href="#overview">Overview</a>{account.profile ? <><a href="#account-profile">Profile & visibility</a>{canManageOwnCollectors && <a href="#link-computer">Link a computer</a>}<a href="#account-devices">Devices & integrations</a><a href="#account-coverage">Data coverage</a></> : null}</nav><a className="sidebar-help" href="https://docs.usagemax.com/quickstart">Setup guide <ArrowUpRight size={13} /></a></aside><div className="account-card">
    <div className="account-card-head" id="overview"><div><span className="section-index">{account.workspace?.kind === "organization" ? "Organization workspace" : "Personal workspace"}{account.workspace?.role ? ` · ${account.workspace.role}` : ""}</span><h1>{account.workspace?.name || account.user.name || "Your UsageMax account"}</h1><p>{account.user.email || "Authenticated with WorkOS"}</p></div><button className="button button-outline" onClick={() => void signOut({ returnTo: "/" })} type="button">Sign out</button></div>

    {billing === "billing_workspace_changed" && <p role="alert">Your active workspace changed. Check the workspace name before managing billing.</p>}
    {account.deletionRequest ? (
      <div className="account-profile-actions" role="status">
        <strong>Device linking and uploads are paused.</strong>
        <a className="button button-outline" href="#account-billing">Review account deletion</a>
      </div>
    ) : !account.profile || canManageOwnCollectors ? <ol className="onboarding-rail" aria-label="Setup progress"><li className={account.profile ? "is-complete" : "is-current"} aria-current={!account.profile ? "step" : undefined}><b>01</b><span><strong>Profile created</strong><small>{account.profile ? `@${account.profile.handle}` : "Choose a handle"}</small></span></li><li className={computers.length ? "is-complete" : account.profile ? "is-current" : ""} aria-current={account.profile && !computers.length ? "step" : undefined}><b>02</b><span><strong>Computer linked</strong><small>{computers.length ? `${computers.length} connected` : "Run one command"}</small></span></li><li className={firstSyncConfirmed ? "is-complete" : computers.length ? "is-current" : ""} aria-current={computers.length && !firstSyncConfirmed ? "step" : undefined}><b>03</b><span><strong>First sync confirmed</strong><small>{firstSyncConfirmed ? "Usage received" : "Waiting for completion"}</small></span></li></ol> : null}

    {account.profile ? <>
      <div className="account-profile-actions">
        {destination ? <Link className="button button-primary" href={destination}>Continue to workspace</Link> : null}
        {account.capabilities["finance:read"] && (firstSyncConfirmed || account.lastSyncAt) ? <Link className="button button-primary" href={workspaceHref("Usage")}>View synced usage <ArrowUpRight size={15} /></Link> : null}
        {!destination ? <Link className="button button-outline" href="/workspace">Open workspace</Link> : null}
      </div>
      <section className="account-profile-row" id="account-profile">{editingProfile && !account.deletionRequest ? <form className="profile-edit-form" onSubmit={saveProfile}><label>Display name<input maxLength={80} onChange={(event) => setDisplayName(event.target.value)} required value={displayName} /></label><label>Bio<textarea maxLength={280} onChange={(event) => setBio(event.target.value)} rows={3} value={bio} /></label><div><button className="button button-dark" disabled={operation === "profile-edit"} type="submit">{operation === "profile-edit" ? "Saving…" : "Save profile"}</button><button className="button button-outline" onClick={() => setEditingProfile(false)} type="button">Cancel</button></div>{errors["profile-edit"] ? <p role="alert">{errors["profile-edit"]}</p> : null}</form> : <div><span>{account.profile.isPublic ? "Public profile" : "Private profile"}</span><strong>{account.profile.displayName} · @{account.profile.handle}</strong><small>{account.profile.bio || "No bio yet"}</small></div>}{account.deletionRequest && canManageProfile && account.profile.isPublic ? (
        <button className="button button-outline" disabled={operation === "visibility"} onClick={() => void run("visibility", () => setVisibility({ isPublic: false }))} type="button">Make private</button>
      ) : !account.deletionRequest && !editingProfile && canManageProfile ? <div className="account-profile-actions"><button className="button button-outline" onClick={() => { setDisplayName(account.profile!.displayName); setBio(account.profile!.bio); setEditingProfile(true); }} type="button">Edit profile</button>{account.workspace?.kind === "personal" && <button className="button button-outline" disabled={operation === "visibility"} onClick={() => void run("visibility", () => setVisibility({ isPublic: !account.profile!.isPublic }))} type="button">Make {account.profile.isPublic ? "private" : "public"}</button>}{account.profile.isPublic ? <Link className="button button-dark" href={`/${account.profile.handle}`}>View public profile <ArrowUpRight size={15} /></Link> : null}</div> : null}</section>

      {errors.visibility && <p role="alert">{errors.visibility}</p>}
      {canManageOwnCollectors ? <>
        <section className="device-link-section" id="link-computer" tabIndex={-1}>
          <div className="device-link-copy">
            <h2>Link a computer</h2>
            <p>Generate a one-use command for <strong>{account.workspace?.name}</strong>. It expires after ten minutes and starts a full sync when you run it.</p>
            <p><a href="https://docs.usagemax.com/quickstart">Setup and first-sync instructions</a></p>
            <div className="privacy-pills"><span>No prompts</span><span>No source code</span><span>No provider keys</span></div>
          </div>
          <form className="device-link-form" onSubmit={makeDeviceLink}>
            <label htmlFor="device-name">Computer name</label>
            <input id="device-name" maxLength={80} onChange={(event) => setDeviceName(event.target.value)} placeholder="Studio PC, MacBook, CI…" value={deviceName} />
            <div className="account-runner" role="group" aria-label="Command launcher">
              {(Object.keys(launchers) as Launcher[]).map(option => (
                <button key={option} type="button" aria-pressed={runner === option} onClick={() => {
                  setRunner(option);
                  setCopied("");
                }}>{option}</button>
              ))}
            </div>
            <button className="button button-primary" disabled={Boolean(operation) || pendingLinks.length >= 3} type="submit">
              {operation === "device-link" ? "Generating…" : linkExpired ? "Generate new command" : "Generate link command"}
            </button>
            <small>Node.js 20+ · macOS, Windows, Linux and WSL</small>
            {errors["device-link"] && <p role="alert">{errors["device-link"]}</p>}
          </form>
        </section>
        {linkCode && <PairingCommand runner={runner} code={linkCode.code} expiresAt={linkCode.expiresAt}
          status={linkStatus} now={now} copied={copied === "link"} copy={command => void copy(command, "link")} />}
        {pendingLinks.length > 0 && <section className="account-pending" aria-label="Unused link commands">
          <strong>Unused commands · {pendingLinks.length} of 3</strong>
          {pendingLinks.map(link => <div key={link.id}>
            <span>{link.deviceName}{link.id === linkCode?.linkId ? " · Shown above" : ""}<small>Expires {absoluteTime(link.expiresAt)}</small></span>
            <button type="button" disabled={Boolean(operation)} className="button button-outline" onClick={() => void cancelLink(link.id)}
              aria-label={`Cancel command for ${link.deviceName}`}>Cancel</button>
          </div>)}
          {pendingLinks.length >= 3 && <p>Cancel an unused command or wait for one to expire to create another.</p>}
        </section>}
        {errors["cancel-link"] && <p role="alert">{errors["cancel-link"]}</p>}
        {copyFallback && <p className="copy-fallback" role="alert">Clipboard unavailable. Select the {copyFallback === "link" ? "command" : "key"} and copy it manually.</p>}
        <AutomaticSync runner={runner} />
      </> : !account.deletionRequest && <p className="account-link-message" id="link-computer" tabIndex={-1}><strong>Read-only access to collectors.</strong> Ask a workspace administrator for permission to link computers.</p>}

      <Coverage coverage={account.coverage} runner={canManageOwnCollectors ? runner : undefined} />

      <section className="account-connections" id="account-devices"><div className="account-connections-head"><div><h2>Computers and integrations</h2></div><small>Sources appear after the first completed sync</small></div><div className="source-strip">{account.connectedSources.length ? account.connectedSources.map((source) => <span key={source}><i />{source}</span>) : <p>No local coding-agent sources reported yet.</p>}</div><div className="collector-list">{collectors.length ? collectors.map((collector) => <div className={collector.revokedAt ? "collector-row is-revoked" : "collector-row"} key={collector.id}><span className="collector-state"><i className={collector.lastSyncPhase === "failed" ? "is-failed" : !collector.lastSuccessAt ? "is-pending" : ""} /><span>{renaming === collector.id ? <span className="collector-rename"><label className="sr-only" htmlFor={`rename-${collector.id}`}>Rename {collector.name}</label><input id={`rename-${collector.id}`} maxLength={80} onChange={(event) => setRenameValue(event.target.value)} value={renameValue} /><button onClick={() => void saveCollectorName(collector.id)} type="button">Save</button><button onClick={() => setRenaming(null)} type="button">Cancel</button></span> : <><strong>{collector.name}</strong><small>{collectorStatus(collector.lastSuccessAt, collector.revokedAt, collector.lastSyncPhase)} · {collector.keyPrefix}…</small></>}</span></span><span><small>{platformLabel(collector.platform)}{collector.cliVersion ? ` · CLI ${collector.cliVersion}` : ""}</small><strong>{absoluteTime(collector.lastSuccessAt)}</strong></span><span className="collector-actions">{collector.revokedAt ? <strong>Revoked</strong> : canManageOwnCollectors ? <><button aria-label={`Rename ${collector.name}`} disabled={Boolean(operation)} onClick={() => { setRenaming(collector.id); setRenameValue(collector.name); }} type="button">Rename</button>{collector.platform ? null : <button aria-label={`Rotate ${collector.name}`} disabled={Boolean(operation)} onClick={() => void rotate(collector.id)} type="button">Rotate</button>}<button aria-label={`Revoke ${collector.name}`} disabled={Boolean(operation)} onClick={() => void revoke(collector.id, collector.name)} type="button">Revoke</button></> : <strong>Read only</strong>}</span>{canManageOwnCollectors && (errors[`rename-${collector.id}`] || errors[`rotate-${collector.id}`] || errors[`revoke-${collector.id}`]) ? <p className="collector-error" role="alert">{errors[`rename-${collector.id}`] || errors[`rotate-${collector.id}`] || errors[`revoke-${collector.id}`]}</p> : null}<CollectorHealth collector={collector} runner={canManageOwnCollectors ? runner : undefined} />{canManageOwnCollectors && visibleKey?.collectorId === collector.id && !visibleKey.isNew ? <div className="collector-token" role="status"><span>New key ready to copy. It is shown once.</span><code>{visibleKey.token}</code><button className="button button-dark" onClick={() => void copy(visibleKey.token, `token-${collector.id}`)} type="button">{copied === `token-${collector.id}` ? "Copied" : "Copy key"}</button></div> : null}</div>) : <div className="collector-empty">No collectors yet.{canManageOwnCollectors ? " Generate a link command above." : ""}</div>}{collectorPage.status === "CanLoadMore" ? <button className="button button-outline collector-load-more" onClick={() => collectorPage.loadMore(25)} type="button">Load more collectors</button> : null}{collectorPage.status === "LoadingMore" ? <p className="collector-empty">Loading more collectors…</p> : null}</div></section>

      {canManageOwnCollectors ? <details className="advanced-collector" id="custom-telemetry" open={setup === "telemetry" || undefined} tabIndex={-1}><summary>Advanced · custom telemetry collector</summary><div><p>Create a raw collector key for an SDK, CI job, or OpenTelemetry pipeline. The secret is shown once.</p><p><a href="https://docs.usagemax.com/telemetry">See the telemetry setup and event formats</a>.</p><form onSubmit={addCollector}><label htmlFor="integration-name">Integration name</label><input id="integration-name" maxLength={80} onChange={(event) => setCollectorName(event.target.value)} placeholder="Production OTEL, CI, custom agent…" value={collectorName} /><button className="button button-outline" disabled={operation === "collector-create"} type="submit">{operation === "collector-create" ? "Creating…" : "Create API key"}</button></form></div>{errors["collector-create"] && <p role="alert">{errors["collector-create"]}</p>}{visibleKey?.isNew ? <div className="collector-token" role="status"><span>Key ready to copy. UsageMax stores only its SHA-256 hash.</span><code>{visibleKey.token}</code><button className="button button-dark" onClick={() => void copy(visibleKey.token, "token-new")} type="button">{copied === "token-new" ? "Copied" : "Copy key"}</button></div> : null}</details> : null}

      {account.capabilities["audit:read"] === true ? <details className="account-audit"><summary><span>Workspace audit trail</span><small>{auditEvents.results.length ? `${auditEvents.results.length} recent events` : "No events yet"}</small></summary><div className="audit-event-list">{auditEvents.results.map((event) => <div className="audit-event-row" key={event.id}><span><strong>{event.summary}</strong><small>{event.action} · {event.targetType}</small></span><time dateTime={new Date(event.createdAt).toISOString()}>{absoluteTime(event.createdAt)}</time></div>)}{auditEvents.status === "LoadingFirstPage" ? <p>Loading audit events…</p> : null}{auditEvents.status === "CanLoadMore" ? <button className="button button-outline" onClick={() => auditEvents.loadMore(25)} type="button">Load older events</button> : null}{auditEvents.status === "LoadingMore" ? <p>Loading older events…</p> : null}</div></details> : null}

      {canManageCollectors || canExport || canDelete ? <details className="account-data-controls" id="account-billing" open={Boolean(billing || account.deletionRequest) || undefined} tabIndex={-1}><summary>Data controls</summary><div>{billing === "billing_portal_unavailable" || billing === "billing_not_started" || billing === "billing_access_required" ? <p role="alert">The billing portal could not be opened. Try again or contact <a href="mailto:hello@usagemax.com">billing support</a>.</p> : null}{canExport ? <button className="button button-outline" disabled={operation === "data-export"} onClick={() => void downloadExport()} type="button">{operation === "data-export" ? "Preparing export…" : "Download workspace data"}</button> : null}{canManageCollectors ? <div><p>Emergency access control: immediately stop every active computer, CI job, and integration from uploading to this workspace. Unused link commands will also stop working.</p><button className="button button-danger" disabled={Boolean(operation)} onClick={() => void revokeAll()} type="button">{operation === "revoke-all" ? "Revoking all collectors…" : "Revoke all collector access"}</button></div> : null}{canDelete ? account.deletionRequest ? <div>
        {!account.deletionRequest.canCancel ? (
          <p role="status">Account erasure has started and can no longer be canceled.</p>
        ) : account.deletionRequest.waitingForBillingCancellation ? (
          <div role="status">
            <strong>Deletion is paused until billing is resolved.</strong>
            <p>An active or unresolved subscription remains on this workspace. Your account and local billing reference are still in place. UsageMax will not cancel the subscription for you. Manage it in the billing portal and cancel it if needed. Deletion resumes after Stripe confirms cancellation.</p>
            {account.deletionRequest.billingPortalAvailable ? (
              <form action={`/api/billing/portal?flow=account&workspace=${account.workspace?.id}`} method="post">
                <button className="button button-primary" type="submit">Manage billing</button>
              </form>
            ) : (
              <p>Billing portal access is unavailable. Contact <a href="mailto:hello@usagemax.com">UsageMax billing support</a> before continuing.</p>
            )}
          </div>
        ) : account.deletionRequest.billingCancellationConfirmed ? (
          <p role="status">Billing is canceled or inactive. Account deletion is still in progress and will resume automatically within 24 hours.</p>
        ) : (
          <>
            <p>Account deletion is scheduled for {absoluteTime(account.deletionRequest.scheduledFor)}. Collector uploads are disabled during the seven-day recovery window.</p>
            {account.deletionRequest.subscriptionStillOpen && (
              <p role="status">Scheduling deletion does not cancel your subscription. <Link href={workspaceHref("Billing")}>Review billing</Link> before the recovery period ends.</p>
            )}
          </>
        )}
        {account.deletionRequest.canCancel && (
          <button className="button button-outline" disabled={Boolean(operation)} onClick={() => void run("delete-cancel", () => cancelDeletion({}))} type="button">
            {operation === "delete-cancel" ? "Restoring collectors…" : "Cancel deletion and restore collectors"}
          </button>
        )}
        {errors["delete-cancel"] && <p role="alert">{errors["delete-cancel"]}</p>}
      </div> : <form onSubmit={(event) => { event.preventDefault(); void run("delete-request", () => requestDeletion({ confirmation: deleteConfirmation })); }}><label>Schedule account deletion in seven days<input onChange={(event) => setDeleteConfirmation(event.target.value)} placeholder="delete my account" value={deleteConfirmation} /></label><button className="button button-danger" disabled={operation === "delete-request"} type="submit">Schedule deletion</button></form> : null}{errors["data-export"] ? <p role="alert">{errors["data-export"]}</p> : null}{errors["revoke-all"] ? <p role="alert">{errors["revoke-all"]}</p> : null}{errors["delete-request"] ? <p role="alert">{errors["delete-request"]}</p> : null}</div></details> : null}
    </> : <form className="account-create" onSubmit={createProfile}><div><span className="section-index">Private by default</span><h2>Choose your UsageMax handle.</h2><p>This creates the workspace your computers link to. Nothing appears on the leaderboard until you make the profile public.</p></div><label htmlFor="profile-handle"><span>usagemax.com/</span><input aria-describedby="handle-help" autoComplete="off" id="profile-handle" maxLength={39} onChange={(event) => setHandle(event.target.value)} pattern={String.raw`[A-Za-z0-9](?:[A-Za-z0-9\-]{0,37}[A-Za-z0-9])?`} placeholder={handleSuggestion} required value={handle} /></label><small id="handle-help">Letters, numbers and interior hyphens. Your public URL stays stable.</small><button className="button button-primary" disabled={operation === "profile-create"} type="submit">{operation === "profile-create" ? "Creating…" : "Create private workspace"}</button>{errors["profile-create"] ? <p role="alert">{errors["profile-create"]}</p> : null}</form>}
  </div></div>;
}

export function AccountView(props: AccountDestination) {
  return <section className="account-page shell"><AuthLoading><div className="account-loading" role="status">Loading your secure workspace…</div></AuthLoading><Authenticated><AccountPanel {...props} /></Authenticated><Unauthenticated><div className="account-signin"><h1>Sign in</h1><p>Use GitHub or Google.</p><AuthNavigation className="button button-dark" href={signInHref(props.href ?? "/account")}>Continue to secure sign in <ArrowUpRight size={15} /></AuthNavigation></div></Unauthenticated></section>;
}
