import { NextRequest, NextResponse } from "next/server";
import prisma from "@/lib/prisma";
import { getSession, canRecordFettlingActivity } from "@/lib/auth";
import { canRead, canWrite } from "@/lib/permissions";
import {
  parseDateOnly,
  canEditSheetForDate,
  SHEET_LOCKED_MESSAGE,
  toDateOnlyString,
  fettlingScrapMovements,
  scrapDelta,
} from "@/lib/fettling";
import { scrapDestinationGradeId } from "@/lib/scrap-pool";
import { formatWeight } from "@/lib/units";
import { materialLabel } from "@/lib/ingot";
import {
  fettlingMoves,
  stageDelta,
  reverseMoves,
  applyStageMoves,
  describeStage,
  type RouteStepRef,
  type StageMoves,
} from "@/lib/pieces";
import type { AluminumType } from "@/types";
import { Prisma } from "@prisma/client";

/**
 * A movement the shop floor will not allow: more pieces worked than are
 * standing at the station, or scrap taken back that has already been melted.
 *
 * Thrown rather than returned because the checks run inside the transaction,
 * where returning early would commit the half of it already written. It also
 * carries its own message out to the operator, instead of being flattened into
 * a generic 500 the way these refusals used to be.
 */
export class MovementRefused extends Error {}

/**
 * What the form sends for "all of this part's rejects, whichever bench turned
 * them down". Expanded into one row per pile before anything is stored, so it
 * never reaches the database.
 */
export const COMBINED_REPAIR = "REWORK:ALL";

/**
 * How the form names a station's rejected-casting pile, matching the stage key
 * those pieces are standing in. See rejectKey in lib/pieces.ts.
 */
export const REJECT_QUEUE = "REJECT:";

export interface NormalisedItem {
  partId: string;
  partsCompleted: number;
  partsRejected: number;
  /** Weighed scrap in grams, or null to use count x the part's weight. */
  rejectedWeight: number | null;
  /**
   * The runner & riser cut off this line's castings, weighed, in grams.
   * Null means none was weighed - which is every bench that cuts no risers.
   */
  runnerRaiserWeight: number | null;
  /**
   * The alloy this line's scrap is booked to.
   *
   * Defaulted to the grade of the last heat that poured this part, because
   * that is what the metal actually is - the part master only says what it is
   * nominally cast in. The bench may override it; a pile that mixes heats has
   * no single right answer and only the shop can say.
   */
  gradeId: string | null;
  /**
   * The station in this part's route that this work belongs to.
   *
   * Null only for a part with no route, whose pieces are not tracked through
   * the shop. Everything else is pinned to a step, which is what lets the
   * entry move pieces along instead of inventing them.
   */
  routeStepId: string | null;
  /** Of the rejects, how many went for repair rather than the melt. */
  reworkQty: number;
  /** Set when this line repairs rejects instead of working the route. */
  reworkFromStepId: string | null;
  /**
   * Where a repair line sends the pieces it saved: a count and a station,
   * "2 to riser cutting, 3 to manual filing".
   *
   * That is the only thing the bench decides. Which queue each piece came
   * out of is bookkeeping - the tray is mixed and the oldest bench is
   * cleared first. Null means they did not say, and each piece goes back to
   * the station that rejected it.
   */
  repairSplit: Array<{ routeStepId: string; count: number; rejected: number }> | null;
  /**
   * Set when this line clears a station's REJECTED-CASTING pile - castings
   * turned down at the furnace that still need this station's work before
   * they can be melted. Nothing from this pile rejoins the route.
   */
  rejectFromStepId: string | null;
  /** Where repaired pieces rejoin the route. */
  returnStepId: string | null;
}

/**
 * Validates the part lines of a day's work and rolls them up.
 *
 * An employee handles several parts in a shift, so the figures are per part
 * and the day's totals are their sum - stored rather than recomputed on every
 * read, because the dashboard aggregates these across months.
 */
export async function normaliseItems(
  raw: unknown,
  /** The process this day's work was done on - decides which step each line is. */
  activityTypeId: string
): Promise<
  | {
      ok: true;
      items: NormalisedItem[];
      completed: number;
      rejected: number;
      /** Weight and alloy per part, for booking the rejected scrap. */
      parts: Map<
        string,
        {
          weightPerPiece: number;
          pouringWeight: number | null;
          alloyGrade: string;
        }
      >;
      /** Per part, where the gating comes off - read by gatingOnAt. */
      routeCuts: Map<
        string,
        Array<{ id: string; sequence: number; activityType: { cutsRunnerRaiser: boolean } }>
      >;
      /** Each part's ordered route, for moving pieces along it. */
      routes: Map<string, RouteStepRef[]>;
      partCodes: Map<string, string>;
      /** Name per grade id in use, so scrap movements can be named. */
      gradeNames: Map<string, string>;
    }
  | { ok: false; error: string }
