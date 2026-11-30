"use client";

import Link from "next/link";
import { useEffect, useId, useRef, useState, useSyncExternalStore, type MouseEvent } from "react";
import type { FunctionReturnType } from "convex/server";
import { gatewayHref, workspaceHref, type WorkspaceTab } from "@/lib/product-navigation";
import type { api } from "../../convex/_generated/api";
import styles from "./workspace-navigation.module.css";

type Destination = WorkspaceTab | "Gateway";
type WorkspaceAccess = Pick<FunctionReturnType<typeof api.workspaces.overview>, "capabilities" | "policy">;

export function getWorkspaceNavigation({ capabilities, policy }: WorkspaceAccess) {
  const tabs: WorkspaceTab[] = [
    "Overview",
    capabilities["finance:read"] && "Usage",
    capabilities["finance:read"] && "Activity",
    "Teams",
    capabilities["finance:read"] && "Ledger",
    capabilities["finance:read"] && "Budgets",
    capabilities["finance:read"] && "Savings",
    policy.enterprise && capabilities["integrations:manage"] && "Connections",
    capabilities["billing:read"] && "Billing",
    "Settings",
  ].filter((item): item is WorkspaceTab => Boolean(item));
  return { tabs, canAccessGateway: capabilities["finance:read"] || capabilities["collectors:manage"] };
}

const groups = [
  { label: "Analytics", items: ["Overview", "Usage", "Activity"] },
  { label: "Finances", items: ["Ledger", "Budgets", "Savings", "Billing"] },
  { label: "Workspace", items: ["Teams", "Gateway", "Connections", "Settings"] },
] as const satisfies ReadonlyArray<{ label: string; items: readonly Destination[] }>;

const icons = {
  Overview: "M3.5 3.5h7v7h-7z M13.5 3.5h7v7h-7z M3.5 13.5h7v7h-7z M13.5 13.5h7v7h-7z",
  Usage: "M4 4v16h16 M8 15v-3 M12 15V8 M16 15v-5 M20 15V5",
  Activity: "M3 12h4l3-6 4 12 3-6h4",
  Ledger: "M5 4h12a2 2 0 0 1 2 2v14H7a2 2 0 0 1-2-2zm0 13a2 2 0 0 1 2-2h12 M9 8h6 M9 11h5",
  Budgets: "M3.5 7.5h15a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2v-10l13-3v3 M20.5 12.5h-5v3h5",
  Savings: "M12 3a9 9 0 1 0 9 9h-9z M15 3.5v5.5h5.5A8.9 8.9 0 0 0 15 3.5",
  Billing: "M6 3.5h12v17l-3-2-3 2-3-2-3 2z M9 8h6 M9 11h6 M9 14h4",
  Teams: "M15 8a3.5 3.5 0 1 1-7 0 3.5 3.5 0 0 1 7 0z M4.5 20v-1.5a4 4 0 0 1 4-4h6a4 4 0 0 1 4 4V20 M17 5a3.2 3.2 0 0 1 0 6 M21 20v-1.5a4 4 0 0 0-2-3.5",
  Gateway: "M6 4h12v16H6z M3 9h15 M15 6l3 3-3 3 M21 15H6 M9 12l-3 3 3 3",
  Connections: "M8.5 3v5 M15.5 3v5 M7 8h10v3a5 5 0 0 1-10 0z M12 16v5 M5 8h14",
  Settings: "M4 7h6 M14 7h6 M4 17h10 M18 17h2 M10 7a2 2 0 1 0 4 0 2 2 0 0 0-4 0z M14 17a2 2 0 1 0 4 0 2 2 0 0 0-4 0z",
  Panel: "M4 4.5h16v15H4z M9.5 4.5v15",
  Menu: "M4 6h16 M4 12h16 M4 18h16",
  Chevron: "m6 9 6 6 6-6",
} as const;

function NavigationIcon({ name, className }: { name: keyof typeof icons; className?: string }) {
  return (
    <svg className={className} viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="1.65" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d={icons[name]} />
    </svg>
  );
}

const preferenceKey = "usagemax.workspace.sidebar";
const preferenceChange = "usagemax-workspace-sidebar";
const desktopBreakpoint = "(min-width: 1024px)";
let sessionCollapsed = false;

function readCollapsePreference() {
  try {
    const saved = window.localStorage.getItem(preferenceKey);
    if (saved !== null) return saved === "collapsed";
  } catch {
    // Keep the current preference in this tab if storage is unavailable.
  }
  return sessionCollapsed;
}

