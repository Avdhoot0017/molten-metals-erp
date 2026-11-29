/**
 * Free-form per-batch composition entries.
 *
 * Keys are user-defined (Si, Fe, Cu, or anything else the foundry records),
 * so this is stored as a JSON array rather than fixed columns.
 */

export interface CompositionEntry {
  key: string;
  /** The assay reading, stored with its unit - "12.1%". May be empty when
   *  only an addition was made and the heat has not been re-assayed yet. */
  value: string;
  /**
   * Grams of this element added to the melt, when any were.
   *
   * A reading and an addition are different facts: one is what the spectro
   * says the heat contains, the other is what was thrown in to get it there.
   * Optional, and absent on every entry recorded before it was asked for -
   * which is why it lives in the JSON column rather than a new one, so no
   * stored batch has to be migrated or rewritten to gain it.
   */
  grams?: number;
}

export const MAX_COMPOSITION_ENTRIES = 50;
const MAX_FIELD_LENGTH = 60;

/**
 * Validates and normalises whatever the client sent.
 * Returns the cleaned entries, or an error message describing the problem.
 */
export function parseComposition(
  input: unknown
): { entries: CompositionEntry[]; error: null } | { entries: null; error: string } {
  if (input === undefined || input === null || input === "") {
    return { entries: [], error: null };
  }

  if (!Array.isArray(input)) {
    return { entries: null, error: "Composition must be a list of entries" };
  }

  if (input.length > MAX_COMPOSITION_ENTRIES) {
    return {
      entries: null,
      error: `A batch can hold at most ${MAX_COMPOSITION_ENTRIES} composition entries`,
    };
  }

  const entries: CompositionEntry[] = [];
  const seen = new Set<string>();

  for (const raw of input) {
    if (typeof raw !== "object" || raw === null) {
      return { entries: null, error: "Each composition entry must have a key and a value" };
    }

    const key = String((raw as CompositionEntry).key ?? "").trim();
    const value = String((raw as CompositionEntry).value ?? "").trim();

    // Grams added, if any. Absent and 0 are different: 0 says "nothing was
    // added", absent says "nobody recorded an addition".
    const rawGrams = (raw as CompositionEntry).grams;
    let grams: number | undefined;
    if (rawGrams !== undefined && rawGrams !== null && String(rawGrams).trim() !== "") {
      const parsed = Number(rawGrams);
      if (!Number.isFinite(parsed) || parsed < 0) {
        return { entries: null, error: `Grams added for "${key}" must be a number of 0 or more` };
      }
      grams = parsed;
    }

    if (!key) {
      return { entries: null, error: "Composition entries need a field name" };
    }
    // Either fact is worth keeping on its own: an addition can be recorded
    // before the heat is re-assayed, and a reading needs no addition behind it
    if (!value && grams === undefined) {
      return { entries: null, error: `Enter a reading or an addition for "${key}"` };
    }
    if (key.length > MAX_FIELD_LENGTH || value.length > MAX_FIELD_LENGTH) {
      return {
        entries: null,
        error: `Composition entries must be under ${MAX_FIELD_LENGTH} characters`,
      };
    }

    // Duplicate keys would make the record ambiguous
    const dedupeKey = key.toLowerCase();
    if (seen.has(dedupeKey)) {
      return { entries: null, error: `"${key}" is listed more than once` };
    }
    seen.add(dedupeKey);

    entries.push(grams === undefined ? { key, value } : { key, value, grams });
  }

  return { entries, error: null };
}

/** Reads a stored JSON value back into typed entries, tolerating bad data. */
export function readComposition(value: unknown): CompositionEntry[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((raw) => {
    if (typeof raw !== "object" || raw === null) return [];
    const key = String((raw as CompositionEntry).key ?? "").trim();
    const val = String((raw as CompositionEntry).value ?? "").trim();
    const rawGrams = (raw as CompositionEntry).grams;
    const grams =
      rawGrams === undefined || rawGrams === null || !Number.isFinite(Number(rawGrams))
        ? undefined
        : Number(rawGrams);
    if (!key || (!val && grams === undefined)) return [];
    return [grams === undefined ? { key, value: val } : { key, value: val, grams }];
  });
}

/**
 * Stored entries turned back into what the form's number inputs expect.
 *
 * Values are STORED with their unit - "12%" - because that is what the batch
 * record should read as. A number input cannot hold "12%" and silently renders
 * blank, so the unit is stripped here, at the one boundary where a stored
 * value becomes an editable one. The mirror of `buildCompositionEntries`.
 */
export function compositionToInputs(value: unknown): Record<string, string> {
  const inputs: Record<string, string> = {};
  for (const entry of readComposition(value)) {
    const stripped = entry.value.replace(/%/g, "").trim();
    if (stripped) inputs[entry.key] = stripped;
  }
  return inputs;
}