> {
  if (!Array.isArray(raw) || raw.length === 0) {
    return { ok: false, error: "Add at least one part" };
  }

  const items: NormalisedItem[] = [];
  /** Rows produced by splitting a combined repair line across its piles. */
  const expanded: NormalisedItem[] = [];
  const seen = new Set<string>();

  for (const line of raw) {
    if (!line?.partId) return { ok: false, error: "Every line needs a part" };
    /*
     * A part appears once per QUEUE, not once per day.
     *
     * A welder repairing a part's rejects from fettling and the same part's
     * rejects from bending is doing two different jobs on two different piles;
     * refusing the second meant that day's work could not be written down at
     * all. The same part on the same queue twice is still ambiguous.
     */
    const lineKey = `${line.partId}|${typeof line.source === "string" ? line.source : ""}`;
    if (seen.has(lineKey)) {
      return { ok: false, error: "The same part is listed more than once" };
    }
    seen.add(lineKey);

    const done = Number(line.partsCompleted);
    if (!Number.isInteger(done) || done < 0) {
      return { ok: false, error: "Parts done must be a whole number of 0 or more" };
    }

    // Blank means none were rejected - the common case, not an error
    const rejected =
      line.partsRejected === null ||
      line.partsRejected === undefined ||
      line.partsRejected === ""
        ? 0
        : Number(line.partsRejected);
    if (!Number.isInteger(rejected) || rejected < 0) {
      return { ok: false, error: "Rejected parts must be a whole number of 0 or more" };
    }
    if (rejected > done) {
      return { ok: false, error: "Rejected parts cannot exceed parts done" };
    }

    // Optional. Blank means nobody weighed them, so the count times the part's
    // weight stands - which is what every entry recorded so far relies on.
    const hasWeight =
      line.rejectedWeight !== null &&
      line.rejectedWeight !== undefined &&
      line.rejectedWeight !== "";
    const rejectedWeight = hasWeight ? Number(line.rejectedWeight) : null;
    if (rejectedWeight !== null && (!Number.isFinite(rejectedWeight) || rejectedWeight < 0)) {
      return { ok: false, error: "Rejected scrap weight must be a number of 0 or more" };
    }
    // A weight against no rejects would book scrap that nothing accounts for
    if (rejectedWeight !== null && rejectedWeight > 0 && rejected === 0) {
      return {
        ok: false,
        error: "A rejected scrap weight needs a rejected count to go with it",
      };
    }

    /*
     * The runner & riser cut off this line's castings.
     *
     * Always optional: most benches cut no risers, and a day's work at one
     * that does may still produce none. Blank means none was weighed, which
     * is not the same as a weighed nothing - but both book no stock, so the
     * distinction only matters as a record of what was asked.
     */
    const hasRunner =
      line.runnerRaiserWeight !== null &&
      line.runnerRaiserWeight !== undefined &&
      line.runnerRaiserWeight !== "";
    const runnerRaiserWeight = hasRunner ? Number(line.runnerRaiserWeight) : null;
    if (
      runnerRaiserWeight !== null &&
      (!Number.isFinite(runnerRaiserWeight) || runnerRaiserWeight < 0)
    ) {
      return {
        ok: false,
        error: "Runner & riser weight must be a number of 0 or more",
      };
    }
    /*
     * A runner comes off a casting, so there has to be a casting.
     *
     * Not a pedantic check: this weight goes straight into runner & riser
     * stock, and a figure entered against a line with no work on it would be
     * metal in stock that no casting produced.
     */
    if (runnerRaiserWeight !== null && runnerRaiserWeight > 0 && done === 0) {
      return {
        ok: false,
        error: "A runner & riser weight needs a count of parts done to go with it",
      };
    }

    // Of the rejects, how many are worth saving. Blank means none - which is
    // what every entry recorded before rework existed meant.
    const rework =
      line.reworkQty === null || line.reworkQty === undefined || line.reworkQty === ""
        ? 0
        : Number(line.reworkQty);
    if (!Number.isInteger(rework) || rework < 0) {
      return { ok: false, error: "Pieces sent for rework must be a whole number of 0 or more" };
    }
    if (rework > rejected) {
      return {
        ok: false,
        error: "More pieces sent for rework than were rejected",
      };
    }

    /*
     * Pieces going to the melt have to be weighed.
     *
     * This weight is added to rejected-part stock, so it is a stock figure and
     * has to come off a scale. Count x the part's nominal weight was a
     * reasonable stand-in while it was only a report; a casting rejected as a
     * part-filled pour, or broken up before it reaches the bin, does not weigh
     * what the drawing says.
     */
    if (rejected - rework > 0 && rejectedWeight === null) {
      return {
        ok: false,
        error: `Weigh the ${rejected - rework} piece${rejected - rework === 1 ? "" : "s"} going to the melt - that weight is what goes into rejected-part stock`,
      };
    }

    items.push({
      partId: line.partId,
      partsCompleted: done,
      partsRejected: rejected,
      rejectedWeight,
      runnerRaiserWeight,
      // Null here means "use the heat's grade", resolved once the parts are read
      gradeId: typeof line.gradeId === "string" && line.gradeId ? line.gradeId : null,
      reworkQty: rework,
      // Filled in below, once the parts' routes have been read
      routeStepId: null,
      reworkFromStepId: null,
      rejectFromStepId: null,
      returnStepId: null,
      /*
       * How the welder divided their count across the queues, when they said.
       *
       * Read permissively: a malformed entry is treated as "not said" and the
       * oldest-first division below stands, rather than refusing a day's work
       * over the shape of an optional field. The counts themselves ARE
       * checked, against the piles, where they are used.
       */
      repairSplit: Array.isArray(line.repairSplit)
        ? (line.repairSplit as Array<Record<string, unknown>>)
            .map((r) => ({
              routeStepId: String(r?.routeStepId ?? ""),
              count: Math.max(0, Math.trunc(Number(r?.count) || 0)),
              rejected: Math.max(0, Math.trunc(Number(r?.rejected) || 0)),
            }))
            // An entry with no station is kept: a handful where nothing
            // could be saved has nowhere to send anything, which is a real
            // answer and not a missing one
            .filter((r) => r.count > 0)
        : null,
      // Carried through so the route resolution below can read them
      source: typeof line.source === "string" ? line.source : null,
      returnTo: typeof line.returnTo === "string" ? line.returnTo : null,
    } as NormalisedItem & { source: string | null; returnTo: string | null });
  }

  /*
   * The runner & riser comes off at ONE bench, and only that sheet may carry a
   * weight.
   *
   * Checked here rather than only on the screen because this figure goes
   * straight into runner & riser stock: a weight against a bench that removes
   * no gating is metal in stock that no casting produced, and the screen is
   * not the only way in. A zero is let through - it says nothing came off,
   * which is true at every bench.
   */
  if (items.some((i) => (i.runnerRaiserWeight ?? 0) > 0)) {
    const process = await prisma.activityType.findUnique({
      where: { id: activityTypeId },
      select: { name: true, cutsRunnerRaiser: true },
    });
    if (process && !process.cutsRunnerRaiser) {
      const cutter = await prisma.activityType.findFirst({
        where: { cutsRunnerRaiser: true, isActive: true },
        select: { name: true },
      });
      return {
        ok: false,
        error: cutter
          ? `The runner & riser is cut off at ${cutter.name}, so it is weighed on that sheet - not on ${process.name}`
          : `${process.name} does not cut the runner & riser off. Tick the process that does in Settings before entering a weight.`,
      };
    }
  }

  /*
   * The parts named by the lines, counted ONCE each.
   *
   * A part appears on a sheet once per queue, so a day spent decoring a part's
   * good castings and its rejected ones is two lines naming one part. Checking
   * the row count against the parts found made that look like a part that does
   * not exist - "Part not found" for a part sitting right there on the list -
   * and there was no way to record the two piles in one entry.
   */
  const wantedPartIds = [...new Set(items.map((i) => i.partId))];
  const known = await prisma.part.findMany({
    where: { id: { in: wantedPartIds } },
    select: {
      id: true,
      partCode: true,
      weightPerPiece: true,
      // The mould's weight, so a reject with no weighed figure falls back to
      // what the casting is worth at its own station - gating and all, while
      // riser cutting is still ahead of it
      pouringWeight: true,
      alloyGrade: true,
      routeSteps: {
        orderBy: { sequence: "asc" },
        select: {
          id: true,
          sequence: true,
          activityTypeId: true,
          activityType: { select: { cutsRunnerRaiser: true } },
        },
      },
    },
  });
  if (known.length !== wantedPartIds.length) {
    return { ok: false, error: "Part not found" };
  }

  /*
   * Which alloy each line's scrap is booked to.
   *
   * The grade follows the metal, not the drawing. A part listed as LM6 that
   * was poured out of an LM9 heat yields LM9 runner and LM9 rejects, and
   * booking those to LM6 would put the next heat that re-melts them out of
   * spec - which is the whole reason stock is held per grade-and-form.
   *
   * The default is the resulting grade of the most recent heat that poured
   * the part. That is the best the records can say: pieces are tracked by
   * part and station, not by heat, so a pile standing at decoring may hold
   * castings from more than one. The bench can override it per line, and the
   * form shows which grade it is about to use for exactly that reason.
   */
  const gradeIds = new Set(
    items.map((i) => i.gradeId).filter((g): g is string => g !== null)
  );
  if (gradeIds.size > 0) {
    const found = await prisma.alloyGrade.findMany({
      where: { id: { in: [...gradeIds] } },
      select: { id: true },
    });
    if (found.length !== gradeIds.size) {
      return { ok: false, error: "That alloy grade does not exist" };
    }
  }

  /*
   * While scrap pooling is on, a line that names no alloy goes to SCRAP0
   * rather than to the part's last heat.
   *
   * Only the lines that name none. A line that arrives carrying a grade is
   * honoured as sent, which is what keeps an EDIT of an older entry on the
   * alloy line its metal is actually sitting on: the bench's form loads the
   * stored grade and sends it back. Without that, correcting a count on a
   * six-week-old LM9 entry would drag its kilos out of LM9 and into the pool,
   * and refuse outright if the pool had already been melted.
   */
  const poolGradeId = await scrapDestinationGradeId();

  const needDefault = poolGradeId
    ? []
    : wantedPartIds.filter((id) =>
        items.some((i) => i.partId === id && i.gradeId === null)
      );
  const lastHeatGrade = new Map<string, string>();
  if (needDefault.length > 0) {
    const poured = await prisma.productionItem.findMany({
      where: {
        partId: { in: needDefault },
        productionRecord: { resultGradeId: { not: null } },
      },
      select: {
        partId: true,
        productionRecord: { select: { date: true, resultGradeId: true } },
      },
      orderBy: { productionRecord: { date: "desc" } },
    });
    for (const row of poured) {
      // Newest first, so the first sighting of a part is its latest heat
      if (!lastHeatGrade.has(row.partId) && row.productionRecord.resultGradeId) {
        lastHeatGrade.set(row.partId, row.productionRecord.resultGradeId);
      }
    }
  }
  for (const item of items) {
    if (item.gradeId === null) {
      // Pooling on: everything new goes to the one line. Otherwise the part's
      // latest heat, and null for a part no heat has ever poured - the part
      // master then stands in, which is what fettlingScrapMovements falls
      // back to.
      item.gradeId = poolGradeId ?? lastHeatGrade.get(item.partId) ?? null;
    }
  }

  /*
   * Pin each line to the station in that part's route.
   *
   * This is what stops the double counting. Without a station, an entry is
   * just a number that gets added up; with one, it is "these pieces moved from
   * here to there", and the same ten pieces cannot be counted at two places.
   */
  const routes = new Map<string, RouteStepRef[]>();
  const partCodes = new Map<string, string>();
  for (const part of known) {
    routes.set(part.id, part.routeSteps);
    partCodes.set(part.id, part.partCode);
  }
  // Needed to name the offending station when a return step is refused
  const processNames = await processNamesFor(routes);

  for (const item of items) {
    const line = item as NormalisedItem & {
      source: string | null;
      returnTo: string | null;
    };
    const route = routes.get(item.partId) ?? [];
    const code = partCodes.get(item.partId) ?? "That part";

    // A part with no route is not tracked through the shop. Its work is still
    // recorded as labour; it simply moves no pieces.
    if (route.length === 0) continue;

    /*
     * Two kinds of work happen at a bench, and they draw from different queues.
     *
     * Route work takes pieces from this station's own queue. Rework takes them
     * from the reject queue of whichever station turned them down - a welder
     * works on "the ones leak testing failed", which may not be a step of the
     * route at all. The caller says which by naming the queue.
     */
    const isRework = line.source?.startsWith("REWORK:") ?? false;

    /*
     * The third kind: clearing a station's rejected-casting pile.
     *
     * These castings were turned down at the furnace and are standing at this
     * station because they cannot be melted until it has done its work - the
     * core sand has to come out before a cored casting can go in the furnace,
     * or onto a scale that means anything. Decoring them is real work and
     * belongs on the sheet; it simply moves no pieces onward, because none of
     * them passed.
     */
    if (line.source?.startsWith(REJECT_QUEUE)) {
      const stepId = line.source.slice(REJECT_QUEUE.length);
      const step = route.find((s) => s.id === stepId);
      if (!step) {
        return {
          ok: false,
          error: `That rejected-castings pile does not belong to ${code}`,
        };
      }
      /*
       * Every piece in this pile is already a reject - that is what put it
       * there. A line claiming otherwise would quietly pass furnace rejects
       * off as good castings and send them down the route.
       */
      if (item.partsRejected !== item.partsCompleted) {
        return {
          ok: false,
          error: `Every casting in that pile was already rejected at the furnace, so all ${item.partsCompleted} of them count as rejected here. ${code} has ${item.partsRejected} entered.`,
        };
      }
      item.rejectFromStepId = stepId;
      continue;
    }

    /*
     * "All of this part's rejects", as one line.
     *
     * A welder is handed a tray of a part's rejects; which bench turned each
     * one down is written on the ledger, not on the casting. Asking them to
     * split their count across piles before they can record a day's work is
     * bookkeeping pushed onto the shop floor, so they enter one figure and it
     * is divided below, pile by pile.
     */
    if (line.source === COMBINED_REPAIR) {
      item.reworkFromStepId = COMBINED_REPAIR;
      continue;
    }

    if (isRework) {
      const fromStepId = line.source!.slice("REWORK:".length);
      const rejectedAt = route.find((s) => s.id === fromStepId);
      if (!rejectedAt) {
        return {
          ok: false,
          error: `That rework queue does not belong to ${code}`,
        };
      }
      // A piece that failed rework is scrap. Sending it round the loop again
      // inside one entry would be a line reworking its own output.
      if (item.reworkQty > 0) {
        return {
          ok: false,
          error: "A piece that cannot be saved at rework goes to the melt, not back to rework",
        };
      }

      /*
       * Where the repaired pieces rejoin the route - any station on it.
       *
       * A weld can undo work that has to be done again, or leave a casting
       * ready for a later stage entirely, and only the person holding it knows
       * which. So the choice is theirs: any step of this part's route, with
       * the one that rejected them as the default.
       *
       * It has to be a step of THIS part's route, or the pieces would be put
       * somewhere that does not exist for them.
       */
      const returnStepId = line.returnTo || fromStepId;
      const returnStep = route.find((s) => s.id === returnStepId);
      if (!returnStep) {
        return { ok: false, error: `That return step does not belong to ${code}` };
      }

      item.reworkFromStepId = fromStepId;
      item.returnStepId = returnStepId;
      continue;
    }

    const step = route.find((s) => s.activityTypeId === activityTypeId);
    if (!step) {
      return {
        ok: false,
        error: `${code} does not go through this process. Add it to the part's route, or record this work against a part that does.`,
      };
    }
    item.routeStepId = step.id;
  }

  /*
   * Divide each combined repair line across the piles it drew from.
   *
   * Earliest station first, taking what each pile holds until the count is
   * used up - the pieces rejected furthest back have waited longest. Pieces
   * that could not be saved are counted off in the same order.
   *
   * One line in becomes one row per pile, which is what the database now
   * allows and what makes the breakdown readable afterwards: "4 from Riser
   * Cutting, 3 from Leak Testing" rather than seven pieces from nowhere.
   */
  const combined = items.filter((i) => i.reworkFromStepId === COMBINED_REPAIR);
  if (combined.length > 0) {
    const piles = await prisma.partStage.findMany({
      where: {
        partId: { in: combined.map((i) => i.partId) },
        kind: "REWORK",
        quantity: { gt: 0 },
      },
      select: { partId: true, routeStepId: true, quantity: true },
    });

    // Station names, so a refusal can say which bench it means
    const stationNames = await processNamesFor(routes);
    const nameOfStep = (route: RouteStepRef[], stepId: string) =>
      stationNames.get(route.find((r) => r.id === stepId)?.activityTypeId ?? "") ??
      "that station";

    for (const item of combined) {
      const route = routes.get(item.partId) ?? [];
      const code = partCodes.get(item.partId) ?? "That part";
      let mine = piles
        .filter((p) => p.partId === item.partId && p.routeStepId)
        .sort(
          (a, b) =>
            (route.find((s) => s.id === a.routeStepId)?.sequence ?? 0) -
            (route.find((s) => s.id === b.routeStepId)?.sequence ?? 0)
        );

      const available = mine.reduce((sum, p) => sum + p.quantity, 0);
      if (item.partsCompleted > available) {
        return {
          ok: false,
          error: `Only ${available} piece${available === 1 ? "" : "s"} of ${code} ${available === 1 ? "is" : "are"} waiting for repair, and this says ${item.partsCompleted}.`,
        };
      }

      /*
       * Each entry the bench added: so many handled, so many of them melted,
       * and the station the rest go on to.
       *
       * "3 done, 1 to the melt, the other 2 to riser cutting" - one row, said
       * the way it is said on the floor. Which queue the pieces came OUT of
       * is bookkeeping: the tray is mixed, the oldest bench is cleared first,
       * and nobody there cares.
       *
       * No entries means the bench said nothing, and every piece goes back to
       * the station that rejected it, which is what this always did.
       */
      const split = (item.repairSplit ?? []).reduce<
        Map<string, { routeStepId: string; count: number; rejected: number }>
      >((acc, row) => {
        // Two entries naming one station are one row: the store holds a row
        // per queue and destination, so the same pair twice is the same
        // pieces twice
        const seen = acc.get(row.routeStepId || "(melt)");
        if (seen) {
          seen.count += row.count;
          seen.rejected += row.rejected;
        } else acc.set(row.routeStepId || "(melt)", { ...row });
        return acc;
      }, new Map());

      let toDo = item.partsCompleted;
      let toScrap = item.partsRejected;
      let weightLeft = item.rejectedWeight;
      // Carried onto the first row only, so a weight is never split across
      // a breakdown nobody weighed
      let runnerLeft = item.runnerRaiserWeight;

      const push = (
        pileStepId: string,
        handled: number,
        melted: number,
        destination: string | null
      ) => {
        let weightHere: number | null = null;
        if (weightLeft !== null && melted > 0) {
          weightHere = toScrap - melted === 0 ? weightLeft : null;
          if (toScrap - melted === 0) weightLeft = null;
        }
        expanded.push({
          partId: item.partId,
          partsCompleted: handled,
          partsRejected: melted,
          rejectedWeight: weightHere,
          runnerRaiserWeight: runnerLeft,
          gradeId: item.gradeId,
          reworkQty: 0,
          routeStepId: null,
          reworkFromStepId: pileStepId,
          rejectFromStepId: null,
          returnStepId: destination,
          repairSplit: null,
        });
        runnerLeft = null;
        toDo -= handled;
        toScrap -= melted;
      };

      if (split.size > 0) {
        const rows = [...split.values()].sort(
          (a, b) =>
            (route.find((st) => st.id === a.routeStepId)?.sequence ?? 0) -
            (route.find((st) => st.id === b.routeStepId)?.sequence ?? 0)
        );
        let handledTotal = 0;
        let meltedTotal = 0;
        for (const row of rows) {
          const saved = row.count - row.rejected;
          if (saved > 0 && !route.some((r) => r.id === row.routeStepId)) {
            return {
              ok: false,
              error: row.routeStepId
                ? `${nameOfStep(route, row.routeStepId)} is not a station on ${code}'s route.`
                : `One entry saved ${saved} piece${saved === 1 ? "" : "s"} without saying where ${saved === 1 ? "it goes" : "they go"}.`,
            };
          }
          if (row.rejected > row.count) {
            return {
              ok: false,
              error: `One entry melts ${row.rejected} of ${row.count} - more than it handled.`,
            };
          }
          handledTotal += row.count;
          meltedTotal += row.rejected;
        }
        if (handledTotal !== item.partsCompleted || meltedTotal !== item.partsRejected) {
          return {
            ok: false,
            error: `Those entries account for ${handledTotal} handled and ${meltedTotal} melted, but the line says ${item.partsCompleted} and ${item.partsRejected}. They have to match.`,
          };
        }

        /*
         * Each entry takes its pieces off the queues, oldest bench first.
         *
         * One entry can span two queues, so it becomes a row per queue it
         * reaches into - the store keys a row by its queue AND its
         * destination. The melted ones are counted off the entry's first
         * chunk, which keeps the weighed scrap on a row that accounts for it.
         */
        const left = new Map(mine.map((pm) => [pm.routeStepId as string, pm.quantity]));
        for (const row of rows) {
          let need = row.count;
          let melt = row.rejected;
          for (const pile of mine) {
            if (need <= 0) break;
            const here = left.get(pile.routeStepId as string) ?? 0;
            if (here <= 0) continue;
            const take = Math.min(need, here);
            const melted = Math.min(melt, take);
            left.set(pile.routeStepId as string, here - take);
            need -= take;
            melt -= melted;
            /*
             * The melted pieces and the ones going on are two rows, not one:
             * a row carries a single destination, and scrap has none.
             */
            if (melted > 0) push(pile.routeStepId as string, melted, melted, null);
            if (take - melted > 0) {
              push(pile.routeStepId as string, take - melted, 0, row.routeStepId);
            }
          }
        }
      } else {
        // Nothing said: oldest bench first, each piece back where it failed
        for (const pile of mine) {
          if (toDo <= 0) break;
          const take = Math.min(toDo, pile.quantity);
          const melted = Math.min(toScrap, take);
          push(pile.routeStepId as string, take, melted, pile.routeStepId);
        }
      }
    }
  }

  // `source` and `returnTo` were only ever how the caller named a queue. The
  // resolved step ids are what get stored, so the raw ones are dropped here -
  // passing them through would be handing Prisma columns that do not exist.
  const stored: NormalisedItem[] = [
    ...expanded,
    ...items
    .filter((i) => i.reworkFromStepId !== COMBINED_REPAIR)
    .map((i) => ({
    partId: i.partId,
    partsCompleted: i.partsCompleted,
    partsRejected: i.partsRejected,
    rejectedWeight: i.rejectedWeight,
    runnerRaiserWeight: i.runnerRaiserWeight,
    gradeId: i.gradeId,
    reworkQty: i.reworkQty,
    routeStepId: i.routeStepId,
    reworkFromStepId: i.reworkFromStepId,
    rejectFromStepId: i.rejectFromStepId,
    returnStepId: i.returnStepId,
    // Only a combined line carries one, and those were expanded above
    repairSplit: null,
  })),
  ];

  const usedGrades = await prisma.alloyGrade.findMany({
    where: {
      id: { in: [...new Set(stored.map((i) => i.gradeId).filter(Boolean))] as string[] },
    },
    select: { id: true, name: true },
  });

  return {
    ok: true,
    items: stored,
    completed: stored.reduce((sum, i) => sum + i.partsCompleted, 0),
    rejected: stored.reduce((sum, i) => sum + i.partsRejected, 0),
    routes,
    partCodes,
    gradeNames: new Map(usedGrades.map((g) => [g.id, g.name])),
    routeCuts: new Map(known.map((p) => [p.id, p.routeSteps])),
    parts: new Map(
      known.map((p) => [
        p.id,
        {
          weightPerPiece: p.weightPerPiece,
          pouringWeight: p.pouringWeight,
          alloyGrade: p.alloyGrade,
        },
      ])
    ),
  };
}

