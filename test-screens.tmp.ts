/*
 * What the production popups show, and what they must not.
 *
 * Two rules live only in the screen, so they are checked here: the assay grid
 * follows the heat's declared result alloy, and the closing popup never draws a
 * rejected-scrap box it cannot fill.
 *
 * The assay grid follows the heat's declared result alloy.
 *
 * Pure assertions against the same helpers the screen uses, plus a source
 * check on the one line that was actually wrong: the stage opener used to
 * carry resultGradeId only when the whole batch was being amended, so the
 * melt stage - the Chemical Composition popup - opened with no grade, fell
 * back to the LM6 grid and headed itself "LM6" whatever the heat was.
 */
import { readFileSync } from "node:fs";
import { elementsForSpec, hasCompositionSpec } from "./lib/composition";
import { filterOptions, optionMatches } from "./lib/search";
import { expectedScrapOf } from "./lib/parts";
import { suggestedHeel } from "./lib/production";
import { parseWeightInput } from "./lib/units";
import { isScrapType, isScrapPoolType } from "./lib/ingot";

let passed = 0;
const failures: string[] = [];
function check(name: string, ok: boolean, detail = "") {
  if (ok) {
    passed++;
    console.log(`  ok   ${name}`);
  } else {
    failures.push(`${name}${detail ? ` - ${detail}` : ""}`);
    console.log(`  FAIL ${name}${detail ? ` - ${detail}` : ""}`);
  }
}

/** The screen's own two lines, so a change to either is caught here. */
const labelFor = (grade: { name: string; compositionSpec: unknown } | undefined) =>
  hasCompositionSpec(grade?.compositionSpec) && grade ? grade.name : "LM6";

const LM6 = { name: "LM6", compositionSpec: [{ symbol: "Si", min: 10, max: 13 }] };
const LM9 = {
  name: "LM9",
  compositionSpec: [
    { symbol: "Si", min: 10, max: 13 },
    { symbol: "Mg", min: 0.2, max: 0.6 },
  ],
};
const NOSPEC = { name: "LM24", compositionSpec: null };

console.log("\nthe heading names the alloy the heat comes out as");
check("an alloy with its own limits is named", labelFor(LM9) === "LM9", labelFor(LM9));
check("LM6 is still named LM6", labelFor(LM6) === "LM6");
check(
  "an alloy with NO limits falls back to the LM6 grid",
  labelFor(NOSPEC) === "LM6",
  labelFor(NOSPEC)
);
check(
  "...and that fallback is flagged, not silent",
  !hasCompositionSpec(NOSPEC.compositionSpec)
);
check(
  "an unknown grade reads as the fallback too",
  labelFor(undefined) === "LM6"
);

console.log("\nthe limits come from that alloy, not from LM6");
{
  const mg = elementsForSpec(LM9.compositionSpec).find((e) => e.symbol === "Mg");
  check("LM9 judges Mg against LM9's range", mg?.max === 0.6, JSON.stringify(mg));
  const lm6mg = elementsForSpec(LM6.compositionSpec).find((e) => e.symbol === "Mg");
  check("LM6's grid has no Mg row of its own here", !lm6mg);
  check(
    "a grade with no spec gets the full LM6 grid rather than an empty one",
    elementsForSpec(NOSPEC.compositionSpec).length > 0
  );
}

console.log("\nthe stage opener carries the grade");
{
  const src = readFileSync("app/(dashboard)/production/page.tsx", "utf8");
  check(
    "resultGradeId is read from the record on every stage",
    /resultGradeId: record\.resultGrade\?\.id \?\? f\.resultGradeId/.test(src),
    "the melt stage would open with no alloy and fall back to LM6"
  );
  const charge = src.match(/\.\.\.\(wantsCharge\s*\?\s*\{([\s\S]*?)\}\s*:\s*\{\}\)/);
  check(
    "...and is no longer inside the amend-only branch",
    !!charge && !charge[1].includes("resultGradeId"),
    charge?.[1] ?? "wantsCharge branch not found"
  );
}

