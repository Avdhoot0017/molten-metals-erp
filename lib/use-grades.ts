"use client";

import * as React from "react";
import type { GradeRef } from "@/lib/ingot";

/** A grade as the master holds it, in the shape the screens need. */
export interface GradeOption extends GradeRef {
  isActive: boolean;
  canBePurchased: boolean;
  /** Element limits for the assay, or null when none have been entered. */
  compositionSpec?: unknown;
}

/**
 * The alloys this foundry runs, read from the master.
 *
 * Every screen that offers a grade - stock, parts, the charge form, purchase
 * orders - gets the list from here rather than from a constant, because the
 * admin maintains it in Settings and a heat may come out as an alloy that did
 * not exist last week.
 *
 * `activeOnly` is for pickers: a retired grade still has to be drawn on old
 * records, so reports ask for everything.
 */
export function useGrades(options: { activeOnly?: boolean } = {}) {
  const { activeOnly = false } = options;
  const [grades, setGrades] = React.useState<GradeOption[]>([]);
  const [isLoading, setIsLoading] = React.useState(true);
  const [failed, setFailed] = React.useState(false);
  /*
   * Whether all scrap is being pooled into one line, and what that line is
   * called. It rides on the grade list because it is a fact about the
   * materials, and because the screens that need it cannot read the settings
   * endpoint - that is admin-only. Off until the server says otherwise, so a
   * failed read shows the real per-alloy destinations rather than claiming a
   * pool that may not exist.
   */
  const [scrapPool, setScrapPool] = React.useState({
    enabled: false,
    grade: "SCRAP0",
  });

  const load = React.useCallback(async () => {
    try {
      const res = await fetch(
        `/api/alloy-grades${activeOnly ? "?activeOnly=true" : ""}`
      );
      const payload = await res.json();
      if (payload.success) {
        setGrades(payload.data ?? []);
        if (payload.scrapPool) setScrapPool(payload.scrapPool);
        setFailed(false);
      } else {
        setFailed(true);
      }
    } catch {
      // A failed read leaves the pickers empty rather than guessing at a list
      setFailed(true);
    } finally {
      setIsLoading(false);
    }
  }, [activeOnly]);

  React.useEffect(() => {
    load();
  }, [load]);

  const active = React.useMemo(
    () => grades.filter((g) => g.isActive),
    [grades]
  );

  return { grades, active, scrapPool, isLoading, failed, reload: load };
}