/**
 * The columns a fettling line actually has.
 *
 * `repairSplit` is how the welder divided a combined repair across the queues
 * it drew from. It is an instruction for the parser, not a column - the
 * division it describes is already expressed as one row per queue - so it is
 * dropped here rather than handed to Prisma as a field that does not exist.
 */
function itemColumns(items: NormalisedItem[]) {
  return items.map(({ repairSplit: _split, ...columns }) => columns);
}

/** Process names for the steps in these routes, so refusals name the station. */
async function processNamesFor(
  routes: Map<string, RouteStepRef[]>
): Promise<Map<string, string>> {
  const ids = new Set<string>();
  for (const route of routes.values()) {
    for (const step of route) ids.add(step.activityTypeId);
  }
  if (ids.size === 0) return new Map();
  const types = await prisma.activityType.findMany({
    where: { id: { in: [...ids] } },
    select: { id: true, name: true },
  });
  return new Map(types.map((t) => [t.id, t.name]));
}

/**
 * The piece movements an entry, as stored, is responsible for.
 *
 * Read back from the saved lines rather than recomputed from the request, so
 * an amendment is measured against what is actually on the floor.
 */
async function pieceMovementsFor(activityId: string): Promise<{
  moves: StageMoves;
  routes: Map<string, RouteStepRef[]>;
}> {
  const items = await prisma.fettlingActivityItem.findMany({
    where: { activityId },
    select: {
      partId: true,
      partsCompleted: true,
      partsRejected: true,
      routeStepId: true,
      reworkQty: true,
      reworkFromStepId: true,
      rejectFromStepId: true,
      returnStepId: true,
      part: {
        select: {
          routeSteps: {
            orderBy: { sequence: "asc" },
            select: { id: true, sequence: true, activityTypeId: true },
          },
        },
      },
    },
  });

  const routes = new Map<string, RouteStepRef[]>();
  for (const item of items) routes.set(item.partId, item.part.routeSteps);

  return { moves: fettlingMoves(items, routes), routes };
}

