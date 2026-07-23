"use client";

import { useRouter } from "next/navigation";
import type { JSX } from "react";

/**
 * Window + Tag filter pills. Selections live in the URL (linkable state) and
 * re-scope every windowed/tag-scoped query on the page.
 */
export function FilterBar({
  window,
  tag,
  tags,
}: {
  window: string;
  tag: string;
  tags: string[];
}): JSX.Element {
  const router = useRouter();

  const navigate = (nextWindow: string, nextTag: string): void => {
    const params = new URLSearchParams();
    if (nextWindow !== "30") params.set("window", nextWindow);
    if (nextTag !== "all") params.set("tag", nextTag);
    const qs = params.toString();
    router.push(qs ? `/?${qs}` : "/");
  };

  return (
    <div className="filter-bar">
      <label className="filter-label" htmlFor="window-select">
        Window:
      </label>
      <select
        id="window-select"
        className="filter-pill"
        value={window}
        onChange={(e) => navigate(e.target.value, tag)}
      >
        <option value="7">7 days</option>
        <option value="14">14 days</option>
        <option value="30">30 days</option>
        <option value="all">All time</option>
      </select>
      <label className="filter-label" htmlFor="tag-select">
        Tag:
      </label>
      <select
        id="tag-select"
        className="filter-pill"
        value={tag}
        onChange={(e) => navigate(window, e.target.value)}
      >
        <option value="all">All tags</option>
        {tags.map((t) => (
          <option key={t} value={t}>
            {t}
          </option>
        ))}
      </select>
    </div>
  );
}