/** The same, for the grams-added column. */
export function compositionGramsToInputs(value: unknown): Record<string, string> {
  const inputs: Record<string, string> = {};
  for (const entry of readComposition(value)) {
    if (entry.grams !== undefined) inputs[entry.key] = String(entry.grams);
  }
  return inputs;
}

/**
 * LM6 (AlSi12) specification, as supplied by the foundry.
 *
 * These are the elements a batch is routinely assayed for, so the production
 * form offers them as fixed, named fields rather than making the operator type
 * the element name every time. Anything outside this list can still be added
 * as a free-form entry.
 *
 * The limits are recorded here so the form can flag a reading that falls
 * outside spec. They are advisory only - an out-of-spec heat is exactly the
 * kind of thing you still want written down.
 */
export interface AlloyElement {
  /** Chemical symbol, used as the stored entry key. */
  symbol: string;
  name: string;
  /** Limit exactly as printed on the spec sheet, shown under the field. */
  limit: string;
  min?: number;
  max?: number;
  /** Aluminium is whatever is left over, so it is computed, not typed. */
  isRemainder?: boolean;
}

export const LM6_ELEMENTS: AlloyElement[] = [
  { symbol: "Si", name: "Silicon", limit: "10.0 - 13.0%", min: 10, max: 13 },
  { symbol: "Fe", name: "Iron", limit: "0.6% max", max: 0.6 },
  { symbol: "Mn", name: "Manganese", limit: "0.5% max", max: 0.5 },
  { symbol: "Cu", name: "Copper", limit: "0.1% max", max: 0.1 },
  { symbol: "Mg", name: "Magnesium", limit: "0.10% max", max: 0.1 },
  { symbol: "Ni", name: "Nickel", limit: "0.1% max", max: 0.1 },
  { symbol: "Zn", name: "Zinc", limit: "0.1% max", max: 0.1 },
  { symbol: "Pb", name: "Lead", limit: "0.1% max", max: 0.1 },
  { symbol: "Sn", name: "Tin", limit: "0.05% max", max: 0.05 },
  { symbol: "Ti", name: "Titanium", limit: "0.2% max", max: 0.2 },
  { symbol: "Al", name: "Aluminium", limit: "Remainder", isRemainder: true },
];

/** Symbols and names that the fixed grid owns, for collision checks. */
export const LM6_RESERVED_KEYS = new Set(
  LM6_ELEMENTS.flatMap((e) => [e.symbol.toLowerCase(), e.name.toLowerCase()])
);

/**
 * The element limits a heat is measured against.
 *
 * An alloy's spec belongs to the alloy, so it is stored on the grade row and
 * read from there. Until a grade has one entered, the LM6 grid is used: it is
 * the one this foundry has always worked to, and showing no elements at all
 * would mean an assay could not be recorded. A grade WITH a spec is measured
 * against its own - judging an LM25 heat by LM6 limits is how a melt passes
 * on paper and fails in the casting.
 */
/**
 * Whether an alloy has element limits of its own on record.
 *
 * `elementsForSpec` falls back to the LM6 grid when it has nothing, which is
 * the right thing to SHOW - a heat still has a composition worth recording -
 * but the wrong thing to CLAIM. Without this the screens called every grid
 * "the LM6 limit", so a heat coming out as LM16 was measured against limits
 * labelled LM6, whether or not LM16 had any of its own.
 */
export function hasCompositionSpec(spec: unknown): boolean {
  return (
    Array.isArray(spec) &&
    spec.some(
      (raw) =>
        raw &&
        typeof raw === "object" &&
        String((raw as Record<string, unknown>).symbol ?? "").trim() !== ""
    )
  );
}

export function elementsForSpec(spec: unknown): AlloyElement[] {
  if (!Array.isArray(spec) || spec.length === 0) return LM6_ELEMENTS;
  const elements: AlloyElement[] = [];
  for (const raw of spec) {
    if (!raw || typeof raw !== "object") continue;
    const row = raw as Record<string, unknown>;
    const symbol = String(row.symbol ?? "").trim();
    if (!symbol) continue;
    const min = Number(row.min);
    const max = Number(row.max);
    const hasMin = Number.isFinite(min);
    const hasMax = Number.isFinite(max);
    elements.push({
      symbol,
      name: String(row.name ?? symbol),
      limit:
        typeof row.limit === "string" && row.limit
          ? row.limit
          : hasMin && hasMax
            ? `${min} - ${max}%`
            : hasMax
              ? `${max}% max`
              : hasMin
                ? `${min}% min`
                : "No limit",
      ...(hasMin ? { min } : {}),
      ...(hasMax ? { max } : {}),
      ...(row.isRemainder ? { isRemainder: true as const } : {}),
    });
  }
  return elements.length > 0 ? elements : LM6_ELEMENTS;
}

