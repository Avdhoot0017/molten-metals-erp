import type { SessionUser, AluminumType } from "@/types";
import { scrapLineFor } from "@/lib/ingot";
import { meltWeightOf } from "@/lib/parts";
import { canWrite } from "@/lib/permissions";

/**
 * Parses a YYYY-MM-DD string into a UTC-midnight Date.
 * FettlingActivity.date is a DATE column, so anchoring at UTC keeps the stored
 * day from shifting with the server's timezone.
 */
export function parseDateOnly(value: string): Date | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) return null;
  const date = new Date(
    Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]))
  );
  return Number.isNaN(date.getTime()) ? null : date;
}

/** Today at UTC midnight, matching how activity dates are stored. */
export function todayUtc(): Date {
  const now = new Date();
  return new Date(Date.UTC(now.getFullYear(), now.getMonth(), now.getDate()));
}

/** Formats a Date as YYYY-MM-DD using its UTC parts. */
export function toDateOnlyString(date: Date): string {
  return date.toISOString().slice(0, 10);
}

/**
 * How far back a manager may still enter or correct a day: today, and the day
 * before it.
 *
 * A shift often gets written up the next morning, so locking at midnight would
 * make yesterday's real work unrecordable. Beyond that the numbers have been
 * reported on, and changing them becomes a correction rather than data entry.
 */
export const EDIT_WINDOW_DAYS = 1;

/**
 * Whether this person may enter or amend the sheet for a given day.
 *
 * Who may edit at all comes from the permission matrix, so it follows the role
 * definitions rather than a second list here. WHEN they may edit is the extra
 * rule: an admin has no window, everyone else has today and yesterday.
 */
export function canEditSheetForDate(
  user: SessionUser | null,
  date: Date
): boolean {
  if (!user) return false;
  if (!canWrite(user, "fettling")) return false;
  if (user.role === "ADMIN") return true;

  const daysAgo = (todayUtc().getTime() - date.getTime()) / 86_400_000;
  // A day in the future is not editable either - it has not happened yet
  return daysAgo >= 0 && daysAgo <= EDIT_WINDOW_DAYS;
}

/** Human-readable reason a sheet is locked, for API error messages. */
export const SHEET_LOCKED_MESSAGE =
  "This date is locked. You can only record today and yesterday - ask an admin to change an older day.";

/**
 * What a line's rejected castings weigh, in grams.
 *
 * A weighed figure wins when there is one: the bench scale knows things the
 * count does not, like a casting rejected as a part-filled pour.
 *
 * With no weight given it falls back to the count times what one casting is
 * worth on its way to the furnace - which is NOT always the finished part's
 * weight. A casting keeps its gating until riser cutting, so one turned down
 * at decoring is a whole mould-full; booking it as the finished casting left
 * the runner out of the scrap entirely. `gatingStillOn` is the caller's
 * reading of the route and defaults to false, so a caller that cannot say
 * keeps the weight this always returned. See meltWeightOf in lib/parts.ts.
 */
export function rejectedScrapWeight(item: {
  partsRejected: number;
  reworkQty?: number;
  rejectedWeight?: number | null;
  /** True while riser cutting is still ahead of the station being recorded. */
  gatingStillOn?: boolean;
  part: { weightPerPiece: number; pouringWeight?: number | null };
}): number {
  // A deliberate 0 is meaningful - the rejects were scrapped elsewhere - so
  // only null and undefined fall through to the calculation
  if (item.rejectedWeight !== null && item.rejectedWeight !== undefined) {
    return item.rejectedWeight;
  }
  // Only the pieces that actually go into the furnace are scrap metal. One
  // sent to the welding bench is still a casting, and booking it as scrap
  // would put metal in stock that never went back in the melt.
  return (
    meltedFrom(item) *
    meltWeightOf(
      {
        weightPerPiece: item.part.weightPerPiece,
        pouringWeight: item.part.pouringWeight ?? null,
      },
      item.gatingStillOn ?? false
    )
  );
}

/** How many of a line's rejects go to the melt rather than the repair bench. */
export function meltedFrom(item: {
  partsRejected: number;
  reworkQty?: number;
}): number {
  return Math.max(0, item.partsRejected - (item.reworkQty ?? 0));
}

