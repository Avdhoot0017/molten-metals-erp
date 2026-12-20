"use client";

import * as React from "react";
import {
  ArrowLeft,
  ArrowRight,
  Check,
  Factory,
  PackageCheck,
  Plus,
  Trash2,
  Search,
  Filter,
  Download,
  Eye,
  TrendingUp,
  Package,
  AlertTriangle,
  Recycle,
  Flame,
  FlaskConical,
  X,
  RefreshCw,
  CheckCircle2,
  Clock,
  FlaskRound,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Select } from "@/components/ui/select";
import { SearchSelect } from "@/components/ui/search-select";
import { Textarea } from "@/components/ui/textarea";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Modal, ModalFooter } from "@/components/ui/modal";
import { StatCard } from "@/components/ui/stat-card";
import { LoadingSpinner } from "@/components/ui/loading";
import { EmptyState } from "@/components/ui/empty-state";
import { formatWeight, formatDate, formatDateTime } from "@/lib/utils";
import { Pagination, type PaginationMeta } from "@/components/ui/pagination";
import {
  calculateDensityIndex,
  validateDensityPair,
  formatDensityIndex,
} from "@/lib/density-index";
import {
  exportToExcel,
  fetchAllPages,
  timestampedFilename,
  sheet,
} from "@/lib/export-excel";
import {
  readComposition,
  compositionToInputs,
  compositionGramsToInputs,
  buildCompositionEntries,
  aluminiumBalance,
  checkElementValue,
  LM6_ELEMENTS,
  elementsForSpec,
  hasCompositionSpec,
  specStatus,
  type AlloyElement,
} from "@/lib/composition";
import {
  formsForGrade,
  isScrapPoolGrade,
  formSpec,
  gradeDotStyle,
  gradeName,
  materialType,
  type MaterialForm,
} from "@/lib/ingot";

/**
 * Which form-state field holds the re-melt weight for each scrap form. The
 * grade is not part of the key: a batch runs on one alloy, so the selected
 * grade decides which stock line the weight moves.
 */
/** Title, blurb and button for each of the three entry stages. */
const MODAL_COPY: Record<
  "create" | "melt" | "parts" | "complete" | "amend",
  { title: string; description: string; action: string }
> = {
  amend: {
    title: "Update Batch",
    description:
      "The whole batch, as recorded. Correct anything - stock moves by the difference.",
    action: "Save Changes",
  },
  create: {
    title: "New Production Batch",
    description: "Record what went into the furnace. The rest is added later.",
    action: "Create Batch",
  },
  melt: {
    title: "Melt Reading",
    description: "Add the composition and density index for this heat.",
    action: "Save Reading",
  },
  parts: {
    title: "Castings Poured",
    description:
      "Count the castings off this heat and what is left in the furnace.",
    action: "Save Castings",
  },
  complete: {
    title: "Complete Batch",
    description:
      "Weigh the metal that never reached a mould and close this heat. The runner & riser is weighed in the fettling shop, at riser cutting.",
    action: "Complete Batch",
  },
};

/**
 * One line of the charge as it is being typed.
 *
 * Weight stays a string until it is sent, like every other weight on this
 * screen: a half-typed "1." has to survive, and kg are converted to grams at
 * the boundary.
 */
interface ChargeLineDraft {
  key: string;
  gradeId: string;
  form: MaterialForm;
  weight: string;
}

let chargeLineCounter = 0;

function newChargeLine(gradeId = "", form: MaterialForm = "INGOT"): ChargeLineDraft {
  chargeLineCounter += 1;
  return { key: `charge-${chargeLineCounter}`, gradeId, form, weight: "" };
}
import type { AluminumType, UserRole } from "@/types";
import { rejectsJudgedInFettling } from "@/lib/parts";
import {
  MAX_OPEN_BATCHES_PER_FURNACE,
  batchPrefix,
  castingOutput,
  chargeOf,
  suggestedHeel,
} from "@/lib/production";
import { announcePiecesChanged } from "@/lib/live-updates";
import {
  parseWeightInput,
  weightForExport,
  weightToInput,
  WEIGHT_UNIT,
} from "@/lib/units";
import { useGrades } from "@/lib/use-grades";

/**
 * How much metal one casting of this part takes out of the furnace.
 *
 * The pouring weight, because the gating is poured with the casting and comes
 * out of the same heat. A part recorded before pouring weights were tracked
 * falls back to its finished weight - understating it slightly, which is the
 * safe direction for a limit.
 */
function castingMetal(part: { weightPerPiece: number; pouringWeight: number | null }): number {
  return part.pouringWeight || part.weightPerPiece;
}

/*
 * There is no allowance band and no block.
 *
 * Castings that need more metal than went into the furnace are worth stopping
 * to explain - the weights may be wrong, or metal may have come from somewhere
 * nobody wrote down - but the person at the furnace knows what happened and
 * the system does not. So it asks for a note and saves what they tell it.
 */

interface Part {
  id: string;
  partCode: string;
  name: string;
  /** The finished casting, in grams. */
  weightPerPiece: number;
  /**
   * Metal poured for one casting, in grams - the part plus its gating. Null on
   * parts recorded before it was tracked; those are left out of the expected
   * figures rather than counted as nothing.
   */
  pouringWeight: number | null;
  /**
   * The processes this casting passes through, carrying only what this screen
   * needs: whether any of them is the one that judges rejects (decoring). A
   * part with no route has none, which means it is judged at the furnace.
   */
  routeSteps: Array<{ activityType: { judgesRejects: boolean } }>;
}

/** One part line inside the batch being entered. */
interface PartLine {
  partId: string;
  quantityProduced: string;
  goodParts: string;
}

/**
 * Whether a stored composition reading sits inside its alloy's limit. Stored values
 * carry a "%" suffix, and a batch may hold elements outside the table (older
 * batches allowed free-form keys), so anything unrecognised is left unjudged
 * rather than flagged.
 */
function compositionSpecStatus(
  key: string,
  value: string,
  elements: AlloyElement[] = LM6_ELEMENTS
): "in" | "out" | "unknown" {
  return specStatus(key, value.replace("%", "").trim(), elements);
}

type ProductionStatus = "PENDING" | "UPDATED" | "COMPLETED";

/** How each status reads on screen. Order matches the entry stages. */
const STATUS_META: Record<
  ProductionStatus,
  { label: string; className: string; hint: string }
> = {
  PENDING: {
    label: "Pending",
    className: "bg-amber-100 text-amber-700 border-amber-200",
    hint: "Charged - melt reading not taken yet",
  },
  UPDATED: {
    label: "Updated",
    className: "bg-blue-100 text-blue-700 border-blue-200",
    hint: "Melt read - castings not counted yet",
  },
  COMPLETED: {
    label: "Completed",
    className: "bg-emerald-100 text-emerald-700 border-emerald-200",
    hint: "Closed",
  },
};

interface ProductionRecord {
  id: string;
  batchNumber: string;
  status: ProductionStatus;
  items: Array<{
    id: string;
    partId: string;
    quantityProduced: number;
    goodParts: number;
    rejectedParts: number;
    part: {
      id: string;
      name: string;
      partCode: string;
      weightPerPiece: number;
      pouringWeight: number | null;
    };
  }>;
  furnace?: { id: string; name: string; capacity?: number | null } | null;
  /** The shop-floor employee who ran the heat. Null when never recorded. */
  operator?: { id: string; name: string; employeeCode?: string } | null;
  composition?: unknown;
  densityAtmospheric?: number | null;
  densityVacuum?: number | null;
  densityIndex?: number | null;
  date: string;
  aluminumUsed: number;
  /**
   * Legacy name of the heat's alloy, "INGOT_<grade>". Kept in step with
   * resultGrade below, and still what older rows answer with.
   */
  ingotGrade: AluminumType;
  /** The alloy the operator declared this heat comes out as. */
  resultGrade?: { id: string; name: string; colorHex?: string | null } | null;
  /** What went in: one line per alloy and form. Heel lines moved no stock. */
  charges?: Array<{
    id: string;
    form: string;
    weight: number;
    fromHeel: boolean;
    grade: { id: string; name: string; colorHex?: string | null };
  }>;
  aluminumUsedLM6: number;
  aluminumUsedLM9: number;
  aluminumUsedLM25: number;
  /** Metal still in the furnace when this batch closed. Null if not recorded. */
  metalRemaining?: number | null;
  /** Metal melted in from the previous heat - charge, but never stock. */
  carriedInWeight?: number;
  carriedFrom?: { id: string; batchNumber: string } | null;
  carriedTo?: { id: string; batchNumber: string } | null;
  // Defaulted to 0 server-side, so batches saved before scrap re-melt was
  // tracked still satisfy this.
  runnerRaiserScrapUsed: number;
  spillageScrapUsed: number;
  rejectedPartScrapUsed: number;
  totalScrapUsed: number;
  quantityProduced: number;
  goodParts: number;
  rejectedParts: number;
  runnerRaiserScrap: number;
  spillageScrap: number;
  /** Metal poured into pigs. Its own stock line, charged back by name. */
  piggingScrap: number;
  rejectedPartScrap: number;
  totalScrap: number;
  efficiency: number;
  notes?: string;
  user: {
    name: string;
  };
  createdAt: string;
}

/**
 * An admin's in-place correction of a saved batch, as typed.
 *
 * Weights are kg strings and counts are plain strings for the same reason the
 * entry form keeps them that way: a half-typed "1." or an emptied box has to
 * survive the keystroke, and turning text into grams on every render is what
 * made a "1" read as 1000 kg once already.
 *
 * It exists so the figures can be corrected where they are being read. The
 * alternative was a hand-written UPDATE against the database, which moves no
 * stock, writes no log line and checks nothing - and that is precisely how a
 * batch ended up claiming 290.5 kg left in a furnace charged with 89.5 kg.
 */
interface DetailDraft {
  /** When the heat ran, as a datetime-local value in the browser's zone. */
  date: string;
  furnaceId: string;
  operatorId: string;
  resultGradeId: string;
  charges: Array<{
    key: string;
    gradeId: string;
    form: string;
    /** kg, as typed */
    weight: string;
    fromHeel: boolean;
  }>;
  runnerRaiserScrap: string;
  spillageScrap: string;
  piggingScrap: string;
  rejectedPartScrap: string;
  metalRemaining: string;
  items: Array<{
    key: string;
    partId: string;
    quantityProduced: string;
    goodParts: string;
  }>;
  densityAtmospheric: string;
  densityVacuum: string;
  /** The assay, as editable rows. An empty table clears the composition. */
  composition: Array<{ key: string; symbol: string; value: string }>;
  notes: string;
}

/**
 * An ISO timestamp as a `datetime-local` input wants it, and back.
 *
 * `datetime-local` has no timezone, so it must be fed and read in the
 * browser's own zone - handing it an ISO string with a Z shifts the time by
 * the offset, which on a shop floor reads as a heat that ran five and a half
 * hours earlier than it did.
 */
function toLocalInput(iso: string | Date): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const pad = (n: number) => String(n).padStart(2, "0");
  return (
    `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}` +
    `T${pad(d.getHours())}:${pad(d.getMinutes())}`
  );
}

/** A key that survives re-renders while a row is being typed into. */
let detailRowSeq = 0;
const detailRowKey = () => `d${++detailRowSeq}`;

/** The batch as it stands, in the shape the panel edits. */
function draftFromRecord(record: ProductionRecord): DetailDraft {
  return {
    date: toLocalInput(record.date),
    furnaceId: record.furnace?.id ?? "",
    operatorId: record.operator?.id ?? "",
    resultGradeId: record.resultGrade?.id ?? "",
    charges: (record.charges ?? []).map((line) => ({
      key: line.id,
      gradeId: line.grade.id,
      form: line.form,
      weight: weightToInput(line.weight),
      fromHeel: line.fromHeel,
    })),
    runnerRaiserScrap: weightToInput(record.runnerRaiserScrap),
    spillageScrap: weightToInput(record.spillageScrap),
    piggingScrap: weightToInput(record.piggingScrap),
    rejectedPartScrap: weightToInput(record.rejectedPartScrap),
    metalRemaining: weightToInput(record.metalRemaining ?? 0),
    items: record.items.map((item) => ({
      key: item.id,
      partId: item.partId,
      quantityProduced: String(item.quantityProduced),
      goodParts: String(item.goodParts),
    })),
    densityAtmospheric: record.densityAtmospheric?.toString() ?? "",
    densityVacuum: record.densityVacuum?.toString() ?? "",
    composition: readComposition(record.composition).map((entry) => ({
      key: detailRowKey(),
      symbol: entry.key,
      // Stored with its unit ("12%"); the input shows the number alone
      value: entry.value.replace(/%\s*$/, ""),
    })),
    notes: record.notes ?? "",
  };
}

