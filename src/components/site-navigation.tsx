"use client";

import Link from "next/link";
import { connectComputerHref } from "@/lib/product-navigation";
import { usePathname } from "next/navigation";
import { useEffect, useRef } from "react";
import { MobileAuthLink } from "./auth-controls";
import { ArrowRight, ArrowUpRight, ChevronDown } from "./icons";

const links = [
  { href: "/leaderboard", label: "Leaderboard" },
  { href: "/methodology", label: "How we count" },
  { href: "/docs", label: "Docs" },
  { href: "/pricing", label: "Pricing" },
  { href: "/enterprise", label: "For teams" },
];

export function SiteNavigation() {
  const pathname = usePathname();
  const menu = useRef<HTMLDetailsElement>(null);
  useEffect(() => {
    function dismissOutside(event: PointerEvent) {
      const details = menu.current;
      if (details?.open && event.target instanceof Node && !details.contains(event.target)) details.open = false;
    }
    document.addEventListener("pointerdown", dismissOutside);
    return () => document.removeEventListener("pointerdown", dismissOutside);
  }, []);

  return <>
    <nav aria-label="Main navigation" className="desktop-nav">{links.map((link) => <Link aria-current={pathname === link.href ? "page" : undefined} href={link.href} key={link.href}>{link.label}</Link>)}</nav>
    <details className="mobile-nav" key={pathname} ref={menu} onBlur={(event) => {
      if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget)) event.currentTarget.open = false;
    }} onKeyDown={(event) => {
      const details = event.currentTarget;
      if (event.key === "Escape" && details.open) {
        event.preventDefault();
        details.open = false;
        details.querySelector("summary")?.focus();
      }
    }}>
      <summary><span>Menu</span><ChevronDown size={16} /></summary>
      <nav aria-label="Mobile navigation" onClick={(event) => {
        if (event.target instanceof Element && event.target.closest("a") && menu.current) menu.current.open = false;
      }}>
        {links.map((link) => <Link aria-current={pathname === link.href ? "page" : undefined} href={link.href} key={link.href}>{link.label}<ArrowRight size={14} /></Link>)}
        <MobileAuthLink /><Link href={connectComputerHref}>Connect data <ArrowUpRight size={14} /></Link>
      </nav>
    </details>
  </>;
}