function subscribeToCollapsePreference(listener: () => void) {
  window.addEventListener("storage", listener);
  window.addEventListener(preferenceChange, listener);
  return () => {
    window.removeEventListener("storage", listener);
    window.removeEventListener(preferenceChange, listener);
  };
}

function writeCollapsePreference(collapsed: boolean) {
  sessionCollapsed = collapsed;
  try {
    window.localStorage.setItem(preferenceKey, collapsed ? "collapsed" : "expanded");
  } catch {
    // The preference still applies for this tab.
  }
  window.dispatchEvent(new Event(preferenceChange));
}

export function WorkspaceNavigation({ tabs, selected, canAccessGateway, onNavigate }: {
  tabs: readonly WorkspaceTab[];
  selected: Destination;
  canAccessGateway: boolean;
  onNavigate?: () => void;
}) {
  const collapsed = useSyncExternalStore(subscribeToCollapsePreference, readCollapsePreference, () => false);
  const [menuOpen, setMenuOpen] = useState(false);
  const desktopToggle = useRef<HTMLButtonElement>(null);
  const mobileToggle = useRef<HTMLButtonElement>(null);
  const nav = useRef<HTMLElement>(null);
  const previousDesktop = useRef(false);
  const blurredOnResize = useRef<HTMLElement>(null);
  const navId = useId();
  const collapseLabel = collapsed ? "Expand sidebar" : "Collapse sidebar";

  useEffect(() => {
    const desktop = window.matchMedia(desktopBreakpoint);
    previousDesktop.current = desktop.matches;
    function syncNavigation(event: MediaQueryListEvent) {
      const activeElement = document.activeElement;
      const focused = activeElement === document.body ? blurredOnResize.current : activeElement;
      previousDesktop.current = event.matches;
      blurredOnResize.current = null;
      if (event.matches) {
        setMenuOpen(false);
        if (focused === mobileToggle.current) desktopToggle.current?.focus();
      } else if (focused === desktopToggle.current || nav.current?.contains(focused)) {
        mobileToggle.current?.focus();
      }
    }
    desktop.addEventListener("change", syncNavigation);
    return () => desktop.removeEventListener("change", syncNavigation);
  }, []);

  function closeMenu() {
    setMenuOpen(false);
    mobileToggle.current?.focus();
  }

  function navigate(event: MouseEvent<HTMLAnchorElement>) {
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    if (menuOpen) closeMenu();
    onNavigate?.();
  }

  return (
    <div
      className={styles.sidebar}
      data-collapsed={collapsed}
      data-menu-open={menuOpen}
      onBlurCapture={(event) => {
        if (!event.relatedTarget && previousDesktop.current !== window.matchMedia(desktopBreakpoint).matches) {
          blurredOnResize.current = event.target;
        }
      }}
      onKeyDown={(event) => {
        if (event.key === "Escape" && menuOpen && mobileToggle.current?.getClientRects().length) {
          event.preventDefault();
          closeMenu();
        }
      }}
    >
      <div className={styles.desktopHeader}>
        <span className={styles.sidebarLabel}>Sections</span>
        <button type="button" className={styles.collapse} ref={desktopToggle} aria-label={collapseLabel} aria-expanded={!collapsed} aria-controls={navId} title={collapseLabel} onClick={() => writeCollapsePreference(!collapsed)}>
          <NavigationIcon name="Panel" />
        </button>
      </div>
      <button type="button" className={styles.mobileToggle} ref={mobileToggle} aria-expanded={menuOpen} aria-controls={navId} onClick={() => setMenuOpen(!menuOpen)}>
        <NavigationIcon name="Menu" />
        <span className={styles.mobileSection}>{selected}</span>
        <span className={styles.mobileLabel}>Sections</span>
        <NavigationIcon name="Chevron" className={styles.mobileChevron} />
      </button>
      <nav id={navId} ref={nav} className={styles.nav} aria-label="Workspace sections">
        {groups.map(({ label, items }) => {
          const allowed = items.filter((item) => item === "Gateway" ? canAccessGateway : tabs.includes(item));
          if (!allowed.length) return null;
          return (
            <div className={styles.group} key={label}>
              <div className={styles.groupLabel} aria-hidden="true">{label}</div>
              <ul aria-label={label}>
                {allowed.map((item) => (
                  <li key={item}>
                    <Link href={item === "Gateway" ? gatewayHref(null, null) : workspaceHref(item)} scroll={item === "Gateway"} aria-current={selected === item ? "page" : undefined} aria-label={item} className={styles.link} onClick={navigate}>
                      <NavigationIcon name={item} />
                      <span className={styles.linkLabel}>{item}</span>
                    </Link>
                  </li>
                ))}
              </ul>
            </div>
          );
        })}
      </nav>
    </div>
  );
}