export default function ProductionPage() {
  /**
   * A batch is entered over three moments, not one form. `batchModal` says
   * which of them is open, and `editingRecord` is the batch being carried
   * forward (null when a new one is being charged).
   */
  const [batchModal, setBatchModal] = React.useState<
    "create" | "melt" | "parts" | "complete" | "amend" | null
  >(null);
  const [editingRecord, setEditingRecord] =
    React.useState<ProductionRecord | null>(null);
  // Which list is showing: finished batches, or ones still on the floor
  const [listTab, setListTab] = React.useState<"completed" | "inProgress">(
    "completed"
  );
  const [isViewModalOpen, setIsViewModalOpen] = React.useState(false);
  const [selectedRecord, setSelectedRecord] = React.useState<ProductionRecord | null>(null);
  /*
   * The detail panel's editable copy of the batch, plus the version it was
   * opened with. The Update button appears only when the two differ, so
   * reading a batch never looks like changing one.
   */
  const [detailDraft, setDetailDraft] = React.useState<DetailDraft | null>(null);
  const [detailBaseline, setDetailBaseline] = React.useState("");
  const [detailBusy, setDetailBusy] = React.useState(false);
  const [detailError, setDetailError] = React.useState<string | null>(null);
  const [detailSaved, setDetailSaved] = React.useState(false);
  const [searchQuery, setSearchQuery] = React.useState("");
  const [page, setPage] = React.useState(1);
  const [pageSize, setPageSize] = React.useState(10);
  const [pagination, setPagination] = React.useState<PaginationMeta | null>(null);

  // Filter panel
  const [showFilters, setShowFilters] = React.useState(false);
  const [filterFurnaceId, setFilterFurnaceId] = React.useState("ALL");
  const [filterFrom, setFilterFrom] = React.useState("");
  const [filterTo, setFilterTo] = React.useState("");
  const [isLoading, setIsLoading] = React.useState(false);
  const [isPageLoading, setIsPageLoading] = React.useState(true);
  const [error, setError] = React.useState("");

  // Data state
  const [parts, setParts] = React.useState<Part[]>([]);
  // Live stock for every material line - ingot and scrap, per grade
  const [stockByType, setStockByType] = React.useState<
    Partial<Record<AluminumType, number>>
  >({});
  const [records, setRecords] = React.useState<ProductionRecord[]>([]);

  // Form state
  const [formData, setFormData] = React.useState({
    furnaceId: "",
    operatorId: "",
    batchNumber: "",
    batchDate: "",
    /*
     * The alloy this heat is declared to come OUT as.
     *
     * Not derived from the charge: three grades melted together make a fourth,
     * and which one is the melter's judgement, not arithmetic. Everything
     * downstream follows it - the scrap coming off, the metal left in the
     * furnace, the next heat that claims that metal.
     */
    resultGradeId: "",
    densityAtmospheric: "",
    densityVacuum: "",
    runnerRaiserScrap: "",
    spillageScrap: "",
    piggingScrap: "",
    rejectedPartScrap: "",
    metalRemaining: "",
    notes: "",
  });

  // One line per part in the batch, shown as removable chips
  const [partLines, setPartLines] = React.useState<PartLine[]>([]);

  /*
   * What is going into the furnace: a grade, a form and a weight per line.
   *
   * A list rather than one weight per fixed grade, because the shop charges
   * whatever it has - 10 kg of LM1 ingot, 10 kg of LM2, 5 kg of LM3 spillage.
   * The metal left in the furnace is not a line here: it is added by the
   * server from the batch it came from, so nobody can mistype it.
   */
  const [chargeLines, setChargeLines] = React.useState<ChargeLineDraft[]>([]);
  /*
   * The row being typed, before it is added to the charge.
   *
   * Separate from the list so the charge reads as what it is - a short list of
   * materials - rather than a column of half-filled forms. Adding clears it
   * for the next one.
   */
  const [chargeDraft, setChargeDraft] = React.useState({
    gradeId: "",
    form: "INGOT" as MaterialForm,
    weight: "",
  });
  const [chargeDraftError, setChargeDraftError] = React.useState("");
  const {
    active: alloyGrades,
    grades: allAlloyGrades,
    failed: gradesFailed,
    scrapPool,
  } = useGrades();
  const [partToAdd, setPartToAdd] = React.useState("");

  // Fixed LM6 element readings, keyed by chemical symbol
  const [elementValues, setElementValues] = React.useState<Record<string, string>>({});
  /**
   * Grams of each element added to the melt.
   *
   * Kept apart from the readings because they answer different questions:
   * what the heat contains, and what was put in to get it there. A heat can
   * have one without the other - an addition made before the re-assay, or a
   * reading on a heat nobody corrected.
   */
  const [elementGrams, setElementGrams] = React.useState<Record<string, string>>({});
  /**
   * Which elements are showing their "added" box.
   *
   * Most heats are assayed without anything being thrown in, so the box is
   * opened per element rather than standing empty on every row. A batch that
   * already has additions recorded opens them itself - see openStage.
   */
  const [gramsOpen, setGramsOpen] = React.useState<Set<string>>(new Set());
  // Aluminium is auto-filled with the balance until the operator types their
  // own figure - an assay that only covers a few elements makes the computed
  // balance a guess, so they must be able to overrule it.
  const [alIsAuto, setAlIsAuto] = React.useState(true);
  const [isExporting, setIsExporting] = React.useState(false);
  // Only an admin may reopen a completed batch, so the row's actions depend
  // on who is looking. Read once; the API enforces it regardless.
  const [role, setRole] = React.useState<UserRole | null>(null);
  const [furnaces, setFurnaces] = React.useState<
    Array<{
      id: string;
      name: string;
      openBatches: number;
      /** Grams the bhatti holds, or null when nobody has recorded it. */
      capacity: number | null;
    }>
  >([]);
  /**
   * Metal still sitting in a furnace from a previous heat, unclaimed.
   *
   * Reloaded whenever the create form opens: a heel can be taken by another
   * operator between one batch and the next, and offering metal that is
   * already gone would only produce a refusal on save.
   */
  /** Shop-floor employees, for naming who ran a heat. */
  const [employees, setEmployees] = React.useState<
    Array<{ id: string; name: string; employeeCode: string }>
  >([]);
  const [heels, setHeels] = React.useState<
    Array<{
      id: string;
      batchNumber: string;
      metalRemaining: number;
      ingotGrade: AluminumType;
      /** Whether the batch it came from has been closed yet. */
      status?: ProductionStatus;
      furnaceId: string | null;
      furnace: { id: string; name: string } | null;
    }>
  >([]);
  const [carriedFromId, setCarriedFromId] = React.useState<string | null>(null);
  // True when the stock lookup failed, so "0 kg" is not shown as if it were
  // a real reading
  const [stockLoadFailed, setStockLoadFailed] = React.useState(false);

  // Debounce typing so the API is not hit on every keystroke
  const [debouncedSearch, setDebouncedSearch] = React.useState("");
  React.useEffect(() => {
    const timer = setTimeout(() => {
      setDebouncedSearch(searchQuery);
      setPage(1);
    }, 300);
    return () => clearTimeout(timer);
  }, [searchQuery]);

  /** Parts, furnaces and stock feed the form, so they load unpaginated. */
  const fetchLookups = React.useCallback(async () => {
    const [partsRes, furnacesRes, stockRes, heelsRes, employeesRes] =
      await Promise.all([
      fetch("/api/parts"),
      fetch("/api/furnaces"),
      // Stock comes from the production-scoped endpoint, not /api/inventory:
      // a production manager charges furnaces without holding inventory
      // access, and reading 0 kg for every grade would block them entirely.
      fetch("/api/production/stock"),
      // What previous heats left behind and nobody has claimed yet
      fetch("/api/production/heels"),
      // Who can be named as having run a heat
      fetch("/api/employees"),
    ]);
    const partsData = await partsRes.json();
    const furnacesData = await furnacesRes.json();
    const stockData = await stockRes.json();
    const heelsData = await heelsRes.json();
    if (partsData.success) setParts(partsData.data);
    if (furnacesData.success) setFurnaces(furnacesData.data || []);
    if (heelsData.success) setHeels(heelsData.data || []);

    const employeesData = await employeesRes.json();
    if (employeesData.success) {
      const list = Array.isArray(employeesData.data)
        ? employeesData.data
        : employeesData.data?.employees ?? [];
      setEmployees(
        (
          list as Array<{
            id: string;
            name: string;
            employeeCode: string;
            isActive: boolean;
          }>
        ).filter((e) => e.isActive)
      );
    }
    if (Array.isArray(stockData.data)) {
      // Stock per grade and form, so the form can show what may be charged
      setStockByType(
        Object.fromEntries(
          stockData.data.map((i: { type: AluminumType; quantity: number }) => [
            i.type,
            i.quantity,
          ])
        )
      );
      setStockLoadFailed(false);
    } else {
      // Never let a failed lookup masquerade as "nothing in stock" - that
      // reads as a supply problem when it is an access or network one
      setStockLoadFailed(true);
    }
  }, []);

  const fetchRecords = React.useCallback(async () => {
    const params = new URLSearchParams({
      page: String(page),
      pageSize: String(pageSize),
    });
    if (debouncedSearch) params.set("search", debouncedSearch);
    if (filterFurnaceId !== "ALL") params.set("furnaceId", filterFurnaceId);
    if (filterFrom) params.set("from", filterFrom);
    if (filterTo) params.set("to", filterTo);
    // The list is paged in the database, so the tab has to filter there too -
    // filtering the current page client-side would show the wrong counts
    params.set("status", listTab === "completed" ? "COMPLETED" : "IN_PROGRESS");

    const res = await fetch(`/api/production?${params.toString()}`);
    const data = await res.json();
    if (data.success) {
      setRecords(data.data);
      setPagination(data.pagination ?? null);
    }
  }, [page, pageSize, debouncedSearch, filterFurnaceId, filterFrom, filterTo, listTab]);

  const fetchData = async () => {
    setIsPageLoading(true);
    try {
      await Promise.all([fetchLookups(), fetchRecords()]);
    } catch (err) {
      console.error("Error fetching data:", err);
      setError("Failed to load data");
    } finally {
      setIsPageLoading(false);
    }
  };

  // Lookups load once; records reload whenever paging or filters change
  React.useEffect(() => {
    void (async () => {
      await fetchLookups();
    })();
  }, [fetchLookups]);

  React.useEffect(() => {
    void (async () => {
      try {
        const res = await fetch("/api/auth/session");
        const data = await res.json();
        if (data.success) setRole(data.user.role);
      } catch {
        // Only decides whether the amend buttons are offered; the API decides
        // whether they are allowed
      }
    })();
  }, []);

  React.useEffect(() => {
    void (async () => {
      setIsPageLoading(true);
      try {
        await fetchRecords();
      } finally {
        setIsPageLoading(false);
      }
    })();
  }, [fetchRecords]);


  /*
   * The parts a heat can be recorded against.
   *
   * The code is on the label as well as the name, because that is what the
   * shop reads off the drawing and what the lines below are headed with - a
   * list showing only names meant the code had to be translated in somebody's
   * head. It is in `keywords` too, so the search looks at the code and the
   * name whatever the label happens to show.
   */
  const partOptions = parts.map((part) => ({
    value: part.id,
    label: `${part.partCode} - ${part.name} (${formatWeight(part.weightPerPiece)}/pc)`,
    keywords: `${part.partCode} ${part.name}`,
  }));

  const isAdmin = role === "ADMIN";
  // An amendment is not a stage - it is the whole batch at once, so every
  // section shows and the admin can correct whichever part is wrong
  const showCharge = batchModal === "create" || batchModal === "amend";
  const showMelt = batchModal === "melt" || batchModal === "amend";
  /*
   * A heat is written up in two sittings, so its output is two sections.
   *
   * The castings are counted as they come off the line; the scrap is weighed
   * later, once it has been collected and the runners cut. Asking for both at
   * once meant one of them was always a guess. Amending shows the lot.
   */
  const showParts = batchModal === "parts" || batchModal === "amend";
  const showScrap = batchModal === "complete" || batchModal === "amend";
  /** Anything output-related is on screen - used for figures both halves share. */
  const showOutput = showParts || showScrap;
  const isAmending = batchModal === "amend";
  const furnaceOptions = furnaces.map((f) => ({ value: f.id, label: f.name }));

  /**
   * The same list, with any metal still standing in each furnace named on it.
   *
   * The panel offering a heel only appears once a furnace is chosen, so until
   * then nothing said which furnace had 856 kg waiting in it - the metal was
   * there, and invisible, at exactly the moment somebody is deciding how much
   * ingot to charge.
   */
  const furnaceChargeOptions = furnaces.map((f) => {
    const waiting = heels.filter((h) => h.furnaceId === f.id);
    if (waiting.length === 0) return { value: f.id, label: f.name };
    const total = waiting.reduce((sum, h) => sum + h.metalRemaining, 0);
    return {
      value: f.id,
      label: `${f.name} - ${formatWeight(total)} of ${gradeName(waiting[0].ingotGrade)} still in it`,
    };
  });
  // A furnace at its limit cannot take another batch until some are closed
  const selectedFurnace = furnaces.find((f) => f.id === formData.furnaceId);
  const furnaceIsFull =
    (selectedFurnace?.openBatches ?? 0) >= MAX_OPEN_BATCHES_PER_FURNACE;
  // A stock figure that never loaded is not evidence of an empty line, so the
  // client-side over-draw checks stand down and the API has the final say
  const stockKnown = !stockLoadFailed;

  // A part can only be added to the batch once
  const availablePartOptions = partOptions.filter(
    (option) => !partLines.some((line) => line.partId === option.value)
  );

  // Rows arrive already searched, filtered and paged by the API
  const filteredRecords = records;

  // Live DI preview, using the same helper the API uses
  const densityPairEntered =
    formData.densityAtmospheric !== "" && formData.densityVacuum !== "";
  const previewDensityIndex = densityPairEntered
    ? calculateDensityIndex(
        parseFloat(formData.densityAtmospheric),
        parseFloat(formData.densityVacuum)
      )
    : null;
  const densityPairError = densityPairEntered
    ? validateDensityPair(
        parseFloat(formData.densityAtmospheric),
        parseFloat(formData.densityVacuum)
      )
    : null;

  const activeFilterCount =
    (filterFurnaceId !== "ALL" ? 1 : 0) + (filterFrom ? 1 : 0) + (filterTo ? 1 : 0);

  const todayStr = formatDate(new Date());
  const todayProduction = records
    .filter((r) => formatDate(new Date(r.date)) === todayStr)
    .reduce((sum, r) => sum + r.goodParts, 0);

  const avgEfficiency = records.length > 0
    ? records.reduce((sum, r) => sum + r.efficiency, 0) / records.length
    : 0;

  const totalScrap = records.reduce((sum, r) => sum + r.totalScrap, 0);

  // What is going into the furnace for the batch being entered: fresh ingot
  // plus any scrap re-melted with it.
  /*
   * The charge, line by line, with the stock line each one comes out of.
   * Lines with no grade or no weight are ignored rather than blocking the
   * save: an empty row is someone who clicked "Add material" and changed
   * their mind.
   */
  const chargeDetail = chargeLines.map((line) => {
    const grade = alloyGrades.find((g) => g.id === line.gradeId);
    /*
     * Two weights, deliberately named apart: `typed` is the kg text as it was
     * entered, `weight` is the grams it means. Handing the grams back to the
     * input is what made "1" read as 1000 and left backspace fighting the
     * field, so the text is the only thing the input ever sees.
     */
    const weight = parseWeightInput(line.weight);
    const stockType = grade ? materialType(line.form, grade.name) : "";
    const stock = stockType ? (stockByType[stockType] ?? 0) : 0;
    return {
      key: line.key,
      gradeId: line.gradeId,
      form: line.form,
      typed: line.weight,
      grade,
      weight,
      stockType,
      stock,
      short: stockKnown && grade !== undefined && weight > stock,
    };
  });
  const filledCharge = chargeDetail.filter((l) => l.grade && l.weight > 0);

  /**
   * Commits the typed row to the charge.
   *
   * The same alloy and form twice is one material, not two: the weights are
   * added together, which is what a second trip to the same stock line means.
   * Refusals are shown on the row being typed rather than at the top of the
   * form, where they would be read as something wrong with the batch.
   */
  const addChargeDraft = () => {
    const grade = alloyGrades.find((g) => g.id === chargeDraft.gradeId);
    if (!grade) {
      setChargeDraftError("Choose the alloy");
      return;
    }
    const weight = parseWeightInput(chargeDraft.weight);
    if (weight <= 0) {
      setChargeDraftError("Enter how much is going in");
      return;
    }
    const existing = chargeLines.find(
      (l) => l.gradeId === grade.id && l.form === chargeDraft.form
    );
    if (existing) {
      setChargeLines(
        chargeLines.map((l) =>
          l === existing
            ? {
                ...l,
                weight: weightToInput(parseWeightInput(l.weight) + weight),
              }
            : l
        )
      );
    } else {
      setChargeLines([
        ...chargeLines,
        { ...newChargeLine(grade.id, chargeDraft.form), weight: chargeDraft.weight },
      ]);
    }
    // The alloy and form stay put: charging two forms of the same alloy, or
    // the same form of several, is the common case
    setChargeDraft({ ...chargeDraft, weight: "" });
    setChargeDraftError("");
  };

  const draftGrade = alloyGrades.find((g) => g.id === chargeDraft.gradeId);
  const draftStock = draftGrade
    ? (stockByType[materialType(chargeDraft.form, draftGrade.name)] ?? 0)
    : 0;
  /*
   * What is already on the charge for this line counts against the stock -
   * two 30 kg lines out of a 40 kg shelf is 20 kg short, and seeing that only
   * on save would be too late.
   */
  const draftAlreadyAdded = draftGrade
    ? chargeLines
        .filter((l) => l.gradeId === draftGrade.id && l.form === chargeDraft.form)
        .reduce((sum, l) => sum + parseWeightInput(l.weight), 0)
    : 0;
  const draftShort =
    stockKnown &&
    draftGrade !== undefined &&
    parseWeightInput(chargeDraft.weight) + draftAlreadyAdded > draftStock;
  /*
   * Everything charged from stock, whatever form it is in.
   *
   * Named for the ingot it used to be, back when scrap re-melt was a separate
   * pair of boxes. It is now the sum of EVERY line, which matters because the
   * total below used to add the scrap lines on top of this one and so counted
   * re-melted scrap twice.
   */
  const chargedFromStockTotal = filledCharge.reduce((sum, l) => sum + l.weight, 0);
  /** The alloy this heat is declared to come out as. */
  const resultGrade = alloyGrades.find((g) => g.id === formData.resultGradeId);
  /*
   * The element limits the assay is measured against: this alloy's own, where
   * the admin has entered them. A grade with no spec falls back to the LM6
   * grid, which is what every heat used to be judged by.
   */
  const specElements = elementsForSpec(resultGrade?.compositionSpec);
  /*
   * Whose limits the assay is being judged against, and whether they are
   * really that alloy's.
   *
   * The element grid has always followed the declared result alloy, but every
   * label on it said LM6 - so a heat coming out as LM16 was measured against
   * LM16's limits under an LM6 heading, and against LM6's limits, still
   * called LM6, when nobody had given LM16 any. The first was a lie about the
   * figures; the second was a silent fallback. Both are now said out loud.
   */
  const specIsOwn = hasCompositionSpec(resultGrade?.compositionSpec);
  const specLabel = specIsOwn && resultGrade ? resultGrade.name : "LM6";

  // Al is auto-filled from the balance, so it does not count as a reading
  const enteredElementCount = specElements.filter(
    (e) => e.symbol !== "Al" && (elementValues[e.symbol] ?? "").trim() !== ""
  ).length;
  const scrapUsedTotal = filledCharge
    .filter((l) => l.form !== "INGOT")
    .reduce((sum, l) => sum + l.weight, 0);

  /*
   * Metal left in the chosen furnace by its last heat.
   *
   * Only the heels that can actually go into THIS heat are offered: same
   * furnace, because molten metal does not move on its own, and same alloy,
   * because an LM6 heel in an LM9 heat contaminates it. Anything else would be
   * a choice the server is going to refuse.
   */
  /*
   * Metal left in the chosen furnace by its last heat.
   *
   * Same furnace only - molten metal does not move on its own. The alloy no
   * longer has to match: that metal is simply another input, and the operator
   * declares what the mixture comes out as. An LM10 heel charged with fresh
   * LM6 may well be declared LM11.
   */
  const usableHeels = heels.filter((h) => h.furnaceId === formData.furnaceId);
  // Carrying the leftover is compulsory - molten metal already in the furnace
  // cannot be left behind. So when a usable heel exists the charge always
  // includes one: the operator's explicit pick, or the first usable heel by
  // default (they can only change WHICH when more than one is waiting). It is
  // only ever null when there is genuinely no leftover.
  const chosenHeel =
    usableHeels.find((h) => h.id === carriedFromId) ?? usableHeels[0] ?? null;
  /*
   * The heel this heat is charged with.
   *
   * For a NEW batch it is the leftover waiting in the furnace. For one being
   * amended it is whatever that batch was recorded as carrying in - read off
   * the record, never off the waiting list. The waiting list holds UNCLAIMED
   * leftovers, and a closed batch's own leftover is unclaimed until the next
   * heat takes it: amending 26K07 was therefore offering 26K07 its own 92.05
   * kg as an input, on top of the 29.05 kg it really carried in.
   */
  const carriedWeight = editingRecord
    ? editingRecord.carriedInWeight ?? 0
    : chosenHeel?.metalRemaining ?? 0;

  /*
   * The charge is everything in the furnace: every line that came out of
   * stock, plus the heel already sitting there.
   *
   * `scrapUsedTotal` is NOT added - it is a subset of chargedFromStockTotal,
   * kept only for the "of it re-melted scrap" caption. Adding it here counted
   * every re-melted line twice, so a heat charged with 120 kg of ingot and
   * 108 kg of scrap read as 336 kg.
   */
  const totalCharge = chargedFromStockTotal + carriedWeight;

  /*
   * The size of the chosen bhatti, and whether this charge fits.
   *
   * Null when the furnace has no capacity on record, in which case nothing is
   * shown and nothing is blocked - the API takes the same view. Checking it
   * here as well as server-side is not belt-and-braces for its own sake: the
   * operator finds out while the figures are still on screen, instead of
   * after a submit that throws the form away.
   */
  const furnaceCapacityG =
    selectedFurnace?.capacity && selectedFurnace.capacity > 0
      ? selectedFurnace.capacity
      : null;
  const chargeOverCapacity =
    furnaceCapacityG !== null && totalCharge > furnaceCapacityG;
  /*
   * The leftover against the furnace, not against this batch's own charge.
   *
   * The charge is the obvious thing to compare it with, and the API does -
   * but a charge can be corrected downwards afterwards, which leaves that
   * comparison passing while the leftover stays impossible. The bhatti's own
   * size does not move when the paperwork does.
   */
  const heelOverCapacity =
    furnaceCapacityG !== null &&
    parseWeightInput(formData.metalRemaining) > furnaceCapacityG;

  const resetForm = () => {
    setCarriedFromId(null);
    setManualScrap(new Set());
    setChargeLines([]);
    setChargeDraft({ gradeId: "", form: "INGOT", weight: "" });
    setChargeDraftError("");
    setFormData({
      furnaceId: "",
      operatorId: "",
      batchNumber: "",
      batchDate: "",
      resultGradeId: "",
      densityAtmospheric: "",
      densityVacuum: "",
      runnerRaiserScrap: "",
      spillageScrap: "",
      piggingScrap: "",
      rejectedPartScrap: "",
      metalRemaining: "",
      notes: "",
    });
    setPartLines([]);
    setPartToAdd("");
    setElementValues({});
    setElementGrams({});
    setGramsOpen(new Set());
    setAlIsAuto(true);
    setError("");
  };

  const handleExport = async () => {
    setIsExporting(true);
    try {
      // Export the whole filtered result set, not just the page on screen
      const params: Record<string, string> = {};
      if (debouncedSearch) params.search = debouncedSearch;
      if (filterFurnaceId !== "ALL") params.furnaceId = filterFurnaceId;
      if (filterFrom) params.from = filterFrom;
      if (filterTo) params.to = filterTo;

      const records = await fetchAllPages<ProductionRecord>(
        "/api/production",
        params
      );

      await exportToExcel(timestampedFilename("production-batches"), [
        sheet<ProductionRecord>({
          name: "Production Batches",
          rows: records,
          columns: [
            { header: "Batch Number", value: (r) => r.batchNumber, width: 22 },
            { header: "Date", value: (r) => formatDate(new Date(r.date)), width: 14 },
            { header: "Furnace", value: (r) => r.furnace?.name ?? "" },
            {
              header: "Parts",
              value: (r) =>
                r.items.map((i) => `${i.part.partCode} x${i.quantityProduced}`).join(", "),
              width: 38,
            },
            { header: "Produced", value: (r) => r.quantityProduced },
            { header: "Good", value: (r) => r.goodParts },
            { header: "Rejected", value: (r) => r.rejectedParts },
            { header: "Aluminium Used (kg)", value: (r) => weightForExport(r.aluminumUsed), width: 18 },
            { header: "LM6 (kg)", value: (r) => weightForExport(r.aluminumUsedLM6), width: 12 },
            { header: "LM9 (kg)", value: (r) => weightForExport(r.aluminumUsedLM9), width: 12 },
            { header: "LM25 (kg)", value: (r) => weightForExport(r.aluminumUsedLM25), width: 12 },
            { header: "Runner & Raiser (kg)", value: (r) => weightForExport(r.runnerRaiserScrap), width: 18 },
            { header: "Spillage (kg)", value: (r) => weightForExport(r.spillageScrap) },
            { header: "Pigging (kg)", value: (r) => weightForExport(r.piggingScrap) },
            { header: "Rejected Part (kg)", value: (r) => weightForExport(r.rejectedPartScrap), width: 18 },
            { header: "Total Scrap (kg)", value: (r) => weightForExport(r.totalScrap), width: 16 },
            { header: "Scrap Re-melted (kg)", value: (r) => weightForExport(r.totalScrapUsed), width: 20 },
            {
              header: "Efficiency (%)",
              value: (r) => Number(r.efficiency.toFixed(2)),
              width: 14,
            },
            {
              header: "Density Index (%)",
              value: (r) =>
                r.densityIndex != null ? Number(r.densityIndex.toFixed(2)) : "",
              width: 16,
            },
            { header: "Density ρA", value: (r) => r.densityAtmospheric ?? "" },
            { header: "Density ρB", value: (r) => r.densityVacuum ?? "" },
            {
              header: "Composition",
              value: (r) =>
                readComposition(r.composition)
                  .map((c) => `${c.key}: ${c.value}`)
                  .join(", "),
              width: 38,
            },
            { header: "Recorded By", value: (r) => r.user?.name ?? "", width: 18 },
            { header: "Notes", value: (r) => r.notes ?? "", width: 30 },
          ],
        }),
      ]);
    } catch (err) {
      console.error("Export failed:", err);
      setError("Failed to export production batches");
    } finally {
      setIsExporting(false);
    }
  };

  /**
   * Writes one element reading and, while aluminium is still on auto, refreshes
   * it from the new balance. An impossible balance is left blank rather than
   * shown as a negative percentage.
   */
  const setElementValue = (symbol: string, value: string) => {
    setElementValues((current) => {
      const next = { ...current, [symbol]: value };
      if (symbol === "Al" || !alIsAuto) return next;

      const { balance, overflow } = aluminiumBalance(next);
      next.Al = balance === null || overflow ? "" : String(balance);
      return next;
    });
  };

  /** Hands aluminium back to the computed balance after a manual override. */
  const restoreAutoAluminium = () => {
    setAlIsAuto(true);
    setElementValues((current) => {
      const { balance, overflow } = aluminiumBalance(current);
      return { ...current, Al: balance === null || overflow ? "" : String(balance) };
    });
  };


  const addPartLine = (partId: string) => {
    if (!partId || partLines.some((l) => l.partId === partId)) return;
    setPartLines((lines) => [...lines, { partId, quantityProduced: "", goodParts: "" }]);
    setPartToAdd("");
  };

  const removePartLine = (partId: string) => {
    setPartLines((lines) => lines.filter((l) => l.partId !== partId));
  };

  const updatePartLine = (partId: string, patch: Partial<PartLine>) => {
    setPartLines((lines) =>
      lines.map((l) => (l.partId === partId ? { ...l, ...patch } : l))
    );
  };

  // Batch totals, derived from the lines
  const batchTotals = partLines.reduce(
    (acc, line) => {
      const qty = parseInt(line.quantityProduced) || 0;
      const good = parseInt(line.goodParts) || 0;
      return {
        quantityProduced: acc.quantityProduced + qty,
        goodParts: acc.goodParts + good,
        rejectedParts: acc.rejectedParts + Math.max(0, qty - good),
      };
    },
    { quantityProduced: 0, goodParts: 0, rejectedParts: 0 }
  );

  /**
   * What the parts on this batch say the metal should look like.
   *
   * Each part carries its pouring weight and the gating that comes off it, so
   * once the counts are entered both figures follow: how much runner scrap to
   * expect back, and how much metal the moulds took in total. Shown next to the
   * inputs so the operator can compare before saving - they are a reference,
   * not a limit, and nothing is validated against them.
   *
   * Counted on castings poured, not good ones: a casting that was rejected
   * still had its gating cut off.
   */
  const expectedFromParts = React.useMemo(() => {
    const lines = partLines
      .map((line) => {
        const qty = parseInt(line.quantityProduced) || 0;
        const part = parts.find((p) => p.id === line.partId);
        if (qty <= 0 || !part) return null;
        return {
          quantityProduced: qty,
          goodParts: parseInt(line.goodParts) || 0,
          part: {
            weightPerPiece: part.weightPerPiece,
            pouringWeight: part.pouringWeight,
          },
        };
      })
      .filter((l): l is NonNullable<typeof l> => l !== null);

    // Same function the server uses to work these out, so the figures on
    // screen and the figures saved cannot drift apart
    const out = castingOutput(lines);
    return { ...out, known: lines.length > 0 && out.complete };
  }, [partLines, parts]);

  /*
   * Who weighs the rejected castings in this heat.
   *
   * A decored part cannot be judged until the core sand is knocked out, so its
   * rejects are found - and weighed - in the FETTLING SHOP, as they are
   * decored, and the weight goes on the fettling sheet. This screen does not
   * ask for it at all in that case. Nothing decored in the heat means the
   * castings were judged at the furnace as they came off, so the weight is
   * asked for here, with the castings count.
   *
   * One figure covers the whole batch, so a single decored part makes it the
   * shop's: the rest of the heat cannot be complete before they have seen it.
   * The same call runs on the server - see rejectsJudgedInFettling.
   */
  const rejectsInFettling = React.useMemo(() => {
    const chosen = partLines
      .map((line) => parts.find((p) => p.id === line.partId))
      .filter((p): p is Part => Boolean(p));
    return rejectsJudgedInFettling(chosen);
  }, [partLines, parts]);

  /**
   * Whether this screen is the one that collects the rejected-part weight -
   * which decides whether a figure may be filled in for the operator.
   *
   * The castings stage of a heat with no decoring in it, and an amendment,
   * where the admin holds the whole batch on one screen.
   */
  const rejectedWeightHere = (showParts || isAmending) && !rejectsInFettling;
  /** Castings that did not pass, across the batch - for the wording only. */
  const rejectedCount = partLines.reduce((sum, line) => {
    const qty = parseInt(line.quantityProduced) || 0;
    const good = parseInt(line.goodParts) || 0;
    return sum + Math.max(0, qty - good);
  }, 0);
  /** The castings stage asks for it when nothing in the heat is decored. */
  const rejectedAtCastings = showParts && !rejectsInFettling && !isAmending;
  /**
   * Castings were turned down here, but nobody said what they weigh.
   *
   * A rejected casting is metal. Counting two as bad and leaving the weight at
   * nothing books the castings as scrapped and the metal as never having
   * existed - the heat then balances only because the loss is hidden, and the
   * rejected-part line never gets the kilos it is owed.
   *
   * Only where this screen is the one that collects the figure. A decored
   * heat's rejects are weighed in the fettling shop as the sand comes out, so
   * a zero on the batch is correct there and must not be blocked - which is
   * also why every heat already on the books is unaffected: all of them are
   * decored.
   *
   * Blank and a typed 0 are treated the same. Both say "no metal", and
   * neither is true of a casting that exists.
   */
  const rejectedWeightMissing =
    rejectedWeightHere &&
    rejectedCount > 0 &&
    parseWeightInput(formData.rejectedPartScrap) <= 0;
  /*
   * The closing stage never asks for it any more.
   *
   * It used to, for a decored heat. But the shop does not find those rejects
   * at the moment a batch happens to be closed - it finds them one tray at a
   * time, as the castings are decored - so the weight belongs on the fettling
   * sheet, line by line, and not on a single box here. Amending is the one
   * exception - but only where there is something for the admin to correct.
   *
   * A decored heat's rejects are weighed in the fettling shop, tray by tray,
   * and never touch this record: the field is on no other screen for such a
   * heat, so the stored figure is 0 and stays 0. Amend does not go through the
   * closing stage's guard - it books whatever it is sent - so an editable box
   * here is one an admin can type a real weight into, and that weight would
   * double-book the same metal the fettling sheet already booked.
   *
   * It is still shown when a figure IS stored, which is every heat closed
   * before the weight moved to fettling: that stock was booked against this
   * record and has to stay correctable.
   */
  const storedRejectedPartScrap = editingRecord?.rejectedPartScrap ?? 0;
  const rejectedAtClosing =
    isAmending && (!rejectsInFettling || storedRejectedPartScrap > 0);
  /**
   * The same rule for the runner & riser, which is now always weighed in the
   * fettling shop at riser cutting. A box reading 0 on a heat whose runner was
   * weighed on the fettling sheet invites exactly the double count above.
   */
  const storedRunnerRaiserScrap = editingRecord?.runnerRaiserScrap ?? 0;
  const runnerAtAmend = isAmending && storedRunnerRaiserScrap > 0;
  /**
   * Whether the closing screen shows the rejected weight back as a fact.
   *
   * Only when there IS one. A heat judged at the furnace carries the figure
   * the castings stage took, and repeating it while the batch is closed is
   * worth the space - it is part of what the manager is signing off. A decored
   * heat has nothing yet: the shop weighs those rejects tray by tray as they
   * are decored, so the box could only ever read "0 kg" here, which reads as
   * "no rejects" rather than "not counted yet". An empty box that cannot be
   * filled in is worse than no box, so it is left out and the absence is said
   * in one line instead.
   */
  const rejectedShownAtClosing =
    !rejectedAtClosing && parseWeightInput(formData.rejectedPartScrap) > 0;
  /**
   * How many boxes the closing screen's scrap row holds, so it can be laid out
   * without a gap where a hidden one used to be.
   */
  /**
   * The furnace's leftover as it stands before this screen's pigging.
   *
   * The stored figure is net of the pigging stored with it, so the pigging
   * already taken out is added back - exactly as the server does it, so the
   * number under the box is the number that will be saved.
   */
  const heelBeforePigging = editingRecord
    ? (editingRecord.metalRemaining ?? 0) + editingRecord.piggingScrap
    : 0;
  /** What will be left in the bhatti once this pigging is taken out. */
  const heelAfterPigging =
    heelBeforePigging - parseWeightInput(formData.piggingScrap);
  const closingScrapBoxes =
    2 + (runnerAtAmend ? 1 : 0) + (rejectedAtClosing || rejectedShownAtClosing ? 1 : 0);

  /**
   * The charge this batch had to work with, and what should be left of it.
   *
   * Charge is fixed once the furnace is charged, so it comes off the record
   * being completed; what is left is that less everything poured into moulds.
   */
  /*
   * The metal this batch had to pour from.
   *
   * Fixed when completing - the charge was recorded hours ago and is not on
   * screen. When amending it IS on screen and being edited, so the figures
   * have to follow what is being typed; reading the stored charge there meant
   * raising it to fix an over-poured batch changed nothing.
   */
  const completionCharge = isAmending
    ? // totalCharge already counts the heel, so adding carriedInWeight here
      // put it in twice - 228 kg of charge plus a 29 kg heel read as 257 kg
      // of charge and a 286 kg furnace
      totalCharge
    : editingRecord
      ? chargeOf(editingRecord)
      : totalCharge;
  /*
   * Metal that left the furnace without going into a mould.
   *
   * Spillage was swept off the floor and pigs were ladled out: both are stock
   * on the floor now, and neither is still in the bhatti. The server is
   * explicit about it - "pigging comes OUT of the furnace" - and refuses to
   * leave it standing as the leftover as well, because 100 kg left with 50 kg
   * pigged became 50 kg of stock AND a full 100 kg carried into the next heat.
   *
   * The form was proposing exactly that. Both figures are on screen while
   * amending, so they are read from the form and the suggestion follows them
   * as they are typed.
   */
  const leftFurnaceAsScrap =
    parseWeightInput(formData.spillageScrap) +
    parseWeightInput(formData.piggingScrap);
  /*
   * What should still be in the bhatti: everything charged, less everything
   * poured, less what was ladled or spilt out of it.
   *
   * At the castings stage the spillage and the pigging have not been asked
   * for yet, so both are zero and this is the plain charge-less-poured sum it
   * has always been. It is on an amendment, where all four figures are on
   * screen at once, that the difference showed - and the stored leftover is
   * itself net of its pigging, so comparing the two without this was
   * comparing a net figure against a gross one and always finding a gap.
   */
  const suggestedRemaining = Math.max(
    0,
    suggestedHeel(completionCharge, expectedFromParts.poured) - leftFurnaceAsScrap
  );

  /**
   * What the castings entered would take out of the furnace, against what went
   * in.
   *
   * A heat charged with 100 kg making 15 castings that need 10 kg each is
   * usually a miscount - the metal was not there. Usually, not always: metal
   * gets added from another furnace and a part weight can be wrong on the
   * drawing. So this asks for a note rather than refusing the figures.
   */
  const capacity = React.useMemo(() => {
    let needed = 0;
    // The largest castings first - they are what a count has to come off
    for (const line of partLines) {
      const qty = parseInt(line.quantityProduced) || 0;
      if (qty <= 0) continue;
      const part = parts.find((p) => p.id === line.partId);
      if (!part) continue;
      needed += qty * castingMetal(part);
    }

    // One part is the common case, and the only one where "that many fit" is
    // unambiguous advice
    const only = partLines.length === 1
      ? parts.find((p) => p.id === partLines[0].partId)
      : undefined;
    const maxCastings = only
      ? Math.floor(completionCharge / Math.max(1, castingMetal(only)))
      : null;

    return {
      needed,
      over: completionCharge > 0 && needed > completionCharge,
      maxCastings,
    };
  }, [partLines, parts, completionCharge]);

  /*
   * Scrap fields fill themselves in from the parts.
   *
   * Every casting's gating comes off it and every rejected casting is scrap,
   * and the parts carry the weights, so making the operator work that out on
   * paper was asking for arithmetic they should not have to do. Typing in a
   * field marks it theirs and this stops touching it - the bench scale wins
   * over the calculation, the same way it does on the fettling sheet.
   *
   * Only on a fresh completion: amending a saved batch prefills the figures
   * that were actually recorded, which must not be overwritten.
   */
  const [manualScrap, setManualScrap] = React.useState<Set<string>>(new Set());
  React.useEffect(() => {
    /*
     * Each figure fills in on the stage that shows it.
     *
     * This guard used to name "complete" and "amend" only - written before the
     * castings and the scrap became separate stages. The leftover then moved
     * to the castings stage, which this did not list, so the field sat empty
     * there and saved as 0: a furnace with 100 kg still in it recorded as
     * empty, and the next heat offered nothing to carry over.
     */
    if (!showParts && !showScrap) return;
    if (expectedFromParts.poured <= 0) return;
    setFormData((prev) => ({
      ...prev,
      /*
       * The scrap figures need the parts' pouring weights - without them the
       * gating is unknown and a guess would be worse than a blank.
       *
       * What is left in the furnace does not: it is what went in less what was
       * poured, and the castings' own weight is a floor for that even when the
       * gating was never measured. So it fills itself in either way.
       */
      /*
       * Runner & raiser is not filled in, and is no longer even asked for.
       *
       * It used to be calculated from the parts' gating weights - and the
       * figure that appeared was the figure that got saved, because nobody
       * retypes a field that already looks answered, which is how a batch ends
       * up holding scrap it never made. It is now weighed where it is cut, in
       * the fettling shop, per part line at riser cutting.
       *
       * Spillage and pigging are not filled in either: nothing on the castings
       * can tell you how much metal never reached a mould. The field carries a
       * ceiling instead - the metal still unaccounted for - which is guidance,
       * not an entry.
       */
      // Only on the screen that asks for it: the castings stage of a heat with
      // no decoring, or an amendment. A decored heat's rejects are weighed in
      // the fettling shop and never pass through this form.
      ...(rejectedWeightHere && expectedFromParts.known
        ? {
            rejectedPartScrap: manualScrap.has("rejectedPartScrap")
              ? prev.rejectedPartScrap
              : weightToInput(expectedFromParts.rejectedPart),
          }
        : {}),
      // What is left in the furnace is asked for with the castings
      ...(showParts
        ? {
            metalRemaining: manualScrap.has("metalRemaining")
              ? prev.metalRemaining
              : weightToInput(suggestedRemaining),
          }
        : {}),
    }));
  }, [
    batchModal,
    expectedFromParts,
    suggestedRemaining,
    manualScrap,
    rejectedWeightHere,
  ]);



  /**
   * Stage 1 - charge the furnace.
   *
   * This is all an operator can know when the metal goes in, so it is all the
   * form asks for. The batch opens as PENDING and is filled in later.
   */
  const handleCreateBatch = async () => {
    if (!formData.furnaceId) {
      setError("Select the furnace this batch was run on");
      return;
    }
    if (furnaceIsFull) {
      setError(
        `${selectedFurnace?.name ?? "That furnace"} already has ${selectedFurnace?.openBatches} batches waiting to be completed`
      );
      return;
    }
    // Any of the three will do: a heat can run on fresh ingot, on re-melted
    // scrap, or on nothing but what the last heat left behind. What it cannot
    // be is empty.
    if (totalCharge <= 0) {
      setError(
        "Enter the metal charged into this heat, or carry over what is left in the furnace"
      );
      return;
    }
    if (chargeOverCapacity && furnaceCapacityG !== null) {
      setError(
        `This charge comes to ${formatWeight(totalCharge)}, but ${
          selectedFurnace?.name ?? "that furnace"
        } only holds ${formatWeight(furnaceCapacityG)}.`
      );
      return;
    }
    if (!formData.resultGradeId) {
      setError("Choose the alloy this heat comes out as");
      return;
    }
    // Each line against its own stock line: they are different metal, and a
    // single total would hide which one is short
    for (const line of chargeDetail) {
      if (!line.grade || line.weight <= 0) continue;
      if (line.short) {
        setError(
          `Only ${formatWeight(line.stock)} of ${line.grade.name} ${formSpec(line.form).label.toLowerCase()} in stock`
        );
        return;
      }
    }

    await submitBatch("/api/production", "POST", {
      furnaceId: formData.furnaceId,
      // Blank is allowed - the batch matters more than the label on it
      operatorId: formData.operatorId || null,
      // Only sent when writing up an earlier day; the server refuses these
      // from anyone but an admin
      ...(backdating
        ? {
            batchNumber: formData.batchNumber.trim(),
            date: formData.batchDate || undefined,
          }
        : {}),
      // The server re-reads the weight from that batch rather than trusting a
      // number from here - it is metal, and only one heat may have it.
      // Resolved (not the raw state) so the compulsory default heel is carried
      // even when the operator never explicitly picked one.
      carriedFromId: chosenHeel?.id ?? null,
      /*
       * Declared, not derived: the operator says what this mixture comes out
       * as, and the server books the scrap and the leftover metal to it.
       */
      resultGradeId: formData.resultGradeId,
      charges: filledCharge.map((line) => ({
        gradeId: line.gradeId,
        form: line.form,
        weight: line.weight,
      })),
    });
  };

  /** Stage 2 - what the assay said. Both parts optional. */
  const handleRecordMelt = async () => {
    if (!editingRecord) return;

    for (const element of specElements) {
      const { error: elementError } = checkElementValue(
        element,
        elementValues[element.symbol] ?? ""
      );
      if (elementError) {
        setError(`${element.name} (${element.symbol}): ${elementError.toLowerCase()}`);
        return;
      }
    }

    await submitBatch(`/api/production/${editingRecord.id}`, "PATCH", {
      stage: "melt",
      densityAtmospheric: formData.densityAtmospheric || undefined,
      densityVacuum: formData.densityVacuum || undefined,
      composition: buildCompositionEntries(elementValues, elementGrams),
    });
  };

  /** Stage 3 - count the castings and what is left in the furnace. */
  const handleRecordParts = async () => {
    if (!editingRecord) return;

    if (heelOverCapacity && furnaceCapacityG !== null) {
      setError(
        `${formatWeight(parseWeightInput(formData.metalRemaining))} cannot be left in ` +
          `${selectedFurnace?.name ?? "that furnace"} - it only holds ${formatWeight(furnaceCapacityG)}.`
      );
      return;
    }

    /*
     * The only thing standing in the way: an unexplained overshoot.
     *
     * The figures are saved either way - the person at the furnace knows what
     * happened - but a batch whose parts need more metal than went in is
     * unreadable a month later without a line saying why.
     */
    if (capacity.over && formData.notes.trim().length < 10) {
      setError(
        "Write a proper reason (a sentence or so) for making more parts than the metal can make"
      );
      return;
    }

    if (partLines.length === 0) {
      setError("Add at least one part to this batch");
      return;
    }
    for (const line of partLines) {
      const qty = parseInt(line.quantityProduced) || 0;
      const good = parseInt(line.goodParts) || 0;
      const part = parts.find((p) => p.id === line.partId);
      if (qty <= 0) {
        setError(`Enter the quantity produced for ${part?.name ?? "each part"}`);
        return;
      }
      if (good > qty) {
        setError(`Good parts cannot exceed quantity produced for ${part?.name ?? "a part"}`);
        return;
      }
    }

    await submitBatch(`/api/production/${editingRecord.id}`, "PATCH", {
      // The castings and what they left behind. No scrap figures: the runners
      // have not been cut and weighed yet, and sending 0 would book that.
      stage: "parts",
      items: partLines.map((line) => ({
        partId: line.partId,
        quantityProduced: parseInt(line.quantityProduced) || 0,
        goodParts: parseInt(line.goodParts) || 0,
      })),
      metalRemaining: parseWeightInput(formData.metalRemaining),
      /*
       * The rejected castings, when this heat is judged at the furnace.
       * Omitted entirely for a decored heat - the field is not on screen and
       * the figure is the fettling shop's, so sending 0 would book a weight
       * nobody has measured yet. The API refuses it from here either way.
       */
      ...(rejectsInFettling
        ? {}
        : { rejectedPartScrap: parseWeightInput(formData.rejectedPartScrap) }),
      notes: formData.notes,
    });
  };

  /** Stage 4 - weigh the scrap and close the batch. */
  const handleCompleteBatch = async () => {
    if (!editingRecord) return;

    await submitBatch(`/api/production/${editingRecord.id}`, "PATCH", {
      // The castings were counted at the previous stage and are not on screen,
      // so they are left out and the batch keeps what it already holds
      stage: "complete",
      /*
       * Spillage and pigging: the two figures this stage exists to collect.
       *
       * Both are metal that never reached a mould, and each lands on its own
       * stock line. Spillage is waste - spilt, dirty, whatever it picked up.
       * A pig is clean metal cast on purpose, which a later heat is charged
       * with by name, so the two cannot share a line without the furnace
       * losing track of which it is melting.
       */
      spillageScrap: parseWeightInput(formData.spillageScrap),
      piggingScrap: parseWeightInput(formData.piggingScrap),
      /*
       * Two figures are deliberately NOT sent from here.
       *
       * The runner & riser is cut off in the fettling shop and weighed there,
       * per part, at riser cutting. The rejected-part weight is the fettling
       * shop's too whenever the heat is decored, and was weighed at the
       * furnace with the castings when it is not. Either way this screen did
       * not collect them, so it does not restate them - the batch keeps what
       * it holds, and the server refuses a change sent from the wrong desk.
       */
      notes: formData.notes,
    });
  };

  /**
   * The shared half of all three stages: send it, fold the returned record
   * back into the list, close the dialog. Stock moves at stage 1 and stage 3,
   * so the lookups are refreshed either way.
   */
  const submitBatch = async (
    url: string,
    method: "POST" | "PATCH",
    payload: Record<string, unknown>
  ) => {
    setIsLoading(true);
    setError("");

    try {
      const response = await fetch(url, {
        method,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      const data = await response.json();

      if (data.success) {
        setBatchModal(null);
        setEditingRecord(null);
        resetForm();

        // The rows are re-read rather than patched in place: saving can move a
        // batch to the OTHER tab - completing one takes it out of In Progress -
        // and the two lists are filtered in the database, so only a fresh query
        // knows which one it now belongs to.
        if (method === "POST") {
          // A new batch is PENDING, so show the list it actually landed in.
          // Changing the tab re-runs the query on its own; it is only when the
          // tab is already right that the refetch has to be asked for.
          setListTab("inProgress");
          if (listTab === "inProgress") await fetchRecords();
        } else {
          await fetchRecords();
        }

        await fetchLookups();
        // Completing or amending a batch puts castings on the shop floor, so
        // an open Shop Floor or Fettling tab needs to know
        announcePiecesChanged();
      } else {
        setError(data.error || "Failed to save batch");
      }
    } catch (err) {
      console.error("Error saving batch:", err);
      setError("Failed to save batch");
    } finally {
      setIsLoading(false);
    }
  };

  /*
   * The batch an admin has asked to delete, held until they confirm.
   *
   * Deleting is not an edit: the stock movements are reversed, the castings
   * come back off the shop floor and the row goes. So the dialog says what
   * will happen to each of those before it happens, and the batch number has
   * to be typed to arm the button - a misclick in a table of similar-looking
   * rows should not be able to destroy a heat.
   */
  const [deleting, setDeleting] = React.useState<ProductionRecord | null>(null);
  const [deleteConfirmText, setDeleteConfirmText] = React.useState("");
  const [deleteBusy, setDeleteBusy] = React.useState(false);
  const [deleteError, setDeleteError] = React.useState<string | null>(null);

  const askDelete = (record: ProductionRecord) => {
    setDeleting(record);
    setDeleteConfirmText("");
    setDeleteError(null);
  };

  const confirmDelete = async () => {
    if (!deleting) return;
    setDeleteBusy(true);
    setDeleteError(null);
    try {
      const response = await fetch(`/api/production/${deleting.id}`, {
        method: "DELETE",
      });
      const data = await response.json();
      if (!data.success) {
        setDeleteError(data.error || "Could not delete the batch");
        return;
      }
      setDeleting(null);
      // The panel may be open on the batch that has just gone
      if (selectedRecord?.id === deleting.id) closeDetail();
      await fetchRecords();
      await fetchLookups();
      announcePiecesChanged();
    } catch (err) {
      console.error("Error deleting batch:", err);
      setDeleteError("Could not delete the batch");
    } finally {
      setDeleteBusy(false);
    }
  };

  /** Open the detail panel on a batch, with an editable copy of its figures. */
  const openDetail = (record: ProductionRecord) => {
    const seeded = draftFromRecord(record);
    setDetailDraft(seeded);
    setDetailBaseline(JSON.stringify(seeded));
    setDetailError(null);
    setDetailSaved(false);
  };

  const closeDetail = () => {
    setIsViewModalOpen(false);
    setSelectedRecord(null);
    setDetailDraft(null);
    setDetailBaseline("");
    setDetailError(null);
    setDetailSaved(false);
  };

  /** Change one field of the draft. */
  const editDetail = (patch: Partial<DetailDraft>) => {
    setDetailSaved(false);
    setDetailDraft((draft) => (draft ? { ...draft, ...patch } : draft));
  };

  /** Add a blank material row to the charge. */
  const addDetailCharge = () => {
    if (!detailDraft) return;
    editDetail({
      charges: [
        ...detailDraft.charges,
        {
          key: detailRowKey(),
          gradeId: allAlloyGrades[0]?.id ?? "",
          form: "INGOT",
          weight: "",
          fromHeel: false,
        },
      ],
    });
  };

  /** Add a blank part row to the output. */
  const addDetailItem = () => {
    if (!detailDraft) return;
    editDetail({
      items: [
        ...detailDraft.items,
        { key: detailRowKey(), partId: "", quantityProduced: "", goodParts: "" },
      ],
    });
  };

  /** Add a blank composition row. */
  const addDetailElement = () => {
    if (!detailDraft) return;
    editDetail({
      composition: [
        ...detailDraft.composition,
        { key: detailRowKey(), symbol: "", value: "" },
      ],
    });
  };

  /**
   * Has anything actually been typed over?
   *
   * Compared as text against the copy the panel opened with, so putting a
   * figure back the way it was makes the Update button go away again - which
   * is the honest answer to "is there anything to save".
   */
  const detailDirty =
    detailDraft !== null && JSON.stringify(detailDraft) !== detailBaseline;

  /**
   * Whether the detail panel offers its figures as inputs.
   *
   * Admins only, and only for a batch that has actually been closed: an open
   * one is still being entered stage by stage, and the stage screens are
   * where that belongs.
   */
  const canEditDetail =
    isAdmin && detailDraft !== null && selectedRecord?.status === "COMPLETED";

  /** The charge as the draft now stands, in grams. */
  const detailChargeTotal = (detailDraft?.charges ?? []).reduce(
    (sum, line) => sum + parseWeightInput(line.weight),
    0
  );

  /*
   * The output side of the balance, as the draft now stands.
   *
   * Good castings and scrap generated have no columns of their own - the
   * first is counts times the part's weight, the second is the three scrap
   * figures added up. They were being read off the SAVED record while the
   * sections feeding them were being edited, so correcting a casting count
   * left the Metal Balance showing the old answer and the panel looked as
   * though those figures could not be changed at all.
   */
  const detailGoodWeight = (detailDraft?.items ?? []).reduce((sum, line) => {
    const part = parts.find((p) => p.id === line.partId);
    const qty = parseInt(line.quantityProduced) || 0;
    // Clamped, so a half-typed "good" above the quantity cannot inflate the
    // balance while it is being corrected
    const good = Math.min(parseInt(line.goodParts) || 0, qty);
    return sum + good * (part?.weightPerPiece ?? 0);
  }, 0);
  const detailScrapTotal = detailDraft
    ? parseWeightInput(detailDraft.runnerRaiserScrap) +
      parseWeightInput(detailDraft.spillageScrap) +
      parseWeightInput(detailDraft.piggingScrap) +
      parseWeightInput(detailDraft.rejectedPartScrap)
    : 0;
  const detailScrapUsedTotal = (detailDraft?.charges ?? [])
    .filter((line) => !line.fromHeel && line.form !== "INGOT")
    .reduce((sum, line) => sum + parseWeightInput(line.weight), 0);

  /**
   * Save the corrected batch through the same amend endpoint the Update form
   * uses, so there is one set of rules about what a batch may say - not one
   * for the big form and a looser one for the panel.
   */
  const saveDetailEdits = async () => {
    if (!selectedRecord || !detailDraft) return;

    const heel = parseWeightInput(detailDraft.metalRemaining);
    const furnaceOnRecord = furnaces.find(
      (f) => f.id === selectedRecord.furnace?.id
    );
    const capacity =
      furnaceOnRecord?.capacity && furnaceOnRecord.capacity > 0
        ? furnaceOnRecord.capacity
        : null;

    /*
     * The same three refusals the API makes, made here first so the admin
     * hears them with the figures still on screen rather than after a round
     * trip that throws the panel back to how it was.
     */
    if (detailChargeTotal <= 0) {
      setDetailError("A batch has to be charged with something");
      return;
    }
    if (heel > detailChargeTotal) {
      setDetailError(
        `${formatWeight(heel)} cannot be left in the furnace when only ${formatWeight(detailChargeTotal)} went into it.`
      );
      return;
    }
    if (capacity !== null && heel > capacity) {
      setDetailError(
        `${selectedRecord.furnace?.name ?? "That furnace"} only holds ${formatWeight(capacity)}.`
      );
      return;
    }
    if (capacity !== null && detailChargeTotal > capacity) {
      setDetailError(
        `The charge comes to ${formatWeight(detailChargeTotal)}, but ${selectedRecord.furnace?.name ?? "that furnace"} only holds ${formatWeight(capacity)}.`
      );
      return;
    }
    if (!detailDraft.date) {
      setDetailError("A batch needs the date and time it ran");
      return;
    }
    for (const line of detailDraft.charges) {
      if (line.fromHeel) continue;
      if (!line.gradeId) {
        setDetailError("Choose the alloy for every material in the charge");
        return;
      }
      if (parseWeightInput(line.weight) <= 0) {
        setDetailError("Enter a weight for every material in the charge, or remove the row");
        return;
      }
    }
    if (detailDraft.items.length === 0) {
      setDetailError("A batch needs at least one part");
      return;
    }
    const seenParts = new Set<string>();
    for (const line of detailDraft.items) {
      const part = parts.find((p) => p.id === line.partId);
      if (!line.partId) {
        setDetailError("Choose a part for every row, or remove the row");
        return;
      }
      // Two rows for one part would be two answers to one question
      if (seenParts.has(line.partId)) {
        setDetailError(`${part?.partCode ?? "That part"} is listed twice - merge the rows`);
        return;
      }
      seenParts.add(line.partId);
      const qty = parseInt(line.quantityProduced) || 0;
      const good = parseInt(line.goodParts) || 0;
      if (qty <= 0) {
        setDetailError(`Enter the quantity produced for ${part?.partCode ?? "each part"}`);
        return;
      }
      if (good > qty) {
        setDetailError(
          `Good parts cannot exceed quantity produced for ${part?.partCode ?? "a part"}`
        );
        return;
      }
    }
    // The API refuses a lone density reading, so say so before the round trip
    if (
      Boolean(detailDraft.densityAtmospheric.trim()) !==
      Boolean(detailDraft.densityVacuum.trim())
    ) {
      setDetailError(
        "Enter both the atmospheric and vacuum density, or leave both blank"
      );
      return;
    }

    setDetailBusy(true);
    setDetailError(null);
    try {
      const response = await fetch(`/api/production/${selectedRecord.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          stage: "amend",
          // Sent as a full ISO timestamp so the server stores the instant the
          // admin meant, not the text they typed
          date: detailDraft.date
            ? new Date(detailDraft.date).toISOString()
            : undefined,
          furnaceId: detailDraft.furnaceId || undefined,
          operatorId: detailDraft.operatorId,
          resultGradeId: detailDraft.resultGradeId,
          /*
           * Heel lines are left out: their weight and alloy belong to the
           * batch the metal came from, and the API rebuilds that line from
           * the source rather than trusting the browser for it.
           */
          charges: detailDraft.charges
            .filter((line) => !line.fromHeel && parseWeightInput(line.weight) > 0)
            .map((line) => ({
              gradeId: line.gradeId,
              form: line.form,
              weight: parseWeightInput(line.weight),
            })),
          items: detailDraft.items.map((line) => ({
            partId: line.partId,
            quantityProduced: parseInt(line.quantityProduced) || 0,
            goodParts: parseInt(line.goodParts) || 0,
          })),
          runnerRaiserScrap: parseWeightInput(detailDraft.runnerRaiserScrap),
          spillageScrap: parseWeightInput(detailDraft.spillageScrap),
          piggingScrap: parseWeightInput(detailDraft.piggingScrap),
          rejectedPartScrap: parseWeightInput(detailDraft.rejectedPartScrap),
          metalRemaining: heel,
          densityAtmospheric: detailDraft.densityAtmospheric || undefined,
          densityVacuum: detailDraft.densityVacuum || undefined,
          /*
           * Only rows with both a symbol and a reading. A blank row is
           * somebody who clicked Add and changed their mind, and an empty
           * table is a deliberate "no assay" rather than a mistake.
           */
          composition: detailDraft.composition
            .filter((row) => row.symbol.trim() && row.value.trim())
            .map((row) => ({
              key: row.symbol.trim(),
              value: row.value.trim(),
            })),
          notes: detailDraft.notes,
        }),
      });
      const data = await response.json();
      if (!data.success) {
        setDetailError(data.error || "Could not save the correction");
        return;
      }

      // Show the saved batch, not the draft, so what is on screen is what is
      // now on record - the server may have rounded or rebuilt the heel line
      setSelectedRecord(data.data);
      openDetail(data.data);
      setDetailSaved(true);
      await fetchRecords();
      await fetchLookups();
      // Correcting the castings changes what is on the shop floor
      announcePiecesChanged();
    } catch (err) {
      console.error("Error correcting batch:", err);
      setDetailError("Could not save the correction");
    } finally {
      setDetailBusy(false);
    }
  };

  /**
   * Writing up a heat that ran weeks ago.
   *
   * Same form, two extra answers: which day it ran and what number it was
   * given. Both belong to the record - a batch from last month carries last
   * month's number - so neither can be invented here.
   */
  const [backdating, setBackdating] = React.useState(false);

  /**
   * The prefix numbers for the chosen month start with - "26J" for October
   * 2026 - so the admin is told the shape before typing rather than after.
   * Worked out from the same helper the allocator uses, so the two agree.
   */
  const expectedBatchPrefix = formData.batchDate
    ? batchPrefix(new Date(`${formData.batchDate}T00:00:00`))
    : "";

  const openCreate = (previous = false) => {
    setEditingRecord(null);
    setError("");
    resetForm();
    setBackdating(previous);
    setBatchModal("create");
  };

  const closeBatchModal = () => {
    setBatchModal(null);
    setEditingRecord(null);
    resetForm();
  };

  /**
   * Opens a later stage on an existing batch, pre-filled with what it holds.
   *
   * An amendment fills in EVERY field, not just the stage's own - an admin
   * correcting one figure needs to see the rest of the batch to know whether
   * it is the figure that is wrong.
   */
  const openStage = (
    record: ProductionRecord,
    stage: "melt" | "parts" | "complete" | "amend"
  ) => {
    setEditingRecord(record);
    setError("");

    const wantsMelt = stage === "melt" || stage === "amend";
    // The castings and the furnace figure belong to the parts stage; the scrap
    // to the closing one. Amending opens all of it.
    const wantsParts = stage === "parts" || stage === "amend";
    const wantsScrap = stage === "complete" || stage === "amend";
    const wantsOutput = wantsParts || wantsScrap;
    const wantsCharge = stage === "amend";

    if (wantsMelt) {
      // Stored values carry their unit ("12%"); the inputs are numeric, so
      // they come back through the boundary that strips it
      const values = compositionToInputs(record.composition);
      setElementValues(values);
      setElementGrams(compositionGramsToInputs(record.composition));
      setGramsOpen(new Set(Object.keys(compositionGramsToInputs(record.composition))));
      // Al was typed by hand if it is on the record, so do not overwrite it
      // with the computed balance
      setAlIsAuto(!values.Al);
    } else {
      setElementValues({});
      setElementGrams({});
      setGramsOpen(new Set());
      setAlIsAuto(true);
    }

    if (wantsOutput) {
      setPartLines(
        record.items.map((item) => ({
          partId: item.partId,
          quantityProduced: String(item.quantityProduced),
          goodParts: String(item.goodParts),
        }))
      );
    } else {
      setPartLines([]);
    }

    // Weights are stored in grams and typed in kg, so each one goes back
    // through the same boundary it came in by
    const kg = (grams: number) => (grams ? weightToInput(grams) : "");

    /*
     * The charge comes back as lines. The heel line is left out: it is not
     * editable here, and the server rebuilds it from the batch it came from.
     */
    if (wantsCharge) {
      const lines = (record.charges ?? []).filter((c) => !c.fromHeel);
      setChargeLines(
        lines.length > 0
          ? lines.map((line) => ({
              ...newChargeLine(line.grade.id, line.form as MaterialForm),
              weight: kg(line.weight),
            }))
          : []
      );
    }

    setFormData((f) => ({
      ...f,
      /*
       * The alloy this heat is declared to come out as, on EVERY stage.
       *
       * It used to be carried only when the whole batch was being amended,
       * because that is the only stage with a grade picker on it. But the
       * assay grid is built from this grade's element limits - so opening the
       * melt stage of an LM9 heat found it blank, fell back to the LM6 grid,
       * headed the panel "Chemical Composition - LM6" and judged every reading
       * against LM6's limits. LM9 allows Mg up to 0.6 where LM6 allows 0.1: a
       * sound heat was being flagged, and the banner that exists to say "no
       * limits are set for this alloy" could not fire either, because it is
       * drawn only when the grade is known.
       *
       * The record knows its grade at every stage, so it is read from the
       * record every time and the picker (amend only) edits that same value.
       */
      resultGradeId: record.resultGrade?.id ?? f.resultGradeId,
      ...(wantsCharge
        ? {
            furnaceId: record.furnace?.id ?? "",
          }
        : {}),
      ...(wantsMelt
        ? {
            densityAtmospheric: record.densityAtmospheric?.toString() ?? "",
            densityVacuum: record.densityVacuum?.toString() ?? "",
          }
        : {}),
      ...(wantsOutput
        ? {
            runnerRaiserScrap: kg(record.runnerRaiserScrap),
            spillageScrap: kg(record.spillageScrap),
            piggingScrap: kg(record.piggingScrap),
            rejectedPartScrap: kg(record.rejectedPartScrap),
            /*
             * The metal left in the furnace, as recorded.
             *
             * This was missing, so amending a batch opened the field blank and
             * saved 0 over whatever was there - quietly emptying a furnace
             * that still had metal in it, and losing a heel the next heat was
             * waiting to carry.
             */
            metalRemaining: kg(record.metalRemaining ?? 0),
            notes: record.notes ?? "",
          }
        : {}),
    }));

    /*
     * A figure already on the record stands as entered - reopening a batch
     * must not silently restate what somebody wrote. One that was never
     * recorded (a batch closed before this was tracked) is left for the
     * calculation below to fill in.
     */
    const recorded = new Set<string>();
    if (wantsOutput) {
      // A figure already on the record stands as entered - reopening a batch
      // must not silently restate what somebody wrote down
      // Runner & raiser is not in here: nothing fills it in, and nothing on
      // this screen asks for it - the fettling sheet carries it now. It seeds
      // from the record above so an amendment can still correct a stored one.
      if (record.rejectedPartScrap > 0) recorded.add("rejectedPartScrap");
      /*
       * What is left in the furnace is NOT seeded, on purpose.
       *
       * The scrap figures above were weighed - nobody can recompute them, so
       * they stand as recorded. This one is arithmetic: everything charged
       * less everything poured. An admin opening Update is usually correcting
       * a count or the charge, and the metal left has to follow the figures it
       * comes from rather than keeping a total that no longer matches them.
       * Typing in the field still stops it, and the hint below shows what was
       * recorded before, so a deliberate figure is never lost silently.
       */
    }
    // Whatever was never recorded is left for the calculation to fill in
    setManualScrap(recorded);

    setBatchModal(stage);
  };

  /** Admin correction: the whole batch, saved in one request. */
  const handleAmendBatch = async () => {
    if (!editingRecord) return;

    if (heelOverCapacity && furnaceCapacityG !== null) {
      setError(
        `${formatWeight(parseWeightInput(formData.metalRemaining))} cannot be left in ` +
          `${selectedFurnace?.name ?? "that furnace"} - it only holds ${formatWeight(furnaceCapacityG)}.`
      );
      return;
    }
    /*
     * A correction that drops the charge below the leftover is the exact
     * shape of the worst data this system has had: a batch saying 89.5 kg
     * went in and 290.5 kg stayed behind, whose leftover the next heat then
     * melted. The API refuses it too - this is so the operator hears it
     * before the form is submitted.
     */
    if (parseWeightInput(formData.metalRemaining) > totalCharge) {
      setError(
        `${formatWeight(parseWeightInput(formData.metalRemaining))} cannot be left in the ` +
          `furnace when only ${formatWeight(totalCharge)} went into it. Fix the charge or the leftover.`
      );
      return;
    }

    if (partLines.length === 0) {
      setError("A batch needs at least one part");
      return;
    }
    for (const line of partLines) {
      const qty = parseInt(line.quantityProduced) || 0;
      const good = parseInt(line.goodParts) || 0;
      const part = parts.find((p) => p.id === line.partId);
      if (qty <= 0) {
        setError(`Enter the quantity produced for ${part?.name ?? "each part"}`);
        return;
      }
      if (good > qty) {
        setError(`Good parts cannot exceed quantity produced for ${part?.name ?? "a part"}`);
        return;
      }
    }
    if (totalCharge <= 0) {
      setError("Enter the ingot or the scrap charged into this heat");
      return;
    }
    for (const element of specElements) {
      const { error: elementError } = checkElementValue(
        element,
        elementValues[element.symbol] ?? ""
      );
      if (elementError) {
        setError(`${element.name} (${element.symbol}): ${elementError.toLowerCase()}`);
        return;
      }
    }

    await submitBatch(`/api/production/${editingRecord.id}`, "PATCH", {
      stage: "amend",
      furnaceId: formData.furnaceId,
      resultGradeId: formData.resultGradeId,
      charges: filledCharge.map((line) => ({
        gradeId: line.gradeId,
        form: line.form,
        weight: line.weight,
      })),
      densityAtmospheric: formData.densityAtmospheric || undefined,
      densityVacuum: formData.densityVacuum || undefined,
      composition: buildCompositionEntries(elementValues, elementGrams),
      items: partLines.map((line) => ({
        partId: line.partId,
        quantityProduced: parseInt(line.quantityProduced) || 0,
        goodParts: parseInt(line.goodParts) || 0,
      })),
      runnerRaiserScrap: parseWeightInput(formData.runnerRaiserScrap),
      spillageScrap: parseWeightInput(formData.spillageScrap),
      piggingScrap: parseWeightInput(formData.piggingScrap),
      rejectedPartScrap: parseWeightInput(formData.rejectedPartScrap),
      metalRemaining: parseWeightInput(formData.metalRemaining),
      notes: formData.notes,
    });
  };

  if (isPageLoading) {
    return (
      <div className="flex items-center justify-center h-96">
        <LoadingSpinner size="lg" />
      </div>
    );
  }

  return (
    <div className="space-y-6">
      {/* Page Header */}
      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-2xl font-bold text-[var(--foreground)]">
            Production Management
          </h1>
          <p className="text-[var(--muted-foreground)]">
            Track manufacturing batches and scrap generation
          </p>
        </div>
        <div className="flex items-center gap-3">
          <Button variant="outline" size="sm" onClick={fetchData}>
            <RefreshCw className="h-4 w-4 mr-2" />
            Refresh
          </Button>
          <Button
            variant="outline"
            size="sm"
            onClick={handleExport}
            isLoading={isExporting}
          >
            <Download className="h-4 w-4 mr-2" />
            Export
          </Button>
          {/* Catching up on heats that ran before anyone wrote them down.
              Admin only, because it sets the batch number and the date by
              hand - the two things the ordinary form will not let anyone
              choose. */}
          {isAdmin && (
            <Button variant="outline" size="sm" onClick={() => openCreate(true)}>
              <Clock className="h-4 w-4 mr-2" />
              Add Previous Batch
            </Button>
          )}
          <Button onClick={() => openCreate()}>
            <Plus className="h-4 w-4 mr-2" />
            New Production Batch
          </Button>
        </div>
      </div>

      {/* Stats */}
      <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-4">
        <StatCard
          title="Today's Production"
          value={`${todayProduction} parts`}
          icon={Factory}
        />
        <StatCard
          title="Average Efficiency"
          value={`${avgEfficiency.toFixed(1)}%`}
          icon={TrendingUp}
        />
        <StatCard
          title="Total Scrap Generated"
          value={formatWeight(totalScrap)}
          icon={Recycle}
          description="All time"
        />
        <StatCard
          title="Total Batches"
          value={records.length.toString()}
          icon={Package}
          description="All time"
        />
      </div>

      {/* Search and Filter */}
      <Card>
        <CardContent className="p-4">
          {/* Two lists, because a batch on the floor and a batch in the record
              book are different things. In Progress is where the day's work
              sits waiting to be filled in. */}
          <div className="mb-4 inline-flex gap-1 rounded-lg bg-[var(--muted)] p-1">
            {(
              [
                { key: "completed", label: "Completed Batches", icon: CheckCircle2 },
                { key: "inProgress", label: "In Progress", icon: Clock },
              ] as const
            ).map((tab) => {
              const active = listTab === tab.key;
              const Icon = tab.icon;
              return (
                <button
                  key={tab.key}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  onClick={() => {
                    setListTab(tab.key);
                    setPage(1);
                  }}
                  className={`cursor-pointer flex items-center gap-2 rounded-md px-4 py-2 text-sm font-medium transition-colors ${
                    active
                      ? "bg-[var(--card)] text-[var(--foreground)] shadow-sm"
                      : "text-[var(--muted-foreground)] hover:text-[var(--foreground)]"
                  }`}
                >
                  <Icon className="h-4 w-4" />
                  {tab.label}
                </button>
              );
            })}
          </div>

          <div className="flex items-center gap-4">
            <div className="relative flex-1 max-w-md">
              <Search className="absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-[var(--muted-foreground)]" />
              <Input
                placeholder="Search by batch number or part name..."
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                className="pl-10"
              />
            </div>
            <Button
              variant={showFilters ? "default" : "outline"}
              onClick={() => setShowFilters((open) => !open)}
            >
              <Filter className="h-4 w-4 mr-2" />
              Filter
              {activeFilterCount > 0 && (
                <span className="ml-2 rounded-full bg-[var(--background)] px-1.5 text-xs font-semibold text-[var(--primary)]">
                  {activeFilterCount}
                </span>
              )}
            </Button>
          </div>

          {/* Filter panel */}
          {showFilters && (
            <div className="mt-4 grid grid-cols-1 gap-4 border-t border-[var(--border)] pt-4 sm:grid-cols-4">
              <Select
                label="Furnace"
                options={[
                  { value: "ALL", label: "All Furnaces" },
                  ...furnaceOptions,
                ]}
                value={filterFurnaceId}
                onChange={(value) => {
                  setFilterFurnaceId(value);
                  setPage(1);
                }}
              />
              <Input
                label="From Date"
                type="date"
                value={filterFrom}
                onChange={(e) => {
                  setFilterFrom(e.target.value);
                  setPage(1);
                }}
              />
              <Input
                label="To Date"
                type="date"
                value={filterTo}
                onChange={(e) => {
                  setFilterTo(e.target.value);
                  setPage(1);
                }}
              />
              <div className="flex items-end">
                <Button
                  variant="secondary"
                  className="w-full"
                  disabled={activeFilterCount === 0}
                  onClick={() => {
                    setFilterFurnaceId("ALL");
                    setFilterFrom("");
                    setFilterTo("");
                    setPage(1);
                  }}
                >
                  Clear Filters
                </Button>
              </div>
            </div>
          )}
        </CardContent>
      </Card>

      {/* Production Records Table */}
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <Factory className="h-5 w-5 text-[var(--primary)]" />
            Production Records
          </CardTitle>
        </CardHeader>
        <CardContent>
          {filteredRecords.length === 0 ? (
            <EmptyState
              icon={Factory}
              title={
                listTab === "completed"
                  ? "No completed batches"
                  : "Nothing in progress"
              }
              description={
                listTab === "completed"
                  ? "Batches appear here once their castings have been counted."
                  : "Charge a furnace to open a batch. It stays here until you complete it."
              }
              action={
                <Button onClick={() => openCreate()}>
                  <Plus className="h-4 w-4 mr-2" />
                  New Production Batch
                </Button>
              }
            />
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full">
                <thead>
                  <tr className="border-b border-[var(--border)]">
                    <th className="text-left py-3 px-4 font-semibold text-sm">
                      Batch Number
                    </th>
                    <th className="text-left py-3 px-4 font-semibold text-sm">
                      Parts
                    </th>
                    <th className="text-left py-3 px-4 font-semibold text-sm">
                      Furnace
                    </th>
                    <th className="text-left py-3 px-4 font-semibold text-sm">
                      Date
                    </th>
                    <th className="text-left py-3 px-4 font-semibold text-sm">
                      {listTab === "completed" ? "Efficiency" : "Stage"}
                    </th>
                    <th className="text-left py-3 px-4 font-semibold text-sm">
                      Actions
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {filteredRecords.map((record) => (
                    <tr
                      key={record.id}
                      className="border-b border-[var(--border)] hover:bg-[var(--muted)]"
                    >
                      <td className="py-3 px-4">
                        <span className="font-mono text-sm bg-[var(--muted)] px-2 py-1 rounded">
                          {record.batchNumber}
                        </span>
                      </td>
                      <td className="py-3 px-4">
                        {/* First part by name; the rest collapse into a +n badge */}
                        <div className="flex items-center gap-2">
                          <span className="font-medium">
                            {record.items[0]?.part.name ?? "-"}
                          </span>
                          {record.items.length > 1 && (
                            <span
                              className="shrink-0 rounded-full bg-[var(--muted)] px-2 py-0.5 text-xs font-medium text-[var(--muted-foreground)]"
                              title={record.items
                                .slice(1)
                                .map((i) => i.part.name)
                                .join(", ")}
                            >
                              +{record.items.length - 1}
                            </span>
                          )}
                        </div>
                      </td>
                      <td className="py-3 px-4">
                        {record.furnace ? (
                          <span className="inline-flex items-center gap-1.5 rounded-full bg-[var(--accent)] px-2.5 py-1 text-xs font-medium text-[var(--primary-dark)]">
                            <Flame className="h-3 w-3" />
                            {record.furnace.name}
                          </span>
                        ) : (
                          <span className="text-sm text-[var(--muted-foreground)]">-</span>
                        )}
                      </td>
                      <td className="py-3 px-4 text-sm text-[var(--muted-foreground)]">
                        {formatDate(new Date(record.date))}
                      </td>
                      <td className="py-3 px-4">
                        {record.status === "COMPLETED" ? (
                          <Badge
                            variant={
                              record.efficiency >= 90
                                ? "success"
                                : record.efficiency >= 80
                                ? "warning"
                                : "error"
                            }
                          >
                            {record.efficiency.toFixed(1)}%
                          </Badge>
                        ) : (
                          <span
                            title={STATUS_META[record.status].hint}
                            className={`inline-flex items-center rounded-full border px-2.5 py-1 text-xs font-medium ${STATUS_META[record.status].className}`}
                          >
                            {STATUS_META[record.status].label}
                          </span>
                        )}
                      </td>
                      <td className="py-3 px-4">
                        <div className="flex items-center gap-1">
                        <Button
                          variant="ghost"
                          size="icon"
                          title="View batch details"
                          className="-ml-3"
                          onClick={() => {
                            setSelectedRecord(record);
                            // Seeded here rather than in an effect, so the
                            // panel opens with its figures already in place
                            openDetail(record);
                            setIsViewModalOpen(true);
                          }}
                        >
                          <Eye className="h-4 w-4" />
                        </Button>
                        {/* An open batch is carried forward stage by stage.
                            A completed one is not a stage any more, so an
                            admin gets a single Update opening the whole batch. */}
                        {isAdmin && (
                          <Button
                            variant="ghost"
                            size="icon"
                            title="Delete this batch"
                            className="text-[var(--error)] hover:bg-red-50"
                            onClick={() => askDelete(record)}
                          >
                            <Trash2 className="h-4 w-4" />
                          </Button>
                        )}
                        {record.status === "COMPLETED"
                          ? isAdmin && (
                              <Button
                                variant="outline"
                                size="sm"
                                title="Open this batch and correct any of it"
                                onClick={() => openStage(record, "amend")}
                              >
                                Update
                              </Button>
                            )
                          : (
                            <>
                              {/* The three stages, in the order the heat runs:
                                  the melt is read, the castings are counted,
                                  the scrap is weighed. Each opens only once
                                  the one before it has been done, so the row
                                  shows how far the batch has got. */}
                              <Button
                                variant="ghost"
                                size="icon"
                                title={
                                  record.status === "PENDING"
                                    ? "1. Add the melt reading"
                                    : "1. Edit the melt reading"
                                }
                                onClick={() => openStage(record, "melt")}
                              >
                                <FlaskRound className="h-4 w-4" />
                              </Button>
                              <Button
                                variant="ghost"
                                size="icon"
                                disabled={record.status === "PENDING"}
                                title={
                                  record.status === "PENDING"
                                    ? "Add the melt reading first"
                                    : record.items.length > 0
                                    ? "2. Edit the castings counted"
                                    : "2. Count the castings poured"
                                }
                                onClick={() => openStage(record, "parts")}
                              >
                                <Package className="h-4 w-4" />
                              </Button>
                              <Button
                                variant="ghost"
                                size="icon"
                                disabled={record.items.length === 0}
                                title={
                                  record.items.length === 0
                                    ? "Count the castings first"
                                    : "3. Weigh the spillage and close this batch"
                                }
                                onClick={() => openStage(record, "complete")}
                                className={
                                  record.items.length > 0
                                    ? "text-green-700 hover:text-green-800"
                                    : undefined
                                }
                              >
                                <CheckCircle2 className="h-4 w-4" />
                              </Button>
                            </>
                          )}
                        </div>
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

      {/* New Production Batch Modal */}
      <Modal
        isOpen={batchModal !== null}
        onClose={closeBatchModal}
        title={
          batchModal === "create" && backdating
            ? "Add a Previous Batch"
            : MODAL_COPY[batchModal ?? "create"].title
        }
        description={
          editingRecord
            ? `${editingRecord.batchNumber} - ${MODAL_COPY[batchModal ?? "create"].description}`
            : batchModal === "create" && backdating
            ? "A heat that already ran. Give the day it ran and the number it was given."
            : MODAL_COPY[batchModal ?? "create"].description
        }
        size="xl"
      >
        <div className="space-y-6">
          {/* More castings entered than the charge could have poured.
              At the top, because it is the reason the button below is dead -
              a disabled control with its explanation out of sight sends people
              hunting for what is wrong. */}
          {showParts && capacity.over && (
            <div className="rounded-lg border border-amber-300 bg-amber-50 p-4">
              <div className="flex items-start gap-2">
                <AlertTriangle className="mt-0.5 h-5 w-5 shrink-0 text-amber-700" />
                <div className="text-sm text-amber-900">
                  <p className="font-medium">
                    More parts than the metal can make
                  </p>
                  <p className="mt-1">
                    {batchTotals.quantityProduced} part
                    {batchTotals.quantityProduced === 1 ? "" : "s"} need{" "}
                    <span className="font-semibold">
                      {formatWeight(capacity.needed)}
                    </span>{" "}
                    of metal. Only{" "}
                    <span className="font-semibold">
                      {formatWeight(completionCharge)}
                    </span>{" "}
                    went into this furnace.
                    {capacity.maxCastings !== null && (
                      <> That is enough for about {capacity.maxCastings} parts.</>
                    )}
                  </p>
                  <p className="mt-1.5">
                    Check the count first. If the count is right, type the
                    reason below &mdash; then save.
                  </p>
                </div>
              </div>
            </div>
          )}

          {/* Parts in this batch - only at completion, when they are counted */}
          {showParts && (
          <div className="rounded-lg border border-[var(--primary)]/20 bg-[var(--accent)] p-4">
            <h4 className="mb-3 font-medium text-[var(--foreground)]">
              Parts in this Batch
            </h4>

            <div className="flex items-end gap-3">
              <div className="flex-1">
                {/*
                  * Typed into rather than scrolled.
                  *
                  * A native drop-down cannot be searched, so finding one part
                  * among a few hundred meant scrolling a list with the mouse
                  * while the operator already knew the code. Nothing is
                  * accepted that was not chosen from the list, so a mistyped
                  * code still cannot become a part.
                  */}
                <SearchSelect
                  label="Add a part"
                  options={availablePartOptions}
                  value={partToAdd}
                  onChange={(value) => {
                    if (value) addPartLine(value);
                  }}
                  placeholder={
                    availablePartOptions.length === 0
                      ? "All parts added"
                      : "Search by part code or name"
                  }
                  noOptionsMessage="All parts added"
                  emptyMessage="No part matches that code or name"
                  className="h-12"
                />
              </div>
            </div>

            {partLines.length === 0 ? (
              <p className="mt-3 text-sm text-[var(--muted-foreground)]">
                No parts added yet. Add at least one part to record this batch.
              </p>
            ) : (
              <div className="mt-4 space-y-2">
                {partLines.map((line) => {
                  const part = parts.find((p) => p.id === line.partId);
                  const qty = parseInt(line.quantityProduced) || 0;
                  const good = parseInt(line.goodParts) || 0;
                  const rejected = Math.max(0, qty - good);
                  const invalid = good > qty;

                  return (
                    <div
                      key={line.partId}
                      className="rounded-lg border border-[var(--border)] bg-[var(--background)] p-3"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="flex min-w-0 items-center gap-2">
                          <span className="font-mono text-xs bg-[var(--muted)] px-1.5 py-0.5 rounded">
                            {part?.partCode}
                          </span>
                          <span className="truncate font-medium">{part?.name}</span>
                        </span>
                        <button
                          type="button"
                          onClick={() => removePartLine(line.partId)}
                          title="Remove this part"
                          className="shrink-0 cursor-pointer rounded-md p-1 text-[var(--muted-foreground)] transition-colors hover:bg-red-100 hover:text-red-600"
                        >
                          <X className="h-4 w-4" />
                        </button>
                      </div>

                      <div className="mt-3 grid grid-cols-3 gap-3">
                        <Input
                          label="Produced"
                          type="number"
                          min="0"
                          placeholder="0"
                          value={line.quantityProduced}
                          onChange={(e) =>
                            updatePartLine(line.partId, {
                              quantityProduced: e.target.value,
                            })
                          }
                        />
                        <Input
                          label="Good"
                          type="number"
                          min="0"
                          placeholder="0"
                          value={line.goodParts}
                          error={invalid ? "Exceeds produced" : undefined}
                          onChange={(e) =>
                            updatePartLine(line.partId, { goodParts: e.target.value })
                          }
                        />
                        <Input
                          label="Rejected"
                          type="number"
                          value={String(rejected)}
                          disabled
                        />
                      </div>

                      {/* One plain sentence: what this many parts eat, and
                          what that leaves in the furnace.
                          It used to read "10 parts use 100.00 kg of metal ·
                          25.00 kg comes back as scrap · 5 bad = 50.00 kg" -
                          three facts at once, and the two scrap figures are
                          already written in their own boxes further down. */}
                      {qty > 0 && part && (
                        <p className="mt-2 text-xs font-medium text-amber-600">
                          {qty} part{qty === 1 ? "" : "s"} use{" "}
                          {formatWeight(qty * castingMetal(part))} of metal.
                          {/* Only with a single part is "what is left" this
                              line's business - with two, the furnace holds
                              what BOTH of them left, and the panel below says
                              so for the batch as a whole */}
                          {partLines.length === 1 && completionCharge > 0 && (
                            <>
                              {" "}
                              {suggestedRemaining > 0
                                ? `${formatWeight(suggestedRemaining)} left in the bhatti.`
                                : "Nothing left in the bhatti."}
                            </>
                          )}
                          {!part.pouringWeight && (
                            <span className="text-[var(--muted-foreground)]">
                              {" "}
                              (pouring weight not set for this part)
                            </span>
                          )}
                        </p>
                      )}
                    </div>
                  );
                })}

                {/* Batch totals */}
                <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-[var(--background)] px-3 py-2 text-sm">
                  <span className="font-medium">Batch Total</span>
                  <span className="flex gap-4 text-[var(--muted-foreground)]">
                    <span>
                      Produced:{" "}
                      <span className="font-semibold text-[var(--foreground)]">
                        {batchTotals.quantityProduced}
                      </span>
                    </span>
                    <span>
                      Good:{" "}
                      <span className="font-semibold text-green-700">
                        {batchTotals.goodParts}
                      </span>
                    </span>
                    <span>
                      Rejected:{" "}
                      <span className="font-semibold text-red-600">
                        {batchTotals.rejectedParts}
                      </span>
                    </span>
                  </span>
                </div>
              </div>
            )}
          </div>
          )}

          {/* Furnace + input material - the charge, recorded when it goes in */}
          {showCharge && (
          <>
          <div>
            <h4 className="font-medium text-[var(--foreground)] mb-3">
              Furnace &amp; Input Material
            </h4>
            {backdating && (
              <div className="mb-4 rounded-lg border border-[var(--primary)]/30 bg-[var(--accent)] p-3">
                <p className="mb-3 text-sm font-medium text-[var(--foreground)]">
                  A batch that already ran
                </p>
                <div className="grid gap-3 sm:grid-cols-2">
                  <Input
                    label="Date it ran"
                    type="date"
                    max={new Date().toISOString().slice(0, 10)}
                    value={formData.batchDate}
                    onChange={(e) =>
                      setFormData({ ...formData, batchDate: e.target.value })
                    }
                    className="h-12"
                  />
                  <Input
                    label="Batch number"
                    placeholder={expectedBatchPrefix ? `${expectedBatchPrefix}01` : "26I01"}
                    value={formData.batchNumber}
                    onChange={(e) =>
                      setFormData({
                        ...formData,
                        batchNumber: e.target.value.toUpperCase(),
                      })
                    }
                    className="h-12"
                  />
                </div>
                <p className="mt-2 text-xs text-[var(--muted-foreground)]">
                  {expectedBatchPrefix
                    ? `Numbers for that month start ${expectedBatchPrefix} - for example ${expectedBatchPrefix}01. The system will say if that number is already used.`
                    : "Pick the date first, then the number for that month."}
                </p>
              </div>
            )}

            {/* Who was actually on the furnace. Optional: the login name
                records who typed the batch in, usually a manager writing up
                someone else's shift, and losing a whole heat over a missing
                label would be the worse trade. */}
            {batchModal === "create" && (
              <Select
                label="Operator - who ran this batch (optional)"
                options={[
                  { value: "", label: "Not recorded" },
                  ...employees.map((e) => ({
                    value: e.id,
                    label: `${e.name} (${e.employeeCode})`,
                  })),
                ]}
                value={formData.operatorId}
                onChange={(value) =>
                  setFormData({ ...formData, operatorId: value })
                }
                className="mb-4 h-12"
              />
            )}
            <Select
              label="Furnace (Bhatti)"
              options={furnaceChargeOptions}
              value={formData.furnaceId}
              onChange={(value) => setFormData({ ...formData, furnaceId: value })}
              placeholder={
                furnaceOptions.length === 0
                  ? "No furnaces configured - add them in Settings"
                  : "Select the furnace used"
              }
              className="h-12"
            />

            {/* Say why a furnace is unavailable, right where it is chosen -
                and which batches are in the way */}
            {selectedFurnace && !isAmending && (
              furnaceIsFull ? (
                <p className="mt-2 flex items-start gap-2 rounded-lg border border-[var(--error)]/30 bg-red-50 p-3 text-sm text-[var(--error)]">
                  <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
                  <span>
                    You cannot add a batch on {selectedFurnace.name} &mdash;{" "}
                    {selectedFurnace.openBatches} batches are already pending or
                    updated. Complete those first, or pick another furnace.
                  </span>
                </p>
              ) : selectedFurnace.openBatches > 0 ? (
                <p className="mt-2 text-sm text-[var(--muted-foreground)]">
                  {selectedFurnace.openBatches} of{" "}
                  {MAX_OPEN_BATCHES_PER_FURNACE} batches on this furnace are
                  still open.
                </p>
              ) : null
            )}
          </div>

          {/*
            * What goes into the furnace, line by line.
            *
            * A heat is charged with whatever the shop has: fresh ingot of one
            * alloy, re-melted scrap of another, and the metal the last heat
            * left behind. Each line moves its own stock, which is why the
            * grade and the form are chosen per line rather than once for the
            * batch.
            */}
          <div>
            <div className="mb-1 flex items-center justify-between gap-3">
              <h4 className="flex items-center gap-2 font-medium text-[var(--foreground)]">
                <Package className="h-4 w-4 text-[var(--primary)]" />
                Charged into the furnace
              </h4>
              {chargedFromStockTotal > 0 && (
                <span className="text-sm font-medium text-[var(--foreground)]">
                  {formatWeight(chargedFromStockTotal)} added
                </span>
              )}
            </div>
            <p className="mb-3 text-sm text-[var(--muted-foreground)]">
              Pick an alloy and how much of it is going in, then add it. Add as
              many as the heat is charged with &mdash; each one comes out of
              that alloy&apos;s own stock.
            </p>

            {gradesFailed && (
              <p className="mb-3 text-sm text-[var(--error)]">
                The alloy list could not be read, so nothing can be charged.
                Reload the page.
              </p>
            )}

            {/* The row being typed */}
            <div className="rounded-lg border border-[var(--border)] bg-[var(--muted)]/30 p-3">
              {/*
                * Tops aligned, not bottoms.
                *
                * The weight box grows a line when it has a stock hint or an
                * error under it; aligning on the bottom dragged the button
                * down with it every time one appeared. The button carries an
                * empty label of its own so it starts level with the boxes.
                */}
              <div className="grid items-start gap-3 md:grid-cols-[minmax(0,1.3fr)_minmax(0,1.1fr)_minmax(0,1fr)_auto]">
                <Select
                  label="Alloy"
                  placeholder="Choose the alloy"
                  options={alloyGrades.map((g) => ({
                    value: g.id,
                    label: g.name,
                  }))}
                  value={chargeDraft.gradeId}
                  /*
                   * The form follows the alloy when the alloy only has one.
                   *
                   * SCRAP0 is a single pooled line, so there is no choice of
                   * form to make and leaving the previous one selected would
                   * name a stock line that does not exist. Coming back off
                   * SCRAP0 lands on ingot, which is what a charge usually is.
                   */
                  onChange={(value) => {
                    const grade = alloyGrades.find((g) => g.id === value);
                    const forms = grade ? formsForGrade(grade.name) : [];
                    const form =
                      forms.length === 1
                        ? forms[0].form
                        : forms.some((f) => f.form === chargeDraft.form)
                        ? chargeDraft.form
                        : "INGOT";
                    setChargeDraft({ ...chargeDraft, gradeId: value, form });
                    setChargeDraftError("");
                  }}
                  className="h-12"
                />
                <Select
                  label="Form"
                  // Only the forms the chosen alloy is actually held in -
                  // one, and that one fixed, for the pooled SCRAP0 line
                  options={formsForGrade(draftGrade?.name ?? "").map((f) => ({
                    value: f.form,
                    label: f.label,
                  }))}
                  disabled={formsForGrade(draftGrade?.name ?? "").length === 1}
                  value={chargeDraft.form}
                  onChange={(value) =>
                    setChargeDraft({
                      ...chargeDraft,
                      form: value as MaterialForm,
                    })
                  }
                  className="h-12"
                />
                <Input
                  label={`Weight (${WEIGHT_UNIT})`}
                  type="number"
                  min="0"
                  step="any"
                  placeholder="e.g. 10"
                  value={chargeDraft.weight}
                  error={
                    draftShort
                      ? `Only ${formatWeight(draftStock - draftAlreadyAdded)} left in stock`
                      : undefined
                  }
                  helperText={
                    draftShort || !draftGrade
                      ? undefined
                      : stockKnown
                        ? `${formatWeight(draftStock - draftAlreadyAdded)} available`
                        : undefined
                  }
                  onChange={(e) => {
                    setChargeDraft({ ...chargeDraft, weight: e.target.value });
                    setChargeDraftError("");
                  }}
                  // Enter adds the material, so a whole charge can be keyed in
                  // without reaching for the mouse
                  onKeyDown={(e) => {
                    if (e.key === "Enter") {
                      e.preventDefault();
                      addChargeDraft();
                    }
                  }}
                  className="h-12"
                />
                <div>
                  <span
                    aria-hidden="true"
                    className="mb-1.5 hidden text-sm font-medium md:block"
                  >
                    &nbsp;
                  </span>
                  <Button
                    type="button"
                    variant="outline"
                    onClick={addChargeDraft}
                    disabled={draftShort}
                    className="h-12 w-full md:w-auto md:px-6"
                  >
                    <Plus className="mr-1.5 h-4 w-4" />
                    Add
                  </Button>
                </div>
              </div>
              {chargeDraftError && (
                <p className="mt-2 text-sm text-[var(--error)]">
                  {chargeDraftError}
                </p>
              )}
            </div>

            {/*
              * What has been added, as chips.
              *
              * A charge is a short list of materials, so it reads as a list -
              * one line per material with its weight, removable. Typing rows
              * of empty form fields made four materials look like a form to
              * fill in rather than a charge to check.
              */}
            {chargeDetail.length === 0 ? (
              <p className="mt-3 text-sm text-[var(--muted-foreground)]">
                Nothing charged yet. A heat can run on ingot, on re-melted
                scrap, or on what the last heat left in the furnace.
              </p>
            ) : (
              <div className="mt-3 flex flex-wrap gap-2">
                {chargeDetail.map((line) => (
                  <span
                    key={line.key}
                    className={`inline-flex items-center gap-2 rounded-full border px-3 py-1.5 text-sm ${
                      line.short
                        ? "border-[var(--error)] bg-[var(--error-light)] text-[var(--error)]"
                        : "border-[var(--border)] bg-[var(--card)]"
                    }`}
                    title={
                      line.short
                        ? `Only ${formatWeight(line.stock)} of this is in stock`
                        : `${formatWeight(line.stock)} in stock`
                    }
                  >
                    <span
                      className="h-2 w-2 shrink-0 rounded-full"
                      style={
                        line.grade
                          ? gradeDotStyle(
                              line.grade,
                              alloyGrades.findIndex((g) => g.id === line.gradeId)
                            )
                          : undefined
                      }
                    />
                    <span className="font-medium">{line.grade?.name}</span>
                    <span className="text-[var(--muted-foreground)]">
                      {formSpec(line.form).label}
                    </span>
                    <span className="font-semibold">
                      {formatWeight(line.weight)}
                    </span>
                    <button
                      type="button"
                      title="Remove this material"
                      onClick={() =>
                        setChargeLines(
                          chargeLines.filter((l) => l.key !== line.key)
                        )
                      }
                      className="cursor-pointer rounded-full p-0.5 text-[var(--muted-foreground)] hover:bg-[var(--muted)] hover:text-[var(--error)]"
                    >
                      <X className="h-3.5 w-3.5" />
                    </button>
                  </span>
                ))}
              </div>
            )}

            {/*
              * And what it comes out as.
              *
              * Declared, never calculated: three alloys melted together make a
              * fourth, and only the melter knows which. The weight beside it
              * is simply the charge added up - the furnace holds what went
              * into it.
              */}
            <div className="mt-4 rounded-lg border border-[var(--border)] p-4">
              <h4 className="mb-1 flex items-center gap-2 font-medium text-[var(--foreground)]">
                <Flame className="h-4 w-4 text-[var(--primary)]" />
                Resulting alloy
              </h4>
              <p className="mb-3 text-sm text-[var(--muted-foreground)]">
                {scrapPool.enabled ? (
                  <>
                    What this mixture comes out as. The metal left in the
                    furnace is booked to it; this batch&apos;s scrap is not,
                    because all scrap is currently being pooled into{" "}
                    {scrapPool.grade}.
                  </>
                ) : (
                  <>
                    What this mixture comes out as. The scrap from this batch,
                    and any metal left in the furnace, are booked to it.
                  </>
                )}
              </p>
              <div className="grid items-start gap-3 md:grid-cols-2">
                <Select
                  label="Comes out as"
                  placeholder="Choose the alloy"
                  /*
                   * SCRAP0 is charged IN, never declared as what comes out.
                   * It is a holding line for mixed scrap, not an alloy a
                   * melter is making the heat to, and the server refuses it.
                   */
                  options={alloyGrades
                    .filter((g) => !isScrapPoolGrade(g.name))
                    .map((g) => ({
                      value: g.id,
                      label: g.name,
                    }))}
                  value={formData.resultGradeId}
                  onChange={(value) =>
                    setFormData({ ...formData, resultGradeId: value })
                  }
                  className="h-12"
                />
                <div>
                  {/* An empty label, so the figure starts level with the
                      picker's box rather than with its label */}
                  <span
                    aria-hidden="true"
                    className="mb-1.5 hidden text-sm font-medium md:block"
                  >
                    &nbsp;
                  </span>
                  <div className="flex min-h-12 flex-col justify-center rounded-lg bg-[var(--muted)]/40 px-3 py-2">
                    {totalCharge > 0 && resultGrade ? (
                      <>
                        <span className="text-lg font-semibold leading-tight text-[var(--foreground)]">
                          {formatWeight(totalCharge)} of {resultGrade.name}
                        </span>
                        <span
                          className={`text-xs ${
                            chargeOverCapacity
                              ? "font-medium text-[var(--error)]"
                              : "text-[var(--muted-foreground)]"
                          }`}
                        >
                          {furnaceCapacityG === null
                            ? "in the furnace once it is melted"
                            : chargeOverCapacity
                              ? `over capacity - ${selectedFurnace?.name} holds ${formatWeight(furnaceCapacityG)}`
                              : `of the ${formatWeight(furnaceCapacityG)} ${selectedFurnace?.name} holds`}
                        </span>
                      </>
                    ) : (
                      <span className="text-sm text-[var(--muted-foreground)]">
                        Charge the materials above, then choose what they come
                        out as.
                      </span>
                    )}
                  </div>
                </div>
              </div>
            </div>
          </div>

          {/*
            * Scrap re-melted into this heat is no longer a block of its own:
            * it is a charge line like any other, with its own alloy, because a
            * heat may take back scrap of a grade it is not coming out as.
            * What remains here is the metal already sitting in the furnace.
            */}
          <div>
            {/* Metal the last heat on this furnace did not pour.
                Offered only when creating - amending a batch cannot change
                which heel it was built on without rewriting the batch that
                left it. */}
            {batchModal === "create" && usableHeels.length > 0 && (
              <div className="mt-4 rounded-lg border border-amber-300 bg-amber-50 p-3">
                <p className="text-sm font-medium text-amber-900">
                  Metal still in {selectedFurnace?.name ?? "this furnace"} &mdash; carried
                  into this heat
                </p>
                {/* Carrying the leftover is mandatory, so there is nothing to
                    tick - a control implies a choice that does not exist, and
                    an unticked box implies the metal stays behind.
                    More than one leftover on the same furnace and alloy is the
                    only case with a real decision, and that is offered as a
                    plain link rather than a form control. */}
                <div className="mt-2 space-y-2">
                  {usableHeels.map((heel) => {
                    const picked = chosenHeel?.id === heel.id;
                    const line = (
                      <span>
                        Batch {heel.batchNumber} left{" "}
                        <span className="font-semibold">
                          {formatWeight(heel.metalRemaining)}
                        </span>{" "}
                        of {gradeName(heel.ingotGrade)}.{" "}
                        {picked
                          ? "It is melted into this heat."
                          : "It stays in the furnace for a later heat."}
                        {heel.status && heel.status !== "COMPLETED" && (
                          <span className="block text-xs text-amber-800">
                            That batch is still open - its scrap has not been weighed yet,
                            but the metal is in the furnace now.
                          </span>
                        )}
                      </span>
                    );
                    return (
                      <div
                        key={heel.id}
                        className={`flex items-start gap-2 text-sm ${
                          picked ? "text-amber-900" : "text-[var(--muted-foreground)]"
                        }`}
                      >
                        <ArrowRight
                          className={`mt-0.5 h-4 w-4 shrink-0 ${
                            picked ? "text-amber-700" : "opacity-40"
                          }`}
                        />
                        <span>
                          {line}
                          {!picked && (
                            <button
                              type="button"
                              onClick={() => setCarriedFromId(heel.id)}
                              className="ml-1 cursor-pointer font-medium text-[var(--primary)] hover:underline"
                            >
                              Use this one instead
                            </button>
                          )}
                        </span>
                      </div>
                    );
                  })}
                </div>
                <p className="mt-2 text-xs font-medium text-amber-800">
                  This leftover metal is in the furnace now, so it is always melted into the
                  next heat &mdash; it cannot be left behind.
                </p>
                {chosenHeel && (
                  <p className="mt-1 text-xs text-amber-800">
                    It is already out of stock - it left inventory when batch{" "}
                    {chosenHeel.batchNumber} was charged - so nothing is deducted for it
                    again.
                  </p>
                )}
              </div>
            )}

            {totalCharge > 0 && (
              <p className="mt-3 text-sm text-[var(--muted-foreground)]">
                Total charge:{" "}
                <span className="font-medium text-[var(--foreground)]">
                  {formatWeight(totalCharge)}
                </span>
                {scrapUsedTotal > 0 && (
                  <> &middot; {formatWeight(scrapUsedTotal)} of it re-melted scrap</>
                )}
                {carriedWeight > 0 && (
                  <>
                    {" "}
                    &middot;{" "}
                    <span className="text-amber-700">
                      {formatWeight(carriedWeight)} carried over from{" "}
                      {chosenHeel?.batchNumber}
                    </span>
                  </>
                )}
              </p>
            )}
          </div>
          </>
          )}

          {/* The assay, measured against the limits of the alloy this heat is
              declared to come out as - not against a fixed LM6 grid. */}
          {showMelt && (
          <>
          <div>
            <h4 className="mb-1 flex items-center gap-2 font-medium text-[var(--foreground)]">
              <FlaskConical className="h-4 w-4 text-[var(--primary)]" />
              Chemical Composition &mdash; {specLabel}
            </h4>
            <p className="mb-3 text-sm text-[var(--muted-foreground)]">
              Optional. Fill in only the elements you measured &mdash; blanks
              are left out of the record, not saved as zero. Readings outside
              the {specLabel} limit are flagged but still saved.
            </p>
            {/* The fallback, said rather than hidden: a heat judged against
                another alloy's limits is worth knowing about, and the fix is
                one screen away. */}
            {resultGrade && !specIsOwn && (
              <div className="mb-3 flex items-start gap-2 rounded-lg border border-amber-300 bg-amber-50 p-3 text-sm text-amber-800">
                <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
                <span>
                  No element limits are set for {resultGrade.name}, so the LM6
                  grid is shown and readings are judged against LM6. Set{" "}
                  {resultGrade.name}&apos;s limits in Settings &rarr; Aluminium
                  Types.
                </span>
              </div>
            )}

            {/* A row per element, with the spec beside it.
                Two facts are recorded, and they are not the same thing: what
                the spectro read, and what was thrown in to get it there. A
                grid of single boxes had nowhere to put the second, and a
                dozen elements down a page is a table, so it is one - with the
                header pinned and the list scrolling inside it. */}
            <div className="max-h-[22rem] overflow-auto rounded-lg border border-[var(--border)]">
              <table className="w-full">
                <thead className="sticky top-0 z-10 bg-[var(--card)]">
                  <tr className="border-b border-[var(--border)]">
                    <th className="px-4 py-2.5 text-left text-sm font-semibold">
                      Element
                    </th>
                    <th className="px-4 py-2.5 text-left text-sm font-semibold">
                      {specLabel} limit
                    </th>
                    <th className="px-4 py-2.5 text-left text-sm font-semibold">
                      Actual %
                    </th>
                    <th className="px-4 py-2.5 text-left text-sm font-semibold">
                      Added (g)
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {specElements.map((element) => {
                    const raw = elementValues[element.symbol] ?? "";
                    const grams = elementGrams[element.symbol] ?? "";
                    const { error, warning } = element.isRemainder
                      ? { error: null, warning: null }
                      : checkElementValue(element, raw);
                    const balance = element.isRemainder
                      ? aluminiumBalance(elementValues)
                      : null;

                    return (
                      <tr
                        key={element.symbol}
                        className="border-b border-[var(--border)] last:border-0"
                      >
                        <td className="px-4 py-2.5">
                          <span className="block text-sm font-medium text-[var(--foreground)]">
                            {element.name}
                          </span>
                          <span className="block text-xs text-[var(--muted-foreground)]">
                            {element.symbol}
                          </span>
                        </td>
                        <td className="px-4 py-2.5 text-sm text-[var(--muted-foreground)]">
                          {element.limit}
                        </td>
                        <td className="px-4 py-2.5">
                          <Input
                            type="number"
                            step="0.001"
                            min="0"
                            max="100"
                            inputMode="decimal"
                            placeholder={
                              balance?.overflow ? "Check readings" : "%"
                            }
                            value={raw}
                            error={
                              balance?.overflow
                                ? `Others total ${balance.total}%`
                                : error ?? undefined
                            }
                            className={
                              !error && warning
                                ? "border-amber-500 focus:ring-amber-500"
                                : undefined
                            }
                            onChange={(e) => {
                              // Aluminium stops following the balance the
                              // moment somebody types their own reading
                              if (element.isRemainder) setAlIsAuto(false);
                              setElementValue(element.symbol, e.target.value);
                            }}
                          />
                          {!error && warning && (
                            <p className="mt-1 text-xs text-amber-600">{warning}</p>
                          )}
                          {element.isRemainder && !balance?.overflow && (
                            <p className="mt-1 flex items-center gap-2 text-xs text-[var(--muted-foreground)]">
                              {alIsAuto ? (
                                <>Balance of the heat, filled in for you</>
                              ) : (
                                <>
                                  Entered by hand
                                  <button
                                    type="button"
                                    onClick={restoreAutoAluminium}
                                    className="cursor-pointer font-medium text-[var(--primary)] hover:underline"
                                  >
                                    Use balance
                                  </button>
                                </>
                              )}
                            </p>
                          )}
                        </td>
                        {/* The reading is the usual job; an addition is the
                            exception. Twelve empty boxes for the exception
                            made the table look like twice the work it is, so
                            the box is asked for rather than always there. */}
                        <td className="px-4 py-2.5">
                          {gramsOpen.has(element.symbol) ? (
                            <div className="flex items-center gap-1">
                              <Input
                                type="number"
                                step="any"
                                min="0"
                                inputMode="decimal"
                                placeholder="0"
                                autoFocus
                                value={grams}
                                onChange={(e) =>
                                  setElementGrams((current) => ({
                                    ...current,
                                    [element.symbol]: e.target.value,
                                  }))
                                }
                              />
                              <button
                                type="button"
                                title="No addition for this element"
                                onClick={() => {
                                  // Closing clears it: a hidden figure would
                                  // still be saved, and nothing on screen
                                  // would say so
                                  setElementGrams((current) => ({
                                    ...current,
                                    [element.symbol]: "",
                                  }));
                                  setGramsOpen((current) => {
                                    const next = new Set(current);
                                    next.delete(element.symbol);
                                    return next;
                                  });
                                }}
                                className="shrink-0 cursor-pointer rounded p-1 text-[var(--muted-foreground)] hover:bg-[var(--muted)] hover:text-[var(--error)]"
                              >
                                <X className="h-3.5 w-3.5" />
                              </button>
                            </div>
                          ) : (
                            <button
                              type="button"
                              title={`Record ${element.name} added to the melt`}
                              onClick={() =>
                                setGramsOpen((current) =>
                                  new Set(current).add(element.symbol)
                                )
                              }
                              className="flex cursor-pointer items-center gap-1 rounded-md border border-dashed border-[var(--border)] px-2 py-1.5 text-xs text-[var(--muted-foreground)] hover:border-[var(--primary)] hover:text-[var(--primary)]"
                            >
                              <Plus className="h-3.5 w-3.5" />
                              Add
                            </button>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </div>

          {/* Melt quality - Reduced Pressure Test, same stage as the assay */}
          <div>
            <h4 className="mb-1 flex items-center gap-2 font-medium text-[var(--foreground)]">
              <FlaskConical className="h-4 w-4 text-[var(--primary)]" />
              Melt Quality &ndash; Density Index
            </h4>
            <p className="mb-3 text-sm text-[var(--muted-foreground)]">
              Optional. Enter both sample densities in the same unit and the
              Density Index is calculated for you.
            </p>

            <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
              <Input
                label="Atmospheric Density (ρA)"
                type="number"
                step="0.001"
                min="0"
                placeholder="e.g. 2.650"
                value={formData.densityAtmospheric}
                onChange={(e) =>
                  setFormData({ ...formData, densityAtmospheric: e.target.value })
                }
              />
              <Input
                label="Vacuum Density (ρB)"
                type="number"
                step="0.001"
                min="0"
                placeholder="e.g. 2.540"
                value={formData.densityVacuum}
                onChange={(e) =>
                  setFormData({ ...formData, densityVacuum: e.target.value })
                }
                error={densityPairError ?? undefined}
              />

              {/* Read-only computed result */}
              <div>
                <span className="mb-1.5 block text-sm font-medium text-[var(--foreground)]">
                  Density Index
                </span>
                <div className="flex h-10 items-center justify-between rounded-md border border-[var(--border)] bg-[var(--muted)] px-3">
                  <span className="font-semibold text-[var(--primary)]">
                    {previewDensityIndex !== null && !densityPairError
                      ? formatDensityIndex(previewDensityIndex)
                      : "-"}
                  </span>
                  <span className="text-xs text-[var(--muted-foreground)]">
                    auto
                  </span>
                </div>
              </div>
            </div>

            <p className="mt-2 text-xs text-[var(--muted-foreground)]">
              DI = (ρA &minus; ρB) / ρA × 100. Lower is a cleaner, better degassed
              melt.
            </p>
          </div>
          </>
          )}

          {/* Scrap generated - only known once the castings are off the line */}
          {showScrap && (
          <>
          <div>
            <h4 className="font-medium text-[var(--foreground)] mb-3 flex items-center gap-2">
              <Recycle className="h-4 w-4 text-[var(--primary)]" />
              Scrap Generated ({WEIGHT_UNIT})
            </h4>
            <div
              className={`grid grid-cols-1 gap-4 items-start sm:grid-cols-2 ${
                closingScrapBoxes >= 4
                  ? "lg:grid-cols-4"
                  : closingScrapBoxes === 3
                  ? "lg:grid-cols-3"
                  : "lg:grid-cols-2"
              }`}
            >
              {/*
                * The runner & raiser is NOT here.
                *
                * It is still attached to the castings when a heat closes - it
                * comes off at riser cutting, in the fettling shop, and goes on
                * their scale. Asking for it here asked the furnace for a
                * weight that does not exist yet, so it was estimated from the
                * drawing or left at nothing. It is entered on the fettling
                * sheet now, per part line.
                *
                * An admin amending a batch sees it only when the batch
                * actually carries a figure: every heat closed before the
                * change does, and the stock it booked has to stay
                * correctable. On a heat whose runner went on the fettling
                * sheet the stored figure is 0, and an editable 0 here is a
                * box an admin can double-book the same metal into.
                */}
              {runnerAtAmend && (
                <div>
                  <Input
                    label="Runner & Raiser"
                    type="number"
                    min="0"
                    step="any"
                    placeholder="Weight in kg"
                    value={formData.runnerRaiserScrap}
                    onChange={(e) =>
                      setFormData({ ...formData, runnerRaiserScrap: e.target.value })
                    }
                    className="h-12"
                  />
                  <p className="mt-1.5 text-xs text-[var(--muted-foreground)]">
                    Weighed in the fettling shop at riser cutting. Shown here
                    only so a stored figure can be corrected.
                  </p>
                </div>
              )}
              <div>
                <Input
                  label="Spillage"
                  type="number"
                  min="0"
                  step="any"
                  placeholder="Weight in kg"
                  value={formData.spillageScrap}
                  onChange={(e) =>
                    setFormData({ ...formData, spillageScrap: e.target.value })
                  }
                  className="h-12"
                />
                {/*
                  * The one scrap figure the castings cannot give: spillage is
                  * metal that never reached a mould, so what is left over from
                  * the charge is the most it can be.
                  *
                  * Pigging is NOT subtracted here. It used to be, back when it
                  * stood beside the leftover rather than coming out of it -
                  * now that it is taken out of the furnace figure, taking it
                  * off again would count the same metal twice and understate
                  * how much is still unexplained.
                  */}
                {expectedFromParts.known && completionCharge > 0 && (
                  <p className="mt-1.5 text-xs font-medium text-amber-600">
                    At most{" "}
                    {formatWeight(
                      Math.max(
                        0,
                        completionCharge -
                          expectedFromParts.poured -
                          (isAmending
                            ? parseWeightInput(formData.metalRemaining) +
                              parseWeightInput(formData.piggingScrap)
                            : heelBeforePigging)
                      )
                    )}{" "}
                    of metal is not accounted for yet
                  </p>
                )}
              </div>
              {/*
                * Pigging, beside spillage because it is the same stock line
                * and the same question - metal that never reached a mould.
                * Kept apart because the two are not the same thing: spillage
                * is spilt, pigging is surplus metal deliberately poured into
                * pigs, and a foundry that cannot tell them apart cannot tell
                * waste from a decision.
                */}
              <div>
                <Input
                  label="Pigging"
                  type="number"
                  min="0"
                  step="any"
                  placeholder="Weight in kg"
                  value={formData.piggingScrap}
                  onChange={(e) =>
                    setFormData({ ...formData, piggingScrap: e.target.value })
                  }
                  className="h-12"
                />
                <p className="mt-1.5 text-xs text-[var(--muted-foreground)]">
                  Goes into pigging stock, ready to charge into a later heat
                </p>
                {/*
                  * Pigged metal leaves the furnace, so the leftover goes down
                  * by the same amount - said here because the leftover is not
                  * on this screen, and the next heat is charged with it.
                  */}
                {isAmending && (
                  <p className="mt-1.5 text-xs text-amber-600">
                    Amending types both figures, so take this out of the metal
                    left in the furnace yourself - it is not subtracted for you
                    here.
                  </p>
                )}
                {!isAmending && heelBeforePigging > 0 && (
                  <p
                    className={`mt-1.5 text-xs font-medium ${
                      heelAfterPigging < 0 ? "text-[var(--error)]" : "text-amber-600"
                    }`}
                  >
                    {heelAfterPigging < 0
                      ? `Only ${formatWeight(heelBeforePigging)} is left in the furnace to pig out`
                      : `Taken out of the ${formatWeight(heelBeforePigging)} left in the furnace - ${formatWeight(heelAfterPigging)} stays in it for the next heat`}
                  </p>
                )}
              </div>
              {/*
                * The rejected castings, as a fact rather than a field.
                *
                * Neither figure is this screen's to collect. A decored heat's
                * rejects are weighed in the fettling shop as they are decored,
                * tray by tray, and arrive on the fettling sheet; anything else
                * was judged at the furnace and came in with the castings
                * count. Only an amendment puts a box here - and with no figure
                * to show, nothing is drawn at all.
                */}
              {rejectedAtClosing ? (
                <div>
                  <Input
                    label="Rejected Part Scrap"
                    type="number"
                    min="0"
                    step="any"
                    placeholder="Weight in kg"
                    // Said on the field as well as in the footer: a disabled
                    // button with the reason at the other end of the dialog is
                    // a puzzle
                    error={
                      rejectedWeightMissing
                        ? "Weigh the rejected castings"
                        : undefined
                    }
                    value={formData.rejectedPartScrap}
                    onChange={(e) => {
                      setManualScrap((m) => new Set(m).add("rejectedPartScrap"));
                      setFormData({
                        ...formData,
                        rejectedPartScrap: e.target.value,
                      });
                    }}
                    className="h-12"
                  />
                  {expectedFromParts.known && (
                    <p className="mt-1.5 text-xs font-medium text-amber-600">
                      {manualScrap.has("rejectedPartScrap")
                        ? `The bad parts weigh about ${formatWeight(expectedFromParts.rejectedPart)}`
                        : `We filled this in: ${formatWeight(expectedFromParts.rejectedPart)}`}
                    </p>
                  )}
                </div>
              ) : rejectedShownAtClosing ? (
                <div>
                  <p className="mb-1.5 text-sm font-medium text-[var(--foreground)]">
                    Rejected Part Scrap
                  </p>
                  <div className="flex h-12 items-center rounded-md border border-[var(--border)] bg-[var(--muted)] px-3 font-semibold text-[var(--foreground)]">
                    {formatWeight(parseWeightInput(formData.rejectedPartScrap))}
                  </div>
                  <p className="mt-1.5 text-xs text-[var(--muted-foreground)]">
                    Weighed at the furnace with the castings
                  </p>
                </div>
              ) : null}
            </div>
            {/* Why there is no rejected-scrap box: an absence is worth one
                line, so nobody goes looking for the field. */}
            {!rejectedAtClosing && !rejectedShownAtClosing && rejectsInFettling && (
              <p className="mt-3 text-xs text-[var(--muted-foreground)]">
                Rejected castings are weighed in the fettling shop as they are
                decored, so that weight goes on the fettling sheet.
              </p>
            )}
          </div>


          </>
          )}

          {/*
            * The rejected castings, weighed at the furnace.
            *
            * Only for a heat with no decoring in it: those castings are judged
            * as they come off the line, by the person counting them, so the
            * weight is asked for in the same sitting. A decored heat cannot be
            * judged yet - its rejects are found in the fettling shop and
            * weighed there when the batch is closed, so this is not shown and
            * the figure is not theirs to give.
            */}
          {rejectedAtCastings && (
            <div className="rounded-lg border border-[var(--border)] p-4">
              <h4 className="mb-1 flex items-center gap-2 font-medium text-[var(--foreground)]">
                <Recycle className="h-4 w-4 text-[var(--primary)]" />
                Rejected castings
              </h4>
              <p className="mb-3 text-xs text-[var(--muted-foreground)]">
                {rejectedCount > 0
                  ? `${rejectedCount} casting${rejectedCount === 1 ? "" : "s"} did not pass. None of these parts is decored, so they are judged here - weigh what goes to the melt.`
                  : "None of these parts is decored, so rejects are judged here rather than in the fettling shop."}
              </p>
              <div className="max-w-xs">
                <Input
                  label={`Rejected part scrap (${WEIGHT_UNIT})`}
                  type="number"
                  min="0"
                  step="any"
                  placeholder="Weight in kg"
                  error={
                    rejectedWeightMissing
                      ? "Weigh the rejected castings"
                      : undefined
                  }
                  value={formData.rejectedPartScrap}
                  onChange={(e) => {
                    setManualScrap((m) => new Set(m).add("rejectedPartScrap"));
                    setFormData({
                      ...formData,
                      rejectedPartScrap: e.target.value,
                    });
                  }}
                  className="h-12"
                />
                {expectedFromParts.known && (
                  <p className="mt-1.5 text-xs font-medium text-amber-600">
                    {manualScrap.has("rejectedPartScrap")
                      ? `The bad parts weigh about ${formatWeight(expectedFromParts.rejectedPart)}`
                      : `We filled this in: ${formatWeight(expectedFromParts.rejectedPart)}`}
                  </p>
                )}
              </div>
            </div>
          )}

          {/* What is still in the furnace.
              Asked for once, with the castings - those counts are what decide
              it - and outside the scrap block, which is where it used to sit:
              nested there, the castings stage skipped it entirely and the
              figure never appeared on the only screen that sets it. */}
          {showParts && (
            <div className="rounded-lg border border-amber-300 bg-amber-50 p-4">
              <h4 className="mb-1 flex items-center gap-2 font-medium text-amber-900">
                <Flame className="h-4 w-4" />
                Metal left in the furnace
              </h4>
              <p className="mb-3 text-xs text-amber-800">
                {formatWeight(completionCharge)} of metal went in and{" "}
                {formatWeight(expectedFromParts.poured)} went into the parts.
                Change the number below if the furnace has more or less than
                this.
              </p>
              <div className="max-w-xs">
                <Input
                  label={`Left in the furnace (${WEIGHT_UNIT})`}
                  type="number"
                  min="0"
                  step="any"
                  /* No placeholder: this field is filled in with a real
                     figure, and a grey "0" sitting in an empty box is
                     indistinguishable from a calculated zero. */
                  value={formData.metalRemaining}
                  onChange={(e) => {
                    setManualScrap((m) => new Set(m).add("metalRemaining"));
                    setFormData({ ...formData, metalRemaining: e.target.value });
                  }}
                  className="h-12"
                  error={
                    heelOverCapacity && furnaceCapacityG !== null
                      ? `${selectedFurnace?.name ?? "This furnace"} only holds ${formatWeight(furnaceCapacityG)}`
                      : undefined
                  }
                />
                {/* Filled in as the counts are typed: everything charged less
                    everything poured. Typing over it makes the difference melt
                    loss. */}
                {expectedFromParts.poured > 0 && (
                  <p className="mt-1.5 text-xs font-medium text-amber-600">
                    {/* The answer first, then where it came from - the sum
                        alone left people wondering what it worked out to */}
                    {manualScrap.has("metalRemaining") ? "We make it" : "We filled this in"}
                    {": "}
                    <span className="font-semibold">
                      {formatWeight(suggestedRemaining)}
                    </span>
                    {suggestedRemaining <= 0
                      ? " - all the metal was used for the parts"
                      : leftFurnaceAsScrap > 0
                        ? ` - what is left after the parts, the spillage and the pigging`
                        : ` - what is left after making the parts`}
                    {/* A figure that was saved and no longer matches the sum -
                        the admin gets to decide which is right */}
                    {isAmending &&
                      editingRecord?.metalRemaining !== null &&
                      editingRecord?.metalRemaining !== undefined &&
                      Math.abs(editingRecord.metalRemaining - suggestedRemaining) > 1 && (
                        <span className="block text-[var(--muted-foreground)]">
                          It was saved as{" "}
                          {formatWeight(editingRecord.metalRemaining)} before.
                          Type that again if it was right.
                        </span>
                      )}
                  </p>
                )}
              </div>
              {/* Said with the figure in it, because this is the number the
                  next heat gets charged with - and it is claimable as soon as
                  this is saved, without waiting for the batch to be closed. */}
              {parseWeightInput(formData.metalRemaining) > 0 ? (
                <div className="mt-3 flex items-start gap-2 rounded-lg border border-green-300 bg-green-50 p-3">
                  <PackageCheck className="mt-0.5 h-4 w-4 shrink-0 text-green-700" />
                  <p className="text-xs text-green-900">
                    <span className="font-semibold">
                      {formatWeight(parseWeightInput(formData.metalRemaining))}
                    </span>{" "}
                    stays in{" "}
                    {editingRecord?.furnace?.name ?? "this furnace"} and can be
                    used by the next batch on it. Pick this batch there under
                    &quot;Metal still in {editingRecord?.furnace?.name ?? "the furnace"}&quot;.
                    You do not have to complete this batch first.
                  </p>
                </div>
              ) : (
                <p className="mt-2 text-xs text-amber-800">
                  Nothing will be left for the next batch - all the metal went
                  into the parts.
                </p>
              )}
            </div>
          )}

          {/* One note box, in the place a note belongs - the bottom of the
              form - and shown on BOTH halves of writing the heat up. It used
              to live inside the scrap block, so the castings stage had nowhere
              to write the very note it was asking for. */}
          {showOutput && (
            <Textarea
              label={
                capacity.over ? "Note - please fill this in" : "Notes (Optional)"
              }
              error={
                capacity.over && !formData.notes.trim()
                  ? "Say why there are more parts than the metal can make"
                  : undefined
              }
              placeholder={
                capacity.over
                  ? "For example: metal was added from another furnace, or the part weight is wrong"
                  : "Add any notes about this production batch..."
              }
              value={formData.notes}
              onChange={(e) => setFormData({ ...formData, notes: e.target.value })}
              className="min-h-[80px]"
            />
          )}

          {/* What this stage will do to stock, said plainly */}
          {batchModal !== "melt" && (
            <div className="p-4 rounded-lg bg-[var(--info-light)] border border-[var(--info)]/20">
              <div className="flex items-start gap-2">
                <AlertTriangle className="h-5 w-5 text-[var(--info)] mt-0.5" />
                <div className="text-sm text-[var(--info)]">
                  <p className="font-medium">Stock movement</p>
                  <p>
                    {batchModal === "create"
                      ? "The metal charged is deducted from stock now - it is in the furnace. The batch stays In Progress until you add the melt reading and the parts."
                      : isAmending
                      ? "Every stock line moves by the DIFFERENCE between what this batch was recorded as before and what you save now - including a changed grade. Nothing is booked twice."
                      : batchModal === "parts"
                      ? "No stock moves yet. The parts are counted and the metal left in the furnace is recorded - the next batch on this furnace can use it straight away. Scrap is weighed when you complete the batch."
                      : "The scrap generated is added to this grade's stock and the batch is closed."}
                  </p>
                </div>
              </div>
            </div>
          )}
        </div>

        <ModalFooter className="justify-between">
          {/* Left: validation message, or a summary of what will be saved */}
          <div className="min-w-0 flex-1 text-sm">
            {error ? (
              <span className="flex items-center gap-2 text-[var(--error)]">
                <AlertTriangle className="h-4 w-4 shrink-0" />
                <span className="truncate">{error}</span>
              </span>
            ) : batchModal === "amend" ? (
              <span className="text-[var(--muted-foreground)]">
                {partLines.length} part{partLines.length === 1 ? "" : "s"}
                {" \u00b7 "}
                {formatWeight(totalCharge)} charged
                {" \u00b7 "}
                stock moves by the difference
              </span>
            ) : batchModal === "create" && furnaceIsFull ? (
              <span className="flex items-center gap-2 text-[var(--error)]">
                <AlertTriangle className="h-4 w-4 shrink-0" />
                {selectedFurnace?.name} has {selectedFurnace?.openBatches}{" "}
                batches to complete first
              </span>
            ) : batchModal === "create" ? (
              <span className="text-[var(--muted-foreground)]">
                {totalCharge > 0
                  ? `Charging ${formatWeight(totalCharge)}${
                      resultGrade ? ` as ${resultGrade.name}` : ""
                    }${scrapUsedTotal === chargedFromStockTotal && chargedFromStockTotal > 0 ? " - all re-melted scrap" : ""}`
                  : "Enter the metal charged into the furnace"}
              </span>
            ) : batchModal === "melt" ? (
              <span className="text-[var(--muted-foreground)]">
                {enteredElementCount > 0
                  ? `${enteredElementCount} element${enteredElementCount > 1 ? "s" : ""} recorded`
                  : "Both parts are optional - save what you measured"}
              </span>
            ) : rejectedWeightMissing ? (
              <span className="flex items-center gap-2 text-[var(--error)]">
                <AlertTriangle className="h-4 w-4 shrink-0" />
                <span className="truncate">
                  {rejectedCount} rejected casting
                  {rejectedCount === 1 ? "" : "s"} - weigh what goes to the melt
                </span>
              </span>
            ) : showParts && capacity.over ? (
              <span className="flex items-center gap-2 text-amber-700">
                <AlertTriangle className="h-4 w-4 shrink-0" />
                <span className="truncate">
                  Write a note to say why there are extra parts
                </span>
              </span>
            ) : partLines.length > 0 ? (
              <span className="text-[var(--muted-foreground)]">
                {partLines.length} part{partLines.length > 1 ? "s" : ""}
                {batchTotals.quantityProduced > 0 && (
                  <> &middot; {batchTotals.quantityProduced} produced</>
                )}
              </span>
            ) : (
              <span className="text-[var(--muted-foreground)]">
                Add at least one part
              </span>
            )}
          </div>

          {/* Right: actions */}
          <div className="flex shrink-0 items-center gap-3">
            <Button variant="secondary" onClick={closeBatchModal}>
              Cancel
            </Button>
            <Button
              onClick={
                batchModal === "create"
                  ? handleCreateBatch
                  : batchModal === "melt"
                  ? handleRecordMelt
                  : batchModal === "amend"
                  ? handleAmendBatch
                  : batchModal === "parts"
                  ? handleRecordParts
                  : handleCompleteBatch
              }
              isLoading={isLoading}
              disabled={
                (batchModal === "create" && furnaceIsFull) ||
                rejectedWeightMissing
              }
            >
              {batchModal === "create" ? (
                <Plus className="h-4 w-4 mr-2" />
              ) : (
                <CheckCircle2 className="h-4 w-4 mr-2" />
              )}
              {MODAL_COPY[batchModal ?? "create"].action}
            </Button>
          </div>
        </ModalFooter>
      </Modal>

      {/*
        * Deleting a batch.
        *
        * Spelled out rather than asked as "are you sure": the figures shown
        * are worked out from this batch's own charge lines, so the admin sees
        * the exact kilos going back to stock and the exact castings coming
        * off the floor before any of it happens.
        */}
      <Modal
        isOpen={deleting !== null}
        onClose={() => setDeleting(null)}
        title="Delete this batch?"
        size="lg"
      >
        {deleting && (
          <div className="space-y-4">
            <div className="rounded-lg bg-[var(--muted)] p-4">
              <p className="font-mono text-lg font-bold">{deleting.batchNumber}</p>
              <p className="mt-1 text-sm text-[var(--muted-foreground)]">
                {formatDateTime(new Date(deleting.date))}
                {deleting.furnace ? ` · ${deleting.furnace.name}` : ""}
              </p>
            </div>

            <div>
              <p className="mb-2 text-sm font-medium text-[var(--foreground)]">
                This will happen, in one step:
              </p>
              <ul className="space-y-2 text-sm">
                {/* Charged metal goes back on the shelf it came off */}
                {(deleting.charges ?? [])
                  .filter((line) => !line.fromHeel)
                  .map((line) => (
                    <li key={line.id} className="flex items-start gap-2">
                      <ArrowLeft className="mt-0.5 h-4 w-4 shrink-0 text-green-600" />
                      <span>
                        <strong>{formatWeight(line.weight)}</strong> of{" "}
                        {line.grade.name}{" "}
                        {formSpec(line.form as MaterialForm).label.toLowerCase()}{" "}
                        goes back into stock
                      </span>
                    </li>
                  ))}
                {/* Scrap it generated is taken back off */}
                {deleting.totalScrap > 0 && (
                  <li className="flex items-start gap-2">
                    <ArrowLeft className="mt-0.5 h-4 w-4 shrink-0 text-amber-600" />
                    <span>
                      <strong>{formatWeight(deleting.totalScrap)}</strong> of{" "}
                      {deleting.resultGrade?.name ?? gradeName(deleting.ingotGrade)}{" "}
                      scrap it produced is taken back out of stock
                    </span>
                  </li>
                )}
                {deleting.goodParts > 0 && (
                  <li className="flex items-start gap-2">
                    <ArrowLeft className="mt-0.5 h-4 w-4 shrink-0 text-amber-600" />
                    <span>
                      <strong>{deleting.goodParts} castings</strong> come back off
                      the shop floor. Refused if a station has already worked
                      them.
                    </span>
                  </li>
                )}
                {(deleting.carriedInWeight ?? 0) > 0 && (
                  <li className="flex items-start gap-2">
                    <ArrowLeft className="mt-0.5 h-4 w-4 shrink-0 text-[var(--muted-foreground)]" />
                    <span>
                      The{" "}
                      <strong>{formatWeight(deleting.carriedInWeight ?? 0)}</strong>{" "}
                      heel from{" "}
                      {deleting.carriedFrom?.batchNumber ?? "the previous heat"}{" "}
                      becomes unclaimed again, ready for another heat
                    </span>
                  </li>
                )}
                <li className="flex items-start gap-2">
                  <Trash2 className="mt-0.5 h-4 w-4 shrink-0 text-[var(--error)]" />
                  <span>
                    The batch, its {deleting.items.length} part{" "}
                    {deleting.items.length === 1 ? "line" : "lines"} and its charge
                    lines are deleted
                  </span>
                </li>
                <li className="flex items-start gap-2">
                  <Check className="mt-0.5 h-4 w-4 shrink-0 text-[var(--muted-foreground)]" />
                  <span className="text-[var(--muted-foreground)]">
                    The stock history is kept - every reversal is written to the
                    inventory log against this batch number, so the trail
                    survives the batch
                  </span>
                </li>
              </ul>
            </div>

            {deleting.carriedTo && (
              <div className="flex items-start gap-2 rounded-lg border border-red-300 bg-red-50 p-3 text-sm text-[var(--error)]">
                <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
                <span>
                  {deleting.carriedTo.batchNumber} was charged with the metal
                  this batch left in the furnace, so this one cannot be deleted.
                  Delete or amend {deleting.carriedTo.batchNumber} first.
                </span>
              </div>
            )}

            <div className="flex items-start gap-2 rounded-lg border border-red-300 bg-red-50 p-3 text-sm font-medium text-[var(--error)]">
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
              <span>This cannot be undone. There is no way to put the batch back.</span>
            </div>

            {deleteError && (
              <div className="flex items-start gap-2 rounded-lg border border-red-300 bg-red-50 p-3 text-sm text-[var(--error)]">
                <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
                <span>{deleteError}</span>
              </div>
            )}

            <Input
              label={`Type ${deleting.batchNumber} to confirm`}
              placeholder={deleting.batchNumber}
              value={deleteConfirmText}
              onChange={(e) => setDeleteConfirmText(e.target.value)}
              className="h-12"
            />
          </div>
        )}
        <ModalFooter>
          <Button variant="secondary" onClick={() => setDeleting(null)}>
            Keep it
          </Button>
          <Button
            variant="destructive"
            onClick={confirmDelete}
            disabled={
              deleteBusy ||
              !deleting ||
              Boolean(deleting.carriedTo) ||
              deleteConfirmText.trim() !== deleting?.batchNumber
            }
          >
            {deleteBusy ? "Deleting..." : "Delete batch"}
          </Button>
        </ModalFooter>
      </Modal>

      {/* View Production Details Modal */}
      <Modal
        isOpen={isViewModalOpen}
        onClose={() => {
          setIsViewModalOpen(false);
          setSelectedRecord(null);
        }}
        title="Production Batch Details"
        size="2xl"
      >
        {selectedRecord && (() => {
          // Everything charged in, everything that came back out. Derived here
          // so the panel can show the balance rather than a pile of figures.
          /*
           * Every figure in the balance comes from the draft while an admin
           * is correcting it, and from the record otherwise. One switch, so
           * the two halves cannot disagree: a charge read live against a
           * scrap total read from the database is not a balance, it is two
           * unrelated numbers subtracted.
           */
          const live = canEditDetail && detailDraft !== null;
          const charge = live ? detailChargeTotal : chargeOf(selectedRecord);
          const outputWeight = live
            ? detailGoodWeight
            : selectedRecord.items.reduce(
                (sum, i) => sum + i.goodParts * (i.part.weightPerPiece ?? 0),
                0
              );
          const scrapOut = live ? detailScrapTotal : selectedRecord.totalScrap;
          const heelLeft = live
            ? parseWeightInput(detailDraft.metalRemaining)
            : selectedRecord.metalRemaining ?? 0;
          // Metal still in the furnace is accounted for too - it did not
          // vanish, it just never left
          const accounted = outputWeight + scrapOut + heelLeft;
          const meltLoss = charge - accounted;
          // Output exceeding the charge is impossible, but a rounding-level gap
          // is not worth shouting about - only a material one is called out.
          const impossibleBalance = meltLoss < 0 && Math.abs(meltLoss) > charge * 0.02;
          const hasRemelt = live
            ? detailScrapUsedTotal > 0
            : selectedRecord.totalScrapUsed > 0;
          /*
           * What this heat was actually charged with, read from its own lines.
           * The three legacy columns can only name LM6, LM9 and LM25, so a
           * heat run on anything else would read as empty here.
           */
          const gradeCharge = (selectedRecord.charges ?? []).map((line) => ({
            grade: line.grade.name,
            form: line.form as MaterialForm,
            amount: line.weight,
            fromHeel: line.fromHeel,
          }));
          const entries = readComposition(selectedRecord.composition);
          /*
           * Judged against the alloy this heat came out as, not against LM6.
           * The grade is looked up in the full list, retired ones included -
           * an old batch still names the alloy it was.
           */
          const detailSpecGrade = allAlloyGrades.find(
            (g) => g.id === selectedRecord.resultGrade?.id
          );
          const detailSpecElements = elementsForSpec(detailSpecGrade?.compositionSpec);
          // Named, so the panel cannot say "the LM6 limit" about an LM16 heat
          const detailSpecIsOwn = hasCompositionSpec(detailSpecGrade?.compositionSpec);
          const detailSpecLabel =
            detailSpecIsOwn && detailSpecGrade ? detailSpecGrade.name : "LM6";
          const outOfSpec = entries.filter(
            (e) => compositionSpecStatus(e.key, e.value, detailSpecElements) === "out"
          ).length;

          // Scrap takes the alloy the heat came OUT as, so the table names it
          // rather than leaving the stock line ambiguous
          const batchGrade =
            selectedRecord.resultGrade?.name ??
            gradeName(selectedRecord.ingotGrade);
          /*
           * `field` names the draft key this row edits, so the editable cell
           * does not need a switch on the label - a label is a caption, not
           * an identifier, and translating one would have broken the mapping.
           */
          const scrapRows: Array<{
            label: string;
            used: number;
            made: number;
            field:
              | "runnerRaiserScrap"
              | "spillageScrap"
              | "piggingScrap"
              | "rejectedPartScrap";
          }> = [
            {
              label: "Runner & Raiser",
              used: selectedRecord.runnerRaiserScrapUsed,
              made: selectedRecord.runnerRaiserScrap,
              field: "runnerRaiserScrap",
            },
            {
              label: "Spillage",
              used: selectedRecord.spillageScrapUsed,
              made: selectedRecord.spillageScrap,
              field: "spillageScrap",
            },
            {
              /*
               * Pigging has its own stock line now, so it gets its own row.
               *
               * What was CHARGED comes off the charge lines rather than a
               * stored column: the legacy *ScrapUsed columns were written
               * before pigs were a material and have no field for them, and
               * inventing one would mean a column that is 0 for every batch
               * ever recorded. The charge lines know, and they are what moved
               * the stock.
               */
              label: "Pigging",
              used: (selectedRecord.charges ?? [])
                .filter((line) => line.form === "PIGGING" && !line.fromHeel)
                .reduce((sum, line) => sum + line.weight, 0),
              made: selectedRecord.piggingScrap,
              field: "piggingScrap",
            },
            {
              label: "Rejected Part",
              used: selectedRecord.rejectedPartScrapUsed,
              made: selectedRecord.rejectedPartScrap,
              field: "rejectedPartScrap",
            },
          ];

          return (
            <div className="space-y-6">
              {/*
                * Identity, then the batch's own attributes.
                *
                * One strip for "which batch is this and how did it do", and
                * one card below for the four things that describe the heat.
                * They were interleaved, which left the pickers squeezed into
                * a column beside the yield badge.
                */}
              <div className="flex flex-wrap items-start justify-between gap-3 rounded-lg bg-[var(--muted)] p-4">
                <div className="min-w-0">
                  <p className="font-mono text-lg font-bold text-[var(--foreground)]">
                    {selectedRecord.batchNumber}
                  </p>
                  <p className="mt-1 text-sm text-[var(--muted-foreground)]">
                    {!canEditDetail && (
                      <>
                        {formatDateTime(new Date(selectedRecord.date))}
                        {" · "}
                        {selectedRecord.furnace?.name ?? "No furnace recorded"}
                        {selectedRecord.operator
                          ? ` · run by ${selectedRecord.operator.name}`
                          : ""}
                        {" · "}
                      </>
                    )}
                    Entered by {selectedRecord.user.name}
                  </p>
                </div>
                <div className="shrink-0 text-right">
                  <Badge
                    variant={
                      selectedRecord.efficiency >= 90
                        ? "success"
                        : selectedRecord.efficiency >= 80
                          ? "warning"
                          : "error"
                    }
                    className="px-4 py-2 text-lg"
                  >
                    {selectedRecord.efficiency.toFixed(1)}%
                  </Badge>
                  <p className="mt-1 text-xs text-[var(--muted-foreground)]">
                    Yield
                  </p>
                </div>
              </div>

              {/*
                * The four things that describe the heat, in one row.
                * Admin-only, and together rather than scattered: when a batch
                * looks wrong these are the first answers checked.
                */}
              {canEditDetail && detailDraft && (
                <section>
                  <h4 className="mb-3 font-medium text-[var(--foreground)]">
                    Batch Details
                  </h4>
                  <div className="grid gap-3 rounded-lg border border-[var(--border)] p-4 sm:grid-cols-2 lg:grid-cols-4">
                    <Input
                      label="Date and time it ran"
                      type="datetime-local"
                      className="h-10"
                      value={detailDraft.date}
                      onChange={(e) => editDetail({ date: e.target.value })}
                      /* The batch number encodes the month, so moving a batch
                         across one leaves the two disagreeing. Said, not
                         refused: the admin may be fixing exactly that, and the
                         number is the batch's identity. */
                      error={
                        detailDraft.date &&
                        !selectedRecord.batchNumber.startsWith(
                          batchPrefix(new Date(detailDraft.date))
                        )
                          ? "Numbered for a different month"
                          : undefined
                      }
                    />
                    <Select
                      label="Furnace"
                      className="h-10"
                      value={detailDraft.furnaceId}
                      onChange={(value) => editDetail({ furnaceId: value })}
                      options={furnaces.map((f) => ({
                        value: f.id,
                        label: f.name,
                      }))}
                    />
                    <Select
                      label="Operator"
                      className="h-10"
                      value={detailDraft.operatorId}
                      onChange={(value) => editDetail({ operatorId: value })}
                      options={[
                        { value: "", label: "Not recorded" },
                        ...employees.map((e) => ({
                          value: e.id,
                          label: `${e.name} (${e.employeeCode})`,
                        })),
                      ]}
                    />
                    <Select
                      label="Comes out as"
                      className="h-10"
                      value={detailDraft.resultGradeId}
                      onChange={(value) => editDetail({ resultGradeId: value })}
                      // The pooled line is charged in, never come out as
                      options={allAlloyGrades
                        .filter((g) => !isScrapPoolGrade(g.name))
                        .map((g) => ({
                          value: g.id,
                          label: g.name,
                        }))}
                      helperText="Where the scrap and the leftover are booked"
                    />
                  </div>
                </section>
              )}

              {/* Metal balance - what went in against what came back */}
              <section>
                <div className="mb-3 flex flex-wrap items-baseline justify-between gap-2">
                  <h4 className="font-medium text-[var(--foreground)]">
                    Metal Balance
                  </h4>
                  <span className="text-xs text-[var(--muted-foreground)]">
                    Everything in, everything back out
                  </span>
                </div>
                <div className="overflow-hidden rounded-lg border border-[var(--border)]">
                  {/*
                    * One row per material charged, naming its alloy and form.
                    * A mixed heat is the ordinary case now, so the rows are
                    * the record rather than a special case of it.
                    */}
                  {canEditDetail && detailDraft ? (
                    <>
                      {/* Named columns, so a row of three pickers reads as a
                          row rather than three unlabelled boxes */}
                      <div className="hidden grid-cols-[7rem_minmax(0,1fr)_7rem_2.25rem] gap-2 border-b border-[var(--border)] bg-[var(--muted)] px-4 py-2 text-xs uppercase tracking-wide text-[var(--muted-foreground)] sm:grid">
                        <span>Alloy</span>
                        <span>Form</span>
                        <span className="text-right">{WEIGHT_UNIT}</span>
                        <span />
                      </div>
                      {detailDraft.charges.map((line, index) => {
                        const setLine = (patch: Partial<typeof line>) => {
                          const next = [...detailDraft.charges];
                          next[index] = { ...line, ...patch };
                          editDetail({ charges: next });
                        };
                        /* The heel belongs to the batch it came from.
                           Changing its weight or alloy here would rewrite
                           that batch's leftover behind its back, so it is
                           shown and not offered. */
                        if (line.fromHeel) {
                          const heelGrade = allAlloyGrades.find(
                            (g) => g.id === line.gradeId
                          );
                          return (
                            <div
                              key={line.key}
                              className="flex items-center justify-between gap-3 px-4 py-2.5 text-sm"
                            >
                              <span className="min-w-0 text-amber-700">
                                {heelGrade?.name ?? "?"} carried over
                                <span className="ml-1 text-xs text-[var(--muted-foreground)]">
                                  from{" "}
                                  {selectedRecord.carriedFrom?.batchNumber ??
                                    "the last heat"}{" "}
                                  - change it on that batch
                                </span>
                              </span>
                              <span className="shrink-0 font-medium text-amber-700">
                                {formatWeight(parseWeightInput(line.weight))}
                              </span>
                            </div>
                          );
                        }
                        return (
                          <div
                            key={line.key}
                            className="grid items-center gap-2 px-4 py-2 text-sm sm:grid-cols-[7rem_minmax(0,1fr)_7rem_2.25rem]"
                          >
                            <Select
                              className="h-9"
                              value={line.gradeId}
                              /*
                               * Carries the form over only when the new alloy
                               * is held in it. SCRAP0 is one pooled line, so
                               * it takes that line and nothing else.
                               */
                              onChange={(value) => {
                                const g = allAlloyGrades.find((a) => a.id === value);
                                const forms = g ? formsForGrade(g.name) : [];
                                setLine({
                                  gradeId: value,
                                  form: forms.some((f) => f.form === line.form)
                                    ? line.form
                                    : (forms[0]?.form ?? "INGOT"),
                                });
                              }}
                              options={allAlloyGrades.map((g) => ({
                                value: g.id,
                                label: g.name,
                              }))}
                            />
                            <Select
                              className="h-9 min-w-0"
                              value={line.form}
                              onChange={(value) => setLine({ form: value })}
                              options={formsForGrade(
                                allAlloyGrades.find((g) => g.id === line.gradeId)
                                  ?.name ?? ""
                              ).map((f) => ({
                                value: f.form,
                                label: f.label,
                              }))}
                            />
                            <Input
                              type="number"
                              className="h-9 text-right"
                              placeholder={WEIGHT_UNIT}
                              value={line.weight}
                              onChange={(e) => setLine({ weight: e.target.value })}
                            />
                            <Button
                              variant="ghost"
                              size="icon"
                              title="Remove this material"
                              onClick={() =>
                                editDetail({
                                  charges: detailDraft.charges.filter(
                                    (l) => l.key !== line.key
                                  ),
                                })
                              }
                            >
                              <Trash2 className="h-4 w-4" />
                            </Button>
                          </div>
                        );
                      })}
                      <div className="px-4 py-2">
                        <Button variant="outline" size="sm" onClick={addDetailCharge}>
                          <Plus className="mr-1.5 h-4 w-4" />
                          Add material
                        </Button>
                      </div>
                    </>
                  ) : gradeCharge.length > 0 ? (
                    gradeCharge.map((g) => (
                      <div
                        key={`${g.grade}-${g.form}-${g.fromHeel}`}
                        className="flex items-center justify-between px-4 py-2.5 text-sm"
                      >
                        <span className="text-[var(--muted-foreground)]">
                          {g.grade} {formSpec(g.form).label.toLowerCase()}
                          {g.fromHeel ? " carried over" : " charged"}
                        </span>
                        <span className="font-medium">
                          {formatWeight(g.amount)}
                        </span>
                      </div>
                    ))
                  ) : (
                    <div className="flex items-center justify-between px-4 py-2.5 text-sm">
                      <span className="text-[var(--muted-foreground)]">
                        Charged
                      </span>
                      <span className="font-medium">
                        {formatWeight(selectedRecord.aluminumUsed)}
                      </span>
                    </div>
                  )}
                  {hasRemelt && gradeCharge.length === 0 && (
                    <div className="flex items-center justify-between px-4 py-2.5 text-sm">
                      <span className="text-[var(--muted-foreground)]">
                        Scrap re-melted
                      </span>
                      <span className="font-medium">
                        {formatWeight(selectedRecord.totalScrapUsed)}
                      </span>
                    </div>
                  )}
                  {!canEditDetail && (selectedRecord.carriedInWeight ?? 0) > 0 && (
                    <div className="flex items-center justify-between px-4 py-2.5 text-sm">
                      <span className="text-amber-700">
                        Carried over from{" "}
                        {selectedRecord.carriedFrom?.batchNumber ?? "the last heat"}
                        <span className="ml-1 text-xs text-[var(--muted-foreground)]">
                          (already out of stock)
                        </span>
                      </span>
                      <span className="font-medium text-amber-700">
                        {formatWeight(selectedRecord.carriedInWeight ?? 0)}
                      </span>
                    </div>
                  )}
                  <div className="flex items-center justify-between border-y border-[var(--border)] bg-[var(--muted)] px-4 py-2.5 text-sm">
                    <span className="font-medium text-[var(--foreground)]">
                      Total charge
                    </span>
                    <span className="font-semibold">
                      {formatWeight(canEditDetail ? detailChargeTotal : charge)}
                    </span>
                  </div>
                  {canEditDetail && detailDraft ? (
                    <div className="flex items-center justify-between gap-3 px-4 py-2 text-sm">
                      <span className="min-w-0 text-amber-700">
                        Left in the furnace
                        <span className="ml-1 text-xs text-[var(--muted-foreground)]">
                          {selectedRecord.carriedTo
                            ? `(melted into ${selectedRecord.carriedTo.batchNumber} - amend that batch to change it)`
                            : "(waiting for the next heat)"}
                        </span>
                      </span>
                      <span className="flex shrink-0 items-center gap-2">
                        <Input
                          type="number"
                          className="h-9 w-28 text-right"
                          value={detailDraft.metalRemaining}
                          /* A leftover the next heat has already melted is
                             that batch's charge now. The API refuses it too. */
                          disabled={Boolean(selectedRecord.carriedTo)}
                          onChange={(e) =>
                            editDetail({ metalRemaining: e.target.value })
                          }
                        />
                        <span className="text-xs text-[var(--muted-foreground)]">
                          {WEIGHT_UNIT}
                        </span>
                      </span>
                    </div>
                  ) : (
                    (selectedRecord.metalRemaining ?? 0) > 0 && (
                      <div className="flex items-center justify-between px-4 py-2.5 text-sm">
                        <span className="text-amber-700">
                          Left in the furnace
                          <span className="ml-1 text-xs text-[var(--muted-foreground)]">
                            {selectedRecord.carriedTo
                              ? `(melted into ${selectedRecord.carriedTo.batchNumber})`
                              : "(waiting for the next heat)"}
                          </span>
                        </span>
                        <span className="font-medium text-amber-700">
                          {formatWeight(selectedRecord.metalRemaining ?? 0)}
                        </span>
                      </div>
                    )
                  )}
                  <div className="flex items-center justify-between gap-3 px-4 py-2.5 text-sm">
                    <span className="min-w-0 text-[var(--muted-foreground)]">
                      Good castings out
                      {/* It has no column of its own - it is the castings
                          kept, times what each one weighs. Said plainly, so
                          an admin looking for an input here knows which two
                          numbers to change instead. */}
                      {live && (
                        <span className="ml-1 text-xs">
                          (counts x part weight - change them in Parts below)
                        </span>
                      )}
                    </span>
                    <span className="shrink-0 font-medium">
                      {formatWeight(outputWeight)}
                    </span>
                  </div>
                  {/*
                    * Scrap generated is the three figures added up, so the
                    * three are offered here rather than a total that cannot
                    * be typed into. Same draft fields as the Scrap table
                    * below - two views of one number, not two numbers.
                    */}
                  {live ? (
                    <div className="px-4 py-2.5 text-sm">
                      <div className="mb-2 flex items-center justify-between gap-3">
                        <span className="text-[var(--muted-foreground)]">
                          Scrap generated
                        </span>
                        <span className="font-medium">
                          {formatWeight(scrapOut)}
                        </span>
                      </div>
                      <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-4">
                        {(
                          [
                            ["runnerRaiserScrap", "Runner & raiser"],
                            ["spillageScrap", "Spillage"],
                            // Its own box, the same stock line as spillage
                            ["piggingScrap", "Pigging"],
                            ["rejectedPartScrap", "Rejected parts"],
                          ] as const
                        ).map(([field, label]) => (
                          <Input
                            key={field}
                            label={label}
                            type="number"
                            className="h-9 text-right"
                            placeholder={WEIGHT_UNIT}
                            value={detailDraft[field]}
                            onChange={(e) => editDetail({ [field]: e.target.value })}
                          />
                        ))}
                      </div>
                    </div>
                  ) : (
                    <div className="flex items-center justify-between px-4 py-2.5 text-sm">
                      <span className="text-[var(--muted-foreground)]">
                        Scrap generated
                      </span>
                      <span className="font-medium">
                        {formatWeight(selectedRecord.totalScrap)}
                      </span>
                    </div>
                  )}
                  <div className="flex items-center justify-between border-t border-[var(--border)] px-4 py-2.5 text-sm">
                    <span className="text-[var(--muted-foreground)]">
                      {meltLoss < 0 ? "Unaccounted (over)" : "Melt loss"}
                    </span>
                    <span
                      className={
                        meltLoss < 0
                          ? "font-medium text-amber-600"
                          : "font-medium"
                      }
                    >
                      {formatWeight(Math.abs(meltLoss))}
                    </span>
                  </div>
                </div>
                {impossibleBalance && (
                  <p className="mt-2 text-xs text-amber-600">
                    Recorded output exceeds the charge &mdash; check the weights
                    on this batch.
                  </p>
                )}
              </section>

              {/* Parts made */}
              <section>
                <div className="mb-3 flex flex-wrap items-baseline justify-between gap-2">
                  <h4 className="font-medium text-[var(--foreground)]">
                    Parts ({detailDraft && canEditDetail
                      ? detailDraft.items.length
                      : selectedRecord.items.length})
                  </h4>
                  <span className="text-xs text-[var(--muted-foreground)]">
                    What was poured and what was kept
                  </span>
                </div>
                <div className="overflow-x-auto rounded-lg border border-[var(--border)]">
                  <table className="w-full text-sm">
                    <thead className="bg-[var(--muted)] text-left text-xs uppercase tracking-wide text-[var(--muted-foreground)]">
                      <tr>
                        <th className="px-4 py-2 font-medium">Part</th>
                        <th className="px-4 py-2 text-right font-medium">Produced</th>
                        <th className="px-4 py-2 text-right font-medium">Good</th>
                        <th className="px-4 py-2 text-right font-medium">Rejected</th>
                        <th className="px-4 py-2 text-right font-medium">Weight Out</th>
                      </tr>
                    </thead>
                    <tbody>
                      {selectedRecord.items.map((item, index) => (
                        <tr
                          key={item.id}
                          className="border-t border-[var(--border)]"
                        >
                          <td className="px-4 py-2">
                            {canEditDetail && detailDraft ? (
                              <span className="flex items-center gap-1">
                                <Select
                                  className="h-9 min-w-0 flex-1"
                                  value={detailDraft.items[index]?.partId ?? ""}
                                  onChange={(value) => {
                                    const next = [...detailDraft.items];
                                    next[index] = { ...next[index], partId: value };
                                    editDetail({ items: next });
                                  }}
                                  options={[
                                    { value: "", label: "Choose a part" },
                                    ...parts.map((part) => ({
                                      value: part.id,
                                      label: `${part.partCode} - ${part.name}`,
                                    })),
                                  ]}
                                />
                                <Button
                                  variant="ghost"
                                  size="icon"
                                  title="Remove this part"
                                  onClick={() =>
                                    editDetail({
                                      items: detailDraft.items.filter(
                                        (_, i) => i !== index
                                      ),
                                    })
                                  }
                                >
                                  <Trash2 className="h-4 w-4" />
                                </Button>
                              </span>
                            ) : (
                              <span className="flex min-w-0 items-center gap-2">
                                <span className="rounded bg-[var(--muted)] px-1.5 py-0.5 font-mono text-xs">
                                  {item.part.partCode}
                                </span>
                                <span className="truncate font-medium">
                                  {item.part.name}
                                </span>
                              </span>
                            )}
                          </td>
                          <td className="px-4 py-2 text-right">
                            {canEditDetail && detailDraft ? (
                              <Input
                                type="number"
                                className="ml-auto h-9 w-20 text-right"
                                value={
                                  detailDraft.items[index]?.quantityProduced ?? ""
                                }
                                onChange={(e) => {
                                  const next = [...detailDraft.items];
                                  next[index] = {
                                    ...next[index],
                                    quantityProduced: e.target.value,
                                  };
                                  editDetail({ items: next });
                                }}
                              />
                            ) : (
                              item.quantityProduced
                            )}
                          </td>
                          <td className="px-4 py-2 text-right text-green-700">
                            {canEditDetail && detailDraft ? (
                              <Input
                                type="number"
                                className="ml-auto h-9 w-20 text-right"
                                value={detailDraft.items[index]?.goodParts ?? ""}
                                onChange={(e) => {
                                  const next = [...detailDraft.items];
                                  next[index] = {
                                    ...next[index],
                                    goodParts: e.target.value,
                                  };
                                  editDetail({ items: next });
                                }}
                              />
                            ) : (
                              item.goodParts
                            )}
                          </td>
                          <td
                            className={`px-4 py-2.5 text-right ${
                              item.rejectedParts > 0
                                ? "text-red-600"
                                : "text-[var(--muted-foreground)]"
                            }`}
                          >
                            {canEditDetail && detailDraft
                              ? Math.max(
                                  0,
                                  (parseInt(
                                    detailDraft.items[index]?.quantityProduced ?? "0"
                                  ) || 0) -
                                    (parseInt(
                                      detailDraft.items[index]?.goodParts ?? "0"
                                    ) || 0)
                                )
                              : item.rejectedParts}
                          </td>
                          <td className="px-4 py-2.5 text-right">
                            {formatWeight(
                              (canEditDetail && detailDraft
                                ? parseInt(detailDraft.items[index]?.goodParts ?? "0") || 0
                                : item.goodParts) * (item.part.weightPerPiece ?? 0)
                            )}
                          </td>
                        </tr>
                      ))}
                      {/* Rows added since the panel opened: the record has no
                          item for them yet, so they are rendered from the
                          draft alone. */}
                      {canEditDetail &&
                        detailDraft &&
                        detailDraft.items.slice(selectedRecord.items.length).map((line, offset) => {
                          const index = selectedRecord.items.length + offset;
                          const part = parts.find((pt) => pt.id === line.partId);
                          const setLine = (patch: Partial<typeof line>) => {
                            const next = [...detailDraft.items];
                            next[index] = { ...line, ...patch };
                            editDetail({ items: next });
                          };
                          const qty = parseInt(line.quantityProduced) || 0;
                          const good = parseInt(line.goodParts) || 0;
                          return (
                            <tr key={line.key} className="border-t border-[var(--border)]">
                              <td className="px-4 py-2">
                                <span className="flex items-center gap-1">
                                  <Select
                                    className="h-9 min-w-0 flex-1"
                                    value={line.partId}
                                    onChange={(value) => setLine({ partId: value })}
                                    options={[
                                      { value: "", label: "Choose a part" },
                                      ...parts.map((pt) => ({
                                        value: pt.id,
                                        label: `${pt.partCode} - ${pt.name}`,
                                      })),
                                    ]}
                                  />
                                  <Button
                                    variant="ghost"
                                    size="icon"
                                    title="Remove this part"
                                    onClick={() =>
                                      editDetail({
                                        items: detailDraft.items.filter(
                                          (l) => l.key !== line.key
                                        ),
                                      })
                                    }
                                  >
                                    <Trash2 className="h-4 w-4" />
                                  </Button>
                                </span>
                              </td>
                              <td className="px-4 py-2 text-right">
                                <Input
                                  type="number"
                                  className="ml-auto h-9 w-20 text-right"
                                  value={line.quantityProduced}
                                  onChange={(e) =>
                                    setLine({ quantityProduced: e.target.value })
                                  }
                                />
                              </td>
                              <td className="px-4 py-2 text-right text-green-700">
                                <Input
                                  type="number"
                                  className="ml-auto h-9 w-20 text-right"
                                  value={line.goodParts}
                                  onChange={(e) => setLine({ goodParts: e.target.value })}
                                />
                              </td>
                              <td className="px-4 py-2.5 text-right text-[var(--muted-foreground)]">
                                {Math.max(0, qty - good)}
                              </td>
                              <td className="px-4 py-2.5 text-right">
                                {formatWeight(good * (part?.weightPerPiece ?? 0))}
                              </td>
                            </tr>
                          );
                        })}
                    </tbody>
                    {(live
                      ? detailDraft.items.length > 1
                      : selectedRecord.items.length > 1) && (
                      <tfoot className="border-t border-[var(--border)] bg-[var(--muted)] font-medium">
                        <tr>
                          <td className="px-4 py-2.5">Total</td>
                          <td className="px-4 py-2.5 text-right">
                            {live
                              ? detailDraft.items.reduce(
                                  (n, l) => n + (parseInt(l.quantityProduced) || 0),
                                  0
                                )
                              : selectedRecord.quantityProduced}
                          </td>
                          <td className="px-4 py-2.5 text-right">
                            {live
                              ? detailDraft.items.reduce(
                                  (n, l) =>
                                    n +
                                    Math.min(
                                      parseInt(l.goodParts) || 0,
                                      parseInt(l.quantityProduced) || 0
                                    ),
                                  0
                                )
                              : selectedRecord.goodParts}
                          </td>
                          <td className="px-4 py-2.5 text-right">
                            {live
                              ? detailDraft.items.reduce((n, l) => {
                                  const qty = parseInt(l.quantityProduced) || 0;
                                  return (
                                    n +
                                    Math.max(
                                      0,
                                      qty - Math.min(parseInt(l.goodParts) || 0, qty)
                                    )
                                  );
                                }, 0)
                              : selectedRecord.rejectedParts}
                          </td>
                          <td className="px-4 py-2.5 text-right">
                            {formatWeight(outputWeight)}
                          </td>
                        </tr>
                      </tfoot>
                    )}
                  </table>
                </div>
                {canEditDetail && (
                  <div className="mt-2">
                    <Button variant="outline" size="sm" onClick={addDetailItem}>
                      <Plus className="mr-1.5 h-4 w-4" />
                      Add part
                    </Button>
                  </div>
                )}
              </section>

              {/* Scrap, per type - re-melted in and generated out side by side */}
              <section>
                <div className="mb-3 flex flex-wrap items-baseline justify-between gap-2">
                  <h4 className="font-medium text-[var(--foreground)]">Scrap</h4>
                  <span className="text-xs text-[var(--muted-foreground)]">
                    Re-melted in, and generated out as {batchGrade}
                  </span>
                </div>
                <div className="overflow-x-auto rounded-lg border border-[var(--border)]">
                  <table className="w-full text-sm">
                    <thead className="bg-[var(--muted)] text-left text-xs uppercase tracking-wide text-[var(--muted-foreground)]">
                      <tr>
                        <th className="px-4 py-2 font-medium">
                          {batchGrade} Scrap
                        </th>
                        {hasRemelt && (
                          <th className="px-4 py-2 text-right font-medium">
                            Re-melted
                          </th>
                        )}
                        <th className="px-4 py-2 text-right font-medium">
                          Generated
                        </th>
                        {hasRemelt && (
                          <th className="px-4 py-2 text-right font-medium">
                            Net to Stock
                          </th>
                        )}
                      </tr>
                    </thead>
                    <tbody>
                      {scrapRows.map((row) => {
                        const made = live
                          ? parseWeightInput(detailDraft[row.field])
                          : row.made;
                        const net = made - row.used;
                        return (
                          <tr
                            key={row.label}
                            className="border-t border-[var(--border)]"
                          >
                            <td className="px-4 py-2.5">{row.label}</td>
                            {hasRemelt && (
                              <td className="px-4 py-2.5 text-right text-[var(--muted-foreground)]">
                                {row.used > 0 ? formatWeight(row.used) : "-"}
                              </td>
                            )}
                            <td className="px-4 py-2.5 text-right">
                              {/* Shown live but not typed into: the box for
                                  it is in Metal Balance above, and two inputs
                                  for one figure is one too many. */}
                              {formatWeight(
                                live ? parseWeightInput(detailDraft[row.field]) : row.made
                              )}
                            </td>
                            {hasRemelt && (
                              <td
                                className={`px-4 py-2.5 text-right font-medium ${
                                  net < 0 ? "text-amber-600" : ""
                                }`}
                              >
                                {net < 0 ? "-" : "+"}
                                {formatWeight(Math.abs(net))}
                              </td>
                            )}
                          </tr>
                        );
                      })}
                    </tbody>
                    <tfoot className="border-t border-[var(--border)] bg-[var(--muted)] font-medium">
                      <tr>
                        <td className="px-4 py-2.5">Total</td>
                        {hasRemelt && (
                          <td className="px-4 py-2.5 text-right">
                            {formatWeight(
                              live ? detailScrapUsedTotal : selectedRecord.totalScrapUsed
                            )}
                          </td>
                        )}
                        <td className="px-4 py-2.5 text-right">
                          {formatWeight(scrapOut)}
                        </td>
                        {hasRemelt && (
                          <td className="px-4 py-2.5 text-right">
                            {scrapOut -
                              (live
                                ? detailScrapUsedTotal
                                : selectedRecord.totalScrapUsed) <
                            0
                              ? "-"
                              : "+"}
                            {formatWeight(
                              Math.abs(
                                scrapOut -
                                  (live
                                    ? detailScrapUsedTotal
                                    : selectedRecord.totalScrapUsed)
                              )
                            )}
                          </td>
                        )}
                      </tr>
                    </tfoot>
                  </table>
                </div>
              </section>

              {/* Melt quality and composition, only when they were recorded */}
              {(canEditDetail ||
                selectedRecord.densityIndex != null ||
                entries.length > 0) && (
                <section>
                  <div className="mb-3 flex flex-wrap items-baseline justify-between gap-2">
                    <h4 className="font-medium text-[var(--foreground)]">
                      Melt Quality
                    </h4>
                    <span className="text-xs text-[var(--muted-foreground)]">
                      Density index, and the assay against {detailSpecLabel}
                      {!detailSpecIsOwn && detailSpecGrade
                        ? ` (no limits set for ${detailSpecGrade.name})`
                        : ""}
                    </span>
                  </div>

                  {canEditDetail && detailDraft && (
                    <div className="mb-3 space-y-3 rounded-lg border border-[var(--border)] p-3">
                      <div className="grid gap-2 sm:grid-cols-2">
                        <Input
                          label="Density - atmospheric (rho A)"
                          type="number"
                          className="h-10"
                          value={detailDraft.densityAtmospheric}
                          onChange={(e) =>
                            editDetail({ densityAtmospheric: e.target.value })
                          }
                        />
                        <Input
                          label="Density - vacuum (rho B)"
                          type="number"
                          className="h-10"
                          value={detailDraft.densityVacuum}
                          onChange={(e) =>
                            editDetail({ densityVacuum: e.target.value })
                          }
                        />
                      </div>
                      {/* Both or neither: the index cannot be worked out from
                          one sample, and the API refuses a lone reading. */}
                      <p className="text-xs text-[var(--muted-foreground)]">
                        Enter both readings or leave both blank. The density
                        index is recalculated from them.
                      </p>

                      <div className="space-y-2">
                        {detailDraft.composition.map((row, index) => {
                          const setRow = (patch: Partial<typeof row>) => {
                            const next = [...detailDraft.composition];
                            next[index] = { ...row, ...patch };
                            editDetail({ composition: next });
                          };
                          return (
                            <div key={row.key} className="flex items-center gap-2">
                              <Input
                                className="h-9 w-24"
                                placeholder="Si"
                                value={row.symbol}
                                onChange={(e) => setRow({ symbol: e.target.value })}
                              />
                              <Input
                                className="h-9 min-w-0 flex-1"
                                type="number"
                                placeholder="12"
                                value={row.value}
                                onChange={(e) => setRow({ value: e.target.value })}
                              />
                              <span className="text-sm text-[var(--muted-foreground)]">
                                %
                              </span>
                              <Button
                                variant="ghost"
                                size="icon"
                                title="Remove this element"
                                onClick={() =>
                                  editDetail({
                                    composition: detailDraft.composition.filter(
                                      (r) => r.key !== row.key
                                    ),
                                  })
                                }
                              >
                                <Trash2 className="h-4 w-4" />
                              </Button>
                            </div>
                          );
                        })}
                        <Button variant="outline" size="sm" onClick={addDetailElement}>
                          <Plus className="mr-1.5 h-4 w-4" />
                          Add element
                        </Button>
                      </div>
                    </div>
                  )}

                  {!canEditDetail && selectedRecord.densityIndex != null && (
                    <div className="mb-3 flex items-center justify-between rounded-lg border border-[var(--border)] px-4 py-3">
                      <div>
                        <p className="text-sm text-[var(--muted-foreground)]">
                          Density Index
                        </p>
                        {selectedRecord.densityAtmospheric != null &&
                          selectedRecord.densityVacuum != null && (
                            <p className="mt-0.5 text-xs text-[var(--muted-foreground)]">
                              &rho;A {selectedRecord.densityAtmospheric} &middot;
                              &rho;B {selectedRecord.densityVacuum}
                            </p>
                          )}
                      </div>
                      <p className="text-lg font-semibold">
                        {formatDensityIndex(selectedRecord.densityIndex)}
                      </p>
                    </div>
                  )}

                  {!canEditDetail && entries.length > 0 && (
                    <>
                      <div className="grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-4">
                        {entries.map((entry) => {
                          const status = compositionSpecStatus(
                            entry.key,
                            entry.value,
                            detailSpecElements
                          );
                          return (
                            <div
                              key={entry.key}
                              className={`flex items-baseline justify-between gap-2 rounded-lg border px-3 py-2 ${
                                status === "out"
                                  ? "border-amber-500 bg-amber-50"
                                  : "border-[var(--border)]"
                              }`}
                            >
                              <span className="text-sm font-medium text-[var(--foreground)]">
                                {entry.key}
                              </span>
                              <span
                                className={`text-sm ${
                                  status === "out"
                                    ? "font-medium text-amber-700"
                                    : "text-[var(--muted-foreground)]"
                                }`}
                              >
                                {entry.value}
                              </span>
                            </div>
                          );
                        })}
                      </div>
                      {outOfSpec > 0 && (
                        <p className="mt-2 text-xs text-amber-600">
                          {outOfSpec === 1
                            ? `1 element is outside the ${detailSpecLabel} limit`
                            : `${outOfSpec} elements are outside the ${detailSpecLabel} limit`}
                        </p>
                      )}
                    </>
                  )}
                </section>
              )}

              {canEditDetail && detailDraft ? (
                <section>
                  <h4 className="mb-2 font-medium text-[var(--foreground)]">
                    Notes
                  </h4>
                  <Textarea
                    rows={3}
                    placeholder="Why the figures are what they are - who changed what, and on whose word"
                    value={detailDraft.notes}
                    onChange={(e) => editDetail({ notes: e.target.value })}
                  />
                </section>
              ) : (
                selectedRecord.notes && (
                  <section>
                    <h4 className="mb-2 font-medium text-[var(--foreground)]">
                      Notes
                    </h4>
                    <p className="rounded-lg bg-[var(--muted)] p-3 text-[var(--muted-foreground)]">
                      {selectedRecord.notes}
                    </p>
                  </section>
                )
              )}
            </div>
          );
        })()}

        <ModalFooter className="flex-col items-stretch gap-3 sm:flex-row sm:items-center sm:justify-between">
          <div className="min-w-0">
            <span className="block min-w-0 truncate text-sm text-[var(--muted-foreground)]">
              {selectedRecord
                ? `${selectedRecord.batchNumber} · ${formatDate(
                    new Date(selectedRecord.date)
                  )}`
                : ""}
            </span>
            {/* Said here, next to the button that acts on it */}
            {detailError ? (
              <span className="mt-0.5 block text-sm font-medium text-[var(--error)]">
                {detailError}
              </span>
            ) : detailSaved ? (
              <span className="mt-0.5 block text-sm font-medium text-[var(--success)]">
                Saved - stock and the batch have both been corrected
              </span>
            ) : canEditDetail && !detailDirty ? (
              <span className="mt-0.5 block text-xs text-[var(--muted-foreground)]">
                Admin: every figure here can be corrected - the charge, the
                castings, the scrap, the leftover and the assay.
              </span>
            ) : null}
          </div>
          <div className="flex shrink-0 items-center gap-2">
            {/* Only once something has actually changed: a panel that always
                offers to save invites saving nothing over something. */}
            {canEditDetail && detailDirty && (
              <>
                <Button
                  variant="ghost"
                  disabled={detailBusy}
                  onClick={() => selectedRecord && openDetail(selectedRecord)}
                >
                  Undo changes
                </Button>
                <Button onClick={saveDetailEdits} disabled={detailBusy}>
                  {detailBusy ? "Saving..." : "Update batch"}
                </Button>
              </>
            )}
            <Button variant="secondary" onClick={closeDetail}>
              Close
            </Button>
          </div>
        </ModalFooter>
      </Modal>
    </div>
  );
}
