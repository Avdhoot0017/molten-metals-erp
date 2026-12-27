"use client";

import * as React from "react";
import {
  ClipboardList,
  Loader2,
  Lock,
  ChevronLeft,
  ChevronRight,
  CheckCircle2,
  XCircle,
  Package,
  Users,
  Plus,
  Eye,
  Pencil,
  Trash2,
  X,
  AlertTriangle,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Select } from "@/components/ui/select";
import { SearchSelect } from "@/components/ui/search-select";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Modal, ModalFooter } from "@/components/ui/modal";
import { StatCard } from "@/components/ui/stat-card";
import { EmptyState } from "@/components/ui/empty-state";
import { formatDate } from "@/lib/utils";
/** The form's way of saying "all of this part's repair piles at once". */
const COMBINED_REPAIR = "REWORK:ALL";

/**
 * The queue a saved line was worked from, as the form names it.
 *
 * Three shapes, and the order matters: a repair line and a reject-pile line
 * both leave routeStepId null, so whichever is set has to be read first.
 * Empty means the line moves no pieces - a part with no route.
 */
function queueKeyOf(item: {
  reworkFromStepId: string | null;
  rejectFromStepId: string | null;
  routeStepId: string | null;
}): string {
  if (item.reworkFromStepId) return `REWORK:${item.reworkFromStepId}`;
  if (item.rejectFromStepId) return `REJECT:${item.rejectFromStepId}`;
  if (item.routeStepId) return `STEP:${item.routeStepId}`;
  return "";
}

/**
 * Separates the part from the queue inside an "add a part" option value.
 *
 * "|" is not in a cuid or a stage key, and the value is split once from the
 * left, so a queue key that contains it would still come back whole.
 */
const QUEUE_SEP = "|";

/**
 * A few words for a queue, for the "add a part" list.
 *
 * The queue's own label carries its waiting count ("De Coring queue - 7
 * waiting"), which is the right thing beside a line being worked but too much
 * inside an option that is already a part code and a name. This names the pile
 * and nothing else.
 */
function queueShortName(stageKey: string, fallback: string): string {
  if (stageKey.startsWith("REJECT:")) return "its rejected castings";
  if (stageKey.startsWith("REWORK:")) return "its repair pile";
  if (stageKey.startsWith("STEP:")) return "its own queue";
  return fallback;
}
import {
  announcePiecesChanged,
  useRefreshOnChange,
  useLatestRequest,
} from "@/lib/live-updates";
import {
  parseWeightInput,
  weightToInput,
  formatWeight,
  WEIGHT_UNIT,
} from "@/lib/units";
import { canWrite } from "@/lib/permissions";
import { expectedScrapOf, meltWeightOf } from "@/lib/parts";
import type { ActivityType, UserRole } from "@/types";

interface PartRef {
  id: string;
  name: string;
  partCode: string;
  /** Grams. Used to work out what rejects weigh when nobody weighed them. */
  weightPerPiece: number;
  /**
   * Grams of metal the mould takes, gating and all. Null for a part recorded
   * before pouring weights were kept - the difference between this and the
   * finished casting IS the runner & riser, so without it nothing can be
   * suggested and nothing is. See expectedScrapOf in lib/parts.ts.
   */
  pouringWeight?: number | null;
  /** What the drawing nominally calls for. NOT what the scrap is booked to. */
  alloyGrade?: string;
  /**
   * The resulting alloy of the last heat that poured this part.
   *
   * This - not alloyGrade - is what the scrap off these castings actually is.
   * A part drawn as LM6 and poured out of an LM9 heat yields LM9 runner, and
   * booking it to LM6 would put the next heat that re-melts it out of spec.
   * Null for a part no heat has poured yet.
   */
  lastHeatGrade?: { id: string; name: string; date: string } | null;
  /** The stations this part passes through, in order. */
  routeSteps?: Array<{
    id: string;
    sequence: number;
    activityTypeId: string;
    /**
     * judgesRejects marks the station that decides whether a casting is good -
     * decoring, normally. It is what puts a second, separate pile at that
     * station: the castings the furnace already turned down, which still need
     * this work before they can be melted.
     */
    activityType: {
      id: string;
      name: string;
      judgesRejects?: boolean;
      /**
       * Where the gating comes off. Its POSITION in the route is what decides
       * what a rejected casting weighs on its way to the melt - see
       * meltWeightOf in lib/parts.ts.
       */
      cutsRunnerRaiser?: boolean;
    };
  }>;
}

interface ActivityItem {
  id: string;
  partId: string;
  partsCompleted: number;
  partsRejected: number;
  /** Weighed scrap in grams; null where the calculation was left to stand. */
  rejectedWeight: number | null;
  /** The runner & riser cut off this line's castings, in grams. */
  runnerRaiserWeight: number | null;
  /**
   * The alloy this line's scrap was booked to. Null on entries recorded
   * before the grade was asked for; the part master stood in for those, and
   * re-saving must not quietly move their stock to a different line.
   */
  gradeId: string | null;
  routeStepId: string | null;
  reworkQty: number;
  reworkFromStepId: string | null;
  /** Set when this line cleared a station's rejected-casting pile. */
  rejectFromStepId: string | null;
  returnStepId: string | null;
  part: PartRef;
}

/**
 * One job an employee did on the day.
 *
 * A man may cut risers in the morning and fettle in the afternoon, so his day
 * is a list of these rather than one set of figures. Each carries its own
 * counts, because that is how the work was done and how it has to be
 * corrected.
 */
interface DayEntry {
  activityId: string;
  activityTypeId: string;
  activityTypeName: string;
  partsCompleted: number;
  partsRejected: number;
  notes: string;
  recordedAt?: string | null;
  recordedBy: string | null;
  items: ActivityItem[];
}

/** One employee's row for the chosen day - with however many jobs they did. */
interface DayRow {
  employeeId: string;
  employeeCode: string;
  name: string;
  /** The job they are normally assigned to, which a new entry starts on. */
  activityTypeId: string;
  activityTypeName: string;
  /** Every job recorded for them on the day, oldest first. */
  entries: DayEntry[];
  /** Their day, summed across those jobs. Null when nothing is recorded. */
  partsCompleted: number | null;
  partsRejected: number | null;
  /** Newest write across their entries, for ordering the recorded list. */
  recordedAt?: string | null;
}

/** An employee's row paired with one of their entries. */
interface EntryRef {
  row: DayRow;
  entry: DayEntry;
}

interface DaySheet {
  date: string;
  isToday: boolean;
  editable: boolean;
  rows: DayRow[];
  totalParts: number;
  totalRejected: number;
  totalAccepted: number;
  filledCount: number;
}

/** A part line being edited in the popup, held as strings like every form. */
interface DraftLine {
  /**
   * Identifies this line, because a part is no longer unique in the list.
   *
   * Reopening a welder's day shows one line per pile they repaired, and
   * editing by part id would have changed both at once.
   */
  key: string;
  partId: string;
  partsCompleted: string;
  partsRejected: string;
  /** Weighed scrap in kg as typed. Blank means "use the calculation". */
  rejectedWeight: string;
  /**
   * The runner & riser cut off this part's castings, in kg as typed.
   *
   * Blank means none was weighed. It is asked for on every line because the
   * runner comes off wherever the shop cuts it, and only the bench knows
   * whether this job produced any.
   */
  runnerRaiserWeight: string;
  /**
   * The alloy this line's scrap is booked to, as a grade id.
   *
   * Blank means "whatever the last heat poured this part in", which the server
   * works out. It is overridable because a pile standing at a station can hold
   * castings from more than one heat, and only the bench knows which it just
   * worked.
   */
  gradeId: string;
  /**
   * Which queue this work draws from: "STEP:<id>" for the route,
   * "REWORK:<id>" for repairing what a station rejected, or "REJECT:<id>" for
   * the castings the furnace rejected that are waiting on this station.
   */
  source: string;
  /** Of the rejects, how many are worth repairing rather than melting. */
  reworkQty: string;
  /** Where repaired pieces rejoin the route. Blank means "where they failed". */
  returnTo: string;
  /**
   * Where the repaired pieces go, as the bench enters it: a count and a
   * station, added a row at a time.
   *
   * An ordered list rather than a figure per station, because that is how it
   * is said on the floor - "2 to riser cutting, 3 to manual filing" - and a
   * welder adds the rows they need rather than reading past the stations
   * they are not using.
   */
  repairSplit: Array<{ count: string; rejected: string; stepId: string }>;
}

/** Today's date as YYYY-MM-DD in the browser's timezone. */
function todayISO(): string {
  const now = new Date();
  const offset = now.getTimezoneOffset() * 60000;
  return new Date(now.getTime() - offset).toISOString().slice(0, 10);
}

