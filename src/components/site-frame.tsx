"use client";

import { useEffect, useRef, type ReactNode } from "react";
import { usePathname } from "next/navigation";

export function SiteFrame({ children, header, footer, workspaceHeader }: {
  children: ReactNode;
  header: ReactNode;
  footer: ReactNode;
  workspaceHeader?: ReactNode;
}) {
  const path = usePathname();
  const authPage = path === "/sign-in" || path === "/sign-up";
  const workspacePage = path === "/workspace" || path === "/workspace/gateway";
  const showPublicChrome = !authPage && !workspacePage;
  const footerRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const element = footerRef.current;
    if (!element) return;
    // Only dock when every footer link fits. Tall/zoomed layouts keep native flow.
    const measure = () => {
      element.dataset.dockable = String(element.offsetHeight <= window.innerHeight - 88);
    };
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    window.addEventListener("resize", measure);
    measure();
    return () => { observer.disconnect(); window.removeEventListener("resize", measure); };
  }, [showPublicChrome]);
  return (
    <>
      {workspacePage ? workspaceHeader : showPublicChrome && header}
      <main className="site-main" id="main-content" tabIndex={-1}>{children}</main>
      {showPublicChrome && <div className="footer-dock" ref={footerRef}>{footer}</div>}
    </>
  );
}