console.log("\nUpdate Batch offers only the figures it can correct");
{
  const src = readFileSync("app/(dashboard)/production/page.tsx", "utf8");

  /*
   * Amend books whatever it is sent - it does not run the closing stage's
   * guard - so a box here is one an admin can type a real weight into. For a
   * decored heat that weight is already on the fettling sheet, and typing it
   * again books the same metal twice.
   */
  const rejectedBox = (decored: boolean, storedKg: number) =>
    !decored || storedKg > 0;

  check(
    "a decored heat with nothing stored gets no rejected box",
    !rejectedBox(true, 0)
  );
  check(
    "a decored heat that DOES carry a stored figure keeps its box",
    rejectedBox(true, 4),
    "a legacy figure would become uncorrectable"
  );
  check(
    "a furnace-judged heat keeps its box either way",
    rejectedBox(false, 0) && rejectedBox(false, 2)
  );

  check(
    "the screen computes it from the STORED figure, not the form",
    /storedRejectedPartScrap = editingRecord\?\.rejectedPartScrap \?\? 0/.test(src) &&
      /isAmending && \(!rejectsInFettling \|\| storedRejectedPartScrap > 0\)/.test(src),
    "a box driven off formData would vanish as soon as it was cleared"
  );

  // The runner is ALWAYS weighed at riser cutting now, so the same rule holds
  check(
    "the runner box is gated on a stored figure too",
    /runnerAtAmend = isAmending && storedRunnerRaiserScrap > 0/.test(src) &&
      /\{runnerAtAmend && \(/.test(src),
    "an editable 0 invites the same double count"
  );
  check(
    "...and the scrap row counts the boxes it actually draws",
    /closingScrapBoxes =\s*\n?\s*2 \+ \(runnerAtAmend \? 1 : 0\)/.test(src),
    "a hidden runner box would leave a gap in the grid"
  );
  check(
    "no figure is filled in for a heat the shop weighs",
    /rejectedWeightHere = \(showParts \|\| isAmending\) && !rejectsInFettling/.test(src),
    "autofill would overwrite a stored legacy figure"
  );
}

console.log("\nthe closing popup hides a rejected box it cannot fill");
{
  const src = readFileSync("app/(dashboard)/production/page.tsx", "utf8");

  /* The screen's own rule, restated: shown only when there is a figure. */
  const shown = (amending: boolean, kgOnForm: number) =>
    !amending && kgOnForm > 0;

  check(
    "a decored heat, with nothing weighed yet, shows no box",
    !shown(false, 0)
  );
  check(
    "a furnace-judged heat shows the figure it took at the castings stage",
    shown(false, 2)
  );
  check("an amendment gets a real input instead", !shown(true, 0));

  check(
    "the screen computes it that way too",
    /rejectedShownAtClosing\s*=\s*\n?\s*!rejectedAtClosing &&\s*parseWeightInput\(formData\.rejectedPartScrap\) > 0/.test(
      src
    ),
    "rejectedShownAtClosing is not derived from the stored figure"
  );
  check(
    "...and renders nothing rather than an empty read-only box",
    /\) : rejectedShownAtClosing \? \(/.test(src) && /\) : null\}/.test(src),
    "the else branch still draws a box"
  );
  check(
    "the row is no longer a fixed three columns",
    !/className="grid grid-cols-3 gap-4 items-start"/.test(src),
    "a hidden box would leave a gap"
  );
  check(
    "the absence is explained in a line",
    /weighed in the fettling shop as they are\s*\n?\s*decored/.test(src),
    "nothing tells the manager where the weight went"
  );
}

