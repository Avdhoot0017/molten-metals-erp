import type { Prisma, StageKind } from "@prisma/client";

/**
 * Moving pieces through the shop.
 *
 * The rule the whole thing rests on: a station's entry MOVES pieces, it does
 * not create them. Ten castings fettled and then decored are ten pieces at
 * decoring, not twenty parts in stock - which is exactly what the system used
 * to report, because it summed each station's output as if it were new.
 *
 * So every operation here is expressed as a set of deltas that sum to zero
 * across the stages, or to a deliberate exit (scrapped to the melt). Nothing
 * adds pieces except casting, and nothing removes them except scrapping.
 *
 * Counts are whole pieces - integers throughout. There is no such thing as
 * half a casting.
 */

/** Finished stock: through the whole route, counted once. */
export const READY_STAGE = "READY";

/** Pieces queued at a station, waiting to be worked. */
export function waitingKey(routeStepId: string): string {
  return `STEP:${routeStepId}`;
}

/** Pieces that failed at a station and went for repair rather than the melt. */
export function reworkKey(routeStepId: string): string {
  return `REWORK:${routeStepId}`;
}

/**
 * Castings rejected at the furnace that still need this station's work.
 *
 * A cored casting cannot go into the furnace with its sand still in it, and
 * nobody can weigh it honestly either, so a reject queues at decoring exactly
 * as a good casting does - in a pile of its own, because the two are going to
 * different places. Nothing leaving this pile moves on down the route.
 */
export function rejectKey(routeStepId: string): string {
  return `REJECT:${routeStepId}`;
}

/** The structured columns that go with a stage key, for querying and display. */
export function stageColumns(stageKey: string): {
  kind: StageKind;
  routeStepId: string | null;
} {
  if (stageKey === READY_STAGE) return { kind: "READY", routeStepId: null };
  if (stageKey.startsWith("REWORK:")) {
    return { kind: "REWORK", routeStepId: stageKey.slice(7) };
  }
  if (stageKey.startsWith("REJECT:")) {
    return { kind: "REJECT", routeStepId: stageKey.slice(7) };
  }
  return { kind: "WAITING", routeStepId: stageKey.slice(5) };
}

/** An ordered route, as the movement helpers need it. */
export interface RouteStepRef {
  id: string;
  sequence: number;
  activityTypeId: string;
  /**
   * True when this is the station that decides whether a casting is good -
   * decoring, normally. See ActivityType.judgesRejects.
   *
   * Optional because most callers do not care: it matters only when a batch
   * lands its castings, which is the one moment the REJECT pile is created.
   * Absent reads as false, which is how every route behaved before it existed.
   */
  judgesRejects?: boolean;
}

/**
 * The station on this route that judges castings, if any.
 *
 * There is at most one that matters: the first. A part cannot be judged twice
 * in one pass, and the earliest judging station is where its rejects are
 * found - everything after it works on castings that have already passed.
 */
export function judgingStep(route: RouteStepRef[]): RouteStepRef | null {
  return route.find((step) => step.judgesRejects) ?? null;
}

/**
 * Where pieces go when they leave a station having passed.
 *
 * The next station, or finished stock if this was the last one. A part with no
 * route at all never reaches here - its castings go straight to READY, because
 * there is no work defined to do to them.
 */
export function nextStageAfter(
  route: RouteStepRef[],
  stepId: string
): string {
  const index = route.findIndex((s) => s.id === stepId);
  const next = route[index + 1];
  return next ? waitingKey(next.id) : READY_STAGE;
}

/**
 * Where a batch's good castings land.
 *
 * The first station of the route, or straight into finished stock for a part
 * with no route - nothing has been defined to do to it, so it is done.
 */
export function entryStage(route: RouteStepRef[]): string {
  return route.length > 0 ? waitingKey(route[0].id) : READY_STAGE;
}

/** A movement map: stage key to signed piece count, per part. */
export type StageMoves = Map<string, Map<string, number>>;

/** Adds `delta` pieces at `stageKey` for `partId`, dropping it if it cancels out. */
export function addMove(
  moves: StageMoves,
  partId: string,
  stageKey: string,
  delta: number
): void {
  if (delta === 0) return;
  const forPart = moves.get(partId) ?? new Map<string, number>();
  const next = (forPart.get(stageKey) ?? 0) + delta;
  if (next === 0) forPart.delete(stageKey);
  else forPart.set(stageKey, next);
  if (forPart.size === 0) moves.delete(partId);
  else moves.set(partId, forPart);
}