/**
 * Whether a casting worked at `routeStepId` still has its gating on.
 *
 * True while riser cutting is still ahead of it: the runner is poured with the
 * casting and only comes off there, so a piece rejected before it goes to the
 * melt as a whole mould-full. Past riser cutting the gating has already been
 * weighed onto its own stock line, and counting it again inside the melt
 * weight would book the same metal twice.
 *
 * A line with no step recorded is treated as having its gating off, which is
 * the weight the app has always used - an unknown station is not a reason to
 * start booking more metal than before.
 */
function gatingOnAt(
  routeStepId: string | null,
  steps: Array<{ id: string; sequence: number; activityType: { cutsRunnerRaiser: boolean } }>
): boolean {
  const cutAt = steps.find((r) => r.activityType.cutsRunnerRaiser);
  // Nothing on this route takes the gating off at all
  if (!cutAt) return true;
  if (!routeStepId) return false;
  const here = steps.find((r) => r.id === routeStepId);
  if (!here) return false;
  return cutAt.sequence > here.sequence;
}

/** The rejected-scrap movements an entry, as stored, is responsible for. */
async function movementsFor(activityId: string) {
  const items = await prisma.fettlingActivityItem.findMany({
    where: { activityId },
    select: {
      partsRejected: true,
      reworkQty: true,
      rejectedWeight: true,
      runnerRaiserWeight: true,
      routeStepId: true,
      grade: { select: { name: true } },
      part: {
        select: {
          weightPerPiece: true,
          pouringWeight: true,
          alloyGrade: true,
          // Where the gating comes off, so a line with no weighed figure
          // falls back to what the casting actually weighs at its station
          routeSteps: {
            orderBy: { sequence: "asc" },
            select: {
              id: true,
              sequence: true,
              activityType: { select: { cutsRunnerRaiser: true } },
            },
          },
        },
      },
    },
  });
  return fettlingScrapMovements(
    items.map((i) => ({
      ...i,
      gatingStillOn: gatingOnAt(i.routeStepId, i.part.routeSteps),
    }))
  );
}