function shiftDate(iso: string, days: number): string {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

export default function FettlingPage() {
  const [date, setDate] = React.useState(todayISO());
  const [sheet, setSheet] = React.useState<DaySheet | null>(null);
  const [role, setRole] = React.useState<UserRole | null>(null);
  const [activityTypes, setActivityTypes] = React.useState<ActivityType[]>([]);
  /**
   * How many pieces of each part are standing at each station.
   *
   * Shown against every line so the operator sees the queue before typing into
   * it. The entry is refused if it exceeds what is there, and a refusal nobody
   * could have seen coming is just an obstacle.
   */
  const [stages, setStages] = React.useState<
    Array<{
      partId: string;
      stageKey: string;
      quantity: number;
      kind: string;
      /** When this queue last changed - "waiting since" without a ledger replay. */
      lastUpdated?: string;
      routeStep: {
        sequence: number;
        activityTypeId: string;
        activityType: { id: string; name: string };
      } | null;
    }>
  >([]);
  const [parts, setParts] = React.useState<PartRef[]>([]);
  /**
   * The alloy master, for the per-line scrap grade.
   *
   * Only needed to let the bench override what the heat says, so it is read
   * once with the other reference data rather than per line.
   */
  const [grades, setGrades] = React.useState<Array<{ id: string; name: string }>>([]);
  /*
   * Whether the plant is pooling all scrap into one line, and what it is
   * called. Carried on the grade list because the bench cannot read the
   * settings endpoint - that is the admin's. Off until told otherwise, which
   * is the honest default: it shows the real alloy destination.
   */
  const [scrapPool, setScrapPool] = React.useState<{
    enabled: boolean;
    grade: string;
  }>({ enabled: false, grade: "SCRAP0" });

  const [isPageLoading, setIsPageLoading] = React.useState(true);
  const [isSaving, setIsSaving] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);

  // Which employee's entry is open, and in which mode
  /*
   * The entry being added or corrected.
   *
   * `entry` is null when a new job is being recorded for that employee, which
   * is how a second activity on the same day gets added - the row alone is no
   * longer enough to say which of their jobs is open.
   */
  const [editing, setEditing] = React.useState<{
    row: DayRow;
    entry: DayEntry | null;
  } | null>(null);
  /** Admin-only overrides for whose entry this is and which day it is on. */
  const [formEmployeeId, setFormEmployeeId] = React.useState("");
  const [formDate, setFormDate] = React.useState("");
  const [viewing, setViewing] = React.useState<EntryRef | null>(null);
  const [removing, setRemoving] = React.useState<EntryRef | null>(null);
  const [formError, setFormError] = React.useState<string | null>(null);

  const [formActivityTypeId, setFormActivityTypeId] = React.useState("");
  /** Pieces the entry being edited already took, per part and queue. */
  const [ownTaken, setOwnTaken] = React.useState<Map<string, number>>(new Map());
  /**
   * Part lines where the operator set the repair/melt split themselves.
   *
   * Everything else follows the rejected count: a casting that just failed is
   * a candidate for the welding bench until somebody says otherwise, and
   * melting it is the decision that cannot be taken back.
   */
  const [manualRework, setManualRework] = React.useState<Set<string>>(new Set());
  const [formNotes, setFormNotes] = React.useState("");
  const [lines, setLines] = React.useState<DraftLine[]>([]);
  const [partToAdd, setPartToAdd] = React.useState("");
  /** Makes every added line's key its own, however its queue later changes. */
  const lineSeq = React.useRef(0);

  const canManage = role ? canWrite({ role }, "fettling") : false;
  /*
   * Whose entry it is, and which day it belongs to.
   *
   * Fixed for everyone else: a manager filling in today's sheet is recording
   * the row they clicked, and letting them retarget it is a way to lose
   * somebody's shift by accident. An admin correcting a mistake needs both -
   * the wrong name on a sheet, or a day's work written up against the wrong
   * date, used to mean deleting the entry and retyping it, which reverses
   * every piece movement and re-books the scrap for what is a change of label.
   */
  const isAdmin = role === "ADMIN";
  const editable = (sheet?.editable ?? false) && canManage;

  const sheetRequest = useLatestRequest();
  const loadSheet = React.useCallback(
    async (targetDate: string) => {
      // Flicking between days quickly sends several requests; only the last
      // one asked for may land, or an older day's figures reappear
      const ticket = sheetRequest.next();
      const res = await fetch(`/api/fettling/daily?date=${targetDate}`);
      const result = await res.json();
      if (!sheetRequest.isLatest(ticket)) return;
      if (result.success) {
        setSheet(result.data);
        setError(null);
      } else {
        setError(result.error || "Failed to load the day");
      }
    },
    [sheetRequest]
  );

  /**
   * The station queues and part routes - everything the "N waiting" badges
   * and the queue choices are built from.
   *
   * Used to be read once when the page opened, so after Ganesh's riser
   * cutting was saved, Mohan's belt-sander line still said "none waiting"
   * until the page was refreshed. It is now reloaded after every save and
   * delete, whenever an entry is opened, and when anything changes elsewhere.
   */
  const flowRequest = useLatestRequest();
  const loadFlow = React.useCallback(async () => {
    const ticket = flowRequest.next();
    try {
      const [partsRes, stagesRes, gradesRes] = await Promise.all([
        fetch("/api/parts?withLastHeat=1"),
        fetch("/api/parts/stages"),
        fetch("/api/alloy-grades"),
      ]);
      const partsData = await partsRes.json();
      const stagesData = await stagesRes.json();
      const gradesData = await gradesRes.json().catch(() => null);
      if (!flowRequest.isLatest(ticket)) return;
      if (stagesData.success) setStages(stagesData.data || []);
      if (gradesData?.success) {
        setGrades(gradesData.data || []);
        if (gradesData.scrapPool) setScrapPool(gradesData.scrapPool);
      }
      if (partsData.success) {
        const list = Array.isArray(partsData.data)
          ? partsData.data
          : partsData.data?.parts ?? [];
        setParts(list);
      }
    } catch {
      // The badges keep their last figures; the server still refuses an
      // entry that exceeds the real queue
    }
  }, [flowRequest]);

  const refreshAll = React.useCallback(async () => {
    await Promise.all([loadSheet(date), loadFlow()]);
  }, [date, loadSheet, loadFlow]);

  // Another tab saved something, or this one came back into view
  useRefreshOnChange(refreshAll);

  React.useEffect(() => {
    void (async () => {
      try {
        const [sessionRes, typesRes] = await Promise.all([
          fetch("/api/auth/session"),
          fetch("/api/activity-types"),
          loadFlow(),
        ]);
        const sessionData = await sessionRes.json();
        const typesData = await typesRes.json();
        if (sessionData.success) setRole(sessionData.user.role);
        if (typesData.success) setActivityTypes(typesData.data || []);
      } catch {
        // These only decide what the form offers; the API validates regardless
      }
    })();
  }, [loadFlow]);

  React.useEffect(() => {
    void (async () => {
      setIsPageLoading(true);
      try {
        await loadSheet(date);
      } catch (err) {
        console.error("Error loading the day:", err);
        setError("Failed to load the day");
      } finally {
        setIsPageLoading(false);
      }
    })();
  }, [date, loadSheet]);

  const operationOptions = activityTypes.map((t) => ({
    value: t.id,
    label: t.name,
  }));

  /*
   * The parts this sheet can be written against.
   *
   * `keywords` repeats what the label already shows, so the search is defined
   * by the same two things the bench reads: the code off the drawing and the
   * part's name. Spelling it out here rather than relying on the label means a
   * change to how the line is written cannot silently change what can be
   * found.
   */
  const partOptions = parts.map((p) => ({
    value: p.id,
    label: `${p.partCode} - ${p.name}`,
    keywords: `${p.partCode} ${p.name}`,
  }));



  /*
   * Newest entry at the top.
   *
   * The sheet is built employee by employee, so a day's entries came out in
   * staff order - the one just saved could appear anywhere in the list, and
   * the person who wrote it had to go hunting to check it.
   */
  const recorded = [...(sheet?.rows.filter((r) => r.entries.length > 0) ?? [])].sort(
    (a, b) =>
      new Date(b.recordedAt ?? 0).getTime() -
      new Date(a.recordedAt ?? 0).getTime()
  );
  const pending = sheet?.rows.filter((r) => r.entries.length === 0) ?? [];

  /** Pieces standing in one queue right now. */
  const queueSize = React.useCallback(
    (partId: string, stageKey: string) =>
      stages.find((s) => s.partId === partId && s.stageKey === stageKey)
        ?.quantity ?? 0,
    [stages]
  );

  /**
   * What an entry can draw from a queue: what is there now, plus whatever the
   * entry being edited already took from it. Without the second part, re-
   * opening a saved entry shows its own station empty.
   */
  const availableIn = React.useCallback(
    (partId: string, stageKey: string) =>
      queueSize(partId, stageKey) + (ownTaken.get(`${partId}|${stageKey}`) ?? 0),
    [queueSize, ownTaken]
  );

  /**
   * The queues this employee could be working from, for one part.
   *
   * The process decides which kind of work this is, and the two kinds are
   * never mixed:
   *
   *   on the part's route  -> that station's own queue, and nothing else.
   *                           Fettling does fettling; it is not offered other
   *                           benches' reject piles.
   *   not on the route     -> a repair bench. Only reject piles, never route
   *                           work, because the part does not pass through
   *                           this station on its way through the shop.
   *
   * Offering both at once was how a fettler ended up looking at welding's
   * repair piles in a list they had no business choosing from.
   */
  /**
   * A part's reject piles, biggest question first: which bench turned them
   * down, and how many. Route order, because that is the order they are
   * worked through.
   */
  const pilesFor = React.useCallback(
    (partId: string) =>
      (parts.find((p) => p.id === partId)?.routeSteps ?? [])
        .map((step) => ({
          step,
          available: availableIn(partId, `REWORK:${step.id}`),
        }))
        .filter((pile) => pile.available > 0),
    [parts, availableIn]
  );

  /**
   * A short line about the queue at this station: where the pieces came from
   * and when they last moved.
   *
   * "7 waiting" alone says nothing about whether they arrived this morning or
   * have been sitting there a fortnight, and the bench before this one is the
   * first place to ask when a queue is not moving.
   */
  const queueNoteFor = React.useCallback(
    (partId: string, stageKey: string) => {
      const stage = stages.find(
        (s) => s.partId === partId && s.stageKey === stageKey
      );
      if (!stage || stage.quantity <= 0) return null;

      const route = parts.find((p) => p.id === partId)?.routeSteps ?? [];
      const here = route.findIndex(
        (r) => r.sequence === stage.routeStep?.sequence
      );
      // A reject pile is not fed by the bench before it - every piece in it
      // came off the furnace already turned down
      const cameFrom =
        stage.kind === "REJECT"
          ? "rejected at the furnace"
          : here <= 0
          ? "cast at the furnace"
          : `${route[here - 1].activityType.name}`;

      const when = stage.lastUpdated
        ? new Date(stage.lastUpdated).toLocaleDateString("en-IN", {
            day: "numeric",
            month: "short",
          })
        : null;

      return `From ${cameFrom}${when ? ` - last moved ${when}` : ""}`;
    },
    [stages, parts]
  );

  const sourcesFor = React.useCallback(
    (partId: string) => {
      const route = parts.find((p) => p.id === partId)?.routeSteps ?? [];
      const options: Array<{ value: string; label: string; available: number }> = [];

      const own = route.find((r) => r.activityTypeId === formActivityTypeId);
      if (own) {
        // A station on the route works its own queue. An empty queue is still
        // the right answer - and the one an edited entry emptied has to stay
        // selectable, or that entry could not be reopened.
        const key = `STEP:${own.id}`;
        const available = availableIn(partId, key);
        options.push({
          value: key,
          label: `${own.activityType.name} queue - ${available} waiting`,
          available,
        });

        /*
         * The second pile at a judging station: the castings the furnace
         * already turned down.
         *
         * A cored casting cannot be melted with its sand still in it, so a
         * reject waits here for the same work a good one gets - and then goes
         * to the furnace instead of down the route. The two piles are offered
         * separately because they are two different jobs with two different
         * outcomes, and the bench knows which tray it worked.
         *
         * Offered only when there is something in it, except when the entry
         * being edited is the thing that emptied it - otherwise that entry
         * could not be reopened.
         */
        if (own.activityType.judgesRejects) {
          const rejectKey = `REJECT:${own.id}`;
          const rejects = availableIn(partId, rejectKey);
          if (rejects > 0) {
            options.push({
              value: rejectKey,
              label: `Rejected castings - ${rejects} waiting to be decored`,
              available: rejects,
            });
          }
        }
        return options;
      }

      /*
       * A repair bench gets ONE line for the part, not one per pile.
       *
       * A welder is handed a tray of rejects; which bench turned each one down
       * is on the ledger, not on the casting. Splitting the count across piles
       * before the day could be recorded was bookkeeping pushed onto the shop
       * floor - and with two piles, one employee could not be given both.
       * They enter one figure and the server divides it, earliest station
       * first, so the breakdown still comes out right.
       */
      const piles = pilesFor(partId);

      if (piles.length > 0) {
        const total = piles.reduce((sum, p) => sum + p.available, 0);
        options.push({
          value: COMBINED_REPAIR,
          label: `Repair - ${total} waiting (${piles
            .map((p) => `${p.available} from ${p.step.activityType.name}`)
            .join(", ")})`,
          available: total,
        });
      }

      return options;
    },
    [parts, formActivityTypeId, availableIn, pilesFor]
  );

  /**
   * The queues a part already has a line for on this sheet.
   *
   * A part is on the sheet once per QUEUE, not once per day. At a station that
   * judges castings there are two piles of the same part - the ones on their
   * way down the route, and the ones the furnace already turned down, waiting
   * for the same decoring before they go to the melt. Both are real work and
   * both have to be counted, separately, which could not be done while the
   * part disappeared from the list the moment it was added once.
   */
  const takenQueues = React.useMemo(() => {
    const taken = new Map<string, Set<string>>();
    for (const line of lines) {
      const set = taken.get(line.partId) ?? new Set<string>();
      set.add(line.source);
      taken.set(line.partId, set);
    }
    return taken;
  }, [lines]);

  /** The queues of this part that no line has claimed yet. */
  const freeQueuesFor = React.useCallback(
    (partId: string) => {
      const taken = takenQueues.get(partId) ?? new Set<string>();
      return sourcesFor(partId).filter((option) => !taken.has(option.value));
    },
    [sourcesFor, takenQueues]
  );

  /*
   * One entry per pile of work, not one per part.
   *
   * A part standing at a judging station is two jobs: the castings on their
   * way down the route, and the ones the furnace turned down, which need the
   * same decoring before they can go to the melt. Both are counted, and
   * counted apart - so both are offered, each with what is waiting in it,
   * rather than the part vanishing from the list after the first line.
   *
   * A part with one queue - which is most of them, at most benches - is a
   * single entry reading exactly as it always did.
   */
  const availablePartOptions = partOptions.flatMap((option) => {
    const free = freeQueuesFor(option.value);
    const all = sourcesFor(option.value);
    if (free.length === 0) return [];
    if (all.length <= 1) {
      return [{ ...option, value: `${option.value}${QUEUE_SEP}${free[0].value}` }];
    }
    return free.map((queue) => ({
      ...option,
      value: `${option.value}${QUEUE_SEP}${queue.value}`,
      label: `${option.label} - ${queueShortName(queue.value, queue.label)} (${queue.available} waiting)`,
      keywords: `${option.keywords} ${queue.label}`,
    }));
  });

  /**
   * Whether this sheet's process is the one that cuts the gating system off.
   *
   * Riser cutting, normally, and it is ticked per process in Settings rather
   * than matched on a name here - shops name their benches differently, and a
   * rule keyed off spelling breaks the first time one is renamed.
   *
   * Only that sheet asks for the weight. Every other bench removes no gating,
   * so a figure typed on one would be runner & riser stock that no casting
   * produced - and the field inviting it on the belt sander sheet was the bug.
   */
  const cutsRunnerRaiser = React.useMemo(
    () =>
      activityTypes.find((t) => t.id === formActivityTypeId)
        ?.cutsRunnerRaiser === true,
    [activityTypes, formActivityTypeId]
  );

  /*
   * A process switched away from riser cutting must not keep its weights.
   *
   * The field is gone from the screen at that point, so a figure left in the
   * draft would be invisible and still submitted - metal booked to stock that
   * nobody could see they had entered. The server refuses it too; this is so
   * the operator never has to be told.
   */
  React.useEffect(() => {
    if (cutsRunnerRaiser) return;
    setLines((current) =>
      current.some((line) => line.runnerRaiserWeight !== "")
        ? current.map((line) => ({ ...line, runnerRaiserWeight: "" }))
        : current
    );
  }, [cutsRunnerRaiser]);

  /*
   * Keep each line pointed at a queue the chosen process can actually work.
   *
   * A line's queue is picked when the part is added. Switching the process
   * afterwards used to leave route lines drawing from the OLD station, and a
   * repair line pointed at a reject pile even once the process had become a
   * station on the route - which that process cannot touch. Anything the new
   * process does not offer is re-pointed at what it does.
   */
  React.useEffect(() => {
    setLines((current) => {
      let changed = false;
      /*
       * Queues already spoken for, so two lines of the same part cannot be
       * re-pointed onto the same pile. Lines that keep their queue claim it
       * first; the rest take what is left, in order.
       */
      const claimed = new Map<string, Set<string>>();
      const claim = (partId: string, source: string) => {
        const set = claimed.get(partId) ?? new Set<string>();
        set.add(source);
        claimed.set(partId, set);
      };
      for (const line of current) {
        if (sourcesFor(line.partId).some((o) => o.value === line.source)) {
          claim(line.partId, line.source);
        }
      }

      const next = current.map((line) => {
        const options = sourcesFor(line.partId);
        // A repair line stays put as long as the bench can still work that
        // pile - which pile a welder is on does not depend on the process name
        if (options.some((o) => o.value === line.source)) return line;
        const free = options.filter(
          (o) => !claimed.get(line.partId)?.has(o.value)
        );
        const resolved = free[0]?.value ?? "";
        if (resolved === line.source) return line;
        if (resolved !== "") claim(line.partId, resolved);
        changed = true;
        return { ...line, source: resolved, returnTo: "" };
      });
      return changed ? next : current;
    });
    // Re-resolve on a process change (or once routes load), not on every
    // count update - a queue's size does not change which queue it is
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [formActivityTypeId, parts]);

  /**
   * Where a repaired piece can rejoin: any station on the part's route.
   *
   * A weld can undo work that has to be redone, or leave the casting ready for
   * a later stage - the bench decides, so every step is offered and the one
   * that rejected it is only the default.
   */
  const returnOptionsFor = React.useCallback(
    (partId: string, source: string) => {
      // Combined piles: each piece goes back to the bench that rejected it,
      // so there is no one answer to ask for
      if (source === COMBINED_REPAIR) return [];
      if (!source.startsWith("REWORK:")) return [];
      const stepId = source.slice("REWORK:".length);
      const part = parts.find((p) => p.id === partId);
      const route = part?.routeSteps ?? [];
      if (!route.some((r) => r.id === stepId)) return [];
      return route;
    },
    [parts]
  );

  const draftTotals = lines.reduce(
    (acc, l) => {
      const done = parseInt(l.partsCompleted) || 0;
      const rej = parseInt(l.partsRejected) || 0;
      return { done: acc.done + done, rejected: acc.rejected + rej };
    },
    { done: 0, rejected: 0 }
  );

  /**
   * Open the editor on one of an employee's jobs, or on a new one.
   *
   * `entry` null means "another job for this employee today": the form starts
   * on their assigned activity with no lines, and saves as a new entry rather
   * than overwriting the one they already have.
   */
  const openEntry = (row: DayRow, entry: DayEntry | null = null) => {
    const items = entry?.items ?? [];
    // Someone else may have moved pieces since the page loaded
    void loadFlow();
    /*
     * What this entry already took from each queue.
     *
     * The queues on screen are AFTER this entry was applied, so re-opening a
     * saved "10 done" would show the station empty and flag the line red -
     * though saving it unchanged moves nothing. Adding its own pieces back
     * gives the figure the operator is actually working against.
     */
    // A saved line already says how its rejects were split - that decision was
    // made at the bench and must not be restated by the default above
    setManualRework(
      new Set(items.filter((i) => i.partsRejected > 0).map((i) => i.partId))
    );
    setOwnTaken(
      new Map(
        items.map((i) => [
          `${i.partId}|${queueKeyOf(i)}`,
          i.partsCompleted,
        ])
      )
    );
    setEditing({ row, entry });
    setFormError(null);
    setPartToAdd("");
    setFormEmployeeId(row.employeeId);
    setFormDate(date);
    /*
     * Which job the form opens on.
     *
     * Editing keeps the entry's own job. Adding starts on the employee's
     * assignment - unless they have already logged that one today, in which
     * case the first job they have NOT done is a better guess than one the
     * save is certain to refuse as a duplicate.
     */
    const alreadyDone = new Set(row.entries.map((e) => e.activityTypeId));
    const firstFree = activityTypes.find((t) => !alreadyDone.has(t.id))?.id;
    setFormActivityTypeId(
      entry?.activityTypeId ??
        (alreadyDone.has(row.activityTypeId)
          ? firstFree ?? row.activityTypeId
          : row.activityTypeId)
    );
    setFormNotes(entry?.notes ?? "");
    setLines(
      items.map((i) => ({
        // A repaired part can appear once per pile, so the part id alone no
        // longer identifies a line
        key: `${i.partId}|${
          i.reworkFromStepId ?? i.rejectFromStepId ?? i.routeStepId ?? ""
        }`,
        partId: i.partId,
        partsCompleted: String(i.partsCompleted),
        partsRejected: i.partsRejected ? String(i.partsRejected) : "",
        rejectedWeight:
          i.rejectedWeight === null ? "" : weightToInput(i.rejectedWeight),
        runnerRaiserWeight:
          i.runnerRaiserWeight === null
            ? ""
            : weightToInput(i.runnerRaiserWeight),
        gradeId: i.gradeId ?? "",
        source: queueKeyOf(i),
        reworkQty: i.reworkQty ? String(i.reworkQty) : "",
        returnTo: i.returnStepId ?? "",
        // Rows the bench adds as they go
        repairSplit: [],
      }))
    );
  };

  const closeEntry = () => {
    setOwnTaken(new Map());
    setManualRework(new Set());
    setEditing(null);
    setLines([]);
    setFormError(null);
    setFormEmployeeId("");
    setFormDate("");
  };

  /**
   * Adds a line for one pile of work.
   *
   * Takes "<partId>|<queue>" - which pile was chosen, not just which part,
   * because a part can stand in two of them at once.
   */
  const addLine = (choice: string) => {
    if (!choice) return;
    const cut = choice.indexOf(QUEUE_SEP);
    const partId = cut === -1 ? choice : choice.slice(0, cut);
    const chosenQueue = cut === -1 ? "" : choice.slice(cut + QUEUE_SEP.length);
    if (!partId) return;
    setLines((current) => {
      /*
       * Read from `current` rather than from the memo, so adding two piles of
       * the same part in quick succession cannot put both lines on one pile -
       * the memo is a render behind.
       */
      const taken = new Set(
        current.filter((l) => l.partId === partId).map((l) => l.source)
      );
      const free = sourcesFor(partId).filter((o) => !taken.has(o.value));
      const source = free.some((o) => o.value === chosenQueue)
        ? chosenQueue
        // The station's own queue by default; repair work is the exception
        : free[0]?.value ?? "";
      if (taken.has(source)) return current;
      return [
        ...current,
        {
          /*
           * Unique whatever happens to the source afterwards.
           *
           * The key used to be part + queue, which collided when a line was
           * re-pointed at another pile and the part was then added again:
           * two lines with one key, and typing in either wrote to both.
           */
          key: `${partId}|${source}|${lineSeq.current++}`,
          partId,
          partsCompleted: "",
          partsRejected: "",
          rejectedWeight: "",
          runnerRaiserWeight: "",
          gradeId: "",
          source,
          reworkQty: "",
          returnTo: "",
          // Rows the bench adds as they go
          repairSplit: [],
        },
      ];
    });
    setPartToAdd("");
  };

  const updateLine = (key: string, patch: Partial<DraftLine>) => {
    setLines((current) =>
      current.map((l) => (l.key === key ? { ...l, ...patch } : l))
    );
  };

  /*
   * Keep "send for repair" level with the rejected count until it is edited.
   *
   * Defaulting the other way - everything to the melt - meant a mis-typed
   * count melted castings that a weld could have saved, and the metal cannot
   * be uncast. Repair is the reversible default; the melt is one edit away.
   */
  React.useEffect(() => {
    setLines((current) => {
      let changed = false;
      const next = current.map((line) => {
        /*
         * A reject pile has nothing to split: every casting in it was turned
         * down at the furnace before this bench saw it. So "rejected" is not a
         * judgement to be entered here, it is the count itself - kept in step
         * rather than typed, because the server refuses anything else and a
         * form that can be filled in wrongly will be.
         */
        if (line.source.startsWith("REJECT:")) {
          return line.partsRejected === line.partsCompleted
            ? line
            : ((changed = true), { ...line, partsRejected: line.partsCompleted });
        }
        if (manualRework.has(line.partId)) return line;
        // A repair line's own failures go to the melt - a piece that could not
        // be saved at the bench does not go back to it
        if (line.source.startsWith("REWORK:")) return line;
        const rejected = parseInt(line.partsRejected) || 0;
        const wanted = rejected > 0 ? String(rejected) : "";
        if (wanted === line.reworkQty) return line;
        changed = true;
        return { ...line, reworkQty: wanted };
      });
      return changed ? next : current;
    });
  }, [lines, manualRework]);

  const removeLine = (key: string) => {
    setLines((current) => current.filter((l) => l.key !== key));
  };

  const handleSave = async () => {
    if (!editing) return;

    if (!formEmployeeId && !editing.row.employeeId) {
      setFormError("Choose the employee this work belongs to");
      return;
    }
    if (!formDate) {
      setFormError("Choose the day this work was done");
      return;
    }
    if (!formActivityTypeId) {
      setFormError("Choose the operation worked");
      return;
    }
    if (lines.length === 0) {
      setFormError("Add at least one part");
      return;
    }
    for (const line of lines) {
      const done = parseInt(line.partsCompleted) || 0;
      const rej = parseInt(line.partsRejected) || 0;
      const part = parts.find((p) => p.id === line.partId);
      if (done <= 0) {
        setFormError(`Enter the parts done for ${part?.partCode ?? "each part"}`);
        return;
      }
      /*
       * A repair line's entries, checked before the round trip.
       *
       * The line's Done and Rejected are the sums of the entries, so the only
       * things that can be wrong are an entry with no process, one that melts
       * more than it handled, or none at all.
       */
      if (line.source === COMBINED_REPAIR) {
        const rows = line.repairSplit ?? [];
        const used = rows.filter(
          (r) => (parseInt(r.count) || 0) > 0 || (parseInt(r.rejected) || 0) > 0
        );
        if (used.length === 0) {
          setFormError(
            `${part?.partCode ?? "That part"}: add what was repaired and where it goes`
          );
          return;
        }
        for (const r of used) {
          const handled = parseInt(r.count) || 0;
          const melted = parseInt(r.rejected) || 0;
          if (melted > handled) {
            setFormError(
              `${part?.partCode ?? "That part"}: one entry melts ${melted} of ${handled} - more than it handled`
            );
            return;
          }
          if (handled - melted > 0 && !r.stepId) {
            setFormError(
              `${part?.partCode ?? "That part"}: choose where each repaired entry goes`
            );
            return;
          }
        }
      }

      if (rej > done) {
        setFormError(
          `Rejected cannot exceed parts done for ${part?.partCode ?? "a part"}`
        );
        return;
      }
      /*
       * Melted pieces are stock being created, so they are weighed.
       *
       * Falling back to count x nominal weight was fine while this was only a
       * figure on a report; it is inventory now, and a reject is often a
       * part-filled pour or already broken up.
       */
      const melting = Math.max(0, rej - (parseInt(line.reworkQty) || 0));
      if (melting > 0 && line.rejectedWeight.trim() === "") {
        setFormError(
          `Weigh the ${melting} piece${melting === 1 ? "" : "s"} of ${part?.partCode ?? "that part"} going to the melt - that weight is what goes into stock`
        );
        return;
      }
    }

    setIsSaving(true);
    setFormError(null);

    const payload = {
      // The admin's overrides where they exist; the row and the page otherwise
      employeeId: formEmployeeId || editing.row.employeeId,
      activityTypeId: formActivityTypeId,
      date: formDate || date,
      notes: formNotes,
      items: lines.map((l) => ({
        partId: l.partId,
        partsCompleted: parseInt(l.partsCompleted) || 0,
        partsRejected: parseInt(l.partsRejected) || 0,
        // Blank is sent as null, which tells the API to keep using the count
        // times the part weight rather than booking nothing
        rejectedWeight:
          l.rejectedWeight.trim() === ""
            ? null
            : parseWeightInput(l.rejectedWeight),
        /*
         * Blank is null, not 0: nobody weighed a runner on this line, which is
         * not the same as having weighed one and read nothing.
         *
         * Null outright on a process that cuts no gating - the field is not on
         * screen there, so anything still in the draft was never seen.
         */
        runnerRaiserWeight:
          !cutsRunnerRaiser || l.runnerRaiserWeight.trim() === ""
            ? null
            : parseWeightInput(l.runnerRaiserWeight),
        /*
         * How the welder divided a combined repair across the queues.
         *
         * Two rows naming the same station are added together: the server
         * stores one row per queue and destination, so sending the same
         * pieces to the same place twice is the same pieces twice.
         */
        repairSplit:
          l.source === COMBINED_REPAIR
            ? (l.repairSplit ?? [])
                .map((r) => ({
                  routeStepId: r.stepId,
                  count: parseInt(r.count) || 0,
                  rejected: parseInt(r.rejected) || 0,
                }))
                .filter((r) => r.count > 0)
            : [],
        /*
         * Which alloy this line's scrap belongs to.
         *
         * Blank means the bench did not override it, and the server uses the
         * grade of the last heat that poured the part - the metal's grade, not
         * the drawing's.
         */
        gradeId: l.gradeId || null,
        source: l.source || null,
        reworkQty: parseInt(l.reworkQty) || 0,
        returnTo: l.returnTo || null,
      })),
    };

    try {
      // A row that already has an entry is edited; a fresh one is created
      const res = await fetch("/api/fettling", {
        method: editing.entry ? "PUT" : "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(
          editing.entry
            ? { ...payload, id: editing.entry.activityId }
            : payload
        ),
      });
      const result = await res.json();
      if (result.success) {
        /*
         * An entry moved to another day leaves this sheet, so the page follows
         * it. Saving and watching the row vanish with no explanation is how
         * somebody concludes the save failed and types it again.
         */
        const movedTo = formDate && formDate !== date ? formDate : null;
        if (movedTo) setDate(movedTo);
        // The sheet AND the queues - saving moved pieces between stations
        await refreshAll();
        announcePiecesChanged();
        closeEntry();
      } else {
        setFormError(result.error || "Failed to save");
      }
    } catch {
      setFormError("Failed to save");
    } finally {
      setIsSaving(false);
    }
  };

  const handleDelete = async () => {
    if (!removing) return;
    setIsSaving(true);
    try {
      const res = await fetch(`/api/fettling?id=${removing.entry.activityId}`, {
        method: "DELETE",
      });
      const result = await res.json();
      if (result.success) {
        await refreshAll();
        announcePiecesChanged();
      } else {
        setError(result.error || "Failed to remove the entry");
      }
    } catch {
      setError("Failed to remove the entry");
    } finally {
      setRemoving(null);
      setIsSaving(false);
    }
  };

  if (isPageLoading && !sheet) {
    return (
      <div className="flex h-96 items-center justify-center">
        <Loader2 className="h-8 w-8 animate-spin text-[var(--primary)]" />
      </div>
    );
  }

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold text-[var(--foreground)]">
            Fettling Shop
          </h1>
          <p className="text-[var(--muted-foreground)]">
            What each employee finished, broken down by part
          </p>
        </div>

        {/* Day picker */}
        <div className="flex items-center gap-2">
          <Button
            variant="outline"
            size="icon"
            title="Previous day"
            onClick={() => setDate(shiftDate(date, -1))}
          >
            <ChevronLeft className="h-4 w-4" />
          </Button>
          <Input
            type="date"
            value={date}
            max={todayISO()}
            onChange={(e) => setDate(e.target.value || todayISO())}
            className="w-44"
          />
          <Button
            variant="outline"
            size="icon"
            title="Next day"
            disabled={date >= todayISO()}
            onClick={() => setDate(shiftDate(date, 1))}
          >
            <ChevronRight className="h-4 w-4" />
          </Button>
          {date !== todayISO() && (
            <Button variant="ghost" size="sm" onClick={() => setDate(todayISO())}>
              Today
            </Button>
          )}
        </div>
      </div>

      {error && (
        <div className="flex items-start gap-2 rounded-lg border border-[var(--error)]/30 bg-red-50 p-3 text-sm text-[var(--error)]">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
          <span>{error}</span>
        </div>
      )}

      {sheet && !sheet.editable && (
        <div className="flex items-start gap-2 rounded-lg border border-amber-300 bg-amber-50 p-3 text-sm text-amber-800">
          <Lock className="mt-0.5 h-4 w-4 shrink-0" />
          <span>
            {/* Say which days ARE open, not just that this one is shut -
                otherwise the next click is another locked day */}
            This day is closed for editing. You can record today and
            yesterday; ask an admin to change anything older. What was
            recorded here is still visible.
          </span>
        </div>
      )}

      {/* Summary */}
      <div className="grid grid-cols-1 gap-4 md:grid-cols-2 lg:grid-cols-4">
        <StatCard
          title={sheet?.isToday ? "Today's Total" : "Day Total"}
          value={(sheet?.totalParts ?? 0).toLocaleString("en-IN")}
          icon={Package}
          description="parts handled"
        />
        <StatCard
          title="Accepted"
          value={(sheet?.totalAccepted ?? 0).toLocaleString("en-IN")}
          icon={CheckCircle2}
          iconClassName="bg-green-100"
          description={
            sheet && sheet.totalParts > 0
              ? `${((sheet.totalAccepted / sheet.totalParts) * 100).toFixed(1)}% of parts handled`
              : "parts passed inspection"
          }
        />
        <StatCard
          title="Rejected"
          value={(sheet?.totalRejected ?? 0).toLocaleString("en-IN")}
          icon={XCircle}
          iconClassName="bg-red-100"
          description={
            sheet && sheet.totalParts > 0
              ? `${((sheet.totalRejected / sheet.totalParts) * 100).toFixed(1)}% rejection rate`
              : "parts failed inspection"
          }
        />
        <StatCard
          title="Employees Recorded"
          value={`${recorded.length} / ${sheet?.rows.length ?? 0}`}
          icon={Users}
          description={formatDate(new Date(date))}
        />
      </div>

      {/* Recorded */}
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <ClipboardList className="h-5 w-5 text-[var(--primary)]" />
            Recorded ({recorded.length})
          </CardTitle>
        </CardHeader>
        <CardContent>
          {recorded.length === 0 ? (
            <EmptyState
              icon={ClipboardList}
              title="Nothing recorded for this day"
              description={
                editable
                  ? "Pick an employee below to record what they finished."
                  : "No fettling work was entered for this day."
              }
            />
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full">
                <thead>
                  <tr className="border-b border-[var(--border)]">
                    <th className="px-4 py-3 text-left text-sm font-semibold">
                      Employee
                    </th>
                    <th className="px-4 py-3 text-left text-sm font-semibold">
                      Operation
                    </th>
                    <th className="px-4 py-3 text-left text-sm font-semibold">
                      Parts
                    </th>
                    <th className="px-4 py-3 text-left text-sm font-semibold">
                      Done
                    </th>
                    <th className="px-4 py-3 text-left text-sm font-semibold">
                      Rejected
                    </th>
                    <th className="px-4 py-3 text-left text-sm font-semibold">
                      Accepted
                    </th>
                    <th className="px-4 py-3 text-left text-sm font-semibold">
                      Actions
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {recorded.map((row) => {
                    const done = row.partsCompleted ?? 0;
                    const rejected = row.partsRejected ?? 0;
                    return (
                      <React.Fragment key={row.employeeId}>
                        {/*
                          * The employee's day, then a line per job.
                          *
                          * Grouped rather than one flat row per job: the
                          * question asked of this sheet is "what did Ramesh do
                          * today", and repeating his name down the page makes
                          * the answer harder to read, not easier.
                          */}
                        <tr className="border-b border-[var(--border)] bg-[var(--muted)]/60">
                          <td className="px-4 py-2.5" colSpan={3}>
                            <div className="flex items-center gap-2">
                              <span className="rounded bg-[var(--card)] px-1.5 py-0.5 font-mono text-xs">
                                {row.employeeCode}
                              </span>
                              <span className="font-semibold">{row.name}</span>
                              <span className="text-xs text-[var(--muted-foreground)]">
                                {row.entries.length === 1
                                  ? "1 job"
                                  : `${row.entries.length} jobs`}
                              </span>
                            </div>
                          </td>
                          <td className="px-4 py-2.5 font-semibold">
                            {done.toLocaleString("en-IN")}
                          </td>
                          <td
                            className={`px-4 py-2.5 font-semibold ${
                              rejected > 0
                                ? "text-red-600"
                                : "text-[var(--muted-foreground)]"
                            }`}
                          >
                            {rejected.toLocaleString("en-IN")}
                          </td>
                          <td className="px-4 py-2.5 font-semibold text-green-700">
                            {(done - rejected).toLocaleString("en-IN")}
                          </td>
                          <td className="px-4 py-2.5">
                            {editable && (
                              <Button
                                variant="ghost"
                                size="sm"
                                title={`Record another job for ${row.name} today`}
                                onClick={() => openEntry(row, null)}
                              >
                                <Plus className="mr-1 h-4 w-4" />
                                Add activity
                              </Button>
                            )}
                          </td>
                        </tr>

                        {row.entries.map((entry) => (
                          <tr
                            key={entry.activityId}
                            className="border-b border-[var(--border)] hover:bg-[var(--muted)]"
                          >
                            <td className="px-4 py-3" />
                            <td className="px-4 py-3">
                              <Badge variant="info">{entry.activityTypeName}</Badge>
                            </td>
                            <td className="px-4 py-3">
                              {/* The part codes themselves, so the common
                                  question - what did they work on - needs no
                                  extra click */}
                              <div className="flex flex-wrap gap-1">
                                {entry.items.map((i) => (
                                  <span
                                    key={i.id}
                                    title={`${i.part.name}: ${i.partsCompleted} done`}
                                    className="rounded bg-[var(--accent)] px-1.5 py-0.5 font-mono text-xs text-[var(--primary-dark)]"
                                  >
                                    {i.part.partCode}
                                  </span>
                                ))}
                                {entry.items.length === 0 && (
                                  <span className="text-sm text-[var(--muted-foreground)]">
                                    no breakdown
                                  </span>
                                )}
                              </div>
                            </td>
                            <td className="px-4 py-3 font-medium">
                              {entry.partsCompleted.toLocaleString("en-IN")}
                            </td>
                            <td
                              className={`px-4 py-3 ${
                                entry.partsRejected > 0
                                  ? "font-medium text-red-600"
                                  : "text-[var(--muted-foreground)]"
                              }`}
                            >
                              {entry.partsRejected.toLocaleString("en-IN")}
                            </td>
                            <td className="px-4 py-3 font-semibold text-green-700">
                              {(
                                entry.partsCompleted - entry.partsRejected
                              ).toLocaleString("en-IN")}
                            </td>
                            <td className="px-4 py-3">
                              <div className="flex items-center gap-1">
                                <Button
                                  variant="ghost"
                                  size="icon"
                                  title="View this entry"
                                  className="-ml-3"
                                  onClick={() => setViewing({ row, entry })}
                                >
                                  <Eye className="h-4 w-4" />
                                </Button>
                                {editable && (
                                  <>
                                    <Button
                                      variant="ghost"
                                      size="icon"
                                      title="Edit this entry"
                                      onClick={() => openEntry(row, entry)}
                                    >
                                      <Pencil className="h-4 w-4" />
                                    </Button>
                                    <Button
                                      variant="ghost"
                                      size="icon"
                                      title="Remove this entry"
                                      onClick={() => setRemoving({ row, entry })}
                                    >
                                      <Trash2 className="h-4 w-4 text-[var(--error)]" />
                                    </Button>
                                  </>
                                )}
                              </div>
                            </td>
                          </tr>
                        ))}
                      </React.Fragment>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </CardContent>
      </Card>

      {/* Not yet recorded */}
      {editable && pending.length > 0 && (
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <Users className="h-5 w-5 text-[var(--muted-foreground)]" />
              Not recorded yet ({pending.length})
            </CardTitle>
          </CardHeader>
          <CardContent>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
              {pending.map((row) => (
                <button
                  key={row.employeeId}
                  type="button"
                  onClick={() => openEntry(row)}
                  className="flex cursor-pointer items-center justify-between gap-3 rounded-lg border border-[var(--border)] p-3 text-left transition-colors hover:border-[var(--primary)]/50 hover:bg-[var(--muted)]"
                >
                  <span className="min-w-0">
                    <span className="block truncate font-medium">{row.name}</span>
                    <span className="block text-xs text-[var(--muted-foreground)]">
                      {row.employeeCode} &middot; {row.activityTypeName}
                    </span>
                  </span>
                  <Plus className="h-4 w-4 shrink-0 text-[var(--primary)]" />
                </button>
              ))}
            </div>
          </CardContent>
        </Card>
      )}

      {/* ------------------------------------------------ add / edit popup */}
      <Modal
        isOpen={editing !== null}
        onClose={closeEntry}
        title={editing?.entry ? "Edit Entry" : "Record Fettling Work"}
        description={
          editing
            ? `${editing.row.name} (${editing.row.employeeCode}) - ${formatDate(new Date(date))}`
            : ""
        }
        size="lg"
      >
        <div className="space-y-5">
          {/*
            * Whose work, which day, which job.
            *
            * The first two are an admin's to change: a sheet with the wrong
            * name or the wrong date on it is a label mistake, and correcting
            * it by deleting and retyping reverses every piece movement and
            * re-books the scrap. Moving the entry touches neither - the
            * pieces belong to the parts and the stations.
            */}
          {isAdmin ? (
            <div className="grid gap-3 sm:grid-cols-3">
              <Select
                label="Employee"
                options={(sheet?.rows ?? []).map((r) => ({
                  value: r.employeeId,
                  label: `${r.name} (${r.employeeCode})`,
                }))}
                value={formEmployeeId}
                onChange={setFormEmployeeId}
                placeholder="Choose the employee"
                className="h-12"
              />
              <Input
                label="Date it was worked"
                type="date"
                value={formDate}
                onChange={(e) => setFormDate(e.target.value)}
                className="h-12"
                helperText={
                  formDate && formDate !== date
                    ? "The sheet will move to this day"
                    : undefined
                }
              />
              <Select
                label="Operation"
                options={operationOptions}
                value={formActivityTypeId}
                onChange={setFormActivityTypeId}
                placeholder="Choose the operation worked"
                className="h-12"
              />
            </div>
          ) : (
            <Select
              label="Operation"
              options={operationOptions}
              value={formActivityTypeId}
              onChange={setFormActivityTypeId}
              placeholder="Choose the operation worked"
              className="h-12"
            />
          )}

          {/* Parts worked - several per shift, so they are added as lines */}
          <div className="rounded-lg border border-[var(--primary)]/20 bg-[var(--accent)] p-4">
            <h4 className="mb-3 font-medium text-[var(--foreground)]">
              Parts Worked
            </h4>

            {/*
              * Typed into rather than scrolled.
              *
              * The bench works from a drawing with the code on it, and a
              * native drop-down cannot be searched - so finding the part meant
              * scrolling a list of hundreds to match a code already in hand.
              * Nothing is accepted that was not chosen from the list, so a
              * mistyped code still cannot become a line.
              */}
            <SearchSelect
              label="Add a part"
              options={availablePartOptions}
              value={partToAdd}
              onChange={addLine}
              placeholder={
                availablePartOptions.length === 0
                  ? "All parts added"
                  : "Search by part code or name"
              }
              noOptionsMessage="All parts added"
              emptyMessage="No part matches that code or name"
              className="h-12"
            />

            {lines.length === 0 ? (
              <p className="mt-3 text-sm text-[var(--muted-foreground)]">
                No parts yet. Add at least one to record this day.
              </p>
            ) : (
              <div className="mt-4 space-y-3">
                {lines.map((line) => {
                  const part = parts.find((p) => p.id === line.partId);
                  const done = parseInt(line.partsCompleted) || 0;
                  const rej = parseInt(line.partsRejected) || 0;
                  const over = rej > done;
                  const sources = sourcesFor(line.partId);
                  const chosen = sources.find((o) => o.value === line.source);
                  const isRepair = line.source.startsWith("REWORK:");
                  /*
                   * Working the castings the furnace rejected, rather than the
                   * station's own queue. Nothing here can pass: these pieces
                   * were turned down before the bench saw them, and the work
                   * is what makes them meltable.
                   */
                  const isRejectPile = line.source.startsWith("REJECT:");
                  // However many are in whichever queue this draws from
                  // Edit-aware: includes what this entry already took
                  const waiting = chosen?.available ?? 0;
                  /*
                   * The two piles of this part at this station, when there are
                   * two - the station's own queue and the castings the furnace
                   * turned down. Null at a bench that judges nothing, which is
                   * every bench but decoring.
                   */
                  const goodPile = sources.find((o) => o.value.startsWith("STEP:"));
                  const rejectPile = sources.find((o) => o.value.startsWith("REJECT:"));
                  const bothPiles =
                    goodPile &&
                    rejectPile &&
                    // A repair line draws from neither of them, so the pair
                    // would only be noise on it
                    (line.source === goodPile.value ||
                      line.source === rejectPile.value)
                      ? { good: goodPile, rejects: rejectPile }
                      : null;
                  const stationName = goodPile
                    ? part?.routeSteps?.find(
                        (r) => `STEP:${r.id}` === goodPile.value
                      )?.activityType.name
                    : undefined;
                  /** The tray this line is NOT counting. */
                  const otherPile = bothPiles
                    ? isRejectPile
                      ? bothPiles.good
                      : bothPiles.rejects
                    : null;
                  /** Whether that other tray is already a line of its own. */
                  const otherPileOnSheet =
                    !!otherPile &&
                    lines.some(
                      (other) =>
                        other.partId === line.partId &&
                        other.key !== line.key &&
                        other.source === otherPile.value
                    );
                  // The server refuses this; saying so here saves the trip
                  const overQueue = done > waiting;
                  const toRepair = parseInt(line.reworkQty) || 0;
                  const toMelt = Math.max(0, rej - toRepair);
                  const returnOptions = returnOptionsFor(line.partId, line.source);
                  /*
                   * What one of these castings weighs on its way to the melt.
                   *
                   * A casting keeps its gating until riser cutting takes it
                   * off, so one turned down at decoring is a whole mould-full
                   * - the pouring weight, not the finished weight. Reading the
                   * finished weight there understated the scrap by the entire
                   * runner system: 1.60 kg booked for a casting that is 2.30
                   * kg of metal.
                   *
                   * Past riser cutting it is the casting alone, because the
                   * gating has already been weighed onto the runner & riser
                   * line and counting it twice would invent metal.
                   */
                  const gatingStillOn = (() => {
                    const steps = part?.routeSteps ?? [];
                    const cutAt = steps.find(
                      (r) => r.activityType.cutsRunnerRaiser
                    );
                    // Nothing on this route ever takes the gating off, so a
                    // casting rejected anywhere on it is a whole mould-full
                    if (!cutAt) return true;
                    const here = steps.find(
                      (r) =>
                        `STEP:${r.id}` === line.source ||
                        `REJECT:${r.id}` === line.source ||
                        `REWORK:${r.id}` === line.source
                    );
                    /*
                     * Station unknown - a repair line taken off a bench, say.
                     * A casting only reaches a repair bench by coming through
                     * the route, riser cutting included, so its gating is
                     * already off and already weighed.
                     */
                    if (!here) return false;
                    // Still on only while riser cutting is yet to come
                    return cutAt.sequence > here.sequence;
                  })();
                  // Only melted pieces are scrap metal - one on the repair
                  // bench is still a casting
                  const meltWeight = part
                    ? meltWeightOf(
                        {
                          weightPerPiece: part.weightPerPiece,
                          pouringWeight: part.pouringWeight ?? null,
                        },
                        gatingStillOn
                      )
                    : 0;
                  const calculated = toMelt * meltWeight;
                  /*
                   * What the runners off this line's castings should weigh.
                   *
                   * The gating is poured with the casting and cut off again,
                   * so one casting's worth is the mould's weight less the
                   * finished part's - the same difference lib/parts.ts works
                   * out everywhere else, rather than a second opinion about it
                   * here. Null when nobody recorded a pouring weight for the
                   * part, and then nothing is suggested: a guess printed in
                   * the same place as a real figure is worse than a blank.
                   */
                  const runnerPerPiece = part
                    ? expectedScrapOf({
                        weightPerPiece: part.weightPerPiece,
                        // Absent and null mean the same thing here: no figure
                        pouringWeight: part.pouringWeight ?? null,
                      })
                    : null;
                  const runnerExpected =
                    runnerPerPiece !== null && done > 0 ? runnerPerPiece * done : null;
                  // What whole castings would weigh. Offered as the placeholder
                  // so the operator sees the figure their entry replaces.

                  return (
                    <div
                      key={line.key}
                      className="rounded-lg border border-[var(--border)] bg-[var(--background)] p-3"
                    >
                      <div className="mb-2 flex items-center justify-between gap-2">
                        <span className="min-w-0">
                          <span className="rounded bg-[var(--muted)] px-1.5 py-0.5 font-mono text-xs">
                            {part?.partCode}
                          </span>
                          <span className="ml-2 text-sm font-medium">
                            {part?.name}
                          </span>
                          {/* The queue at this station. These are the same
                              pieces the previous station passed on - not new
                              ones, which is what used to get double counted. */}
                          <span
                            className={`ml-2 rounded px-1.5 py-0.5 text-xs ${
                              waiting > 0
                                ? "bg-blue-50 text-blue-700"
                                : "bg-amber-50 text-amber-700"
                            }`}
                          >
                            {waiting} waiting
                          </span>
                          {/* Where this queue came from and when it last
                              moved. "7 waiting" alone does not say whether
                              they arrived this morning or have been sitting
                              a fortnight, and the bench before this one is
                              the first place to ask when nothing is moving. */}
                          {!isRepair && queueNoteFor(line.partId, line.source) && (
                            <span className="ml-2 text-xs text-[var(--muted-foreground)]">
                              {queueNoteFor(line.partId, line.source)}
                            </span>
                          )}
                        </span>
                        <Button
                          variant="ghost"
                          size="icon"
                          title="Remove this part"
                          onClick={() => removeLine(line.key)}
                        >
                          <X className="h-4 w-4" />
                        </Button>
                      </div>

                      {/* Where the repair pieces came from, as a statement.
                          The breakdown used to ride on the queue dropdown's
                          label - and that dropdown is hidden when there is
                          only one choice, which is every welder's case now the
                          piles are combined. So "7 waiting" was all they saw,
                          with no way to know 4 failed at one bench and 3 at
                          another. Read-only: the split is the ledger's answer,
                          not something to type over. */}
                      {isRepair && pilesFor(line.partId).length > 0 && (
                        <div className="mb-3 rounded-lg border border-amber-200 bg-amber-50 p-2.5">
                          <p className="text-xs font-medium text-amber-900">
                            These{" "}
                            {pilesFor(line.partId).reduce((t, p) => t + p.available, 0)}{" "}
                            pieces were rejected at:
                          </p>
                          <ul className="mt-1 space-y-0.5">
                            {pilesFor(line.partId).map((pile) => (
                              <li
                                key={pile.step.id}
                                className="flex items-center justify-between text-xs text-amber-800"
                              >
                                <span>
                                  {pile.step.sequence}. {pile.step.activityType.name}
                                </span>
                                <span className="font-semibold">{pile.available}</span>
                              </li>
                            ))}
                          </ul>
                        </div>
                      )}

                      {/* What this pile is, in a sentence. Two trays of the
                          same part stand at a decoring bench and they are not
                          interchangeable: one is going down the route, the
                          other is going to the furnace. Which one was worked
                          decides where the pieces go, so it is worth stating
                          rather than leaving to the queue dropdown's label. */}
                      {isRejectPile && (
                        <div className="mb-3 rounded-lg border border-amber-200 bg-amber-50 p-2.5">
                          <p className="text-xs font-medium text-amber-900">
                            These castings were rejected at the furnace
                          </p>
                          <p className="mt-1 text-xs text-amber-800">
                            They still have their cores in them, so they cannot
                            be melted until they are decored. None of them
                            rejoins the route - once decored they go to the
                            melt, or to the repair bench if a weld can save
                            one.
                          </p>
                          {/*
                            * Where this weight used to be asked for.
                            *
                            * It was the "Rejected Part Scrap" box on Complete
                            * Batch, which asked the furnace for the weight of
                            * castings nobody could judge yet - the sand was
                            * still in them. It is weighed here instead, as
                            * they are decored, and it is the same figure going
                            * to the same stock line. Worth saying, because
                            * somebody who used to type it on the batch needs
                            * to know it has not been dropped.
                            */}
                          <p className="mt-1 text-xs text-amber-800">
                            Their weight is the batch&apos;s rejected-part
                            scrap. It is entered below and added to
                            rejected-part stock from here, which is why the
                            batch no longer asks for it when it is closed.
                          </p>
                        </div>
                      )}

                      {/*
                        * Both piles of this part, side by side.
                        *
                        * A decoring bench has two trays of the same casting
                        * standing at it and has to decore every piece in both
                        * - the accepted ones to send on down the route, the
                        * rejected ones before they can be melted. The line
                        * being filled in only counts one of them, so the other
                        * is stated here: without it the bench sees "7 waiting"
                        * and has no way to know the other 3 are theirs too.
                        *
                        * Only where there really are two. A part standing in
                        * one queue says nothing, which is every part at every
                        * bench that does not judge castings.
                        *
                        * Above the "Working on" picker, not below it: this is
                        * what that choice is between, so it has to be read
                        * before the choice is made rather than explaining it
                        * afterwards.
                        */}
                      {bothPiles && (
                        <div className="mb-3 rounded-lg border border-[var(--border)] bg-[var(--muted)] p-2.5">
                          <p className="mb-1.5 text-xs font-medium text-[var(--foreground)]">
                            Waiting at {stationName ?? "this bench"} - both need
                            decoring
                          </p>
                          <div className="grid grid-cols-2 gap-2">
                            {[
                              { pile: bothPiles.good, name: "Accepted", after: "carry on down the route" },
                              { pile: bothPiles.rejects, name: "Rejected", after: "go to the melt" },
                            ].map(({ pile, name, after }) => {
                              const here = pile.value === line.source;
                              return (
                                <div
                                  key={pile.value}
                                  className={`rounded-md border p-2 ${
                                    here
                                      ? "border-[var(--primary)] bg-[var(--background)]"
                                      : "border-transparent"
                                  }`}
                                >
                                  <p className="text-xs text-[var(--muted-foreground)]">
                                    {name}
                                    {here && " - counting these"}
                                  </p>
                                  <p className="text-sm font-semibold text-[var(--foreground)]">
                                    {pile.available} waiting
                                  </p>
                                  <p className="text-xs text-[var(--muted-foreground)]">
                                    then {after}
                                  </p>
                                </div>
                              );
                            })}
                          </div>
                          {/* The other tray is a second line, not a bigger
                              number on this one - they are counted apart */}
                          {!otherPileOnSheet && (
                            <p className="mt-1.5 text-xs text-[var(--muted-foreground)]">
                              The {isRejectPile ? "accepted" : "rejected"} ones
                              are a line of their own - add them from the list
                              above to record that work too.
                            </p>
                          )}
                        </div>
                      )}

                      {/*
                        * Which queue this work draws from. Repair work comes
                        * off another station's reject pile, not this one's
                        * queue, so it has to be named rather than assumed.
                        *
                        * A pile another line of this part is already on is
                        * left out: two lines on one pile are the same work
                        * counted twice, and the server refuses it anyway.
                        */}
                      {sources.length > 1 && (
                        <div className="mb-3">
                          <Select
                            label="Working on"
                            options={sources
                              .filter(
                                (o) =>
                                  o.value === line.source ||
                                  !lines.some(
                                    (other) =>
                                      other.key !== line.key &&
                                      other.partId === line.partId &&
                                      other.source === o.value
                                  )
                              )
                              .map((o) => ({
                                value: o.value,
                                label: o.label,
                              }))}
                            value={line.source}
                            onChange={(value) =>
                              updateLine(line.key, {
                                source: value,
                                // The return step belongs to the old queue
                                returnTo: "",
                                // Nothing said yet: the server divides oldest station first
                                repairSplit: [],
                              })
                            }
                          />
                        </div>
                      )}

                      {/*
                        * The line's own counts, for every bench except repair.
                        *
                        * A repair line carries them on each entry instead -
                        * the bench works a tray a handful at a time and each
                        * handful has its own destination - and the line's
                        * figures are the sums of those. Showing a second,
                        * typable Done here would be two sources of truth for
                        * the same number.
                        */}
                      {!isRepair && (
                      <div
                        className={`grid gap-3 ${
                          isRejectPile ? "grid-cols-2" : "grid-cols-3"
                        }`}
                      >
                        <Input
                          label={isRejectPile ? "Decored" : "Done"}
                          type="number"
                          min="0"
                          placeholder="0"
                          error={
                            overQueue
                              ? waiting === 0
                                ? "None waiting here"
                                : `Only ${waiting} waiting`
                              : undefined
                          }
                          value={line.partsCompleted}
                          onChange={(e) =>
                            updateLine(line.key, {
                              partsCompleted: e.target.value,
                            })
                          }
                        />
                        {/*
                          * A reject pile has nothing to judge and nothing to
                          * accept. Every casting in it was turned down at the
                          * furnace, so "rejected" is the same number as
                          * "decored" - shown, not asked for, and an Accepted
                          * box of 0 beside it would read as a day's failure
                          * rather than a day's work.
                          */}
                        {isRejectPile ? (
                          <div>
                            <span className="mb-1.5 block text-sm font-medium text-[var(--foreground)]">
                              Already rejected
                            </span>
                            <div className="flex h-10 items-center rounded-lg border border-[var(--border)] bg-[var(--muted)] px-3 font-semibold text-amber-700">
                              {done.toLocaleString("en-IN")}
                            </div>
                          </div>
                        ) : (
                          <>
                            <Input
                              label="Rejected"
                              type="number"
                              min="0"
                              placeholder="0"
                              error={over ? "Over parts done" : undefined}
                              value={line.partsRejected}
                              onChange={(e) =>
                                updateLine(line.key, {
                                  partsRejected: e.target.value,
                                })
                              }
                            />
                            {/* Accepted is shown, never typed - it is the
                                difference, so it cannot be entered wrong */}
                            <div>
                              <span className="mb-1.5 block text-sm font-medium text-[var(--foreground)]">
                                Accepted
                              </span>
                              <div className="flex h-10 items-center rounded-lg border border-[var(--border)] bg-[var(--muted)] px-3 font-semibold text-green-700">
                                {Math.max(0, done - rej).toLocaleString("en-IN")}
                              </div>
                            </div>
                          </>
                        )}
                      </div>
                      )}

                      {/*
                        * One entry per batch of repaired pieces: how many were
                        * handled, how many could not be saved, and where the
                        * rest go.
                        *
                        * The bench works a tray a few at a time and each
                        * handful has its own answer - "3 done, 1 to the melt,
                        * the other 2 to riser cutting" - so the counts belong
                        * ON the entry rather than once at the top with a
                        * separate list of destinations underneath. Accepted is
                        * the difference and is never typed.
                        *
                        * The line's own Done and Rejected are the sums of
                        * these, kept in step as they are typed, so everything
                        * downstream - the weights, the day's totals - reads
                        * the same figures it always did.
                        */}
                      {isRepair && pilesFor(line.partId).length > 0 && (() => {
                        const route =
                          parts.find((p) => p.id === line.partId)?.routeSteps ?? [];
                        const rows = line.repairSplit ?? [];
                        const waiting = pilesFor(line.partId).reduce(
                          (t, p) => t + p.available,
                          0
                        );
                        const num = (v: string) => parseInt(v) || 0;
                        const handled = rows.reduce((t, r) => t + num(r.count), 0);
                        const melted = rows.reduce((t, r) => t + num(r.rejected), 0);
                        /*
                         * Writing the sums onto the line as the rows change
                         * keeps one source of truth: the rows. Done and
                         * Rejected are not typed on a repair line at all.
                         */
                        const setRows = (
                          next: Array<{ count: string; rejected: string; stepId: string }>
                        ) =>
                          updateLine(line.key, {
                            repairSplit: next,
                            partsCompleted: String(
                              next.reduce((t, r) => t + num(r.count), 0)
                            ),
                            partsRejected: String(
                              next.reduce((t, r) => t + num(r.rejected), 0)
                            ),
                          });
                        return (
                          <div className="mt-3 rounded-lg border border-[var(--border)] bg-[var(--card)] p-4">
                            <div className="mb-3 flex flex-wrap items-baseline justify-between gap-2">
                              <p className="text-sm font-semibold text-[var(--foreground)]">
                                What was repaired, and where it goes
                              </p>
                              <p className="text-xs text-[var(--muted-foreground)]">
                                {handled} of {waiting} waiting
                              </p>
                            </div>

                            {rows.length === 0 && (
                              <p className="mb-3 text-xs text-[var(--muted-foreground)]">
                                Add an entry for each handful you worked - how
                                many, how many could not be saved, and where the
                                rest go.
                              </p>
                            )}

                            {rows.length > 0 && (
                              <div className="space-y-3">
                                {rows.map((row, idx) => {
                                  const accepted = Math.max(
                                    0,
                                    num(row.count) - num(row.rejected)
                                  );
                                  const over = num(row.rejected) > num(row.count);
                                  const edit = (patch: Partial<typeof row>) =>
                                    setRows(
                                      rows.map((r, i) => (i === idx ? { ...r, ...patch } : r))
                                    );
                                  return (
                                    <div
                                      key={idx}
                                      className="rounded-lg border border-[var(--border)] bg-[var(--background)] p-3"
                                    >
                                      <div className="mb-2 flex items-center justify-between">
                                        <span className="text-xs font-medium uppercase tracking-wide text-[var(--muted-foreground)]">
                                          Entry {idx + 1}
                                        </span>
                                        <button
                                          type="button"
                                          aria-label={`Remove entry ${idx + 1}`}
                                          title="Remove"
                                          onClick={() =>
                                            setRows(rows.filter((_, i) => i !== idx))
                                          }
                                          className="flex h-7 w-7 items-center justify-center rounded-md text-[var(--muted-foreground)] hover:bg-[var(--muted)] hover:text-[var(--error)]"
                                        >
                                          <X className="h-4 w-4" />
                                        </button>
                                      </div>

                                      {/* Two to a row: the pair that is typed,
                                          then the pair that follows from it */}
                                      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                                        <Input
                                          label="Done"
                                          type="number"
                                          min="0"
                                          placeholder="0"
                                          aria-label="Pieces handled"
                                          value={row.count}
                                          onChange={(e) => edit({ count: e.target.value })}
                                        />
                                        <Input
                                          label="Rejected"
                                          type="number"
                                          min="0"
                                          placeholder="0"
                                          aria-label="Could not be saved"
                                          error={over ? "More than done" : undefined}
                                          value={row.rejected}
                                          onChange={(e) => edit({ rejected: e.target.value })}
                                        />
                                        {/* Accepted is the difference, so it
                                            cannot be entered wrong */}
                                        <div>
                                          <span className="mb-1.5 block text-sm font-medium text-[var(--foreground)]">
                                            Accepted
                                          </span>
                                          <div className="flex h-10 items-center rounded-lg border border-[var(--border)] bg-[var(--muted)] px-3 font-semibold text-green-700">
                                            {accepted}
                                          </div>
                                        </div>
                                        <div>
                                          <span className="mb-1.5 block text-sm font-medium text-[var(--foreground)]">
                                            Goes to
                                          </span>
                                          <select
                                            aria-label="Which process"
                                            value={row.stepId}
                                            onChange={(e) => edit({ stepId: e.target.value })}
                                            disabled={accepted === 0}
                                            className="h-10 w-full rounded-lg border border-[var(--border)] bg-[var(--background)] px-3 text-sm text-[var(--foreground)] disabled:cursor-not-allowed disabled:bg-[var(--muted)] disabled:text-[var(--muted-foreground)]"
                                          >
                                            <option value="">
                                              {accepted === 0
                                                ? "Nothing saved"
                                                : "Choose the process"}
                                            </option>
                                            {route.map((st) => (
                                              <option key={st.id} value={st.id}>
                                                {st.sequence}. {st.activityType.name}
                                              </option>
                                            ))}
                                          </select>
                                        </div>
                                      </div>
                                    </div>
                                  );
                                })}
                              </div>
                            )}

                            <div className="mt-3 flex flex-wrap items-center gap-3 border-t border-[var(--border)] pt-3">
                              <Button
                                variant="secondary"
                                size="sm"
                                onClick={() =>
                                  setRows([...rows, { count: "", rejected: "", stepId: "" }])
                                }
                              >
                                <Plus className="mr-1 h-4 w-4" />
                                Add entry
                              </Button>
                              {rows.length > 0 && (
                                <span
                                  className={`text-sm ${
                                    handled > waiting
                                      ? "font-medium text-[var(--error)]"
                                      : "text-[var(--muted-foreground)]"
                                  }`}
                                >
                                  {handled} handled
                                  {melted > 0 ? `, ${melted} to the melt` : ""}
                                  {handled > waiting ? " - more than are waiting" : ""}
                                </span>
                              )}
                            </div>
                          </div>
                        );
                      })()}

                      {/*
                        * The runner & riser cut off this part's castings.
                        *
                        * It used to be asked for when a production batch was
                        * closed, which asked the furnace for a weight that
                        * does not exist yet - the runner is still attached to
                        * the casting until it is cut, here. It is per line
                        * because the grade follows the castings: a day
                        * covering two parts feeds two different stock lines.
                        * Which grade that is comes from the heat, below.
                        *
                        * Shown only on the sheet for the process ticked as
                        * cutting it. Still optional there: a job at that bench
                        * may produce none. Nothing is ever filled in - this is
                        * a weight off a scale, and a calculated figure booked
                        * as a weighed one is stock the plant does not have.
                        */}
                      {cutsRunnerRaiser && (
                      <div className="mt-3 max-w-xs">
                        <Input
                          label={`Runner & riser cut off (${WEIGHT_UNIT})`}
                          type="number"
                          min="0"
                          step="any"
                          placeholder="Leave blank if none"
                          value={line.runnerRaiserWeight}
                          onChange={(e) =>
                            updateLine(line.key, {
                              runnerRaiserWeight: e.target.value,
                            })
                          }
                        />
                        {/*
                          * What the drawing says these runners weigh.
                          *
                          * Shown, never filled in: this is a weight off the
                          * shop's scale, and a calculated figure booked as a
                          * weighed one is stock the plant does not have. It is
                          * worth printing all the same - a runner that comes
                          * off at half the expected weight is a short pour or
                          * a miscount, and the bench is the only place that
                          * can still tell which.
                          *
                          * A real difference is allowed - that is the point of
                          * weighing - so being out turns the line red rather
                          * than refusing the entry.
                          */}
                        {runnerExpected !== null && (() => {
                          const typed = parseWeightInput(line.runnerRaiserWeight);
                          const entered = line.runnerRaiserWeight.trim() !== "";
                          // A tenth out on a single casting is the scale, not
                          // a mistake; a tenth per casting adds up to one
                          const tolerance = Math.max(100, runnerExpected * 0.2);
                          const off = entered && Math.abs(typed - runnerExpected) > tolerance;
                          return (
                            <p
                              className={`mt-1.5 text-xs ${
                                off ? "text-[var(--error)]" : "text-amber-700"
                              }`}
                            >
                              About {formatWeight(runnerExpected)} expected
                              &mdash; {done} x{" "}
                              {formatWeight(runnerPerPiece ?? 0)} of gating
                              {off && (
                                <>
                                  {" "}
                                  You entered {formatWeight(typed)} -{" "}
                                  {formatWeight(Math.abs(typed - runnerExpected))}{" "}
                                  {typed > runnerExpected ? "more" : "less"}.
                                  Check it.
                                </>
                              )}
                            </p>
                          );
                        })()}
                        {parseWeightInput(line.runnerRaiserWeight) > 0 && (
                          <p className="mt-1.5 text-xs text-amber-700">
                            Adding{" "}
                            {formatWeight(
                              parseWeightInput(line.runnerRaiserWeight)
                            )}{" "}
                            to runner &amp; riser stock
                          </p>
                        )}
                      </div>
                      )}

                      {/*
                        * Which alloy this line's scrap is booked to.
                        *
                        * Scrap carries the grade of the HEAT it came off, not
                        * the grade on the drawing. The two were assumed to be
                        * the same and are not: a part drawn as LM6 poured out
                        * of an LM9 heat yields LM9 runner, and booking it to
                        * LM6 put the next heat that re-melted it out of spec.
                        *
                        * Shown, not hidden, because the records cannot be
                        * certain: pieces are tracked by part and station, not
                        * by heat, so a pile at a station may hold castings
                        * from more than one. The default is the last heat that
                        * poured the part, and the bench can say otherwise.
                        */}
                      {(cutsRunnerRaiser || toMelt > 0) && (() => {
                        const booked =
                          grades.find((g) => g.id === line.gradeId) ??
                          (part?.lastHeatGrade
                            ? { id: part.lastHeatGrade.id, name: part.lastHeatGrade.name }
                            : null);
                        const nominal = part?.alloyGrade ?? null;
                        const differs =
                          booked !== null && nominal !== null && booked.name !== nominal;
                        /*
                         * Pooling on and nothing chosen: there is no decision
                         * for the bench to make, so it is told where the metal
                         * goes instead of being asked.
                         *
                         * A line that already names a grade keeps its picker.
                         * That is an older entry being corrected, and its
                         * kilos are sitting on that alloy's line - showing the
                         * pool instead would hide where the metal actually is.
                         */
                        if (scrapPool.enabled && !line.gradeId) {
                          return (
                            <div className="mt-3 max-w-xs">
                              <span className="mb-1.5 block text-sm font-medium text-[var(--foreground)]">
                                Scrap goes to alloy
                              </span>
                              {/* Shown as a field, not a sentence: it sits
                                  where the picker sits when pooling is off, so
                                  it has to read as the same thing settled
                                  rather than as missing markup. */}
                              <div className="flex h-10 items-center rounded-lg border border-[var(--border)] bg-[var(--muted)] px-3 text-sm font-semibold text-[var(--foreground)]">
                                {scrapPool.grade}
                              </div>
                              <p className="mt-1.5 text-xs text-[var(--muted-foreground)]">
                                All scrap is being pooled into {scrapPool.grade}
                                {nominal ? " rather than split by alloy" : ""}. An
                                admin can turn that off in Settings.
                              </p>
                            </div>
                          );
                        }
                        return (
                          <div className="mt-3 max-w-xs">
                            <Select
                              label="Scrap goes to alloy"
                              value={line.gradeId}
                              onChange={(value) =>
                                updateLine(line.key, { gradeId: value })
                              }
                              options={[
                                {
                                  value: "",
                                  label: part?.lastHeatGrade
                                    ? `${part.lastHeatGrade.name} - last heat of this part`
                                    : nominal
                                      ? `${nominal} - from the part`
                                      : "From the part",
                                },
                                ...grades.map((g) => ({
                                  value: g.id,
                                  label: g.name,
                                })),
                              ]}
                            />
                            {differs ? (
                              <p className="mt-1.5 text-xs text-amber-700">
                                The drawing calls for {nominal}, but this part
                                was last poured from a {booked.name} heat. The
                                scrap is {booked.name} metal, so that is where
                                it goes - melting it as {nominal} would put the
                                next heat out of spec.
                              </p>
                            ) : (
                              <p className="mt-1.5 text-xs text-[var(--muted-foreground)]">
                                {booked
                                  ? `Scrap off these castings is booked as ${booked.name}.`
                                  : "No heat has poured this part yet - the part's own alloy is used."}
                              </p>
                            )}
                          </div>
                        );
                      })()}

                      {/* Rejected does not have to mean melted: a weld can
                          save a casting, and melting it would put good metal
                          back in the furnace for nothing. */}
                      {rej > 0 && !isRepair && (
                        <div className="mt-3 rounded-lg border border-amber-200 bg-amber-50 p-3">
                          <p className="mb-2 text-xs font-medium text-amber-900">
                            What happens to the {rej} rejected
                          </p>
                          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                            <Input
                              label="Send for repair"
                              type="number"
                              min="0"
                              max={rej}
                              placeholder="0"
                              error={toRepair > rej ? "More than rejected" : undefined}
                              value={line.reworkQty}
                              onChange={(e) => {
                                setManualRework((m) => new Set(m).add(line.partId));
                                updateLine(line.key, { reworkQty: e.target.value });
                              }}
                            />
                            {/* Either side can be typed - some benches count
                                what they are saving, others count what they
                                are throwing. The two always add up to the
                                rejected count, so setting one sets the other. */}
                            <Input
                              label="To the melt"
                              type="number"
                              min="0"
                              max={rej}
                              placeholder="0"
                              value={String(toMelt)}
                              onChange={(e) => {
                                setManualRework((m) => new Set(m).add(line.partId));
                                const typed = parseInt(e.target.value);
                                const melt = Number.isFinite(typed)
                                  ? Math.min(Math.max(0, typed), rej)
                                  : 0;
                                updateLine(line.key, {
                                  reworkQty: String(rej - melt),
                                });
                              }}
                            />
                            {/* The weight that actually goes into rejected-part
                                stock. Required, not optional: this metal is
                                being added to inventory, and a count times a
                                nominal weight is not a stock figure - a reject
                                can be a part-filled pour or already broken up.
                                It sits next to the melt count because that is
                                the only thing it describes. */}
                            <div>
                              <Input
                                /*
                                 * Named for what it is on this pile.
                                 *
                                 * Every casting here was rejected before the
                                 * bench saw it, so the whole figure IS the
                                 * batch's rejected-part scrap - the words the
                                 * production screen used for it. On an
                                 * ordinary line only the melted few are scrap,
                                 * so "weight to melt" is the honest label
                                 * there.
                                 */
                                label={
                                  isRejectPile
                                    ? `Rejected part scrap (${WEIGHT_UNIT})`
                                    : `Weight to melt (${WEIGHT_UNIT})`
                                }
                                type="number"
                                min="0"
                                step="any"
                                disabled={toMelt === 0}
                                required={toMelt > 0}
                                placeholder={toMelt === 0 ? "-" : "0"}
                                error={
                                  toMelt > 0 && line.rejectedWeight.trim() === ""
                                    ? "Enter the weight"
                                    : undefined
                                }
                                value={line.rejectedWeight}
                                onChange={(e) =>
                                  updateLine(line.key, {
                                    rejectedWeight: e.target.value,
                                  })
                                }
                              />
                              {/* No figure is filled in here on purpose: this
                                  weight is added to scrap stock, and a number
                                  nobody weighed would be stock nobody has. */}
                              {/* One line under the box, about the box. It
                                  used to sit at the foot of the whole part
                                  card in a second colour, far from the field
                                  it described. */}
                              {/* What these pieces SHOULD weigh - fixed, from
                                  the count and the part. It used to echo back
                                  whatever was typed, so a slip of 15 instead
                                  of 10 just restated itself and there was
                                  nothing to notice. A real difference is
                                  allowed - that is why they are weighed - so
                                  it turns red rather than refusing. */}
                              {toMelt > 0 && (() => {
                                const typed = parseWeightInput(line.rejectedWeight);
                                const off =
                                  line.rejectedWeight.trim() !== "" &&
                                  Math.abs(typed - calculated) > 1;
                                return (
                                  <p
                                    className={`mt-1.5 text-sm ${
                                      off ? "text-[var(--error)]" : "text-amber-700"
                                    }`}
                                  >
                                    Adding {formatWeight(calculated)} of scrap to
                                    stock &mdash; {toMelt} x{" "}
                                    {formatWeight(meltWeight)}
                                    {gatingStillOn ? " (poured weight, runner still on)" : ""}.
                                    {off && (
                                      <>
                                        {" "}
                                        You entered {formatWeight(typed)} -{" "}
                                        {formatWeight(Math.abs(typed - calculated))}{" "}
                                        {typed > calculated ? "more" : "less"}.
                                        Check it.
                                      </>
                                    )}
                                  </p>
                                );
                              })()}
                            </div>
                          </div>
                          <p className="mt-1.5 text-xs text-amber-800">
                            {toRepair > 0 && toMelt > 0
                              ? `${toRepair} wait for repair and can rejoin the route. The ${toMelt} melted are added to rejected-part stock at the weight above.`
                              : toRepair > 0
                              ? `All ${rej} wait for repair - nothing is melted, so no scrap is added to stock.`
                              : `All ${rej} go to the melt and are added to rejected-part stock at the weight above. That cannot be undone.`}
                          </p>
                        </div>
                      )}

                      {/* A piece that could not be saved at the bench goes to
                          the melt, and that metal is weighed like any other.
                          The weight field used to live inside the repair/melt
                          split above, which a repair line skips entirely - so
                          the form demanded a weight it never showed. There is
                          no split to make here: a failed repair has nowhere
                          left to go. */}
                      {isRepair && rej > 0 && (
                        <div className="mt-3 rounded-lg border border-amber-200 bg-amber-50 p-3">
                          <p className="mb-2 text-xs font-medium text-amber-900">
                            {rej} could not be saved and {rej === 1 ? "goes" : "go"}{" "}
                            to the melt
                          </p>
                          <div className="max-w-xs">
                            <Input
                              label={`Weight to melt (${WEIGHT_UNIT})`}
                              type="number"
                              min="0"
                              step="any"
                              required
                              placeholder="0"
                              error={
                                line.rejectedWeight.trim() === ""
                                  ? "Enter the weight"
                                  : undefined
                              }
                              value={line.rejectedWeight}
                              onChange={(e) =>
                                updateLine(line.key, {
                                  rejectedWeight: e.target.value,
                                })
                              }
                            />
                            {/* What they would weigh whole, as a guide only.
                                Not filled in: a casting that reached the
                                welding bench has already had metal cut off
                                it, and a failed repair often has more gone
                                again - the scale is the only honest answer,
                                but a figure to sanity-check against stops a
                                slipped decimal point going into stock. */}
                            {(() => {
                              const nominal = rej * meltWeight;
                              const typed = parseWeightInput(line.rejectedWeight);
                              const off =
                                line.rejectedWeight.trim() !== "" &&
                                Math.abs(typed - nominal) > 1;
                              return (
                                <p
                                  className={`mt-1.5 text-sm ${
                                    off ? "text-[var(--error)]" : "text-amber-700"
                                  }`}
                                >
                                  Adding {formatWeight(nominal)} of scrap to stock
                                  &mdash; {rej} x {formatWeight(meltWeight)}.
                                  {off && (
                                    <>
                                      {" "}
                                      You entered {formatWeight(typed)} -{" "}
                                      {formatWeight(Math.abs(typed - nominal))}{" "}
                                      {typed > nominal ? "more" : "less"}. Check it.
                                    </>
                                  )}
                                </p>
                              );
                            })()}
                          </div>
                        </div>
                      )}

                      {/* Repaired pieces have to be put somewhere, and only
                          the bench knows where a welded casting picks up. */}
                      {isRepair && returnOptions.length > 0 && (
                        <div className="mt-3 rounded-lg border border-blue-200 bg-blue-50 p-3">
                          <Select
                            label="Put repaired pieces into"
                            options={returnOptions.map((r) => ({
                              value: r.id,
                              label: `${r.sequence}. ${r.activityType.name}${
                                r.id === line.source.slice("REWORK:".length)
                                  ? " (where they failed)"
                                  : ""
                              }`,
                            }))}
                            value={
                              line.returnTo || line.source.slice("REWORK:".length)
                            }
                            onChange={(value) =>
                              updateLine(line.key, { returnTo: value })
                            }
                          />
                          <p className="mt-1.5 text-xs text-blue-800">
                            Any station on this part&apos;s route. Sending them
                            past the step that rejected them means that check is
                            not repeated.
                          </p>
                        </div>
                      )}

                    </div>
                  );
                })}

                <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-[var(--background)] px-3 py-2 text-sm">
                  <span className="font-medium">Day total</span>
                  <span className="flex items-center gap-4">
                    <span>{draftTotals.done.toLocaleString("en-IN")} done</span>
                    <span className="text-red-600">
                      {draftTotals.rejected.toLocaleString("en-IN")} rejected
                    </span>
                    <span className="font-semibold text-green-700">
                      {(draftTotals.done - draftTotals.rejected).toLocaleString(
                        "en-IN"
                      )}{" "}
                      accepted
                    </span>
                  </span>
                </div>
              </div>
            )}
          </div>

          <Input
            label="Notes (optional)"
            placeholder="Anything worth recording about this day"
            value={formNotes}
            onChange={(e) => setFormNotes(e.target.value)}
          />
        </div>

        <ModalFooter className="justify-between">
          <div className="min-w-0 flex-1 text-sm">
            {formError ? (
              <span className="flex items-center gap-2 text-[var(--error)]">
                <AlertTriangle className="h-4 w-4 shrink-0" />
                <span className="truncate">{formError}</span>
              </span>
            ) : (
              <span className="text-[var(--muted-foreground)]">
                {lines.length === 0
                  ? "Add at least one part"
                  : `${lines.length} part${lines.length > 1 ? "s" : ""} · ${draftTotals.done} done`}
              </span>
            )}
          </div>
          <div className="flex shrink-0 items-center gap-3">
            <Button variant="secondary" onClick={closeEntry}>
              Cancel
            </Button>
            <Button onClick={handleSave} isLoading={isSaving}>
              <CheckCircle2 className="mr-2 h-4 w-4" />
              {editing?.entry ? "Save Changes" : "Record"}
            </Button>
          </div>
        </ModalFooter>
      </Modal>

      {/* ------------------------------------------------------- preview */}
      <Modal
        isOpen={viewing !== null}
        onClose={() => setViewing(null)}
        title="Fettling Entry"
        size="lg"
      >
        {viewing && (
          <div className="space-y-5">
            <div className="grid grid-cols-2 gap-4 rounded-lg border border-[var(--border)] p-4 sm:grid-cols-4">
              <div>
                <p className="text-xs text-[var(--muted-foreground)]">Employee</p>
                <p className="mt-0.5 font-medium">{viewing.row.name}</p>
                <p className="font-mono text-xs text-[var(--muted-foreground)]">
                  {viewing.row.employeeCode}
                </p>
              </div>
              <div>
                <p className="text-xs text-[var(--muted-foreground)]">Operation</p>
                <p className="mt-0.5 font-medium">
                  {viewing.entry.activityTypeName}
                </p>
              </div>
              <div>
                <p className="text-xs text-[var(--muted-foreground)]">Date</p>
                <p className="mt-0.5 font-medium">{formatDate(new Date(date))}</p>
              </div>
              <div>
                <p className="text-xs text-[var(--muted-foreground)]">
                  Recorded by
                </p>
                <p className="mt-0.5 font-medium">{viewing.entry.recordedBy ?? "-"}</p>
              </div>
            </div>

            <div className="overflow-hidden rounded-lg border border-[var(--border)]">
              <table className="w-full text-sm">
                <thead className="bg-[var(--muted)] text-left text-xs uppercase tracking-wide text-[var(--muted-foreground)]">
                  <tr>
                    <th className="px-4 py-2 font-medium">Part</th>
                    <th className="px-4 py-2 font-medium">Done</th>
                    <th className="px-4 py-2 font-medium">Rejected</th>
                    <th className="px-4 py-2 font-medium">Accepted</th>
                  </tr>
                </thead>
                <tbody>
                  {viewing.entry.items.map((i) => (
                    <tr key={i.id} className="border-t border-[var(--border)]">
                      <td className="px-4 py-2.5">
                        <span className="rounded bg-[var(--muted)] px-1.5 py-0.5 font-mono text-xs">
                          {i.part.partCode}
                        </span>
                        <span className="ml-2">{i.part.name}</span>
                      </td>
                      <td className="px-4 py-2.5">
                        {i.partsCompleted}
                      </td>
                      <td
                        className={`px-4 py-2.5 ${
                          i.partsRejected > 0
                            ? "text-red-600"
                            : "text-[var(--muted-foreground)]"
                        }`}
                      >
                        {i.partsRejected}
                      </td>
                      <td className="px-4 py-2.5 font-medium text-green-700">
                        {i.partsCompleted - i.partsRejected}
                      </td>
                    </tr>
                  ))}
                  {viewing.entry.items.length === 0 && (
                    <tr className="border-t border-[var(--border)]">
                      <td
                        colSpan={4}
                        className="px-4 py-4 text-center text-[var(--muted-foreground)]"
                      >
                        Recorded before parts were tracked individually &mdash;
                        only the day&apos;s totals are known.
                      </td>
                    </tr>
                  )}
                </tbody>
                <tfoot>
                  <tr className="border-t-2 border-[var(--border)] font-semibold">
                    <td className="px-4 py-2.5">Total</td>
                    <td className="px-4 py-2.5">
                      {viewing.entry.partsCompleted}
                    </td>
                    <td className="px-4 py-2.5 text-red-600">
                      {viewing.entry.partsRejected}
                    </td>
                    <td className="px-4 py-2.5 text-green-700">
                      {viewing.entry.partsCompleted - viewing.entry.partsRejected}
                    </td>
                  </tr>
                </tfoot>
              </table>
            </div>

            {viewing.entry.notes && (
              <div>
                <p className="mb-1 text-xs uppercase tracking-wide text-[var(--muted-foreground)]">
                  Notes
                </p>
                <p className="whitespace-pre-wrap rounded-lg bg-[var(--muted)] p-3 text-sm">
                  {viewing.entry.notes}
                </p>
              </div>
            )}
          </div>
        )}

        <ModalFooter>
          <Button variant="secondary" onClick={() => setViewing(null)}>
            Close
          </Button>
          {viewing && editable && (
            <Button
              onClick={() => {
                /* The entry being viewed, not a new one: `viewing` is now an
                   employee paired with ONE of their jobs, and passing the
                   pair's row alone would have opened a blank second entry. */
                const open = viewing;
                setViewing(null);
                openEntry(open.row, open.entry);
              }}
            >
              <Pencil className="mr-2 h-4 w-4" />
              Edit
            </Button>
          )}
        </ModalFooter>
      </Modal>

      {/* ------------------------------------------------- delete confirm */}
      <Modal
        isOpen={removing !== null}
        onClose={() => setRemoving(null)}
        title="Remove this entry?"
        size="sm"
      >
        <p className="text-sm text-[var(--muted-foreground)]">
          {/* The job, not the day: an employee may have several, and deleting
              the wrong one is a silent loss of somebody's shift */}
          {removing?.row.name}&apos;s{" "}
          <span className="font-medium text-[var(--foreground)]">
            {removing?.entry.activityTypeName}
          </span>{" "}
          work for {formatDate(new Date(date))} will be deleted, including the
          per-part breakdown. Their other jobs that day are untouched. This
          cannot be undone.
        </p>
        <ModalFooter>
          <Button variant="secondary" onClick={() => setRemoving(null)}>
            Cancel
          </Button>
          <Button
            variant="destructive"
            onClick={handleDelete}
            isLoading={isSaving}
          >
            <Trash2 className="mr-2 h-4 w-4" />
            Remove
          </Button>
        </ModalFooter>
      </Modal>
    </div>
  );
}