console.log("\nthe part picker can be searched");
{
  const PARTS = [
    { value: "a", label: "FW-1042 - Flywheel cover (1.20 kg/pc)", keywords: "FW-1042 Flywheel cover" },
    { value: "b", label: "FW-1043 - Flywheel housing (3.40 kg/pc)", keywords: "FW-1043 Flywheel housing" },
    { value: "c", label: "BRK-77 - Brake drum (5.00 kg/pc)", keywords: "BRK-77 Brake drum" },
  ];

  check("a part code finds its part", filterOptions(PARTS, "BRK-77").length === 1);
  check(
    "a partial code narrows rather than misses",
    filterOptions(PARTS, "FW-104").length === 2
  );
  check("case does not matter", filterOptions(PARTS, "brk-77").length === 1);
  check("a name works as well as a code", filterOptions(PARTS, "housing").length === 1);
  check(
    "words may be typed in any order",
    filterOptions(PARTS, "cover flywheel").length === 1
  );
  check(
    "all the words have to match, not just one",
    filterOptions(PARTS, "flywheel drum").length === 0
  );
  check("an empty query leaves the list alone", filterOptions(PARTS, "").length === 3);
  check("whitespace is not a query", filterOptions(PARTS, "   ").length === 3);
  check(
    "a code is found even when the label does not show it",
    optionMatches({ label: "Flywheel cover", keywords: "FW-1042" }, "FW-1042")
  );
  check(
    "something genuinely absent finds nothing",
    filterOptions(PARTS, "gearbox").length === 0
  );

  const fett = readFileSync("app/(dashboard)/fettling/page.tsx", "utf8");
  check(
    "the Record Fettling Work picker is searchable too",
    /<SearchSelect\s+label="Add a part"/.test(fett),
    "the fettling part picker is still a plain <select>"
  );
  check(
    "a part is offered once per pile, not once per part",
    /const availablePartOptions = partOptions\.flatMap/.test(fett) &&
      /free\.map\(\(queue\) =>/.test(fett),
    "a part still disappears from the list after one line"
  );
  check(
    "...and each pile says what is waiting in it",
    /\$\{queue\.available\} waiting/.test(fett),
    "the two decoring piles cannot be told apart"
  );
  check(
    "a line at a judging station states BOTH piles",
    /\{bothPiles && \(/.test(fett) &&
      /name: "Accepted"/.test(fett) &&
      /name: "Rejected"/.test(fett),
    "the bench cannot see the other tray's quantity"
  );
  check(
    "...with the waiting count on each",
    /\{pile\.available\} waiting/.test(fett),
    "the two piles are named but not counted"
  );
  check(
    "...and says which one is being counted",
    /here && " - counting these"/.test(fett),
    "nothing says which tray the inputs belong to"
  );
  check(
    "...and sits above the queue picker, not below it",
    fett.indexOf("Both piles of this part, side by side") <
      fett.indexOf("Which queue this work draws from. Repair work comes"),
    "the pair explains the choice after it has been made"
  );
  check(
    "...shown only on a line drawing from one of them",
    /line\.source === goodPile\.value \|\|\s*\n?\s*line\.source === rejectPile\.value/.test(
      fett
    ),
    "a repair line would show the pair too"
  );
  check(
    "the reject pile asks for the batch's rejected-part scrap by name",
    /isRejectPile\s*\n?\s*\? `Rejected part scrap \(\$\{WEIGHT_UNIT\}\)`/.test(fett),
    "the weight is still labelled only as a melt weight"
  );
  check(
    "...and says it is the figure the batch no longer asks for",
    /batch no longer asks for it when it is closed/.test(fett),
    "nothing connects it to the box that was removed from Complete Batch"
  );
  check(
    "a pile another line already works is not offered twice",
    /other\.partId === line\.partId &&\s*\n?\s*other\.source === o\.value/.test(fett),
    "the same pile could be counted twice"
  );
  check(
    "...and each added line gets a key of its own",
    /\$\{lineSeq\.current\+\+\}/.test(fett),
    "two lines of one part could share a key and be edited together"
  );
  check(
    "...and searches the part code as well as the name",
    /keywords: `\$\{p\.partCode\} \$\{p\.name\}`/.test(fett),
    "the code cannot be searched for on the fettling sheet"
  );

  const src = readFileSync("app/(dashboard)/production/page.tsx", "utf8");
  check(
    "the Castings Poured picker is the searchable one",
    /<SearchSelect\s+label="Add a part"/.test(src),
    "the part picker is still a plain <select>"
  );
  check(
    "...and the part code is on the label and searchable",
    /label: `\$\{part\.partCode\} - \$\{part\.name\}/.test(src) &&
      /keywords: `\$\{part\.partCode\} \$\{part\.name\}`/.test(src),
    "the code cannot be searched for"
  );
  check(
    "a blank selection cannot add a line",
    /onChange=\{\(value\) => \{\s*\n?\s*if \(value\) addPartLine\(value\);/.test(src),
    "clearing the box would try to add an empty part"
  );
}

console.log("\nthe runner & riser box suggests what the drawing says");
{
  /* One casting's gating is what the mould takes less what the customer gets */
  const PART = { weightPerPiece: 817, pouringWeight: 1650 };
  const perPiece = expectedScrapOf(PART);
  check("the gating is the difference between the two weights", perPiece === 833);
  check(
    "a line's suggestion is that times the count",
    (perPiece ?? 0) * 7 === 5831
  );
  check(
    "a part with no pouring weight suggests nothing",
    expectedScrapOf({ weightPerPiece: 817, pouringWeight: null }) === null
  );
  check(
    "...and weights entered the wrong way round suggest nothing either",
    expectedScrapOf({ weightPerPiece: 1650, pouringWeight: 817 }) === null
  );

  const fett = readFileSync("app/(dashboard)/fettling/page.tsx", "utf8");
  check(
    "the runner box prints the expected figure",
    /About \{formatWeight\(runnerExpected\)\} expected/.test(fett),
    "nothing is suggested under the runner weight"
  );
  check(
    "...worked from the part, not from a second opinion about it",
    /expectedScrapOf\(\{/.test(fett),
    "the gating weight is being recomputed by hand"
  );
  check(
    "...and nothing at all when the part has no pouring weight",
    /runnerExpected !== null && \(\(\) =>/.test(fett),
    "a part with no drawing weight would show a guess"
  );
  check(
    "...shown, never filled in",
    !/runnerRaiserWeight: String\(runnerExpected/.test(fett),
    "a calculated figure would be saved as a weighed one"
  );
}

/*
 * ---- the furnace leftover on Update Batch ---------------------------------
 *
 * The box proposed "everything charged less everything poured", which is the
 * metal in the bhatti BEFORE any of it was ladled out. The figure stored on
 * the batch is net of its pigging - the server says so in as many words - so
 * the two could never agree, the "it was saved as X before" hint fired on
 * every batch that had pigged anything, and an admin who saved without
 * retyping inflated the heel by the pigging and the spillage together. The
 * next heat then carried in metal that was already stock on the floor.
 *
 * This is the screen's own sum, so it is checked here.
 */
const heelSuggestion = (
  charge: number,
  poured: number,
  spillage: number,
  pigging: number
) => Math.max(0, suggestedHeel(charge, poured) - (spillage + pigging));

check(
  "the castings stage is unchanged - nothing has been spilt or pigged yet",
  heelSuggestion(100000, 40000, 0, 0) === 60000,
  String(heelSuggestion(100000, 40000, 0, 0))
);
check(
  "pigged metal is not left standing in the furnace as well",
  heelSuggestion(100000, 40000, 0, 50000) === 10000,
  String(heelSuggestion(100000, 40000, 0, 50000))
);
check(
  "...nor is spillage, which is on the floor",
  heelSuggestion(100000, 40000, 12000, 0) === 48000,
  String(heelSuggestion(100000, 40000, 12000, 0))
);
check(
  "...and both together come off",
  heelSuggestion(100000, 40000, 12000, 18000) === 30000,
  String(heelSuggestion(100000, 40000, 12000, 18000))
);
check(
  "a heat that pigged out more than was left never suggests a negative",
  heelSuggestion(100000, 40000, 0, 90000) === 0,
  String(heelSuggestion(100000, 40000, 0, 90000))
);

/*
 * The real batch this was found on: 184.05 kg charged, 12.45 kg poured,
 * 12 kg spilt, 18 kg pigged, 104.8 kg recorded as left.
 *
 * The old sum proposed 171.6 kg over a stored 104.8 - a 66.8 kg jump waiting
 * for anyone who pressed save. It still does not land on 104.8, and that is
 * right: the rest is dross the arithmetic cannot see and the operator could.
 * What matters is that the gap is no longer 30 kg of metal already counted as
 * stock.
 */
{
  const old = suggestedHeel(184050, 12450);
  const now = heelSuggestion(184050, 12450, 12000, 18000);
  check("the real batch no longer double-counts its spillage and pigs", now === old - 30000, `${old} -> ${now}`);
  check("...and the figure proposed is below what went in", now < 184050);
}

/*
 * A source check, because the sum above is only the screen's if the screen
 * actually uses it. The deduction is one line that a later edit could quietly
 * drop while every assertion here kept passing.
 */
{
  const src = readFileSync("app/(dashboard)/production/page.tsx", "utf8");
  check(
    "the production screen subtracts what left the furnace from its suggestion",
    /suggestedHeel\(completionCharge, expectedFromParts\.poured\) - leftFurnaceAsScrap/.test(src)
  );
  check(
    "...and builds that from the spillage and pigging on the form",
    /leftFurnaceAsScrap =\s*\n?\s*parseWeightInput\(formData\.spillageScrap\) \+\s*\n?\s*parseWeightInput\(formData\.piggingScrap\)/.test(src)
  );
}

/*
 * ---- rejected castings must be weighed where they are judged -------------
 *
 * A rejected casting is metal. Counting two as bad and leaving the weight at
 * nothing booked the castings as scrapped and the metal as never having
 * existed, so the heat balanced only because the loss was hidden and the
 * rejected-part line never got its kilos. The screen now refuses to save.
 *
 * It must bite ONLY where this screen collects the figure. A decored heat's
 * rejects are weighed in the fettling shop, so a zero on the batch is right
 * there - and blocking it would make every decored heat unsaveable.
 */
const saveBlocked = (
  rejectedWeightHere: boolean,
  rejectedCount: number,
  typed: string
) => rejectedWeightHere && rejectedCount > 0 && parseWeightInput(typed) <= 0;

check("rejects with a blank weight stop the save", saveBlocked(true, 2, ""));
check("...and a typed zero stops it too - a casting is never 0 kg", saveBlocked(true, 2, "0"));
check("...and so does a zero written out", saveBlocked(true, 2, "0.00"));
check("a real weight lets it through", !saveBlocked(true, 2, "3.2"));
check("no rejects, nothing to weigh", !saveBlocked(true, 0, ""));
check(
  "a decored heat is never blocked - its rejects are weighed in fettling",
  !saveBlocked(false, 20, "")
);
check(
  "...however many were turned down",
  !saveBlocked(false, 999, "0")
);

/*
 * The source check: the button has to actually read it, and it has to stay
 * joined to the furnace-full rule rather than replacing it.
 */
{
  const src = readFileSync("app/(dashboard)/production/page.tsx", "utf8");
  check(
    "the save button is disabled on a missing rejected weight",
    /disabled=\{\s*\n?\s*\(batchModal === "create" && furnaceIsFull\) \|\|\s*\n?\s*rejectedWeightMissing/.test(src)
  );
  check(
    "...and the rule is gated on this screen collecting the figure",
    /rejectedWeightMissing =\s*\n?\s*rejectedWeightHere &&/.test(src)
  );
}

/*
 * ---- what the inventory page draws while scrap is pooled -----------------
 *
 * Display only. With pooling on the page shows the pooled line and no other
 * scrap line; with it off every line is back. Nothing here moves a kilo or
 * changes what may be charged - the stock is all still on the books, and the
 * production screen can still re-melt it.
 */
const drawn = (type: string, pooling: boolean) =>
  isScrapType(type) && (!pooling || isScrapPoolType(type));

check("pooling on: the pooled line is drawn", drawn("SCRAP_SCRAP0", true));
check("...and LM6 runner is not", !drawn("RUNNER_RAISER_LM6", true));
check("...nor LM9 spillage", !drawn("SPILLAGE_LM9", true));
check("...nor LM25 pigging", !drawn("PIGGING_LM25", true));
check("...nor a rejected-part line", !drawn("REJECTED_PART_LM16", true));

check("pooling off: every scrap line is back", drawn("RUNNER_RAISER_LM6", false));
check("...the pooled line included", drawn("SCRAP_SCRAP0", false));
check("...and spillage too", drawn("SPILLAGE_LM9", false));

check("ingot is never a scrap line, either way", !drawn("INGOT_LM9", true));
/*
 * The scrap legend lists an alloy only when it has a scrap line left to
 * list. While pooling is on the real alloys have none, so each would have
 * drawn an empty card reading 0 kg - and a page meant to show SCRAP0 alone
 * still read as a list of every alloy.
 */
{
  const src = readFileSync("app/(dashboard)/inventory/page.tsx", "utf8");
  /*
   * Every alloy keeps its section while pooling is on. A filter once dropped
   * them all, leaving SCRAP0 standing alone on a page that is meant to show
   * the foundry's ingot - 393 kg of it went invisible.
   */
  check(
    "pooling never drops a whole alloy section",
    !/\.filter\(\(grade\) => !scrapPool\.enabled/.test(src)
  );
  check(
    "...and the sections are built from every grade",
    /const byGrade = grades\.map\(/.test(src)
  );
  /*
   * While pooling, the ingot is gathered into one group three cards across
   * rather than a section per alloy wrapping a single full-width card.
   */
  check(
    "pooling draws the ingot as one group, three across",
    /Ingot by alloy/.test(src) &&
      /scrapPool\.enabled \? \(/.test(src)
  );
  check(
    "...and every alloy still has a card in it",
    /byGrade\s*\n?\s*\.filter\(\(grade\) => !isScrapPoolGrade\(grade\.name\)\)/.test(src)
  );
  check(
    "the scrap legend skips alloys with no scrap line",
    /byGrade\s*\n?\s*\.filter\(\(grade\) => grade\.items\.some\(\(item\) => item\.form\.isScrap\)\)/.test(src)
  );
}
check("...and is not hidden by pooling", !drawn("INGOT_LM9", false));

/*
 * ---- where repaired pieces go, as the bench enters it --------------------
 *
 * Rows of "a count and a process", added one at a time, and they have to
 * account for every piece saved - a piece with nowhere to go vanishes off
 * the floor. The breakdown of what was rejected where is read-only above it:
 * a fact about the tray, not something to type over.
 */
/*
 * Each entry a repair bench adds carries its own Done, Rejected and
 * Accepted, plus the process the accepted ones go on to. The line's own
 * counts are the sums of the entries, so there is one source of truth.
 */
type RepairRow = { count: string; rejected: string; stepId: string };
const num = (v: string) => parseInt(v) || 0;

const repairProblem = (rows: RepairRow[]): string | null => {
  const used = rows.filter((r) => num(r.count) > 0 || num(r.rejected) > 0);
  if (used.length === 0) return "nothing added";
  for (const r of used) {
    if (num(r.rejected) > num(r.count)) return "melts more than handled";
    if (num(r.count) - num(r.rejected) > 0 && !r.stepId) return "no process";
  }
  return null;
};
const lineTotals = (rows: RepairRow[]) => ({
  done: rows.reduce((t, r) => t + num(r.count), 0),
  rejected: rows.reduce((t, r) => t + num(r.rejected), 0),
});

check(
  "an entry of 3 done, 1 melted, the rest to a process is complete",
  repairProblem([{ count: "3", rejected: "1", stepId: "a" }]) === null
);
check(
  "two entries going to different processes are fine",
  repairProblem([
    { count: "2", rejected: "0", stepId: "a" },
    { count: "3", rejected: "0", stepId: "b" },
  ]) === null
);
check(
  "nothing added at all is refused",
  repairProblem([]) === "nothing added"
);
check(
  "an entry melting more than it handled is refused",
  repairProblem([{ count: "2", rejected: "3", stepId: "a" }]) === "melts more than handled"
);
check(
  "an entry with pieces saved but no process is refused",
  repairProblem([{ count: "3", rejected: "1", stepId: "" }]) === "no process"
);
check(
  "an entry where nothing could be saved needs no process",
  repairProblem([{ count: "2", rejected: "2", stepId: "" }]) === null
);
check(
  "a blank row left behind is ignored",
  repairProblem([
    { count: "3", rejected: "0", stepId: "a" },
    { count: "", rejected: "", stepId: "" },
  ]) === null
);

/* The line's Done and Rejected are the sums, never typed separately. */
{
  const totals = lineTotals([
    { count: "3", rejected: "1", stepId: "a" },
    { count: "4", rejected: "0", stepId: "b" },
  ]);
  check(
    "the line's counts are the sums of its entries",
    totals.done === 7 && totals.rejected === 1,
    JSON.stringify(totals)
  );
}

{
  const src = readFileSync("app/(dashboard)/fettling/page.tsx", "utf8");
  check(
    "a repair line does not also show a typable Done of its own",
    /\{!isRepair && \(\s*\n\s*<div\s*\n\s*className=\{`grid gap-3/.test(src)
  );
  check(
    "each entry carries Done, Rejected, Accepted and the process",
    /aria-label="Pieces handled"/.test(src) &&
      /aria-label="Could not be saved"/.test(src) &&
      /aria-label="Which process"/.test(src)
  );
  check(
    "...and the entry's Accepted is derived, not an input",
    /num\(row\.count\) - num\(row\.rejected\)/.test(src)
  );
  check(
    "...with an Add button for the next entry",
    /\{ count: "", rejected: "", stepId: "" \}\]\)/.test(src)
  );
  /*
   * The breakdown is a fact about the tray, so nothing in it may be typed.
   */
  {
    const from = src.indexOf("pieces were rejected at:");
    const to = src.indexOf("</ul>", from);
    check(
      "the breakdown of what was rejected where has no input in it",
      from !== -1 && to !== -1 && !/<input|<select/.test(src.slice(from, to))
    );
  }
}

console.log(
  `\n${passed} passed, ${failures.length} failed` +
    (failures.length ? `\n\n  ${failures.join("\n  ")}` : "")
);
process.exit(failures.length ? 1 : 0);