/**
 * Moves stock by `deltas` and writes a log line for each.
 *
 * Refuses before writing anything if a line would go negative - scrap booked
 * in from fettling may since have been re-melted into a heat, so taking it
 * back out is not always possible.
 */
async function applyScrapDeltas(
  tx: Prisma.TransactionClient,
  deltas: Map<AluminumType, number>,
  note: string,
  activityId: string,
  userId: string
): Promise<string | null> {
  for (const [type, delta] of deltas) {
    const stock = await tx.inventory.findUnique({ where: { type } });
    const prevQty = stock?.quantity ?? 0;

    if (prevQty + delta < 0) {
      return `That change needs ${formatWeight(-delta)} of ${materialLabel(type)} to come back out of stock, but only ${formatWeight(prevQty)} is there - some has already been re-melted.`;
    }

    await tx.inventory.upsert({
      where: { type },
      update: { quantity: { increment: delta }, lastUpdated: new Date() },
      create: { type, quantity: Math.max(0, delta) },
    });

    await tx.inventoryLog.create({
      data: {
        type,
        action: delta > 0 ? "ADD" : "ADJUST",
        quantity: delta,
        previousQty: prevQty,
        newQty: prevQty + delta,
        reference: "Fettling",
        referenceId: activityId,
        notes: note,
        createdBy: userId,
      },
    });
  }
  return null;
}

/** Activity types are rows now, so validity is a lookup rather than an enum. */
async function activityTypeExists(id: string): Promise<boolean> {
  const type = await prisma.activityType.findUnique({ where: { id } });
  return Boolean(type?.isActive);
}

