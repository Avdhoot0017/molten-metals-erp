"use client";

import * as React from "react";
import {
  ReactFlow,
  Background,
  BackgroundVariant,
  Controls,
  Handle,
  Position,
  type Edge,
  type Node,
  type NodeProps,
} from "@xyflow/react";
import "@xyflow/react/dist/style.css";
import { Card, CardContent } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Select } from "@/components/ui/select";
import { Button } from "@/components/ui/button";
import { Modal, ModalFooter } from "@/components/ui/modal";
import { LoadingSpinner } from "@/components/ui/loading";
import { EmptyState } from "@/components/ui/empty-state";
import { StatCard } from "@/components/ui/stat-card";
import { Pagination, type PaginationMeta } from "@/components/ui/pagination";
import { canWrite } from "@/lib/permissions";
import {
  announcePiecesChanged,
  useRefreshOnChange,
  useLatestRequest,
} from "@/lib/live-updates";
import type { UserRole } from "@/types";
import {
  AlertTriangle,
  Flame,
  Pencil,
  PackageCheck,
  Wrench,
  Factory,
  ClipboardList,
  ChevronRight,
  Search,
  Recycle,
  X,
} from "lucide-react";

/**
 * Where every piece is, and what moved.
 *
 * A table first, because that is how a list of parts is scanned, sorted and
 * filtered. The flow view is one click away on each row - the picture of a
 * part's route with the pieces standing at each station, which is how a
 * single part is understood.
 *
 * Every figure counts a piece once, wherever it has reached. The old reports
 * summed each station's work, so ten castings through three benches read as
 * thirty parts; these read the piece ledger instead.
 */

interface ReportRow {
  id: string;
  partCode: string;
  name: string;
  alloyGrade: string;
  routeSteps: Array<{
    id: string;
    sequence: number;
    /** judgesRejects marks the station holding a rejected-castings pile. */
    activityType: { id: string; name: string; judgesRejects?: boolean };
  }>;
  inProcess: number;
  inRework: number;
  ready: number;
  onFloor: number;
  bottleneck: { name: string; quantity: number } | null;
  castIn: number;
  finished: number;
  melted: number;
  /** Pieces a bench turned down but sent for repair rather than the melt. */
  sentToRepair: number;
  /** Pieces the repair bench saved and put back into the route. */
  repaired: number;
  counted: number;
  stages: Array<{ stageKey: string; quantity: number }>;
  /**
   * Of `onFloor`, how many stand on a step no longer on the route.
   *
   * The diagram draws one node per current step, so these have nowhere to
   * appear - which is how a part read "38 on the floor" with every station
   * empty. Shown as their own block rather than left to be inferred from a
   * total that does not add up.
   */
  offRoute: number;
  offRouteStages: Array<{ stageKey: string; quantity: number }>;
}

/**
 * One part's whole life: asked for, made, sent out.
 *
 * Deliberately not date-filtered, unlike everything else on this page - the
 * question it answers ("are we ahead or behind on this part") is a lifetime
 * question, and a windowed figure cannot answer it.
 */
interface Lifetime {
  partCode: string;
  /** Null when the reader may not see customer orders. */
  requested: {
    quantity: number;
    stillOpen: number;
    lines: number;
    customers: number;
    lastPo: { poNumber: string; poDate: string } | null;
  } | null;
  manufactured: {
    good: number;
    poured: number;
    rejected: number;
    batches: number;
    lastBatch: { batchNumber: string; date: string } | null;
  };
  sentOut: {
    quantity: number;
    dispatches: number;
    lastDispatch: {
      dispatchNumber: string;
      dispatchDate: string;
      company: string;
    } | null;
  };
  stillToSend: number | null;
}

interface Totals {
  inProcess: number;
  inRework: number;
  ready: number;
  castIn: number;
  finished: number;
  melted: number;
}

interface HistoryRow {
  id: string;
  at: string;
  place: string;
  kind: "WAITING" | "REWORK" | "READY";
  change: number;
  before: number;
  after: number;
  source: string;
  notes: string | null;
  by: string;
  /** The raw kind, so bench work can be told apart without matching labels. */
  reference: string;
  referenceId: string | null;
  /**
   * The bench entry behind the movement, where there is one.
   *
   * This is what makes a wrong figure fixable from here. The trail used to
   * name the manager who typed the entry but not the entry itself, so an
   * admin who could see the number was wrong had no way back to the record
   * that produced it.
   */
  entry: {
    id: string;
    date: string;
    employeeId: string;
    employeeName: string;
    employeeCode: string;
    activityTypeId: string;
    activityTypeName: string;
  } | null;
}

/** One part's line inside the entry being corrected. */
interface FixLine {
  partId: string;
  partCode: string;
  partName: string;
  partsCompleted: string;
  partsRejected: string;
  rejectedWeight: string;
  source: string | null;
  /**
   * Of the rejected pieces, how many went for repair rather than the melt.
   *
   * Editable because it is what "Sent for repair", "Repaired" and "Melted"
   * are computed from - without it those three cards had no reachable field
   * behind them at all.
   */
  reworkQty: string;
  returnTo: string | null;
}

/** Today as YYYY-MM-DD in the browser's timezone. */
function todayISO(): string {
  const now = new Date();
  const offset = now.getTimezoneOffset() * 60000;
  return new Date(now.getTime() - offset).toISOString().slice(0, 10);
}

/** The first of this month, the default start of the period. */
function monthStartISO(): string {
  return `${todayISO().slice(0, 8)}01`;
}

const fmt = (n: number) => n.toLocaleString("en-IN");

// ---------------------------------------------------------------------------
// Flow view nodes
// ---------------------------------------------------------------------------

const NODE_WIDTH = 170;
const NODE_GAP = 54;

type StationData = {
  label: string;
  position: number;
  waiting: number;
  rework: number;
  /**
   * Castings the furnace rejected that are standing here waiting for this
   * station's work before they can be melted. Only a judging station has any.
   */
  rejects: number;
  countable: boolean;
  onCount: () => void;
};

function StationNode({ data }: NodeProps<Node<StationData>>) {
  const busy = data.waiting > 0;
  return (
    <div
      className={`w-[170px] rounded-lg border px-3 py-2 shadow-sm ${
        busy
          ? "border-[var(--primary)] bg-[var(--card)]"
          : "border-[var(--border)] bg-[var(--muted)]"
      }`}
    >
      <Handle type="target" position={Position.Left} className="!bg-[var(--primary)]" />
      <p className="text-[10px] font-medium uppercase tracking-wide text-[var(--muted-foreground)]">
        Step {data.position}
      </p>
      <p className="truncate text-sm font-medium text-[var(--foreground)]">{data.label}</p>
      <div className="mt-1.5 flex items-baseline gap-1">
        <span
          className={`text-xl font-semibold ${
            busy ? "text-[var(--primary)]" : "text-[var(--muted-foreground)]"
          }`}
        >
          {data.waiting}
        </span>
        <span className="text-xs text-[var(--muted-foreground)]">waiting</span>
      </div>
      {data.rework > 0 && (
        <p className="mt-1 flex items-center gap-1 text-xs text-amber-700">
          <Wrench className="h-3 w-3" />
          {data.rework} for repair
        </p>
      )}
      {/* Drawn separately from "waiting" because these are not going on down
          the route - they are going to the furnace once this station has had
          them. Folded into the waiting figure, a station would look like it
          had work in hand that was never going to come out the other end. */}
      {data.rejects > 0 && (
        <p className="mt-1 flex items-center gap-1 text-xs text-red-700">
          <Recycle className="h-3 w-3" />
          {data.rejects} rejected, to decore
        </p>
      )}
      {data.countable && (
        <button
          type="button"
          onClick={data.onCount}
          className="mt-1.5 cursor-pointer text-[10px] text-[var(--muted-foreground)] underline hover:text-[var(--foreground)]"
        >
          Count
        </button>
      )}
      <Handle type="source" position={Position.Right} className="!bg-[var(--primary)]" />
    </div>
  );
}

type TerminalData = {
  label: string;
  value: number;
  hint: string;
  kind: "start" | "end";
  countable?: boolean;
  onCount?: () => void;
};

