"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";

export function NavTabs() {
  const pathname = usePathname();
  return (
    <div className="tabs" aria-label="Dashboard sections">
      <Link className={`tab${pathname === "/" ? " tab-active" : ""}`} href="/">
        Efficiency
      </Link>
      <Link
        className={`tab${pathname.startsWith("/agent-loops") ? " tab-active" : ""}`}
        href="/agent-loops"
      >
        Agent loops
      </Link>
    </div>
  );
}