// GET - List activities, filtered by date range / employee / operation
export async function GET(request: NextRequest) {
  try {
    const session = await getSession();
    if (!session) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    
    if (!canRead(session, "fettling")) {
      return NextResponse.json(
        { error: "You do not have access to this data" },
        { status: 403 }
      );
    }
const { searchParams } = new URL(request.url);
    const from = searchParams.get("from");
    const to = searchParams.get("to");
    const employeeId = searchParams.get("employeeId");
    const activityTypeId = searchParams.get("activityTypeId");

    /*
     * One entry by id.
     *
     * The shop-floor page shows a piece movement and needs the entry behind
     * it to offer a correction. It asks for that one entry rather than a
     * day's worth and filtering in the browser.
     */
    const id = searchParams.get("id");
    if (id) {
      const one = await prisma.fettlingActivity.findUnique({
        where: { id },
        include: {
          employee: { select: { id: true, name: true, employeeCode: true } },
          activityType: { select: { id: true, name: true } },
          items: {
            include: {
              part: {
                select: {
                  id: true,
                  name: true,
                  partCode: true,
                  weightPerPiece: true,
                  routeSteps: {
                    orderBy: { sequence: "asc" },
                    select: {
                      id: true,
                      sequence: true,
                      activityTypeId: true,
                      activityType: { select: { id: true, name: true } },
                    },
                  },
                },
              },
            },
          },
          user: { select: { name: true } },
        },
      });
      if (!one) {
        return NextResponse.json({ error: "Entry not found" }, { status: 404 });
      }
      return NextResponse.json({
        success: true,
        data: one,
        // Whether THIS person may correct it, so the browser does not offer a
        // button the server will refuse
        editable: canEditSheetForDate(session, one.date),
      });
    }

    const where: Prisma.FettlingActivityWhereInput = {};

    if (from || to) {
      const gte = from ? parseDateOnly(from) : null;
      const lte = to ? parseDateOnly(to) : null;
      where.date = {
        ...(gte ? { gte } : {}),
        ...(lte ? { lte } : {}),
      };
    }
    if (employeeId) where.employeeId = employeeId;
    if (activityTypeId) {
      where.activityTypeId = activityTypeId;
    }

    const activities = await prisma.fettlingActivity.findMany({
      where,
      orderBy: [{ date: "desc" }, { createdAt: "desc" }],
      include: {
        employee: { select: { id: true, name: true, employeeCode: true } },
        activityType: { select: { id: true, name: true } },
        items: {
          include: {
            part: {
              select: { id: true, name: true, partCode: true, weightPerPiece: true },
            },
          },
        },
        user: { select: { name: true } },
      },
    });

    // Totals for the filtered window, grouped by activity and by employee
    const activityTotals = new Map<
      string,
      {
        activityTypeId: string;
        name: string;
        parts: number;
        rejected: number;
        entries: number;
      }
    >();
    for (const a of activities) {
      const current = activityTotals.get(a.activityTypeId) ?? {
        activityTypeId: a.activityTypeId,
        name: a.activityType.name,
        parts: 0,
        rejected: 0,
        entries: 0,
      };
      current.parts += a.partsCompleted;
      current.rejected += a.partsRejected;
      current.entries += 1;
      activityTotals.set(a.activityTypeId, current);
    }
    const byActivity = [...activityTotals.values()];

    const employeeTotals = new Map<
      string,
      {
        employeeId: string;
        name: string;
        employeeCode: string;
        parts: number;
        rejected: number;
        entries: number;
      }
    >();
    for (const a of activities) {
      const current = employeeTotals.get(a.employeeId) ?? {
        employeeId: a.employeeId,
        name: a.employee.name,
        employeeCode: a.employee.employeeCode,
        parts: 0,
        rejected: 0,
        entries: 0,
      };
      current.parts += a.partsCompleted;
      current.rejected += a.partsRejected;
      current.entries += 1;
      employeeTotals.set(a.employeeId, current);
    }

    return NextResponse.json({
      success: true,
      data: activities,
      summary: {
        totalParts: activities.reduce((sum, a) => sum + a.partsCompleted, 0),
        totalRejected: activities.reduce((sum, a) => sum + a.partsRejected, 0),
        totalAccepted: activities.reduce(
          (sum, a) => sum + (a.partsCompleted - a.partsRejected),
          0
        ),
        totalEntries: activities.length,
        byActivity,
        byEmployee: [...employeeTotals.values()].sort((a, b) => b.parts - a.parts),
      },
    });
  } catch (error) {
    console.error("Error fetching fettling activities:", error);
    return NextResponse.json(
      { error: "Failed to fetch fettling activities" },
      { status: 500 }
    );
  }
}