function TerminalNode({ data }: NodeProps<Node<TerminalData>>) {
  const start = data.kind === "start";
  return (
    <div
      className={`w-[170px] rounded-lg border px-3 py-2 ${
        start ? "border-amber-300 bg-amber-50" : "border-green-300 bg-green-50"
      }`}
    >
      {!start && <Handle type="target" position={Position.Left} className="!bg-green-600" />}
      <div className="flex items-center gap-1.5">
        {start ? (
          <Flame className="h-3.5 w-3.5 text-amber-700" />
        ) : (
          <PackageCheck className="h-3.5 w-3.5 text-green-700" />
        )}
        <p className={`text-sm font-medium ${start ? "text-amber-900" : "text-green-900"}`}>
          {data.label}
        </p>
      </div>
      <p className={`mt-1 text-xl font-semibold ${start ? "text-amber-800" : "text-green-800"}`}>
        {data.value}
      </p>
      <p className={`mt-0.5 text-[10px] ${start ? "text-amber-800" : "text-green-800"}`}>
        {data.hint}
      </p>
      {data.countable && (
        <button
          type="button"
          onClick={data.onCount}
          className="mt-1 cursor-pointer text-[10px] text-green-900 underline"
        >
          Count
        </button>
      )}
      {start && <Handle type="source" position={Position.Right} className="!bg-amber-600" />}
    </div>
  );
}

const nodeTypes = { station: StationNode, terminal: TerminalNode };

// ---------------------------------------------------------------------------
// Page
// ---------------------------------------------------------------------------

