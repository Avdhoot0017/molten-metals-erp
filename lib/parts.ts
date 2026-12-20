/**
 * Casting weights.
 *
 * A part is poured with its gating system attached - runners, risers, feeders -
 * which is cut off once the casting has solidified. So two weights describe a
 * part: what the mould takes, and what the customer receives. The scrap is the
 * difference, and is therefore never stored: it is worked out here, from one
 * place, so no screen can show a figure that disagrees with the two it comes
 * from.
 *
 * All weights are in grams, the unit the database stores. lib/units.ts converts
 * to and from the kg an operator types.
 */

/** The weights any caller needs to work out a part's scrap. */
export interface CastingWeights {
  weightPerPiece: number;
  /** Null for a part recorded before pouring weights were tracked. */
  pouringWeight: number | null;
}

/**
 * Gating cut off one casting, in grams.
 *
 * Null - not zero - when the pouring weight has not been recorded. The
 * difference matters: zero would claim the mould takes exactly the casting's
 * weight and no scrap comes back, which is never true of a real part. Callers
 * should show nothing rather than a figure they do not have.
 */
export function expectedScrapOf(part: CastingWeights): number | null {
  if (!part.pouringWeight) return null;
  // Guards against a part whose weights were entered the wrong way round
  const scrap = part.pouringWeight - part.weightPerPiece;
  return scrap > 0 ? scrap : null;
}

/**
 * What one rejected casting weighs when it goes into the furnace.
 *
 * Not simply the finished part's weight, which is what it was. A casting
 * carries its gating until riser cutting takes it off, so a piece turned down
 * at decoring goes to the melt as the whole mould-full - runner and all - and
 * weighing it as the finished casting understated the scrap by the entire
 * gating system. On a part poured at 2.30 kg and finished at 1.60, that is
 * 0.70 kg a casting unaccounted for.
 *
 * Once the runner HAS been cut off, the gating has already been weighed and
 * booked as runner & riser stock on its own line. Counting it again inside
 * the melt weight would book the same metal twice, so from that station on a
 * rejected casting is worth just the casting.
 *
 * `gatingStillOn` is the caller's reading of the route: true when riser
 * cutting comes AFTER the station being recorded, so the runner has not been
 * taken off yet. It defaults to false - the finished weight, which is what
 * this always did - so a caller that cannot read the route keeps the old
 * answer rather than silently restating stock.
 *
 * Falls back to the finished weight when no pouring weight was ever recorded,
 * because a part with one weight is all that part can tell anyone.
 */
export function meltWeightOf(
  part: CastingWeights,
  gatingStillOn = false
): number {
  if (!gatingStillOn) return part.weightPerPiece;
  return part.pouringWeight && part.pouringWeight > part.weightPerPiece
    ? part.pouringWeight
    : part.weightPerPiece;
}

/**
 * A part whose route is known well enough to say who judges its rejects.
 *
 * Deliberately structural rather than a Prisma type: the production screen
 * reads this off /api/parts, the production API reads it off its own query,
 * and both have to reach the same answer.
 */
export interface RoutedPart {
  routeSteps: Array<{ activityType: { judgesRejects: boolean } }>;
}

/**
 * True when this part is judged in the fettling shop rather than at the
 * furnace - that is, its route passes through decoring (or whatever else is
 * ticked as deciding whether a casting is good).
 *
 * A part with no route at all is NOT judged in the shop: nothing downstream
 * exists to find its rejects, so they are counted and weighed as the castings
 * come off, which is how every part behaved before this existed.
 */
export function isJudgedInFettling(part: RoutedPart): boolean {
  return part.routeSteps.some((step) => step.activityType.judgesRejects);
}

/**
 * Who owns the rejected-part weight for a whole batch.
 *
 * A heat pours several parts and carries ONE rejected-part figure, so the
 * question has to be answered for the batch rather than per line. The answer
 * is "the fettling shop" as soon as ANY part in it is decored: those castings
 * cannot be judged until the shop has had them, so the figure cannot be
 * complete before then. Only when nothing in the heat is decored does the
 * whole figure belong to the production manager.
 */
export function rejectsJudgedInFettling(parts: RoutedPart[]): boolean {
  return parts.some(isJudgedInFettling);
}
