"use client";
import { useEffect } from "react";
import { useRouter } from "next/navigation";

export function EfficiencyRefresh({
  intervalMs = 30000,
}: { intervalMs?: number } = {}) {
  const router = useRouter();
  useEffect(() => {
    const timer = setInterval(() => {
      const editing = document.activeElement?.matches(
        "input, select, textarea",
      );
      if (document.visibilityState === "visible" && !editing) router.refresh();
    }, intervalMs);
    return () => clearInterval(timer);
  }, [router, intervalMs]);
  return (
    <button
      className="refresh-button"
      type="button"
      onClick={() => router.refresh()}
    >
      Refresh
    </button>
  );
}