export default function ShopFloorPage() {
  const [rows, setRows] = React.useState<ReportRow[]>([]);
  const [totals, setTotals] = React.useState<Totals | null>(null);
  const [pagination, setPagination] = React.useState<PaginationMeta | null>(null);
  const [role, setRole] = React.useState<UserRole | null>(null);
  const [isLoading, setIsLoading] = React.useState(true);
  const [isRefreshing, setIsRefreshing] = React.useState(false);
  const [error, setError] = React.useState("");

  // Filters. The period defaults to this month so the page opens on something
  // useful rather than on all of history.
  const [search, setSearch] = React.useState("");
  const [debouncedSearch, setDebouncedSearch] = React.useState("");
  const [from, setFrom] = React.useState(monthStartISO());
  const [to, setTo] = React.useState(todayISO());
  const [holding, setHolding] = React.useState("");
  const [page, setPage] = React.useState(1);
  const [pageSize, setPageSize] = React.useState(10);

  // The row opened in the flow view
  const [selected, setSelected] = React.useState<ReportRow | null>(null);
  const [history, setHistory] = React.useState<HistoryRow[]>([]);
  const [historyTruncated, setHistoryTruncated] = React.useState(false);
  const [historyLoading, setHistoryLoading] = React.useState(false);

  // The stock-take
  const [counting, setCounting] = React.useState<{
    partId: string;
    partCode: string;
    stageKey: string;
    place: string;
    current: number;
  } | null>(null);
  const [countValue, setCountValue] = React.useState("");
  const [countNote, setCountNote] = React.useState("");
  const [countError, setCountError] = React.useState("");
  const [isSaving, setIsSaving] = React.useState(false);

  /*
   * Correcting the bench entry behind a movement.
   *
   * An admin reading a figure they know is wrong - the wrong process picked,
   * a count typed twice - could see it here and had to go to another page to
   * change it. The focused editor covers exactly the two things that go
   * wrong: which job it was, and how many parts. Rework and return-step
   * handling stays on the fettling page, which has the queue context it
   * needs; this one would be guessing.
   */
  /*
   * Setting every count for a part in one place.
   *
   * The KPI boxes are roll-ups over the chosen period, not stored figures -
   * "Made" sums what production put in, "Melted" comes off the bench lines.
   * An input on those would be thrown away by the next recalculation. What IS
   * stored is the balance at each place, so the pencil leads here: one row per
   * station, its repair pile, finished stock, and anything stranded off the
   * route. Those are the numbers that add up to the ones on the cards.
   */
  const [countsOpen, setCountsOpen] = React.useState(false);
  const [countDrafts, setCountDrafts] = React.useState<Record<string, string>>({});
  const [countsBusy, setCountsBusy] = React.useState(false);
  const [countsError, setCountsError] = React.useState("");
  const [countsSaved, setCountsSaved] = React.useState(0);
  /** Which "this is not a stored figure" note is open, if any. */
  const [cardHelp, setCardHelp] = React.useState<"bench" | "batch" | null>(null);
  const [lifetime, setLifetime] = React.useState<Lifetime | null>(null);
  const [lifetimeLoading, setLifetimeLoading] = React.useState(false);

  const [fixing, setFixing] = React.useState<HistoryRow["entry"]>(null);
  const [fixActivityTypeId, setFixActivityTypeId] = React.useState("");
  const [fixNotes, setFixNotes] = React.useState("");
  const [fixLines, setFixLines] = React.useState<FixLine[]>([]);
  const [fixError, setFixError] = React.useState("");
  const [fixLoading, setFixLoading] = React.useState(false);
  const [fixSaving, setFixSaving] = React.useState(false);
  const [activityTypes, setActivityTypes] = React.useState<
    Array<{ id: string; name: string }>
  >([]);

  React.useEffect(() => {
    const timer = setTimeout(() => setDebouncedSearch(search), 300);
    return () => clearTimeout(timer);
  }, [search]);

  React.useEffect(() => {
    void (async () => {
      try {
        const res = await fetch("/api/auth/session");
        const data = await res.json();
        if (data.success) setRole(data.user.role);
      } catch {
        // Only decides whether Count is offered; the API decides what is allowed
      }
    })();
  }, []);

  const reportRequest = useLatestRequest();
  const load = React.useCallback(async () => {
    // Filters change faster than the report answers; a slow earlier request
    // must not land after a newer one and put old figures back on screen
    const ticket = reportRequest.next();
    setIsRefreshing(true);
    setError("");
    try {
      const params = new URLSearchParams({
        page: String(page),
        pageSize: String(pageSize),
      });
      if (debouncedSearch.trim()) params.set("search", debouncedSearch.trim());
      if (from) params.set("from", from);
      if (to) params.set("to", to);
      if (holding) params.set("holding", holding);

      const res = await fetch(`/api/parts/stages/report?${params}`);
      const data = await res.json();
      if (!reportRequest.isLatest(ticket)) return;
      if (data.success) {
        setRows(data.data);
        setTotals(data.totals);
        setPagination(data.pagination);
      } else {
        setError(data.error || "Could not load the shop floor");
      }
    } catch {
      if (reportRequest.isLatest(ticket)) setError("Could not load the shop floor");
    } finally {
      if (reportRequest.isLatest(ticket)) {
        setIsLoading(false);
        setIsRefreshing(false);
      }
    }
  }, [page, pageSize, debouncedSearch, from, to, holding, reportRequest]);

  React.useEffect(() => {
    void load();
  }, [load]);

  /*
   * A count sets TODAY's figure. Offering it while looking at last Tuesday
   * would invite someone to "correct" a historic balance, which is not what a
   * count does - so it is only offered on the live view.
   */
  const viewingToday = !to || to >= todayISO();
  /*
   * A count sets the CURRENT balance, so it only ever made sense on the live
   * view - but an admin correcting a mess needs it whatever date is on
   * screen, and the modal says plainly which balance is being set.
   */
  const isAdmin = role === "ADMIN";
  const canCount =
    (viewingToday || isAdmin) && (role ? canWrite({ role }, "production") : false);
  /** Correcting somebody's bench entry is an admin's job, not a counter's. */
  const canFix = isAdmin && (role ? canWrite({ role }, "fettling") : false);

  const historyRequest = useLatestRequest();
  const openRow = React.useCallback(
    async (row: ReportRow, options?: { keepHistory?: boolean }) => {
      const ticket = historyRequest.next();
      setSelected(row);
      // A background refresh keeps the trail on screen while it reloads,
      // rather than blanking it for a moment every time another tab saves
      if (!options?.keepHistory) {
        setHistory([]);
        setHistoryLoading(true);
      }
      /*
       * The lifetime figures carry no dates, so they are fetched alongside
       * rather than folded into the history request - the date filter must
       * not reach them, and a stale set would answer a different question
       * from the one the card claims to answer.
       */
      if (!options?.keepHistory) {
        setLifetime(null);
        setLifetimeLoading(true);
      }
      try {
        const params = new URLSearchParams({ partId: row.id });
        if (from) params.set("from", from);
        if (to) params.set("to", to);
        const [histRes, lifeRes] = await Promise.all([
          fetch(`/api/parts/stages/history?${params}`),
          fetch(`/api/parts/stages/lifetime?partId=${row.id}`),
        ]);
        const data = await histRes.json();
        const life = await lifeRes.json();
        if (!historyRequest.isLatest(ticket)) return;
        if (data.success) {
          setHistory(data.data);
          setHistoryTruncated(Boolean(data.truncated));
        }
        if (life.success) setLifetime(life.data);
      } catch {
        // The flow still shows; only the trail below it is missing
      } finally {
        if (historyRequest.isLatest(ticket)) {
          setHistoryLoading(false);
          setLifetimeLoading(false);
        }
      }
    },
    [from, to, historyRequest]
  );

  /*
   * Reload when something may have changed elsewhere: a fettling entry saved
   * in another tab, a batch completed, or this tab coming back into view
   * (including Back, which reuses the page as it was left).
   *
   * An open flow view is refreshed too - it is a snapshot of one row, and
   * leaving it showing the old counts is the exact complaint this fixes.
   */
  const selectedRef = React.useRef<ReportRow | null>(null);
  React.useEffect(() => {
    selectedRef.current = selected;
  }, [selected]);

  const refreshEverything = React.useCallback(async () => {
    await load();
    const open = selectedRef.current;
    if (!open) return;
    const params = new URLSearchParams({ page: "1", pageSize: "100", search: open.partCode });
    if (from) params.set("from", from);
    if (to) params.set("to", to);
    try {
      const fresh = await (await fetch(`/api/parts/stages/report?${params}`)).json();
      const updated = (fresh.data as ReportRow[] | undefined)?.find((r) => r.id === open.id);
      // Only if the same part is still open - the user may have closed it or
      // opened another while this was loading
      if (updated && selectedRef.current?.id === open.id) {
        await openRow(updated, { keepHistory: true });
      }
    } catch {
      // The table refreshed; the open view keeps its last figures
    }
  }, [load, from, to, openRow]);

  useRefreshOnChange(refreshEverything);

  const quantityAt = (row: ReportRow, stageKey: string) =>
    row.stages.find((s) => s.stageKey === stageKey)?.quantity ?? 0;

  /**
   * Every place this part's pieces can be standing, in route order.
   *
   * Built from the part's own route plus whatever the ledger still holds, so
   * a stranded pile on a removed step appears here too - it is a real balance
   * and the only way to clear it is to be able to see it.
   */
  const countablePlaces = React.useMemo(() => {
    if (!selected) return [] as Array<{ stageKey: string; label: string; current: number }>;
    const places: Array<{ stageKey: string; label: string; current: number }> = [];
    const at = (key: string) =>
      selected.stages.find((st) => st.stageKey === key)?.quantity ?? 0;

    for (const step of selected.routeSteps) {
      places.push({
        stageKey: `STEP:${step.id}`,
        label: `${step.sequence}. ${step.activityType.name}`,
        current: at(`STEP:${step.id}`),
      });
      places.push({
        stageKey: `REWORK:${step.id}`,
        label: `${step.sequence}. ${step.activityType.name} - repair pile`,
        current: at(`REWORK:${step.id}`),
      });
      /*
       * The rejected-castings pile, countable like any other place.
       *
       * Offered only where there is one - a judging station, or any station
       * that still holds such a pile after the tick was taken off it. Listing
       * it against every step would be five empty rows per part, and a place
       * that cannot hold anything is not a place anyone needs to count.
       */
      if (step.activityType.judgesRejects || at(`REJECT:${step.id}`) > 0) {
        places.push({
          stageKey: `REJECT:${step.id}`,
          label: `${step.sequence}. ${step.activityType.name} - rejected castings`,
          current: at(`REJECT:${step.id}`),
        });
      }
    }
    places.push({ stageKey: "READY", label: "Finished stock", current: at("READY") });
    for (const off of selected.offRouteStages) {
      places.push({
        stageKey: off.stageKey,
        label: off.stageKey.startsWith("REWORK:")
          ? "Stranded repair pile (step removed from the route)"
          : off.stageKey.startsWith("REJECT:")
          ? "Stranded rejected castings (step removed from the route)"
          : "Stranded at a step removed from the route",
        current: off.quantity,
      });
    }
    return places;
  }, [selected]);

  const openCounts = () => {
    setCountsOpen(true);
    setCountsError("");
    setCountsSaved(0);
    setCountDrafts(
      Object.fromEntries(countablePlaces.map((p) => [p.stageKey, String(p.current)]))
    );
  };

  /**
   * Save only the places whose figure was actually changed.
   *
   * One request each, because each is its own stock-take with its own log
   * line - a single bulk write would record "somebody changed six numbers"
   * instead of six countable facts. Sequential, so a refusal halfway names
   * the place it happened at and leaves the rest alone.
   */
  const saveCounts = async () => {
    if (!selected) return;
    setCountsBusy(true);
    setCountsError("");
    let saved = 0;
    try {
      for (const place of countablePlaces) {
        const typed = countDrafts[place.stageKey] ?? "";
        if (typed.trim() === "") continue;
        const wanted = parseInt(typed, 10);
        if (!Number.isInteger(wanted) || wanted < 0) {
          setCountsError(`${place.label}: the count must be a whole number of 0 or more`);
          return;
        }
        if (wanted === place.current) continue;
        const res = await fetch("/api/parts/stages", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            partId: selected.id,
            stageKey: place.stageKey,
            quantity: wanted,
            notes: `Counted from the part's count sheet (was ${place.current})`,
          }),
        });
        const data = await res.json();
        if (!data.success) {
          setCountsError(`${place.label}: ${data.error || "could not save that count"}`);
          return;
        }
        saved += 1;
      }
      setCountsSaved(saved);
      if (saved > 0) {
        await refreshEverything();
        announcePiecesChanged();
      }
      if (saved === 0) setCountsError("Nothing was changed");
      else setCountsOpen(false);
    } catch {
      setCountsError("Could not save those counts");
    } finally {
      setCountsBusy(false);
    }
  };

  const openCount = (row: ReportRow, stageKey: string, place: string) => {
    const current = quantityAt(row, stageKey);
    setCounting({ partId: row.id, partCode: row.partCode, stageKey, place, current });
    setCountValue(String(current));
    setCountNote("");
    setCountError("");
  };

  const saveCount = async () => {
    if (!counting) return;
    setIsSaving(true);
    setCountError("");
    try {
      const res = await fetch("/api/parts/stages", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          partId: counting.partId,
          stageKey: counting.stageKey,
          quantity: parseInt(countValue) || 0,
          notes: countNote,
        }),
      });
      const data = await res.json();
      if (!data.success) {
        setCountError(data.error || "Could not save that count");
        return;
      }
      setCounting(null);
      await refreshEverything();
      announcePiecesChanged();
    } catch {
      setCountError("Could not save that count");
    } finally {
      setIsSaving(false);
    }
  };

  /**
   * Load the bench entry behind a movement and open the correction editor.
   *
   * Read fresh rather than from the history row: the trail carries enough to
   * label the entry, not enough to edit it, and somebody else may have
   * changed it since this page loaded.
   */
  const openFix = async (entry: NonNullable<HistoryRow["entry"]>) => {
    setFixing(entry);
    setFixError("");
    setFixLines([]);
    setFixActivityTypeId(entry.activityTypeId);
    setFixNotes("");
    setFixLoading(true);
    try {
      const [entryRes, typesRes] = await Promise.all([
        fetch(`/api/fettling?id=${entry.id}`),
        activityTypes.length
          ? Promise.resolve(null)
          : fetch("/api/activity-types"),
      ]);
      const payload = await entryRes.json();
      if (!payload.success) {
        setFixError(payload.error || "Could not load that entry");
        return;
      }
      if (!payload.editable) {
        setFixError(
          "This date is locked for your role, so this entry cannot be corrected here."
        );
      }
      if (typesRes) {
        const types = await typesRes.json();
        if (types.success) setActivityTypes(types.data ?? []);
      }
      setFixActivityTypeId(payload.data.activityTypeId);
      setFixNotes(payload.data.notes ?? "");
      setFixLines(
        payload.data.items.map(
          (item: {
            partId: string;
            partsCompleted: number;
            partsRejected: number;
            rejectedWeight: number | null;
            routeStepId: string | null;
            reworkFromStepId: string | null;
            reworkQty: number;
            returnStepId: string | null;
            part: { partCode: string; name: string };
          }) => ({
            partId: item.partId,
            partCode: item.part.partCode,
            partName: item.part.name,
            partsCompleted: String(item.partsCompleted),
            partsRejected: item.partsRejected ? String(item.partsRejected) : "",
            rejectedWeight:
              item.rejectedWeight === null ? "" : String(item.rejectedWeight / 1000),
            /*
             * Which queue the pieces came out of, passed back untouched.
             * The API needs it to move the right pile, and this editor has no
             * business re-deciding it - that is the bench's call, made on the
             * fettling page where the queues are on screen.
             */
            source: item.reworkFromStepId
              ? `REWORK:${item.reworkFromStepId}`
              : item.routeStepId
                ? `STEP:${item.routeStepId}`
                : null,
            reworkQty: item.reworkQty ? String(item.reworkQty) : "",
            returnTo: item.returnStepId,
          })
        )
      );
    } catch {
      setFixError("Could not load that entry");
    } finally {
      setFixLoading(false);
    }
  };

  const saveFix = async () => {
    if (!fixing) return;
    if (fixLines.length === 0) {
      setFixError("This entry has no parts on it - correct it on the fettling page");
      return;
    }
    for (const line of fixLines) {
      const done = parseInt(line.partsCompleted) || 0;
      const rejected = parseInt(line.partsRejected) || 0;
      if (done <= 0) {
        setFixError(`Enter the parts done for ${line.partCode}`);
        return;
      }
      if (rejected > done) {
        setFixError(`Rejected cannot exceed parts done for ${line.partCode}`);
        return;
      }
      const repair = parseInt(line.reworkQty) || 0;
      if (repair > rejected) {
        setFixError(
          `More pieces sent for repair than were rejected for ${line.partCode}`
        );
        return;
      }
    }
    setFixSaving(true);
    setFixError("");
    try {
      const res = await fetch("/api/fettling", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          id: fixing.id,
          activityTypeId: fixActivityTypeId,
          notes: fixNotes,
          items: fixLines.map((line) => ({
            partId: line.partId,
            partsCompleted: parseInt(line.partsCompleted) || 0,
            partsRejected: parseInt(line.partsRejected) || 0,
            rejectedWeight:
              line.rejectedWeight.trim() === ""
                ? null
                : Math.round(parseFloat(line.rejectedWeight) * 1000),
            source: line.source,
            reworkQty: parseInt(line.reworkQty) || 0,
            returnTo: line.returnTo,
          })),
        }),
      });
      const data = await res.json();
      if (!data.success) {
        setFixError(data.error || "Could not save that correction");
        return;
      }
      setFixing(null);
      await refreshEverything();
      announcePiecesChanged();
    } catch {
      setFixError("Could not save that correction");
    } finally {
      setFixSaving(false);
    }
  };

  const filtersActive =
    search.trim() !== "" || holding !== "" || from !== monthStartISO() || to !== todayISO();

  const clearFilters = () => {
    setSearch("");
    setHolding("");
    setFrom(monthStartISO());
    setTo(todayISO());
    setPage(1);
  };

  // The flow for the selected part, as of the end of the chosen period
  const flow = React.useMemo(() => {
    if (!selected) return { nodes: [] as Node[], edges: [] as Edge[] };
    const nodes: Node[] = [];
    const edges: Edge[] = [];
    const x = (i: number) => i * (NODE_WIDTH + NODE_GAP);

    nodes.push({
      id: "start",
      type: "terminal",
      position: { x: x(0), y: 20 },
      data: { label: "Cast in", value: selected.castIn, hint: "Entered the route this period", kind: "start" },
      draggable: false,
      selectable: false,
    });

    selected.routeSteps.forEach((step, index) => {
      const key = `STEP:${step.id}`;
      nodes.push({
        id: step.id,
        type: "station",
        position: { x: x(index + 1), y: 10 },
        data: {
          label: step.activityType.name,
          position: step.sequence,
          waiting: quantityAt(selected, key),
          rework: quantityAt(selected, `REWORK:${step.id}`),
          rejects: quantityAt(selected, `REJECT:${step.id}`),
          countable: canCount,
          onCount: () => openCount(selected, key, step.activityType.name),
        },
        draggable: false,
        selectable: false,
      });
      edges.push({
        id: `e${index}`,
        source: index === 0 ? "start" : selected.routeSteps[index - 1].id,
        target: step.id,
        animated: quantityAt(selected, key) > 0,
      });
    });

    nodes.push({
      id: "end",
      type: "terminal",
      position: { x: x(selected.routeSteps.length + 1), y: 20 },
      data: {
        label: "Ready",
        value: selected.ready,
        hint: "Finished stock",
        kind: "end",
        countable: canCount,
        onCount: () => openCount(selected, "READY", "finished stock"),
      },
      draggable: false,
      selectable: false,
    });
    edges.push({
      id: "e-end",
      source: selected.routeSteps.length
        ? selected.routeSteps[selected.routeSteps.length - 1].id
        : "start",
      target: "end",
    });

    return { nodes, edges };
    // openCount/quantityAt close over `selected`, which is a dependency
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selected, canCount]);

  if (isLoading) {
    return (
      <div className="flex h-96 items-center justify-center">
        <LoadingSpinner size="lg" />
      </div>
    );
  }

  const asOfLabel = viewingToday ? "now" : `end of ${to}`;

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-semibold text-[var(--foreground)]">Shop Floor</h1>
        <p className="text-sm text-[var(--muted-foreground)]">
          Where every part&apos;s pieces are standing, and what moved in the period.
          Each casting is counted once, wherever it has reached. Click a part to
          see its route.
        </p>
      </div>

      {error && (
        <div className="rounded-lg border border-[var(--error)]/30 bg-red-50 p-3 text-sm text-[var(--error)]">
          {error}
        </div>
      )}

      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-6">
        <StatCard title="In process" value={fmt(totals?.inProcess ?? 0)} icon={Factory} iconClassName="bg-blue-100" description={`Waiting at a station, ${asOfLabel}`} />
        <StatCard title="For repair" value={fmt(totals?.inRework ?? 0)} icon={Wrench} iconClassName="bg-amber-100" description={`On the repair bench, ${asOfLabel}`} />
        <StatCard title="Finished" value={fmt(totals?.ready ?? 0)} icon={PackageCheck} iconClassName="bg-green-100" description={`Ready stock, ${asOfLabel}`} />
        <StatCard title="Cast in" value={fmt(totals?.castIn ?? 0)} icon={Flame} iconClassName="bg-orange-100" description="Entered the route in the period" />
        <StatCard title="Completed" value={fmt(totals?.finished ?? 0)} icon={PackageCheck} iconClassName="bg-green-100" description="Reached Ready in the period" />
        <StatCard title="Melted" value={fmt(totals?.melted ?? 0)} icon={Recycle} iconClassName="bg-red-100" description="Rejected to the furnace in the period" />
      </div>

      <Card>
        <CardContent className="pt-6">
          {/* Filters */}
          <div className="mb-4 grid gap-3 sm:grid-cols-2 lg:grid-cols-5">
            <div className="lg:col-span-2">
              <span className="mb-1.5 block text-sm font-medium text-[var(--foreground)]">
                Part
              </span>
              <div className="relative">
                <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-[var(--muted-foreground)]" />
                <input
                  value={search}
                  onChange={(e) => {
                    setSearch(e.target.value);
                    setPage(1);
                  }}
                  placeholder="Search by code or name"
                  className="h-10 w-full rounded-lg border border-[var(--border)] bg-[var(--card)] pl-9 pr-3 text-sm text-[var(--foreground)] outline-none focus:ring-2 focus:ring-[var(--primary)]/30"
                />
              </div>
            </div>
            <Input
              label="From"
              type="date"
              value={from}
              max={to || undefined}
              onChange={(e) => {
                setFrom(e.target.value);
                setPage(1);
              }}
            />
            <Input
              label="To"
              type="date"
              value={to}
              min={from || undefined}
              max={todayISO()}
              onChange={(e) => {
                setTo(e.target.value);
                setPage(1);
              }}
            />
            <Select
              label="Showing"
              options={[
                { value: "", label: "All parts" },
                { value: "process", label: "With pieces in process" },
                { value: "rework", label: "With pieces for repair" },
                { value: "ready", label: "With finished stock" },
              ]}
              value={holding}
              onChange={(value) => {
                setHolding(value);
                setPage(1);
              }}
            />
          </div>

          <div className="mb-3 flex flex-wrap items-center justify-between gap-2 text-xs text-[var(--muted-foreground)]">
            <span>
              Counts on the floor are as of <span className="font-medium">{asOfLabel}</span>
              {from || to ? (
                <>
                  ; movement columns cover{" "}
                  <span className="font-medium">
                    {from || "the start"} to {to || "today"}
                  </span>
                </>
              ) : null}
              .{isRefreshing && " Updating..."}
            </span>
            {filtersActive && (
              <button
                type="button"
                onClick={clearFilters}
                className="flex cursor-pointer items-center gap-1 text-[var(--primary)] hover:underline"
              >
                <X className="h-3 w-3" />
                Reset filters
              </button>
            )}
          </div>

          {rows.length === 0 ? (
            <EmptyState
              icon={ClipboardList}
              title="No parts to show"
              description={
                filtersActive
                  ? "Nothing matches these filters. Try a wider date range or clear the search."
                  : "Parts appear here once they have a route. Set routes on the Parts page, then complete a batch or count what is already on the floor."
              }
            />
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full">
                <thead>
                  <tr className="border-b border-[var(--border)]">
                    <th className="px-4 py-3 text-left text-sm font-semibold">Part</th>
                    <th className="px-4 py-3 text-left text-sm font-semibold">Route</th>
                    <th className="px-4 py-3 text-left text-sm font-semibold">In process</th>
                    <th className="px-4 py-3 text-left text-sm font-semibold">For repair</th>
                    <th className="px-4 py-3 text-left text-sm font-semibold">Ready</th>
                    <th className="px-4 py-3 text-left text-sm font-semibold">Most waiting at</th>
                    <th className="px-4 py-3 text-left text-sm font-semibold">Cast in</th>
                    <th className="px-4 py-3 text-left text-sm font-semibold">Completed</th>
                    <th className="px-4 py-3 text-left text-sm font-semibold">Melted</th>
                    <th className="px-4 py-3" aria-label="Open" />
                  </tr>
                </thead>
                <tbody>
                  {rows.map((row) => (
                    <tr
                      key={row.id}
                      onClick={() => void openRow(row)}
                      className="cursor-pointer border-b border-[var(--border)] hover:bg-[var(--muted)]"
                    >
                      <td className="px-4 py-3">
                        <span className="rounded bg-[var(--muted)] px-2 py-1 font-mono text-sm">
                          {row.partCode}
                        </span>
                        <p className="mt-1 text-sm font-medium">{row.name}</p>
                      </td>
                      <td className="px-4 py-3 text-sm">
                        {row.routeSteps.length > 0 ? (
                          <span title={row.routeSteps.map((s) => s.activityType.name).join(" -> ")}>
                            {row.routeSteps.length} step{row.routeSteps.length === 1 ? "" : "s"}
                          </span>
                        ) : (
                          <span className="text-amber-700">Not set</span>
                        )}
                      </td>
                      <td className="px-4 py-3 text-sm font-medium">
                        {row.inProcess > 0 ? fmt(row.inProcess) : <span className="text-[var(--muted-foreground)]">0</span>}
                      </td>
                      <td className="px-4 py-3 text-sm">
                        {row.inRework > 0 ? (
                          <span className="font-medium text-amber-700">{fmt(row.inRework)}</span>
                        ) : (
                          <span className="text-[var(--muted-foreground)]">0</span>
                        )}
                      </td>
                      <td className="px-4 py-3 text-sm">
                        {row.ready > 0 ? (
                          <span className="font-medium text-green-700">{fmt(row.ready)}</span>
                        ) : (
                          <span className="text-[var(--muted-foreground)]">0</span>
                        )}
                      </td>
                      <td className="px-4 py-3 text-sm">
                        {row.bottleneck ? (
                          <>
                            {row.bottleneck.name}
                            <span className="ml-1 text-xs text-[var(--muted-foreground)]">
                              ({fmt(row.bottleneck.quantity)})
                            </span>
                          </>
                        ) : (
                          <span className="text-[var(--muted-foreground)]">&mdash;</span>
                        )}
                      </td>
                      <td className="px-4 py-3 text-sm">{fmt(row.castIn)}</td>
                      <td className="px-4 py-3 text-sm">{fmt(row.finished)}</td>
                      <td className="px-4 py-3 text-sm">
                        {row.melted > 0 ? (
                          <span className="text-[var(--error)]">{fmt(row.melted)}</span>
                        ) : (
                          <span className="text-[var(--muted-foreground)]">0</span>
                        )}
                      </td>
                      <td className="px-4 py-3 text-[var(--muted-foreground)]">
                        <ChevronRight className="h-4 w-4" />
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          {pagination && (
            <Pagination
              className="mt-4"
              meta={pagination}
              onPageChange={setPage}
              onPageSizeChange={(size) => {
                setPageSize(size);
                setPage(1);
              }}
            />
          )}
        </CardContent>
      </Card>

      {/* One part's detail, centred.
          Sized to the content rather than the window: wide enough for the
          route and the movement list, narrow enough that it does not swallow
          the screen the way the full-width version did. */}
      <Modal
        isOpen={selected !== null}
        onClose={() => setSelected(null)}
        title={selected ? selected.name : ""}
        description={selected ? `Part number ${selected.partCode}` : ""}
        size="xl"
      >
        {selected && (
          <div className="space-y-5">
            <div className="flex flex-wrap gap-x-6 gap-y-1 text-sm">
              <span>
                <span className="text-[var(--muted-foreground)]">On the floor ({asOfLabel}): </span>
                <span className="font-medium">{fmt(selected.onFloor)}</span>
              </span>
              <span>
                <span className="text-[var(--muted-foreground)]">Ready: </span>
                <span className="font-medium text-green-700">{fmt(selected.ready)}</span>
              </span>
              <span>
                <span className="text-[var(--muted-foreground)]">Melted in period: </span>
                <span className="font-medium text-[var(--error)]">{fmt(selected.melted)}</span>
              </span>
              {selected.counted !== 0 && (
                <span>
                  <span className="text-[var(--muted-foreground)]">Count corrections: </span>
                  <span className="font-medium">
                    {selected.counted > 0 ? "+" : ""}
                    {fmt(selected.counted)}
                  </span>
                </span>
              )}
            </div>

            {/*
              * The part's whole life, before the diagram.
              *
              * Asked for, made, sent out - with what is still owed. This is
              * the question the floor opens the popup with, and nothing on
              * the page answered it: every other figure here is windowed by
              * the date filter, so none of them can say whether the part is
              * ahead or behind. Lifetime totals, no dates.
              */}
            {lifetimeLoading ? (
              <div className="flex justify-center rounded-lg border border-[var(--border)] py-6">
                <LoadingSpinner />
              </div>
            ) : (
              lifetime && (
                <div className="rounded-lg border border-[var(--border)] p-3">
                  <div className="mb-2 flex flex-wrap items-baseline justify-between gap-2">
                    <h4 className="text-sm font-semibold text-[var(--foreground)]">
                      All time
                    </h4>
                    <span className="text-xs text-[var(--muted-foreground)]">
                      Every order, batch and dispatch - not affected by the
                      dates above
                    </span>
                  </div>
                  <div className="flex flex-col gap-2 sm:flex-row sm:items-stretch">
                    {/* Ordered. Absent entirely for a role that may not see
                        customer orders - a zero would read as "none ordered". */}
                    {lifetime.requested && (
                      <>
                        <div className="flex-1 rounded-lg bg-[var(--muted)] p-3">
                          <p className="text-xl font-semibold text-[var(--foreground)]">
                            {lifetime.requested.quantity.toLocaleString("en-IN")}
                          </p>
                          <p className="text-xs font-medium">Requested by customers</p>
                          <p className="text-xs text-[var(--muted-foreground)]">
                            {lifetime.requested.lines} PO line
                            {lifetime.requested.lines === 1 ? "" : "s"}
                            {lifetime.requested.customers > 1
                              ? ` from ${lifetime.requested.customers} customers`
                              : ""}
                            {lifetime.requested.stillOpen > 0
                              ? ` - ${lifetime.requested.stillOpen.toLocaleString("en-IN")} on open POs`
                              : ""}
                          </p>
                          {lifetime.requested.lastPo && (
                            <p className="mt-1 truncate text-xs text-[var(--muted-foreground)]">
                              Latest {lifetime.requested.lastPo.poNumber} on{" "}
                              {new Date(
                                lifetime.requested.lastPo.poDate
                              ).toLocaleDateString("en-IN", {
                                day: "2-digit",
                                month: "short",
                                year: "2-digit",
                              })}
                            </p>
                          )}
                        </div>
                        <ChevronRight className="hidden h-5 w-5 shrink-0 self-center text-[var(--muted-foreground)] sm:block" />
                      </>
                    )}

                    <div className="flex-1 rounded-lg bg-[var(--muted)] p-3">
                      <p className="text-xl font-semibold text-blue-700">
                        {lifetime.manufactured.good.toLocaleString("en-IN")}
                      </p>
                      <p className="text-xs font-medium">Manufactured</p>
                      <p className="text-xs text-[var(--muted-foreground)]">
                        good castings from {lifetime.manufactured.batches} batch
                        {lifetime.manufactured.batches === 1 ? "" : "es"}
                        {lifetime.manufactured.rejected > 0
                          ? ` - ${lifetime.manufactured.rejected.toLocaleString("en-IN")} rejected at the furnace`
                          : ""}
                      </p>
                      {lifetime.manufactured.lastBatch && (
                        <p className="mt-1 truncate text-xs text-[var(--muted-foreground)]">
                          Latest {lifetime.manufactured.lastBatch.batchNumber} on{" "}
                          {new Date(
                            lifetime.manufactured.lastBatch.date
                          ).toLocaleDateString("en-IN", {
                            day: "2-digit",
                            month: "short",
                            year: "2-digit",
                          })}
                        </p>
                      )}
                    </div>
                    <ChevronRight className="hidden h-5 w-5 shrink-0 self-center text-[var(--muted-foreground)] sm:block" />

                    <div className="flex-1 rounded-lg bg-[var(--muted)] p-3">
                      <p className="text-xl font-semibold text-green-700">
                        {lifetime.sentOut.quantity.toLocaleString("en-IN")}
                      </p>
                      <p className="text-xs font-medium">Sent outward</p>
                      <p className="text-xs text-[var(--muted-foreground)]">
                        on {lifetime.sentOut.dispatches} dispatch
                        {lifetime.sentOut.dispatches === 1 ? "" : "es"}
                      </p>
                      {lifetime.sentOut.lastDispatch && (
                        <p className="mt-1 truncate text-xs text-[var(--muted-foreground)]">
                          Latest {lifetime.sentOut.lastDispatch.dispatchNumber} to{" "}
                          {lifetime.sentOut.lastDispatch.company} on{" "}
                          {new Date(
                            lifetime.sentOut.lastDispatch.dispatchDate
                          ).toLocaleDateString("en-IN", {
                            day: "2-digit",
                            month: "short",
                            year: "2-digit",
                          })}
                        </p>
                      )}
                    </div>

                    {/* What is still owed, which is the point of the row */}
                    {lifetime.stillToSend !== null && (
                      <div
                        className={`flex-1 rounded-lg p-3 ${
                          lifetime.stillToSend > 0
                            ? "border border-amber-300 bg-amber-50"
                            : "border border-green-300 bg-green-50"
                        }`}
                      >
                        <p
                          className={`text-xl font-semibold ${
                            lifetime.stillToSend > 0
                              ? "text-amber-800"
                              : "text-green-700"
                          }`}
                        >
                          {lifetime.stillToSend.toLocaleString("en-IN")}
                        </p>
                        <p className="text-xs font-medium">Still to send</p>
                        <p className="text-xs text-[var(--muted-foreground)]">
                          {lifetime.stillToSend > 0
                            ? "ordered but not yet dispatched"
                            : "everything ordered has gone out"}
                        </p>
                        {lifetime.stillToSend > 0 && (
                          <p className="mt-1 text-xs text-[var(--muted-foreground)]">
                            {selected.ready.toLocaleString("en-IN")} in finished
                            stock, {selected.onFloor.toLocaleString("en-IN")} on
                            the floor
                          </p>
                        )}
                      </div>
                    )}
                  </div>
                </div>
              )
            )}

            {selected.routeSteps.length === 0 ? (
              <p className="rounded-lg border border-amber-200 bg-amber-50 p-3 text-sm text-amber-800">
                This part has no route, so its castings go straight to finished
                stock. Set its route on the Parts page to track it station by
                station.
              </p>
            ) : (
              <div
                className="rounded-lg border border-[var(--border)] bg-[var(--muted)]"
                style={{ height: 300 }}
              >
                <ReactFlow
                  nodes={flow.nodes}
                  edges={flow.edges}
                  nodeTypes={nodeTypes}
                  fitView
                  fitViewOptions={{ padding: 0.12, minZoom: 0.35, maxZoom: 1 }}
                  /* The route runs off the edge for a part with many
                     stations, so the canvas pans and zooms to reach the rest
                     of it. The nodes themselves stay where they are put. */
                  nodesDraggable={false}
                  nodesConnectable={false}
                  elementsSelectable={false}
                  panOnDrag
                  zoomOnScroll={false}
                  zoomOnPinch
                  zoomOnDoubleClick={false}
                  // The wheel scrolls the dialog; the canvas is moved by dragging
          preventScrolling={false}
                  minZoom={0.2}
                  maxZoom={1.5}
                  proOptions={{ hideAttribution: true }}
                >
                  <Background variant={BackgroundVariant.Dots} gap={14} size={1} />
                  <Controls showInteractive={false} />
                </ReactFlow>
              </div>
            )}

            {/*
              * Pieces the diagram cannot place.
              *
              * They are on a step that is no longer on this part's route, so
              * there is no node to draw them at - but they ARE in the floor
              * total, which is how that total came to disagree with every
              * station reading zero. Shown with the figure, the reason and a
              * way to clear it, rather than left as an unexplained gap.
              */}
            {selected.offRoute > 0 && (
              <div className="rounded-lg border border-amber-300 bg-amber-50 p-3">
                <div className="flex items-start gap-2">
                  <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-700" />
                  <div className="min-w-0 flex-1">
                    <p className="text-sm font-medium text-amber-900">
                      {selected.offRoute} piece
                      {selected.offRoute === 1 ? "" : "s"} on a step that is no
                      longer on this part&apos;s route
                    </p>
                    <p className="mt-0.5 text-xs text-amber-800">
                      They count towards the {selected.onFloor} on the floor but
                      have no station to appear at, because the step was taken
                      off the route while they were standing on it. Count them
                      to zero if they are not really there, or put that step
                      back on the route to see them in the flow.
                    </p>
                    <div className="mt-2 space-y-1">
                      {selected.offRouteStages.map((st) => (
                        <div
                          key={st.stageKey}
                          className="flex items-center justify-between gap-3 rounded border border-amber-200 bg-[var(--card)] px-2 py-1.5"
                        >
                          <span className="min-w-0 truncate font-mono text-xs text-[var(--muted-foreground)]">
                            {st.stageKey.startsWith("REWORK:")
                              ? "repair pile from a removed step"
                              : st.stageKey.startsWith("REJECT:")
                              ? "rejected castings at a removed step"
                              : "a removed step"}
                          </span>
                          <span className="flex shrink-0 items-center gap-2">
                            <span className="text-sm font-semibold">
                              {st.quantity}
                            </span>
                            {canCount && (
                              <Button
                                variant="outline"
                                size="sm"
                                onClick={() =>
                                  openCount(
                                    selected,
                                    st.stageKey,
                                    "a step no longer on the route"
                                  )
                                }
                              >
                                Count
                              </Button>
                            )}
                          </span>
                        </div>
                      ))}
                    </div>
                  </div>
                </div>
              </div>
            )}

            {/* The picture in numbers, between the diagram and the list of
                every movement. Six short cards answer what the floor actually
                asks - how many did we make, how many are done, how many went
                wrong, and did we save any - without reading a trail of
                entries to work it out. */}
            <div className="grid grid-cols-2 gap-3 sm:grid-cols-3">
              {/*
                * Each card carries where its figure comes from, and the pencil
                * goes there.
                *
                * None of these six is a stored number - they are roll-ups over
                * the chosen dates. A box you could type into would be thrown
                * away by the next recalculation, so instead the pencil opens
                * the thing that really decides the figure: the count sheet for
                * the balances, the bench entry for the bench figures, the
                * batch for what was cast.
                */}
              {(
                [
                  {
                    label: "Made",
                    value: selected.castIn ?? 0,
                    hint: "put into the shop",
                    tone: "text-[var(--foreground)]",
                    edit: "batch" as const,
                  },
                  {
                    label: "Finished",
                    value: selected.finished ?? 0,
                    hint: "all steps done",
                    tone: "text-green-700",
                    edit: "counts" as const,
                  },
                  {
                    label: "Still working",
                    value: selected.inProcess ?? 0,
                    hint: "at a station now",
                    tone: "text-blue-700",
                    edit: "counts" as const,
                  },
                  {
                    label: "Sent for repair",
                    value: selected.sentToRepair ?? 0,
                    hint: "saved from the melt",
                    tone: "text-amber-700",
                    edit: "bench" as const,
                  },
                  {
                    label: "Repaired",
                    value: selected.repaired ?? 0,
                    hint: "back in the line",
                    tone: "text-amber-700",
                    edit: "bench" as const,
                  },
                  {
                    label: "Melted",
                    value: selected.melted ?? 0,
                    hint: "back to the furnace",
                    tone: "text-[var(--error)]",
                    edit: "bench" as const,
                  },
                ] as const
              ).map((card) => (
                <div
                  key={card.label}
                  className="relative rounded-lg border border-[var(--border)] bg-[var(--muted)] p-3"
                >
                  {canFix && (
                    <Button
                      variant="ghost"
                      size="icon"
                      className="absolute right-1 top-1 h-7 w-7"
                      title={
                        card.edit === "counts"
                          ? "Set the counts this adds up from"
                          : card.edit === "bench"
                            ? "This comes from bench entries - correct one in the movement trail below"
                            : "This comes from production batches - correct the batch on the Production page"
                      }
                      onClick={() => {
                        if (card.edit === "counts") openCounts();
                        else setCardHelp(card.edit);
                      }}
                    >
                      <Pencil className="h-3.5 w-3.5 text-[var(--muted-foreground)]" />
                    </Button>
                  )}
                  <p className={`text-xl font-semibold ${card.tone}`}>
                    {card.value.toLocaleString("en-IN")}
                  </p>
                  <p className="text-xs font-medium text-[var(--foreground)]">
                    {card.label}
                  </p>
                  <p className="text-xs text-[var(--muted-foreground)]">
                    {card.hint}
                  </p>
                </div>
              ))}
            </div>

            {!viewingToday && (
              <p className="text-xs text-[var(--muted-foreground)]">
                Showing the floor as it stood at the end of {to}. Counting is only
                offered on today&apos;s view - a count sets the current figure.
              </p>
            )}

            <div>
              <h4 className="mb-2 text-sm font-semibold text-[var(--foreground)]">
                Movements in the period
              </h4>
              {historyLoading ? (
                <div className="flex justify-center py-6">
                  <LoadingSpinner />
                </div>
              ) : history.length === 0 ? (
                <p className="text-sm text-[var(--muted-foreground)]">
                  Nothing moved for this part in the period.
                </p>
              ) : (
                /* No scrollbar of its own: a short list inside a scrolling
                   dialog gave two nested scrollbars and showed four rows at a
                   time. The whole history runs down the popup, which scrolls,
                   and the header sticks to the top of it on the way. */
                <div className="overflow-x-auto rounded-lg border border-[var(--border)]">
                  <table className="w-full">
                    <thead className="sticky top-0 z-10 bg-[var(--card)]">
                      <tr className="border-b border-[var(--border)]">
                        <th className="whitespace-nowrap px-3 py-2 text-left text-xs font-semibold">When</th>
                        <th className="px-3 py-2 text-left text-xs font-semibold">Where</th>
                        <th className="px-3 py-2 text-left text-xs font-semibold">Change</th>
                        <th className="px-3 py-2 text-left text-xs font-semibold">Balance</th>
                        <th className="px-3 py-2 text-left text-xs font-semibold">Why</th>
                        <th className="px-3 py-2 text-left text-xs font-semibold">By</th>
                        {canFix && (
                          <th className="px-3 py-2 text-left text-xs font-semibold">
                            Fix
                          </th>
                        )}
                      </tr>
                    </thead>
                    <tbody>
                      {history.map((h) => (
                        <tr key={h.id} className="border-b border-[var(--border)] last:border-0">
                          <td className="whitespace-nowrap px-3 py-2 text-xs text-[var(--muted-foreground)]">
                            {new Date(h.at).toLocaleString("en-IN", {
                              day: "2-digit",
                              month: "short",
                              hour: "2-digit",
                              minute: "2-digit",
                            })}
                          </td>
                          <td className="whitespace-nowrap px-3 py-2 text-xs">{h.place}</td>
                          <td
                            className={`px-3 py-2 text-xs font-semibold ${
                              h.change > 0 ? "text-green-700" : "text-[var(--error)]"
                            }`}
                          >
                            {h.change > 0 ? "+" : ""}
                            {h.change}
                          </td>
                          <td className="whitespace-nowrap px-3 py-2 text-xs text-[var(--muted-foreground)]">
                            {h.before} &rarr; {h.after}
                          </td>
                          <td className="whitespace-nowrap px-3 py-2 text-xs">
                            <span className="font-medium">{h.source}</span>
                            {h.notes && (
                              <span className="ml-1 text-[var(--muted-foreground)]">
                                &middot; {h.notes}
                              </span>
                            )}
                          </td>
                          <td className="whitespace-nowrap px-3 py-2 text-xs text-[var(--muted-foreground)]">{h.by}</td>
                          {canFix && (
                            <td className="whitespace-nowrap px-3 py-2 text-xs">
                              {/* Only bench work can be corrected here. A cast
                                  is corrected on the batch and a count by
                                  counting again, so offering Edit on those
                                  would be a button that leads nowhere. */}
                              {h.entry ? (
                                <Button
                                  variant="ghost"
                                  size="sm"
                                  title={`Correct ${h.entry.employeeName}'s entry`}
                                  onClick={() => void openFix(h.entry!)}
                                >
                                  <Pencil className="mr-1 h-3.5 w-3.5" />
                                  Edit
                                </Button>
                              ) : (
                                <span className="text-[var(--muted-foreground)]">
                                  {h.reference === "PRODUCTION"
                                    ? "on the batch"
                                    : h.reference === "STOCKTAKE"
                                      ? "count again"
                                      : "-"}
                                </span>
                              )}
                            </td>
                          )}
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
              {historyTruncated && (
                <p className="mt-1 text-xs text-[var(--muted-foreground)]">
                  Showing the latest 300 movements. Narrow the dates to see earlier ones.
                </p>
              )}
            </div>
          </div>
        )}
        <ModalFooter>
          <Button variant="secondary" onClick={() => setSelected(null)}>
            Close
          </Button>
        </ModalFooter>
      </Modal>

      {/* Stock-take */}
      {/*
        * The count sheet: every place this part's pieces can stand, in route
        * order, each settable. This is what the balance cards add up from, so
        * it is where their pencil leads.
        */}
      <Modal
        isOpen={countsOpen}
        onClose={() => setCountsOpen(false)}
        title="Set the counts"
        size="lg"
      >
        {selected && (
          <div className="space-y-4">
            <p className="text-sm text-[var(--muted-foreground)]">
              Pieces of{" "}
              <span className="font-medium text-[var(--foreground)]">
                {selected.partCode}
              </span>{" "}
              physically at each place. Each figure you change is recorded as a
              count in the history, never as work somebody did.
            </p>

            {!viewingToday && (
              <div className="flex items-start gap-2 rounded-lg border border-amber-300 bg-amber-50 p-3 text-sm text-amber-800">
                <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
                <span>
                  You are viewing an earlier date. These set the balance as it
                  stands <strong>now</strong>, not as it stood then.
                </span>
              </div>
            )}

            {countsError && (
              <div className="flex items-start gap-2 rounded-lg border border-[var(--error)]/30 bg-red-50 p-3 text-sm text-[var(--error)]">
                <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
                <span>{countsError}</span>
              </div>
            )}

            <div className="overflow-hidden rounded-lg border border-[var(--border)]">
              <table className="w-full text-sm">
                <thead className="bg-[var(--muted)] text-left text-xs uppercase tracking-wide text-[var(--muted-foreground)]">
                  <tr>
                    <th className="px-3 py-2 font-medium">Place</th>
                    <th className="px-3 py-2 text-right font-medium">System says</th>
                    <th className="px-3 py-2 text-right font-medium">Counted</th>
                  </tr>
                </thead>
                <tbody>
                  {countablePlaces.map((place) => {
                    const typed = countDrafts[place.stageKey] ?? "";
                    const changed =
                      typed.trim() !== "" && parseInt(typed, 10) !== place.current;
                    return (
                      <tr
                        key={place.stageKey}
                        className="border-t border-[var(--border)]"
                      >
                        <td className="px-3 py-2">{place.label}</td>
                        <td className="px-3 py-2 text-right text-[var(--muted-foreground)]">
                          {place.current}
                        </td>
                        <td className="px-3 py-2 text-right">
                          <Input
                            type="number"
                            min="0"
                            className={`ml-auto h-9 w-24 text-right ${
                              changed ? "border-[var(--primary)]" : ""
                            }`}
                            value={typed}
                            onChange={(e) =>
                              setCountDrafts((d) => ({
                                ...d,
                                [place.stageKey]: e.target.value,
                              }))
                            }
                          />
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>

            <p className="text-xs text-[var(--muted-foreground)]">
              Only the figures you change are saved. A stranded pile can only be
              set to 0 - the step it was standing on is no longer on the route,
              so there is nowhere to count pieces back onto.
            </p>
          </div>
        )}
        <ModalFooter>
          <Button variant="secondary" onClick={() => setCountsOpen(false)}>
            Cancel
          </Button>
          <Button onClick={saveCounts} isLoading={countsBusy}>
            Save counts
          </Button>
        </ModalFooter>
      </Modal>

      {/*
        * Why a card has no box to type in.
        *
        * Said once, plainly, with the place to go instead - rather than a
        * disabled input that invites the question again tomorrow.
        */}
      <Modal
        isOpen={cardHelp !== null}
        onClose={() => setCardHelp(null)}
        title="This figure is worked out, not stored"
        size="sm"
      >
        <div className="space-y-3 text-sm">
          {cardHelp === "bench" && (
            <>
              <p>
                Sent for repair, Repaired and Melted all come from the bench
                entries for this part in the dates you are viewing - they are
                the rejected and repair figures on those entries, added up.
              </p>
              <p className="text-[var(--muted-foreground)]">
                To change one, find the <strong>Bench work</strong> row in the
                movement trail below and press <strong>Edit</strong>. Correct
                the parts done, rejected and sent for repair there, and these
                cards follow.
              </p>
            </>
          )}
          {cardHelp === "batch" && (
            <>
              <p>
                Made counts the castings production put into the route in the
                dates you are viewing. It comes from the production batches
                themselves.
              </p>
              <p className="text-[var(--muted-foreground)]">
                To change it, open the batch on the <strong>Production</strong>{" "}
                page and correct its part counts. The pieces it put on the floor
                move with it.
              </p>
            </>
          )}
        </div>
        <ModalFooter>
          <Button variant="secondary" onClick={() => setCardHelp(null)}>
            Close
          </Button>
        </ModalFooter>
      </Modal>

      {/*
        * Correcting the bench entry behind a movement.
        *
        * Two things go wrong in practice: the wrong job gets picked, and a
        * count is typed short or twice. Both are here. Everything else about
        * the entry - which queue the pieces came from, what goes back for
        * repair - is passed through untouched, because deciding it needs the
        * queues on screen and that is the fettling page's job.
        */}
      <Modal
        isOpen={fixing !== null}
        onClose={() => setFixing(null)}
        title="Correct this entry"
        size="lg"
      >
        {fixing && (
          <div className="space-y-4">
            <div className="rounded-lg bg-[var(--muted)] p-3 text-sm">
              <span className="font-medium">{fixing.employeeName}</span>
              <span className="text-[var(--muted-foreground)]">
                {" "}
                ({fixing.employeeCode}) &middot;{" "}
                {new Date(fixing.date).toLocaleDateString("en-IN", {
                  day: "2-digit",
                  month: "short",
                  year: "numeric",
                })}
              </span>
            </div>

            {fixError && (
              <div className="flex items-start gap-2 rounded-lg border border-[var(--error)]/30 bg-red-50 p-3 text-sm text-[var(--error)]">
                <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
                <span>{fixError}</span>
              </div>
            )}

            {fixLoading ? (
              <div className="flex justify-center py-8">
                <LoadingSpinner />
              </div>
            ) : (
              <>
                <Select
                  label="Process"
                  helperText="The job this work was actually done on"
                  value={fixActivityTypeId}
                  onChange={(value) => setFixActivityTypeId(value)}
                  options={activityTypes.map((t) => ({
                    value: t.id,
                    label: t.name,
                  }))}
                  className="h-12"
                />

                <div className="overflow-hidden rounded-lg border border-[var(--border)]">
                  <table className="w-full text-sm">
                    <thead className="bg-[var(--muted)] text-left text-xs uppercase tracking-wide text-[var(--muted-foreground)]">
                      <tr>
                        <th className="px-3 py-2 font-medium">Part</th>
                        <th className="px-3 py-2 text-right font-medium">Done</th>
                        <th className="px-3 py-2 text-right font-medium">Rejected</th>
                        <th className="px-3 py-2 text-right font-medium">
                          For repair
                        </th>
                      </tr>
                    </thead>
                    <tbody>
                      {fixLines.map((line, index) => {
                        const setLine = (patch: Partial<FixLine>) => {
                          const next = [...fixLines];
                          next[index] = { ...line, ...patch };
                          setFixLines(next);
                        };
                        return (
                          <tr
                            key={line.partId}
                            className="border-t border-[var(--border)]"
                          >
                            <td className="px-3 py-2">
                              <span className="rounded bg-[var(--muted)] px-1.5 py-0.5 font-mono text-xs">
                                {line.partCode}
                              </span>
                              <span className="ml-2 text-[var(--muted-foreground)]">
                                {line.partName}
                              </span>
                            </td>
                            <td className="px-3 py-2 text-right">
                              <Input
                                type="number"
                                min="0"
                                className="ml-auto h-9 w-20 text-right"
                                value={line.partsCompleted}
                                onChange={(e) =>
                                  setLine({ partsCompleted: e.target.value })
                                }
                              />
                            </td>
                            <td className="px-3 py-2 text-right">
                              <Input
                                type="number"
                                min="0"
                                className="ml-auto h-9 w-20 text-right"
                                value={line.partsRejected}
                                onChange={(e) =>
                                  setLine({ partsRejected: e.target.value })
                                }
                              />
                            </td>
                            <td className="px-3 py-2 text-right">
                              {/* Of the rejected, how many were saved for the
                                  repair bench. The rest go to the melt, which
                                  is what the Melted card counts. */}
                              <Input
                                type="number"
                                min="0"
                                className="ml-auto h-9 w-20 text-right"
                                value={line.reworkQty}
                                onChange={(e) =>
                                  setLine({ reworkQty: e.target.value })
                                }
                              />
                            </td>
                          </tr>
                        );
                      })}
                      {fixLines.length === 0 && (
                        <tr>
                          <td
                            colSpan={4}
                            className="px-3 py-4 text-center text-[var(--muted-foreground)]"
                          >
                            This entry has no parts on it.
                          </td>
                        </tr>
                      )}
                    </tbody>
                  </table>
                </div>

                <Input
                  label="Why (optional)"
                  placeholder="Wrong process picked, count entered twice..."
                  value={fixNotes}
                  onChange={(e) => setFixNotes(e.target.value)}
                  className="h-12"
                />

                <p className="text-xs text-[var(--muted-foreground)]">
                  Saving moves the pieces to match the new figures and books any
                  change in rejected scrap. To add or remove a part, or to change
                  what goes back for repair, use the Fettling page.
                </p>
              </>
            )}
          </div>
        )}
        <ModalFooter>
          <Button variant="secondary" onClick={() => setFixing(null)}>
            Cancel
          </Button>
          <Button
            onClick={saveFix}
            isLoading={fixSaving}
            disabled={fixLoading || fixLines.length === 0}
          >
            Save correction
          </Button>
        </ModalFooter>
      </Modal>

      <Modal
        isOpen={counting !== null}
        onClose={() => setCounting(null)}
        title="Count what is there"
        size="sm"
      >
        {counting && (
          <div className="space-y-4">
            <p className="text-sm text-[var(--muted-foreground)]">
              Pieces of{" "}
              <span className="font-medium text-[var(--foreground)]">{counting.partCode}</span>{" "}
              physically at{" "}
              <span className="font-medium text-[var(--foreground)]">{counting.place}</span>.
              The system currently says {counting.current}.
            </p>
            {/* Admins can count while looking at any date, so the modal has
                to say which balance is being set - not the one on screen. */}
            {!viewingToday && (
              <div className="flex items-start gap-2 rounded-lg border border-amber-300 bg-amber-50 p-3 text-sm text-amber-800">
                <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
                <span>
                  You are viewing up to{" "}
                  {new Date(to).toLocaleDateString("en-IN", {
                    day: "2-digit",
                    month: "short",
                  })}
                  . This sets the balance as it stands <strong>now</strong>, not
                  as it stood then.
                </span>
              </div>
            )}
            {countError && (
              <div className="rounded-lg border border-[var(--error)]/30 bg-red-50 p-2 text-sm text-[var(--error)]">
                {countError}
              </div>
            )}
            <Input
              label="Counted"
              type="number"
              min="0"
              value={countValue}
              onChange={(e) => setCountValue(e.target.value)}
              className="h-12"
            />
            <Input
              label="Why (optional)"
              placeholder="Opening count, recount after a spill..."
              value={countNote}
              onChange={(e) => setCountNote(e.target.value)}
              className="h-12"
            />
            <p className="text-xs text-[var(--muted-foreground)]">
              This sets the figure outright and is recorded as a count in the
              history - never mistaken for work somebody did.
            </p>
          </div>
        )}
        <ModalFooter>
          <Button variant="secondary" onClick={() => setCounting(null)}>
            Cancel
          </Button>
          <Button onClick={saveCount} isLoading={isSaving}>
            Save count
          </Button>
        </ModalFooter>
      </Modal>
    </div>
  );
}