// POST - Record a day's output for an employee
export async function POST(request: NextRequest) {
  try {
    const session = await getSession();
    if (!session) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }
    
    if (!canWrite(session, "fettling")) {
      return NextResponse.json(
        { error: "You do not have permission to change this data" },
        { status: 403 }
      );
    }
if (!canRecordFettlingActivity(session)) {
      return NextResponse.json(
        { error: "Only an admin or fettling manager can record activity" },
        { status: 403 }
      );
    }

    const body = await request.json();
    const { employeeId, activityTypeId: bodyActivityTypeId, date, items, notes } = body;

    if (!employeeId || !bodyActivityTypeId || !date) {
      return NextResponse.json(
        { error: "Employee, activity and date are required" },
        { status: 400 }
      );
    }

    if (!(await activityTypeExists(bodyActivityTypeId))) {
      return NextResponse.json(
        { error: "Activity not found or inactive" },
        { status: 400 }
      );
    }

    const workDate = parseDateOnly(String(date));
    if (!workDate) {
      return NextResponse.json(
        { error: "Date must be in YYYY-MM-DD format" },
        { status: 400 }
      );
    }

    if (!canEditSheetForDate(session, workDate)) {
      return NextResponse.json({ error: SHEET_LOCKED_MESSAGE }, { status: 403 });
    }

    const parsed = await normaliseItems(items, bodyActivityTypeId);
    if (!parsed.ok) {
      return NextResponse.json({ error: parsed.error }, { status: 400 });
    }

    const employee = await prisma.employee.findUnique({ where: { id: employeeId } });
    if (!employee) {
      return NextResponse.json({ error: "Employee not found" }, { status: 404 });
    }
    if (!employee.isActive) {
      return NextResponse.json(
        { error: "Cannot record activity for an inactive employee" },
        { status: 400 }
      );
    }

    /*
     * One record per employee per day per ACTIVITY.
     *
     * A man may cut risers in the morning and fettle in the afternoon, and
     * both counts belong to him - so a second entry for the same day is only
     * a clash when it is the same job. This used to refuse any second entry,
     * which meant the afternoon's work was either lost or typed over the
     * morning's.
     */
    /*
     * A second entry for the same station on the same day is allowed.
     *
     * It used to be refused as a duplicate, which was right until repair
     * existed: a casting rejected at riser cutting comes back from the
     * welding bench to riser cutting, so the same man cuts risers on the
     * same part twice in a day - the second pass on pieces that were not
     * work when he made the first entry.
     *
     * Nothing is lost by allowing it. The piece ledger is the real guard: an
     * entry can only move pieces actually standing at its station, so a
     * duplicate typed by mistake is refused for want of pieces.
     */

    // A rejected casting is scrap metal, so the entry and the stock movement
    // are one act - either both land or neither does
    const activity = await prisma.$transaction(async (tx) => {
      const created = await tx.fettlingActivity.create({
        data: {
          employeeId,
          activityTypeId: bodyActivityTypeId,
          date: workDate,
          partsCompleted: parsed.completed,
          partsRejected: parsed.rejected,
          items: { create: itemColumns(parsed.items) },
          notes: notes?.trim() || null,
          recordedBy: session.id,
        },
        include: {
          employee: { select: { id: true, name: true, employeeCode: true } },
          activityType: { select: { id: true, name: true } },
          items: {
            include: {
              part: {
                select: { id: true, name: true, partCode: true, weightPerPiece: true },
              },
            },
          },
          user: { select: { name: true } },
        },
      });

      const moves = fettlingScrapMovements(
        parsed.items.map((i) => ({
          partsRejected: i.partsRejected,
          reworkQty: i.reworkQty,
          rejectedWeight: i.rejectedWeight,
          runnerRaiserWeight: i.runnerRaiserWeight,
          gatingStillOn: gatingOnAt(
            i.routeStepId,
            parsed.routeCuts.get(i.partId) ?? []
          ),
          grade: i.gradeId ? { name: parsed.gradeNames.get(i.gradeId)! } : null,
          part: parsed.parts.get(i.partId)!,
        }))
      );

      const failure = await applyScrapDeltas(
        tx,
        moves,
        `Rejected at fettling - ${employee.name}, ${toDateOnlyString(workDate)}`,
        created.id,
        session.id
      );
      if (failure) throw new MovementRefused(failure);

      /*
       * The pieces move along the route.
       *
       * This is the whole point of the entry: the same castings leave this
       * station and arrive at the next one. They are not new pieces, which is
       * what the old count-them-up approach assumed, and why ten castings
       * through two stations read as twenty parts.
       */
      const processNames = await processNamesFor(parsed.routes);
      const pieceRefusal = await applyStageMoves(
        tx,
        fettlingMoves(parsed.items, parsed.routes),
        {
          reference: "FETTLING",
          referenceId: created.id,
          notes: `${employee.name}, ${toDateOnlyString(workDate)}`,
          userId: session.id,
          describe: (partId, stageKey) =>
            describeStage(stageKey, parsed.routes.get(partId) ?? [], processNames),
          partLabel: (partId) => parsed.partCodes.get(partId) ?? "that part",
        }
      );
      if (pieceRefusal) throw new MovementRefused(pieceRefusal);

      return created;
    });

    return NextResponse.json({ success: true, data: activity }, { status: 201 });
  } catch (error) {
    if (error instanceof MovementRefused) {
      return NextResponse.json({ error: error.message }, { status: 400 });
    }
    console.error("Error recording fettling activity:", error);
    return NextResponse.json(
      { error: "Failed to record fettling activity" },
      { status: 500 }
    );
  }
}