/**
 * The scrap a day's fettling put into stock.
 *
 * Two kinds of it. A casting rejected at fettling is scrap metal, not just a
 * number: two rejected pieces of a 1.2 kg part are 2.4 kg that has to appear
 * somewhere. And the runner & riser cut off at riser cutting is scrap too -
 * weighed on this shop's scale, because this is where it comes off the
 * casting. It used to be asked for when a production batch was closed, which
 * asked the furnace for a weight that does not exist until the fettling shop
 * has had the castings.
 * The alloy comes from the HEAT the castings were poured from, not from the
 * part. A drawing does specify an alloy, and the grade used to be read off the
 * part master for that reason - but the furnace is what decides what the metal
 * actually is. An LM6 part poured out of an LM9 heat yields LM9 runner, and
 * booking it to LM6 put the next heat that re-melted it out of spec. So each
 * line carries the grade it was booked under, and the part master is only the
 * fallback for lines recorded before that was true.
 *
 * Returned as a net weight per material line, so an edit is the difference
 * between what the entry used to be responsible for and what it is now. That
 * is the same shape production amendments use, and it handles a changed count,
 * a changed weight, a changed part, and all of them at once without special
 * cases.
 */
/** The grade a line's scrap belongs to: the heat's, or the part's if unknown. */
export function scrapGradeOf(item: {
  grade?: { name: string } | null;
  gradeId?: string | null;
  part: { alloyGrade: string };
}): string {
  return item.grade?.name ?? item.part.alloyGrade;
}

export function fettlingScrapMovements(
  items: Array<{
    partsRejected: number;
    reworkQty?: number;
    rejectedWeight?: number | null;
    /** True while riser cutting is still ahead of the station recorded. */
    gatingStillOn?: boolean;
    /** The runner & riser cut off this line's castings, weighed. */
    runnerRaiserWeight?: number | null;
    /**
     * The grade this line was booked under. Null on every line recorded
     * before the column existed, and then the part master stands in - which
     * is what those lines actually went to, so their stock stays put.
     */
    grade?: { name: string } | null;
    part: {
      weightPerPiece: number;
      pouringWeight?: number | null;
      alloyGrade: string;
    };
  }>
): Map<AluminumType, number> {
  const moves = new Map<AluminumType, number>();
  const add = (form: "REJECTED_PART" | "RUNNER_RAISER", grade: string, weight: number) => {
    if (weight <= 0) return;
    /*
     * One line per form and grade normally; the single pooled line when the
     * grade is SCRAP0. Read from the grade the LINE was booked under, which
     * is stored, so an edit or a delete reverses whatever it originally hit -
     * the pooling switch is never consulted here.
     */
    const type = scrapLineFor(form, grade);
    moves.set(type, (moves.get(type) ?? 0) + weight);
  };

  for (const item of items) {
    const grade = scrapGradeOf(item);

    // Rejected castings that went into the furnace, not onto a repair bench
    if (meltedFrom(item) > 0) {
      add("REJECTED_PART", grade, rejectedScrapWeight(item));
    }

    /*
     * The runner & riser, which has nothing to do with the rejects.
     *
     * It comes off every casting that passes through riser cutting, good or
     * bad, so it is booked whatever the line's reject count is - the two were
     * briefly in the same branch here, which would have silently thrown away
     * the runner weight of a clean day's work.
     */
    add("RUNNER_RAISER", grade, item.runnerRaiserWeight ?? 0);
  }

  return moves;
}

/**
 * What has to move to get from one set of scrap movements to another.
 *
 * Only lines that actually change are returned, so an edit that leaves the
 * rejects alone writes nothing at all.
 */
export function scrapDelta(
  before: Map<AluminumType, number>,
  after: Map<AluminumType, number>
): Map<AluminumType, number> {
  const deltas = new Map<AluminumType, number>();
  for (const type of new Set([...before.keys(), ...after.keys()])) {
    const delta = (after.get(type) ?? 0) - (before.get(type) ?? 0);
    if (delta !== 0) deltas.set(type, delta);
  }
  return deltas;
}