/**
 * Whether one reading sits inside its element's limits.
 *
 * "unknown" for an element the spec says nothing about, which is not the same
 * as being in spec - the assay simply covered something the alloy does not
 * pin down.
 */
export function specStatus(
  key: string,
  value: string,
  elements: AlloyElement[]
): "in" | "out" | "unknown" {
  const element = elements.find(
    (e) =>
      e.symbol.toLowerCase() === key.toLowerCase() ||
      e.name.toLowerCase() === key.toLowerCase()
  );
  if (!element || element.isRemainder) return "unknown";
  const num = Number(value);
  if (!Number.isFinite(num)) return "unknown";
  if (element.min !== undefined && num < element.min) return "out";
  if (element.max !== undefined && num > element.max) return "out";
  if (element.min === undefined && element.max === undefined) return "unknown";
  return "in";
}

/**
 * Validates one typed reading. Returns an error for input that is not a
 * sensible percentage, or an advisory message when it is outside the LM6
 * limit. Blank is valid - the assay may not cover every element.
 */
export function checkElementValue(
  element: AlloyElement,
  raw: string
): { error: string | null; warning: string | null } {
  const value = raw.trim();
  if (!value) return { error: null, warning: null };

  const num = Number(value);
  if (!Number.isFinite(num)) return { error: "Enter a number", warning: null };
  if (num < 0) return { error: "Cannot be negative", warning: null };
  if (num > 100) return { error: "Cannot exceed 100%", warning: null };

  if (element.min !== undefined && num < element.min) {
    return { error: null, warning: `Below spec (min ${element.min}%)` };
  }
  if (element.max !== undefined && num > element.max) {
    return { error: null, warning: `Above spec (max ${element.max}%)` };
  }
  return { error: null, warning: null };
}

/**
 * Aluminium is the balance of the heat, so the form offers it as a computed
 * default. It is only ever a *suggestion*: an assay often covers a handful of
 * elements rather than all ten, and the balance then silently treats every
 * unmeasured element as zero. The operator can overwrite it with the figure
 * from the lab report, so this reports enough for the UI to explain itself.
 */
export interface AluminiumBalance {
  /** Sum of the non-aluminium readings actually entered. */
  total: number;
  /** How many of those fields were filled in. */
  entered: number;
  /** 100 - total, or null when nothing has been entered yet. */
  balance: number | null;
  /** True when the readings already add up to more than 100%. */
  overflow: boolean;
}

export function aluminiumBalance(values: Record<string, string>): AluminiumBalance {
  let total = 0;
  let entered = 0;

  for (const element of LM6_ELEMENTS) {
    if (element.isRemainder) continue;
    const raw = (values[element.symbol] ?? "").trim();
    if (!raw) continue;
    const num = Number(raw);
    if (!Number.isFinite(num) || num < 0) continue;
    total += num;
    entered++;
  }

  total = Number(total.toFixed(3));
  if (entered === 0) {
    return { total: 0, entered: 0, balance: null, overflow: false };
  }
  // A negative balance is not a reading, it is a sign the numbers are wrong,
  // so it is reported as an overflow rather than shown as "-20%".
  return {
    total,
    entered,
    balance: Number((100 - total).toFixed(3)),
    overflow: total > 100,
  };
}

/**
 * Folds the fixed element grid and the free-form entries into the single list
 * that gets stored. Elements come first and in spec-sheet order so a batch
 * always reads the same way.
 */
export function buildCompositionEntries(
  elementValues: Record<string, string>,
  /** Grams added per element, as typed. Blank means none was recorded. */
  gramValues: Record<string, string> = {},
  /**
   * Extra entries outside the LM6 table. The production form no longer offers
   * these, but older batches were saved with them and `parseComposition` still
   * accepts them, so the parameter stays.
   */
  custom: CompositionEntry[] = []
): CompositionEntry[] {
  const entries: CompositionEntry[] = [];

  // Aluminium is held in `elementValues` like every other element - whether it
  // was auto-filled or typed by hand is a UI concern, not a storage one.
  for (const element of LM6_ELEMENTS) {
    const value = (elementValues[element.symbol] ?? "").trim();
    const rawGrams = (gramValues[element.symbol] ?? "").trim();
    const grams = rawGrams === "" ? undefined : Number(rawGrams);

    // An element with neither a reading nor an addition was simply not
    // measured, and a blank is not a zero
    if (!value && (grams === undefined || !Number.isFinite(grams))) continue;

    entries.push({
      key: element.symbol,
      value: value ? `${value}%` : "",
      ...(grams !== undefined && Number.isFinite(grams) ? { grams } : {}),
    });
  }

  return [...entries, ...custom];
}