// PUT - Amend a recorded activity
export async function PUT(request: NextRequest) {
  try {
    const session = await getSession();
    if (!session) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }
    
    if (!canWrite(session, "fettling")) {
      return NextResponse.json(
        { error: "You do not have permission to change this data" },
        { status: 403 }
      );
    }
if (!canRecordFettlingActivity(session)) {
      return NextResponse.json(
        { error: "Only an admin or fettling manager can amend activity" },
        { status: 403 }
      );
    }

    const body = await request.json();
    const {
      id,
      activityTypeId: putActivityTypeId,
      employeeId: putEmployeeId,
      date,
      items,
      notes,
    } = body;

    if (!id) {
      return NextResponse.json({ error: "Activity ID is required" }, { status: 400 });
    }

    const existing = await prisma.fettlingActivity.findUnique({ where: { id } });
    if (!existing) {
      return NextResponse.json({ error: "Activity not found" }, { status: 404 });
    }

    if (
      putActivityTypeId !== undefined &&
      !(await activityTypeExists(putActivityTypeId))
    ) {
      return NextResponse.json(
        { error: "Activity not found or inactive" },
        { status: 400 }
      );
    }

    /*
     * Moving an entry to another employee.
     *
     * A sheet filled in at the end of a shift gets the wrong name on it often
     * enough that the only fix was to delete the entry and retype it - which
     * reverses every piece movement and books the scrap again, for what is
     * really a change of label. The pieces and the scrap belong to the parts
     * and the stations, not to whose name is on the row, so moving it touches
     * neither.
     *
     * Checked the same way the create path checks it: the employee must exist
     * and must still be active, rather than trusting an id from the browser.
     */
    let employeeId: string | undefined;
    if (putEmployeeId !== undefined && putEmployeeId !== existing.employeeId) {
      if (!putEmployeeId) {
        return NextResponse.json(
          { error: "An entry has to belong to an employee" },
          { status: 400 }
        );
      }
      const moveTo = await prisma.employee.findUnique({
        where: { id: String(putEmployeeId) },
        select: { id: true, name: true, isActive: true },
      });
      if (!moveTo) {
        return NextResponse.json({ error: "Employee not found" }, { status: 404 });
      }
      if (!moveTo.isActive) {
        return NextResponse.json(
          { error: `${moveTo.name} is no longer active` },
          { status: 400 }
        );
      }
      employeeId = moveTo.id;
    }

    let workDate: Date | undefined;
    if (date !== undefined) {
      const parsedDate = parseDateOnly(String(date));
      if (!parsedDate) {
        return NextResponse.json(
          { error: "Date must be in YYYY-MM-DD format" },
          { status: 400 }
        );
      }
      workDate = parsedDate;
    }

    // Both the day being amended and the day it would move to must be editable
    if (!canEditSheetForDate(session, existing.date)) {
      return NextResponse.json({ error: SHEET_LOCKED_MESSAGE }, { status: 403 });
    }
    if (workDate && !canEditSheetForDate(session, workDate)) {
      return NextResponse.json({ error: SHEET_LOCKED_MESSAGE }, { status: 403 });
    }

    /*
     * Moving an entry onto a job the employee already did that day is fine.
     *
     * This used to be refused, because the unique index would have raised a
     * constraint error that surfaced as a bare "Failed to update". The index
     * is gone - a man may work the same station twice in a day, which is what
     * repair makes routine - so there is nothing left to collide with.
     */

    // The lines are replaced wholesale when they are sent. Patching them
    // individually would need a per-line id in the payload for no gain - the
    // form always holds the whole day's work anyway.
    let parsed: Awaited<ReturnType<typeof normaliseItems>> | null = null;
    if (items !== undefined) {
      // The process may be changing in the same edit; the lines belong to
      // whichever one the day is being saved as
      parsed = await normaliseItems(
        items,
        putActivityTypeId ?? existing.activityTypeId
      );
      if (!parsed.ok) {
        return NextResponse.json({ error: parsed.error }, { status: 400 });
      }
    }

    const updated = await prisma.$transaction(async (tx) => {
      // What the entry was responsible for before it changed - both the scrap
      // it booked and the pieces it moved
      const before = await movementsFor(id);
      const piecesBefore = await pieceMovementsFor(id);

      const result = await tx.fettlingActivity.update({
        where: { id },
        data: {
          ...(putActivityTypeId !== undefined ? { activityTypeId: putActivityTypeId } : {}),
          ...(employeeId !== undefined ? { employeeId } : {}),
          ...(workDate !== undefined ? { date: workDate } : {}),
          ...(parsed?.ok
            ? {
                partsCompleted: parsed.completed,
                partsRejected: parsed.rejected,
                items: { deleteMany: {}, create: itemColumns(parsed.items) },
              }
            : {}),
          ...(notes !== undefined ? { notes: notes?.trim() || null } : {}),
        },
        include: {
          employee: { select: { id: true, name: true, employeeCode: true } },
          activityType: { select: { id: true, name: true } },
          items: {
            include: {
              part: {
                select: { id: true, name: true, partCode: true, weightPerPiece: true },
              },
            },
          },
          user: { select: { name: true } },
        },
      });

      // Only the difference moves. A correction that leaves the rejects alone
      // writes nothing at all.
      if (parsed?.ok) {
        const after = fettlingScrapMovements(
          parsed.items.map((i) => ({
            partsRejected: i.partsRejected,
            reworkQty: i.reworkQty,
            rejectedWeight: i.rejectedWeight,
            runnerRaiserWeight: i.runnerRaiserWeight,
            gatingStillOn: gatingOnAt(
              i.routeStepId,
              parsed.routeCuts.get(i.partId) ?? []
            ),
            grade: i.gradeId ? { name: parsed.gradeNames.get(i.gradeId)! } : null,
            part: parsed.parts.get(i.partId)!,
          }))
        );

        const failure = await applyScrapDeltas(
          tx,
          scrapDelta(before, after),
          `Corrected at fettling - ${result.employee.name}, ${toDateOnlyString(result.date)}`,
          id,
          session.id
        );
        if (failure) throw new MovementRefused(failure);

        /*
         * Only the change in pieces is applied.
         *
         * Correcting 10 down to 6 hands 4 back to this station and takes 4 off
         * the next one - and is refused if that station has already worked
         * them, because those pieces are past the point where this entry can
         * speak for them.
         */
        const piecesAfter = fettlingMoves(parsed.items, parsed.routes);
        const routes = new Map([...piecesBefore.routes, ...parsed.routes]);
        const processNames = await processNamesFor(routes);

        const pieceRefusal = await applyStageMoves(
          tx,
          stageDelta(piecesBefore.moves, piecesAfter),
          {
            reference: "FETTLING",
            referenceId: id,
            notes: `Corrected - ${result.employee.name}, ${toDateOnlyString(result.date)}`,
            userId: session.id,
            describe: (partId, stageKey) =>
              describeStage(stageKey, routes.get(partId) ?? [], processNames),
            partLabel: (partId) => parsed.partCodes.get(partId) ?? "that part",
          }
        );
        if (pieceRefusal) throw new MovementRefused(pieceRefusal);
      }

      return result;
    });

    return NextResponse.json({ success: true, data: updated });
  } catch (error) {
    // A refusal carries its own reason - something the operator can act on,
    // not a server fault. Matching on the message text used to be how this
    // was told apart; the error type says it outright now.
    if (error instanceof MovementRefused) {
      return NextResponse.json({ error: error.message }, { status: 400 });
    }
    console.error("Error updating fettling activity:", error);
    return NextResponse.json(
      { error: "Failed to update fettling activity" },
      { status: 500 }
    );
  }
}

// DELETE - Remove a recorded activity
export async function DELETE(request: NextRequest) {
  try {
    const session = await getSession();
    if (!session) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }
    
    if (!canWrite(session, "fettling")) {
      return NextResponse.json(
        { error: "You do not have permission to change this data" },
        { status: 403 }
      );
    }
if (!canRecordFettlingActivity(session)) {
      return NextResponse.json(
        { error: "Only an admin or fettling manager can delete activity" },
        { status: 403 }
      );
    }

    const { searchParams } = new URL(request.url);
    const id = searchParams.get("id");
    if (!id) {
      return NextResponse.json({ error: "Activity ID is required" }, { status: 400 });
    }

    const existing = await prisma.fettlingActivity.findUnique({ where: { id } });
    if (!existing) {
      return NextResponse.json({ error: "Activity not found" }, { status: 404 });
    }

    if (!canEditSheetForDate(session, existing.date)) {
      return NextResponse.json({ error: SHEET_LOCKED_MESSAGE }, { status: 403 });
    }

    await prisma.$transaction(async (tx) => {
      // The scrap this entry booked in has to come back out. Reversing before
      // the delete, because the items are what say how much.
      const before = await movementsFor(id);
      const reversal = new Map(
        [...before].map(([type, amount]) => [type, -amount] as const)
      );
      const piecesBefore = await pieceMovementsFor(id);

      const employee = await tx.employee.findUnique({
        where: { id: existing.employeeId },
        select: { name: true },
      });

      const failure = await applyScrapDeltas(
        tx,
        reversal,
        `Reversed - fettling entry for ${employee?.name ?? "an employee"} on ${toDateOnlyString(existing.date)} was deleted`,
        id,
        session.id
      );
      if (failure) throw new MovementRefused(failure);

      // The pieces go back to the station they were taken from. Refused if the
      // next station has already worked them - undoing this entry would then
      // be claiming pieces that have moved on.
      const processNames = await processNamesFor(piecesBefore.routes);
      const partCodes = new Map(
        (
          await tx.part.findMany({
            where: { id: { in: [...piecesBefore.routes.keys()] } },
            select: { id: true, partCode: true },
          })
        ).map((p) => [p.id, p.partCode])
      );

      const pieceRefusal = await applyStageMoves(
        tx,
        reverseMoves(piecesBefore.moves),
        {
          reference: "FETTLING",
          referenceId: id,
          notes: `Reversed - entry deleted`,
          userId: session.id,
          describe: (partId, stageKey) =>
            describeStage(stageKey, piecesBefore.routes.get(partId) ?? [], processNames),
          partLabel: (partId) => partCodes.get(partId) ?? "that part",
        }
      );
      if (pieceRefusal) throw new MovementRefused(pieceRefusal);

      await tx.fettlingActivity.delete({ where: { id } });
    });

    return NextResponse.json({ success: true });
  } catch (error) {
    if (error instanceof MovementRefused) {
      return NextResponse.json({ error: error.message }, { status: 400 });
    }
    console.error("Error deleting fettling activity:", error);
    return NextResponse.json(
      { error: "Failed to delete fettling activity" },
      { status: 500 }
    );
  }
}