/**
 * What a completed batch puts into the shop.
 *
 * The good castings, at the first station of each part's route - and, for a
 * part that is JUDGED in the shop, its rejected castings too, in their own
 * pile at the judging station.
 *
 * That second half is the difference decoring makes. A casting rejected at the
 * furnace is ordinarily scrap the moment it is counted: it was weighed there
 * and booked to the melt, and it never became a piece on the floor. A CORED
 * casting cannot be. Nobody can melt it with its sand still in it and nobody
 * can weigh it honestly either, so it has to be decored first - the same work,
 * at the same bench, as the good ones get. It queues there in a pile of its
 * own, because what happens next is different: the good ones carry on down the
 * route, these go to the melt.
 *
 * Before this they simply vanished from the piece ledger at the furnace, and
 * the work of decoring them could not be written down at all.
 */
export function productionMoves(
  items: Array<{ partId: string; goodParts: number; rejectedParts?: number }>,
  routes: Map<string, RouteStepRef[]>
): StageMoves {
  const moves: StageMoves = new Map();
  for (const item of items) {
    const route = routes.get(item.partId) ?? [];
    if (item.goodParts > 0) {
      addMove(moves, item.partId, entryStage(route), item.goodParts);
    }

    /*
     * Rejects only become pieces where a station judges them. Everywhere else
     * they were judged at the furnace, booked as metal there, and are not on
     * the floor - which is what this did for every part until now.
     */
    const judges = judgingStep(route);
    if (judges && (item.rejectedParts ?? 0) > 0) {
      addMove(moves, item.partId, rejectKey(judges.id), item.rejectedParts ?? 0);
    }
  }
  return moves;
}

/**
 * One line of a day's work, in any of the three shapes it can take.
 *
 * Route work:  pieces come out of a station's own queue and are passed on.
 * Rework:      pieces come out of a station's REPAIR pile and, if saved, go
 *              back into the route.
 * Reject work: pieces come out of a station's REJECTED-CASTING pile. None of
 *              them rejoin the route - they were rejects before the bench
 *              touched them - so they go to the melt, or to the repair bench
 *              if a weld can save one.
 *
 * Exactly one of routeStepId, reworkFromStepId and rejectFromStepId is set.
 * All three null means the line is not part of the piece flow at all - a part
 * with no route, or an entry recorded before routing existed.
 */
export interface PieceWorkLine {
  partId: string;
  routeStepId: string | null;
  /** The station whose rejects are being repaired, when this is rework. */
  reworkFromStepId?: string | null;
  /**
   * The station whose REJECTED-CASTING pile is being worked, when this line is
   * clearing that pile rather than the station's ordinary queue.
   */
  rejectFromStepId?: string | null;
  /** Where repaired pieces rejoin the route - any step of it. Defaults to
   * the one that rejected them. */
  returnStepId?: string | null;
  partsCompleted: number;
  partsRejected: number;
  /** Of the rejects, how many went for repair rather than the melt. */
  reworkQty?: number;
}

/** How many of a line's rejects actually go into the furnace as scrap. */
export function meltedFrom(line: {
  partsRejected: number;
  reworkQty?: number;
}): number {
  return Math.max(0, line.partsRejected - (line.reworkQty ?? 0));
}

/**
 * What one day of work does to the piece counts.
 *
 * Route work moves pieces out of a station's queue: those that pass go to the
 * next station or to finished stock, those that fail go either to that
 * station's rework queue or out of the flow entirely, to the melt.
 *
 * Rework moves pieces out of a rework queue: those saved rejoin the route at
 * whichever step the bench sends them to, those that cannot be saved go to
 * the melt. A piece can be sent round the loop again on a later day, but
 * not within one entry - that would be a line reworking its own output.
 */
export function fettlingMoves(
  items: PieceWorkLine[],
  routes: Map<string, RouteStepRef[]>
): StageMoves {
  const moves: StageMoves = new Map();

  for (const item of items) {
    if (item.partsCompleted <= 0) continue;
    const route = routes.get(item.partId) ?? [];
    const accepted = Math.max(0, item.partsCompleted - item.partsRejected);

    if (item.reworkFromStepId) {
      // Repairing: out of the rework queue, back into the route if saved
      addMove(moves, item.partId, reworkKey(item.reworkFromStepId), -item.partsCompleted);
      const returnTo = item.returnStepId ?? item.reworkFromStepId;
      addMove(moves, item.partId, waitingKey(returnTo), accepted);
      // What could not be saved goes to the melt, leaving the piece flow
      continue;
    }

    /*
     * Clearing the reject pile: decoring castings that were already turned
     * down at the furnace.
     *
     * Nothing worked here rejoins the route, because nothing here passed -
     * these pieces were rejects before the bench touched them. The work is
     * what makes them meltable, and that is the point of recording it. A piece
     * a weld could still save goes to this station's repair bench instead;
     * the rest leave the piece flow for the furnace.
     */
    if (item.rejectFromStepId) {
      addMove(moves, item.partId, rejectKey(item.rejectFromStepId), -item.partsCompleted);
      addMove(moves, item.partId, reworkKey(item.rejectFromStepId), item.reworkQty ?? 0);
      continue;
    }

    // An entry with no station is not part of the piece flow. Its figures stay
    // in the labour reports and move nothing.
    if (!item.routeStepId) continue;

    // Everything worked leaves the queue, passed or failed
    addMove(moves, item.partId, waitingKey(item.routeStepId), -item.partsCompleted);
    // What passed moves on
    addMove(moves, item.partId, nextStageAfter(route, item.routeStepId), accepted);
    // What failed but is worth saving waits at this station's rework queue
    addMove(moves, item.partId, reworkKey(item.routeStepId), item.reworkQty ?? 0);
    // The remainder goes to the melt and is booked as metal
  }

  return moves;
}

