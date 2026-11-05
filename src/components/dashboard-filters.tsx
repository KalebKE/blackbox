"use client";

import { useId, useRef, useState, type ReactNode } from "react";

export function DashboardFilters({
  range,
  activeCount,
  children,
}: {
  range: string;
  activeCount: number;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const id = useId();
  const toggle = useRef<HTMLButtonElement>(null);
  return (
    <>
      <div className="dashboard-filter-toolbar">
        <select
          aria-label="Time range"
          name="window"
          defaultValue={range}
          onChange={(e) => e.currentTarget.form?.requestSubmit()}
        >
          <option value="30">30 days</option>
          <option value="90">90 days</option>
          <option value="all">All history</option>
        </select>
        <button
          ref={toggle}
          type="button"
          className="comparison-filter-toggle"
          aria-expanded={open}
          aria-controls={id}
          onClick={() => setOpen((value) => !value)}
        >
          <svg
            width="15"
            height="15"
            viewBox="0 0 16 16"
            fill="none"
            stroke="currentColor"
            aria-hidden="true"
          >
            <path d="M2 4h12M2 12h12M6 1v6M10 9v6" />
          </svg>
          Filters
          {activeCount > 0 && (
            <span className="comparison-filter-count">{activeCount}</span>
          )}
        </button>
      </div>
      <div
        id={id}
        className="dashboard-filter-panel"
        hidden={!open}
        onKeyDown={(e) => {
          if (e.key === "Escape") {
            e.preventDefault();
            setOpen(false);
            toggle.current?.focus();
          }
        }}
      >
        {children}
      </div>
    </>
  );
}