/**
 * The difference between what an entry used to move and what it moves now.
 *
 * Amending is not "undo then redo": redoing would briefly leave the counts
 * wrong, and a concurrent read would see it. Only the change is applied, the
 * same shape the scrap and stock corrections already use.
 */
export function stageDelta(before: StageMoves, after: StageMoves): StageMoves {
  const deltas: StageMoves = new Map();
  const partIds = new Set([...before.keys(), ...after.keys()]);

  for (const partId of partIds) {
    const b = before.get(partId) ?? new Map<string, number>();
    const a = after.get(partId) ?? new Map<string, number>();
    for (const key of new Set([...b.keys(), ...a.keys()])) {
      addMove(deltas, partId, key, (a.get(key) ?? 0) - (b.get(key) ?? 0));
    }
  }

  return deltas;
}

/** Reverses a set of movements - for deleting a batch or a day's entry. */
export function reverseMoves(moves: StageMoves): StageMoves {
  return stageDelta(moves, new Map());
}

/** Names a stage for an error message, given the route it belongs to. */
export function describeStage(
  stageKey: string,
  route: RouteStepRef[],
  processNames: Map<string, string>
): string {
  if (stageKey === READY_STAGE) return "finished stock";
  const { kind, routeStepId } = stageColumns(stageKey);
  const step = route.find((s) => s.id === routeStepId);
  const name = step ? processNames.get(step.activityTypeId) ?? "that station" : "that station";
  if (kind === "REWORK") return `rework from ${name}`;
  if (kind === "REJECT") return `the rejected castings at ${name}`;
  return name;
}

/**
 * Applies piece movements, refusing the whole set if any stage would go
 * negative.
 *
 * A negative balance is the duplication bug in another form: it means an entry
 * claims to have worked pieces that are not there - either more than the
 * station holds, or pieces a later station has already taken. Checking every
 * stage before writing any of them means a refusal leaves nothing half-applied.
 *
 * Returns a message on refusal, or null on success.
 */
export async function applyStageMoves(
  tx: Prisma.TransactionClient,
  moves: StageMoves,
  context: {
    reference: string;
    referenceId?: string | null;
    notes?: string | null;
    userId: string;
    /** Turns a stage key into something a person can read, for the refusal. */
    describe: (partId: string, stageKey: string) => string;
    /** Part codes for the refusal message. */
    partLabel: (partId: string) => string;
  }
): Promise<string | null> {
  // Check everything first, write nothing yet
  for (const [partId, stages] of moves) {
    for (const [stageKey, delta] of stages) {
      if (delta >= 0) continue;
      const existing = await tx.partStage.findUnique({
        where: { partId_stageKey: { partId, stageKey } },
      });
      const available = existing?.quantity ?? 0;
      if (available + delta < 0) {
        const place = context.describe(partId, stageKey);
        const part = context.partLabel(partId);
        // Two different mistakes produce this, and the message has to serve
        // both: working more pieces than the station holds, and taking back
        // pieces a later station has already moved on.
        return available === 0
          ? `No pieces of ${part} are at ${place} right now - they may already have been worked by the next station.`
          : `Only ${available} piece${available === 1 ? "" : "s"} of ${part} ${available === 1 ? "is" : "are"} at ${place}, and this needs ${-delta}.`;
      }
    }
  }

  for (const [partId, stages] of moves) {
    for (const [stageKey, delta] of stages) {
      const columns = stageColumns(stageKey);
      const existing = await tx.partStage.findUnique({
        where: { partId_stageKey: { partId, stageKey } },
      });
      const previousQty = existing?.quantity ?? 0;
      const newQty = previousQty + delta;

      await tx.partStage.upsert({
        where: { partId_stageKey: { partId, stageKey } },
        update: { quantity: newQty, lastUpdated: new Date() },
        create: {
          partId,
          stageKey,
          kind: columns.kind,
          routeStepId: columns.routeStepId,
          quantity: newQty,
        },
      });

      await tx.partStageLog.create({
        data: {
          partId,
          stageKey,
          quantity: delta,
          previousQty,
          newQty,
          reference: context.reference,
          referenceId: context.referenceId ?? null,
          notes: context.notes ?? null,
          createdBy: context.userId,
        },
      });
    }
  }

  return null;
}
