import { NextRequest, NextResponse } from "next/server";
import prisma from "@/lib/prisma";
import { getSession } from "@/lib/auth";
import { recordInclude } from "@/lib/production-record";
import { formatWeight } from "@/lib/units";
import {
  canRead,
  canWrite,
  canAmendCompletedBatch,
} from "@/lib/permissions";
import { rejectsJudgedInFettling } from "@/lib/parts";
import {
  calculateDensityIndex,
  validateDensityPair,
} from "@/lib/density-index";
import { parseComposition } from "@/lib/composition";
import {
  materialType,
  materialLabel,
  gradeName,
  isIngotType,
  parseMaterialType,
  type MaterialForm,
  SCRAP_FORMS,
} from "@/lib/ingot";
import {
  SCRAP_POOL_GRADE,
  scrapDestinationGradeId,
  scrapLineFor,
} from "@/lib/scrap-pool";
import { activeGrades, resolveGrade } from "@/lib/grades";
import { ChargeRefused, parseChargeLines, type ChargeLine } from "@/lib/charge";
import type { AluminumType } from "@/types";
import { Prisma } from "@prisma/client";
import { castingOutput, chargeOf, suggestedHeel, overCapacity } from "@/lib/production";
import {
  productionMoves,
  stageDelta,
  applyStageMoves,
  describeStage,
  reverseMoves,
  type RouteStepRef,
} from "@/lib/pieces";

/**
 * Every stock movement one batch is responsible for, as a net weight per
 * material line.
 *
 * Amending a batch is then just the difference between the movements it USED
 * to be responsible for and the ones it is now - which handles a corrected
 * weight, a corrected grade, and both at once, without any special cases.
 */
function batchMovements(batch: {
  ingotGrade: string;
  /** The charge, one row per grade and form. Heel lines move no stock. */
  charges?: Array<{
    form: string;
    weight: number;
    fromHeel: boolean;
    grade: { name: string };
  }>;
  runnerRaiserScrap: number;
  spillageScrap: number;
  /** Metal poured into pigs, on its own stock line so it can be charged back. */
  piggingScrap?: number;
  rejectedPartScrap: number;
  /**
   * The alloy this batch's scrap was actually booked to, when that is not the
   * heat's own. Null is the normal case and means the heat's own alloy.
   */
  scrapGrade?: { name: string } | null;
}): Map<AluminumType, number> {
  const moves = new Map<AluminumType, number>();
  const add = (type: AluminumType, amount: number) => {
    if (amount === 0) return;
    moves.set(type, (moves.get(type) ?? 0) + amount);
  };

  /*
   * Everything charged leaves the stock line it was charged from - whatever
   * grade, whatever form. Read from the charge rows rather than the old fixed
   * columns, because a heat may now be charged with an alloy those columns
   * were never able to name.
   *
   * A heel line is skipped: that metal left inventory when the previous heat
   * was charged, and taking it out again would remove the same kilos twice.
   */
  for (const line of batch.charges ?? []) {
    if (line.fromHeel) continue;
    add(materialType(line.form as MaterialForm, line.grade.name), -line.weight);
  }

  /*
   * Scrap coming off arrives on the alloy the heat came out as - unless this
   * batch booked it somewhere else and said so.
   *
   * Read from the batch, never from the pooling setting. A batch booked to
   * SCRAP0 has to be given its kilos back out of SCRAP0 even if the mode was
   * switched off in between; reading the setting here would credit an alloy
   * line that never held the metal and leave the pool overfull for good.
   */
  const grade = batch.scrapGrade?.name ?? gradeName(batch.ingotGrade as AluminumType);
  const made: Record<string, number> = {
    RUNNER_RAISER: batch.runnerRaiserScrap,
    SPILLAGE: batch.spillageScrap,
    /*
     * Pigs are their own material now.
     *
     * They shared the spillage line while both were just "metal that never
     * reached a mould". They are not the same thing to melt: spillage is spilt
     * and dirty, a pig is clean metal cast on purpose - and the foundry
     * charges pigs back deliberately, which it cannot do if they are mixed
     * into spillage.
     */
    PIGGING: batch.piggingScrap ?? 0,
    REJECTED_PART: batch.rejectedPartScrap,
  };
  /*
   * Pooled, all four streams land on the one line, so they add together there
   * rather than each writing its own. scrapLineFor is what decides.
   */
  for (const form of SCRAP_FORMS) {
    add(scrapLineFor(form.form, grade), made[form.form] ?? 0);
  }

  return moves;
}

/**
 * Thrown when a piece movement would leave a stage negative.
 *
 * An exception rather than a return value because the check happens inside the
 * transaction, where returning would commit everything up to that point. This
 * unwinds the lot.
 */
class PieceMoveRefused extends Error {}

/** The ordered route of each part, keyed by part id. */
async function routesFor(partIds: string[]): Promise<Map<string, RouteStepRef[]>> {
  const steps = await prisma.partRouteStep.findMany({
    where: { partId: { in: partIds } },
    orderBy: { sequence: "asc" },
    select: {
      id: true,
      partId: true,
      sequence: true,
      activityTypeId: true,
      // Which station judges the castings, so productionMoves knows where a
      // decored part's rejects have to queue up
      activityType: { select: { judgesRejects: true } },
    },
  });
  const byPart = new Map<string, RouteStepRef[]>();
  for (const step of steps) {
    const list = byPart.get(step.partId) ?? [];
    list.push({
      id: step.id,
      sequence: step.sequence,
      activityTypeId: step.activityTypeId,
      judgesRejects: step.activityType.judgesRejects,
    });
    byPart.set(step.partId, list);
  }
  return byPart;
}

/** Process names for the steps in these routes, for error messages. */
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

// The record shape lives in lib/production-record.ts, shared with the list
// endpoint so the two cannot drift apart again.

// GET - One production record
export async function GET(
  request: NextRequest,
  ctx: RouteContext<"/api/production/[id]">
) {
  try {
    const session = await getSession();
    if (!session) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }
    if (!canRead(session, "production")) {
      return NextResponse.json(
        { error: "You do not have access to this data" },
        { status: 403 }
      );
    }

    const { id } = await ctx.params;
    const record = await prisma.productionRecord.findUnique({
      where: { id },
      include: recordInclude,
    });

    if (!record) {
      return NextResponse.json({ error: "Batch not found" }, { status: 404 });
    }

    return NextResponse.json({ success: true, data: record });
  } catch (error) {
    console.error("Error fetching production record:", error);
    return NextResponse.json(
      { error: "Failed to fetch production record" },
      { status: 500 }
    );
  }
}

/**
 * PATCH - the later stages of a batch.
 *
 * A heat is not one event. It is charged, assayed a few hours later, and only
 * counted once the castings come off the line, so the batch is filled in over
 * the same three moments:
 *
 *   stage "melt"     composition and density index  -> UPDATED
 *   stage "complete" parts, scrap generated, notes  -> COMPLETED
 *
 * A batch can go straight from PENDING to COMPLETED: the assay is optional,
 * and a shift that never took a sample should not be blocked from closing.
 */
export async function PATCH(
  request: NextRequest,
  ctx: RouteContext<"/api/production/[id]">
) {
  try {
    const session = await getSession();
    if (!session) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }
    if (!canWrite(session, "production")) {
      return NextResponse.json(
        { error: "You do not have permission to change this data" },
        { status: 403 }
      );
    }

    const { id } = await ctx.params;
    const body = await request.json();
    const { stage } = body;

    const record = await prisma.productionRecord.findUnique({
      where: { id },
      /*
       * carriedTo says whether the next heat has already melted this batch's
       * leftover metal, which decides whether that figure may still change.
       * The charge lines come too: amending settles stock by comparing the
       * movements this batch used to be responsible for with the new ones.
       */
      // The shared shape, not a hand-written one: this handler having its own
      // include is what let the list endpoint drift and lose the charge lines.
      include: recordInclude,
    });
    if (!record) {
      return NextResponse.json({ error: "Batch not found" }, { status: 404 });
    }
    // A completed batch has already moved stock, so amending one is a
    // correction rather than data entry - admins only.
    if (record.status === "COMPLETED" && !canAmendCompletedBatch(session)) {
      return NextResponse.json(
        { error: "Only an admin can change a batch once it is completed" },
        { status: 403 }
      );
    }

    if (stage === "amend") {
      if (!canAmendCompletedBatch(session)) {
        return NextResponse.json(
          { error: "Only an admin can amend a batch" },
          { status: 403 }
        );
      }
      return await amendBatch(id, record, body, session.id);
    }
    if (stage === "melt") {
      return await recordMeltQuality(id, body, record.status);
    }
    if (stage === "parts") {
      return await completeBatch(id, record, body, session.id, { closing: false });
    }
    if (stage === "complete") {
      /*
       * Closing is the furnace's own last step, so production write access is
       * all it takes. It was briefly restricted to the fettling shop, because
       * closing asked for the runner & raiser weight - that weight now goes on
       * the fettling sheet, where the runners are actually cut, so the
       * restriction went with it.
       */
      return await completeBatch(id, record, body, session.id, { closing: true });
    }

    return NextResponse.json(
      { error: 'Unknown stage - expected "melt", "parts", "complete" or "amend"' },
      { status: 400 }
    );
  } catch (error) {
    // A refused piece movement is the operator being told something is wrong
    // with the figures, not a server fault - it must not read as one
    if (error instanceof PieceMoveRefused) {
      return NextResponse.json({ error: error.message }, { status: 400 });
    }
    console.error("Error updating production record:", error);
    return NextResponse.json(
      { error: "Failed to update production record" },
      { status: 500 }
    );
  }
}

/**
 * The charge half of a batch: which furnace, which alloy, what went in.
 * Shared with the create route's rules so an amendment cannot save something
 * the original form would have refused.
 */
async function parseCharge(
  body: Record<string, unknown>,
  currentFurnaceId: string | null,
  heel: { weight: number; gradeId: string | null } = { weight: 0, gradeId: null }
) {
  const furnaceId = (body.furnaceId as string) || currentFurnaceId;
  if (!furnaceId) {
    return { error: NextResponse.json({ error: "Furnace is required" }, { status: 400 }) };
  }
  const furnace = await prisma.furnace.findUnique({ where: { id: furnaceId } });
  if (!furnace) {
    return { error: NextResponse.json({ error: "Furnace not found" }, { status: 404 }) };
  }

  const grades = await activeGrades();
  const heelGrade = heel.gradeId
    ? await resolveGrade(heel.gradeId, grades)
    : null;

  try {
    const charge = await parseChargeLines(body, {
      carriedIn: heel.weight,
      carriedInGrade: heelGrade,
      grades,
    });
    /*
     * The furnace is a physical box. Everything in the charge is in it at
     * once - the fresh ingot, the re-melted scrap and the heel left by the
     * previous heat - so the total is what has to fit, not the fresh metal
     * alone. Skipped entirely for a furnace whose capacity nobody has
     * recorded.
     */
    const tooMuch = overCapacity(
      furnace,
      charge.totalCharge,
      "The metal charged into this heat"
    );
    if (tooMuch) {
      return { error: NextResponse.json({ error: tooMuch }, { status: 400 }) };
    }
    return { furnaceId, charge };
  } catch (err: unknown) {
    if (err instanceof ChargeRefused) {
      return { error: NextResponse.json({ error: err.message }, { status: 400 }) };
    }
    throw err;
  }
}

/** The output half: castings counted and scrap booked. */
async function parseOutput(body: Record<string, unknown>) {
  const items = body.items;
  if (!Array.isArray(items) || items.length === 0) {
    return {
      error: NextResponse.json(
        { error: "At least one part is required" },
        { status: 400 }
      ),
    };
  }

  const normalised: Array<{
    partId: string;
    quantityProduced: number;
    goodParts: number;
    rejectedParts: number;
  }> = [];

  for (const item of items) {
    if (!item?.partId) {
      return { error: NextResponse.json({ error: "Every line needs a part" }, { status: 400 }) };
    }
    const qty = parseInt(item.quantityProduced);
    const good = parseInt(item.goodParts);
    if (!Number.isInteger(qty) || qty <= 0) {
      return {
        error: NextResponse.json(
          { error: "Quantity produced must be a whole number greater than 0" },
          { status: 400 }
        ),
      };
    }
    if (!Number.isInteger(good) || good < 0 || good > qty) {
      return {
        error: NextResponse.json(
          { error: "Good parts must be between 0 and the quantity produced" },
          { status: 400 }
        ),
      };
    }
    normalised.push({
      partId: item.partId,
      quantityProduced: qty,
      goodParts: good,
      rejectedParts: qty - good,
    });
  }

  const partIds = normalised.map((i) => i.partId);
  if (new Set(partIds).size !== partIds.length) {
    return {
      error: NextResponse.json(
        { error: "The same part is listed more than once" },
        { status: 400 }
      ),
    };
  }

  const parts = await prisma.part.findMany({ where: { id: { in: partIds } } });
  if (parts.length !== partIds.length) {
    return { error: NextResponse.json({ error: "Part not found" }, { status: 404 }) };
  }
  const partById = new Map(parts.map((p) => [p.id, p]));

  const runnerRaiserScrap = Number(body.runnerRaiserScrap) || 0;
  const spillageScrap = Number(body.spillageScrap) || 0;
  const piggingScrap = Number(body.piggingScrap) || 0;
  const rejectedPartScrap = Number(body.rejectedPartScrap) || 0;
  for (const [label, value] of [
    ["Runner & raiser", runnerRaiserScrap],
    ["Spillage", spillageScrap],
    ["Pigging", piggingScrap],
    ["Rejected part", rejectedPartScrap],
  ] as const) {
    if (value < 0) {
      return {
        error: NextResponse.json(
          { error: `${label} scrap cannot be negative` },
          { status: 400 }
        ),
      };
    }
  }

  return {
    items: normalised,
    quantityProduced: normalised.reduce((s, i) => s + i.quantityProduced, 0),
    goodParts: normalised.reduce((s, i) => s + i.goodParts, 0),
    rejectedParts: normalised.reduce((s, i) => s + i.rejectedParts, 0),
    runnerRaiserScrap,
    spillageScrap,
    piggingScrap,
    rejectedPartScrap,
    totalScrap:
      runnerRaiserScrap + spillageScrap + piggingScrap + rejectedPartScrap,
    expectedOutput: normalised.reduce(
      (sum, i) => sum + i.goodParts * (partById.get(i.partId)?.weightPerPiece ?? 0),
      0
    ),
  };
}

/** The assay half: composition and density index, both optional. */
function parseMelt(body: Record<string, unknown>) {
  const { densityAtmospheric, densityVacuum, composition } = body;

  const hasA =
    densityAtmospheric !== undefined &&
    densityAtmospheric !== null &&
    densityAtmospheric !== "";
  const hasB =
    densityVacuum !== undefined && densityVacuum !== null && densityVacuum !== "";

  if (hasA !== hasB) {
    return {
      error: NextResponse.json(
        {
          error:
            "Enter both the atmospheric and vacuum density, or leave both blank",
        },
        { status: 400 }
      ),
    };
  }

  let densityA: number | null = null;
  let densityB: number | null = null;
  let densityIndex: number | null = null;

  if (hasA && hasB) {
    densityA = parseFloat(String(densityAtmospheric));
    densityB = parseFloat(String(densityVacuum));
    const densityError = validateDensityPair(densityA, densityB);
    if (densityError) {
      return { error: NextResponse.json({ error: densityError }, { status: 400 }) };
    }
    densityIndex = calculateDensityIndex(densityA, densityB);
  }

  const parsed = parseComposition(composition);
  if (parsed.entries === null) {
    return { error: NextResponse.json({ error: parsed.error }, { status: 400 }) };
  }

  return { densityA, densityB, densityIndex, composition: parsed.entries };
}

/**
 * Admin correction of a batch, in one pass.
 *
 * Everything the three stages record is editable here, because a correction is
 * not a stage - it is someone who can see the whole batch fixing whichever
 * part of it is wrong. Stock is settled by comparing the movements the batch
 * used to be responsible for against the ones it is now, so a changed weight,
 * a changed grade, or both at once all come out right without special cases.
 */
async function amendBatch(
  id: string,
  record: Prisma.ProductionRecordGetPayload<{ include: typeof recordInclude }>,
  body: Record<string, unknown>,
  userId: string
) {
  /*
   * The heel is not editable here and is passed through untouched: its weight
   * and alloy belong to the batch it came from, and this correction is about
   * what THIS heat was charged with.
   */
  const charge = await parseCharge(body, record.furnaceId, {
    weight: record.carriedInWeight,
    gradeId:
      record.charges.find((c) => c.fromHeel)?.gradeId ?? record.resultGradeId,
  });
  if ("error" in charge) return charge.error;

  /*
   * A correction may not leave the furnace holding more than went into it.
   *
   * This is the gap that produced the worst data this system has had. The
   * leftover is not on this screen - it was set when the batch was closed -
   * so a correction that lowers the charge used to sail past, leaving a batch
   * that said 89.5 kg went in and 290.5 kg stayed behind. The next heat then
   * melted a leftover that had never existed, and 250 kg of aluminium was
   * invented out of a form submission.
   *
   * Refused rather than recalculated: only the shop knows whether the charge
   * is wrong or the leftover is, and the leftover may already have been
   * claimed by a later heat whose own figures would move with it.
   */
  /*
   * The leftover is amendable here, which it was not before.
   *
   * It had to be left out while the only way to change it was the closing
   * screen, and the result was that correcting a wrong leftover meant going
   * into the database by hand. That is worse than letting an admin type it:
   * a hand-written UPDATE moves no stock, writes no log line and checks
   * nothing, which is how a 290.5 kg leftover ended up sitting on a batch
   * charged with 89.5 kg.
   *
   * Omitting the field leaves whatever is on record alone, so the stage
   * screens and older clients behave exactly as they did.
   */
  const heelGiven =
    body.metalRemaining !== undefined &&
    body.metalRemaining !== null &&
    body.metalRemaining !== "";
  const heelOnRecord = heelGiven
    ? parseFloat(String(body.metalRemaining))
    : record.metalRemaining ?? 0;

  if (!Number.isFinite(heelOnRecord) || heelOnRecord < 0) {
    return NextResponse.json(
      { error: "Metal left in the furnace cannot be negative" },
      { status: 400 }
    );
  }
  /*
   * Changing a leftover the next heat has already melted would rewrite that
   * batch's charge behind its back - the same refusal the closing screen
   * makes, for the same reason.
   */
  if (
    heelGiven &&
    record.carriedTo &&
    record.metalRemaining !== null &&
    Math.abs(heelOnRecord - record.metalRemaining) > 0.5
  ) {
    return NextResponse.json(
      {
        error: `Batch ${record.carriedTo.batchNumber} has already melted this leftover metal, so it cannot be changed here. Amend that batch first.`,
      },
      { status: 400 }
    );
  }

  if (heelOnRecord > charge.charge.totalCharge) {
    const claimed = record.carriedTo
      ? ` Batch ${record.carriedTo.batchNumber} has already melted that leftover, so amend that batch first.`
      : ` Correct the charge or the leftover so they agree.`;
    return NextResponse.json(
      {
        error:
          `${formatWeight(heelOnRecord)} is left in the furnace, but the charge ` +
          `only puts ${formatWeight(charge.charge.totalCharge)} into it.${claimed}`,
      },
      { status: 400 }
    );
  }
  if (record.furnace) {
    const tooMuch = overCapacity(
      record.furnace,
      heelOnRecord,
      "The metal left in the furnace"
    );
    if (tooMuch) {
      return NextResponse.json({ error: tooMuch }, { status: 400 });
    }
  }

  const output = await parseOutput(body);
  if ("error" in output) return output.error;

  const melt = parseMelt(body);
  if ("error" in melt) return melt.error;

  /*
   * Who actually ran the heat.
   *
   * Amendable because the question a wrong-looking batch raises first is who
   * was on the furnace, and a batch stamped with the wrong name answers it
   * wrongly. Checked the same way the create route checks it - the employee
   * has to exist, and has to still be active - rather than trusting an id
   * from the browser. Omitting the field leaves whoever is on record alone;
   * sending an empty string clears it, which is how "not recorded" is said.
   */
  /*
   * When the heat ran.
   *
   * Editable because a batch written up days later is routinely stamped with
   * the day it was typed, and the date is what every report groups by - a
   * wrong one moves tonnage into the wrong month.
   *
   * Two refusals, both about the heel chain: a heat cannot be dated before
   * the batch whose leftover it melted, nor after the batch that melted its
   * own. Either would put the furnace's metal in two places at once.
   */
  let batchDate: Date | undefined;
  if (body.date !== undefined && body.date !== null && body.date !== "") {
    const parsed = new Date(String(body.date));
    if (Number.isNaN(parsed.getTime())) {
      return NextResponse.json({ error: "That date is not a date" }, { status: 400 });
    }
    // A year either side of now is generous for a write-up and still catches
    // a mistyped year, which is the error that actually happens
    const year = 365 * 24 * 60 * 60 * 1000;
    if (parsed.getTime() > Date.now() + year || parsed.getTime() < Date.now() - 20 * year) {
      return NextResponse.json(
        { error: "That date is too far from today to be right - check the year" },
        { status: 400 }
      );
    }
    if (record.carriedFrom && parsed < record.carriedFrom.date) {
      return NextResponse.json(
        {
          error: `This heat melted the leftover from ${record.carriedFrom.batchNumber}, which ran on ${record.carriedFrom.date.toLocaleString()}. It cannot be dated before that.`,
        },
        { status: 400 }
      );
    }
    if (record.carriedTo && parsed > record.carriedTo.date) {
      return NextResponse.json(
        {
          error: `${record.carriedTo.batchNumber} melted this heat's leftover and ran on ${record.carriedTo.date.toLocaleString()}. This heat cannot be dated after that.`,
        },
        { status: 400 }
      );
    }
    batchDate = parsed;
  }

  let operatorId: string | null | undefined;
  if (body.operatorId !== undefined) {
    if (!body.operatorId) {
      operatorId = null;
    } else {
      const found = await prisma.employee.findUnique({
        where: { id: String(body.operatorId) },
        select: { id: true, isActive: true, name: true },
      });
      if (!found) {
        return NextResponse.json({ error: "Employee not found" }, { status: 404 });
      }
      if (!found.isActive) {
        return NextResponse.json(
          { error: `${found.name} is no longer active` },
          { status: 400 }
        );
      }
      operatorId = found.id;
    }
  }

  /*
   * Where the corrected scrap goes - the same sticky rule completeBatch uses.
   *
   * A batch that has already put metal on a line keeps that line, so a
   * correction adjusts the figure where the metal is rather than moving kilos
   * from one alloy to another behind the admin's back. Only a batch with no
   * scrap booked at all takes today's setting.
   */
  const amendScrapBooked =
    record.runnerRaiserScrap +
    record.spillageScrap +
    (record.piggingScrap ?? 0) +
    record.rejectedPartScrap;
  const amendScrapGradeId =
    record.scrapGradeId ??
    (amendScrapBooked > 0 ? null : await scrapDestinationGradeId());

  const next = {
    ...charge.charge.legacy,
    resultGradeId: charge.charge.resultGrade.id,
    scrapGradeId: amendScrapGradeId,
    // The same destination in the shape batchMovements reads it
    scrapGrade: amendScrapGradeId ? { name: SCRAP_POOL_GRADE } : null,
    runnerRaiserScrap: output.runnerRaiserScrap,
    spillageScrap: output.spillageScrap,
    piggingScrap: output.piggingScrap,
    rejectedPartScrap: output.rejectedPartScrap,
    metalRemaining: heelOnRecord,
    // The charge as lines, in the shape batchMovements reads
    charges: charge.charge.lines.map((line: ChargeLine) => ({
      form: line.form as string,
      weight: line.weight,
      fromHeel: line.fromHeel,
      grade: { name: line.grade.name },
    })),
  };

  // What changes, line by line: the new movements minus the old ones
  const before = batchMovements(record);
  const after = batchMovements(next);
  const deltas = new Map<AluminumType, number>();
  for (const type of new Set([...before.keys(), ...after.keys()])) {
    const delta = (after.get(type) ?? 0) - (before.get(type) ?? 0);
    if (delta !== 0) deltas.set(type, delta);
  }

  // Refuse before writing anything if a correction would leave a line short -
  // that metal may already have gone into another heat
  for (const [type, delta] of deltas) {
    if (delta >= 0) continue;
    const stock = await prisma.inventory.findUnique({ where: { type } });
    const available = stock?.quantity ?? 0;
    if (available + delta < 0) {
      return NextResponse.json(
        {
          error: `That correction needs ${formatWeight(-delta)} of ${materialLabel(type)}, but only ${formatWeight(available)} is in stock.`,
        },
        { status: 400 }
      );
    }
  }

  /*
   * Efficiency on the same basis the close path uses: the metal that was
   * actually available to the castings, which is everything charged less what
   * stayed behind in the furnace.
   *
   * It used to divide by the stock-charged metal alone, which reported 0% for
   * any heat run entirely on the previous heat's leftover - a real and normal
   * way to run a bhatti - and quietly disagreed with the figure the same
   * batch got when it was closed.
   */
  const meltInput = charge.charge.totalCharge - heelOnRecord;
  const efficiency = meltInput > 0 ? (output.expectedOutput / meltInput) * 100 : 0;


  const result = await prisma.$transaction(async (tx) => {
    await tx.productionItem.deleteMany({ where: { productionRecordId: id } });

    /*
     * The charge is replaced, not patched: a corrected heat may have dropped
     * a grade entirely, and there is no safe way to express that as an update
     * per line. The heel line is rebuilt from the same source, so nothing
     * about the carried-over metal changes.
     */
    await tx.productionCharge.deleteMany({ where: { productionRecordId: id } });

    // scrapGrade is the relation shape batchMovements needs, not a column;
    // scrapGradeId beside it is the one that is written
    const { charges: chargeLines, scrapGrade: scrapGradeRef, ...columns } = next;
    void chargeLines;
    void scrapGradeRef;

    const updated = await tx.productionRecord.update({
      where: { id },
      data: {
        ...columns,
        ...(charge.furnaceId ? { furnaceId: charge.furnaceId } : {}),
        ...(operatorId !== undefined ? { operatorId } : {}),
        ...(batchDate ? { date: batchDate } : {}),
        charges: {
          create: charge.charge.lines.map((line: ChargeLine) => ({
            gradeId: line.grade.id,
            form: line.form,
            weight: line.weight,
            fromHeel: line.fromHeel,
          })),
        },
        items: { create: output.items },
        quantityProduced: output.quantityProduced,
        goodParts: output.goodParts,
        rejectedParts: output.rejectedParts,
        totalScrap: output.totalScrap,
        efficiency,
        densityAtmospheric: melt.densityA,
        densityVacuum: melt.densityB,
        densityIndex: melt.densityIndex,
        composition:
          melt.composition.length > 0
            ? (melt.composition as unknown as Prisma.InputJsonValue)
            : Prisma.DbNull,
        ...(typeof body.notes === "string" ? { notes: body.notes || null } : {}),
      },
      include: recordInclude,
    });

    for (const [type, delta] of deltas) {
      const stock = await tx.inventory.findUnique({ where: { type } });
      const prevQty = stock?.quantity ?? 0;

      const line = await resolveGrade(gradeName(type));
      await tx.inventory.upsert({
        where: { type },
        update: {
          quantity: { increment: delta },
          lastUpdated: new Date(),
          ...(line ? { gradeId: line.id, form: parseMaterialType(type).form } : {}),
        },
        create: {
          type,
          quantity: Math.max(0, delta),
          ...(line ? { gradeId: line.id, form: parseMaterialType(type).form } : {}),
        },
      });

      await tx.inventoryLog.create({
        data: {
          type,
          ...(line ? { gradeId: line.id, form: parseMaterialType(type).form } : {}),
          action: "ADJUST",
          quantity: delta,
          previousQty: prevQty,
          newQty: prevQty + delta,
          reference: "Production",
          referenceId: id,
          notes: `Corrected on production batch ${updated.batchNumber}`,
          createdBy: userId,
        },
      });
    }

    return updated;
  });

  return NextResponse.json({ success: true, data: result });
}

/** Stage 2: what the assay said. Moves a PENDING batch to UPDATED. */
async function recordMeltQuality(
  id: string,
  body: Record<string, unknown>,
  currentStatus: "PENDING" | "UPDATED" | "COMPLETED"
) {
  const { densityAtmospheric, densityVacuum, composition } = body;

  // Density Index is optional, but both samples are needed to compute it
  const hasDensityA =
    densityAtmospheric !== undefined &&
    densityAtmospheric !== null &&
    densityAtmospheric !== "";
  const hasDensityB =
    densityVacuum !== undefined && densityVacuum !== null && densityVacuum !== "";

  if (hasDensityA !== hasDensityB) {
    return NextResponse.json(
      {
        error:
          "Enter both the atmospheric and vacuum density, or leave both blank",
      },
      { status: 400 }
    );
  }

  let densityANum: number | null = null;
  let densityBNum: number | null = null;
  let densityIndexNum: number | null = null;

  if (hasDensityA && hasDensityB) {
    densityANum = parseFloat(String(densityAtmospheric));
    densityBNum = parseFloat(String(densityVacuum));

    const densityError = validateDensityPair(densityANum, densityBNum);
    if (densityError) {
      return NextResponse.json({ error: densityError }, { status: 400 });
    }
    densityIndexNum = calculateDensityIndex(densityANum, densityBNum);
  }

  const compositionResult = parseComposition(composition);
  if (compositionResult.entries === null) {
    return NextResponse.json(
      { error: compositionResult.error },
      { status: 400 }
    );
  }
  const compositionEntries = compositionResult.entries;

  const updated = await prisma.productionRecord.update({
    where: { id },
    data: {
      // Correcting the assay on a closed batch must not reopen it - the
      // castings were still counted and the scrap still booked.
      status: currentStatus === "COMPLETED" ? "COMPLETED" : "UPDATED",
      densityAtmospheric: densityANum,
      densityVacuum: densityBNum,
      densityIndex: densityIndexNum,
      composition:
        compositionEntries.length > 0
          ? (compositionEntries as unknown as Prisma.InputJsonValue)
          : Prisma.DbNull,
    },
    include: recordInclude,
  });

  return NextResponse.json({ success: true, data: updated });
}

/**
 * Stage 3: what came out. Counts the castings, books the scrap generated and
 * closes the batch.
 *
 * Efficiency can only be worked out here, because it compares the metal
 * charged (known at stage 1) against the weight of good castings (known now).
 */
/**
 * The castings and the scrap, in one function because they are one sum.
 *
 * A heat is written up in two sittings: the castings are counted as they come
 * off, and the scrap is weighed once it has been collected. Both figures are
 * checked against the same charge, so splitting them into two functions would
 * mean two copies of the same arithmetic drifting apart.
 *
 * `closing: false` records the castings and what is left in the furnace, and
 * leaves the batch open. `closing: true` books the scrap and closes it.
 */
async function completeBatch(
  id: string,
  record: {
    aluminumUsed: number;
    totalScrapUsed: number;
    carriedInWeight: number;
    metalRemaining: number | null;
    carriedTo: { batchNumber: string } | null;
    /** What this batch already put on the floor, if it is being amended. */
    items: Array<{
      partId: string;
      quantityProduced: number;
      goodParts: number;
      rejectedParts: number;
    }>;
    ingotGrade: string;
    status: "PENDING" | "UPDATED" | "COMPLETED";
    runnerRaiserScrap: number;
    spillageScrap: number;
    piggingScrap: number;
    rejectedPartScrap: number;
    /**
     * The alloy this batch's scrap is already booked to, when that is not the
     * heat's own. Null means the heat's own, which is every batch booked
     * outside the temporary pooling mode.
     */
    scrapGradeId: string | null;
    scrapGrade: { name: string } | null;
    notes: string | null;
    /** Null for a batch recorded before furnace tracking. */
    furnace: { name: string; capacity: number | null } | null;
  },
  body: Record<string, unknown>,
  userId: string,
  { closing }: { closing: boolean }
) {
  const {
    items,
    runnerRaiserScrap,
    spillageScrap,
    piggingScrap,
    rejectedPartScrap,
    metalRemaining,
    notes,
  } = body;

  /*
   * The castings, from the request or from what was recorded earlier.
   *
   * Closing a batch asks only for the scrap - the castings were counted at the
   * previous stage and are not on screen. Re-sending them would mean retyping
   * figures the batch already holds.
   */
  const sentItems = Array.isArray(items) && items.length > 0 ? items : null;
  const sourceItems =
    sentItems ??
    record.items.map((i) => ({
      partId: i.partId,
      quantityProduced: i.quantityProduced,
      goodParts: i.goodParts,
    }));


  if (sourceItems.length === 0) {
    return NextResponse.json(
      {
        error: closing
          ? "Count the castings before closing this batch"
          : "At least one part is required",
      },
      { status: 400 }
    );
  }

  // Validate and normalise each line before touching the database
  const normalisedItems: Array<{
    partId: string;
    quantityProduced: number;
    goodParts: number;
    rejectedParts: number;
  }> = [];

  for (const item of sourceItems) {
    if (!item?.partId) {
      return NextResponse.json(
        { error: "Every line needs a part" },
        { status: 400 }
      );
    }

    const qty = parseInt(item.quantityProduced);
    const good = parseInt(item.goodParts);

    if (!Number.isInteger(qty) || qty <= 0) {
      return NextResponse.json(
        { error: "Quantity produced must be a whole number greater than 0" },
        { status: 400 }
      );
    }
    if (!Number.isInteger(good) || good < 0 || good > qty) {
      return NextResponse.json(
        { error: "Good parts must be between 0 and the quantity produced" },
        { status: 400 }
      );
    }

    normalisedItems.push({
      partId: item.partId,
      quantityProduced: qty,
      goodParts: good,
      rejectedParts: qty - good,
    });
  }

  // A part may only appear once per batch
  const partIds = normalisedItems.map((i) => i.partId);
  if (new Set(partIds).size !== partIds.length) {
    return NextResponse.json(
      { error: "The same part is listed more than once" },
      { status: 400 }
    );
  }

  const parts = await prisma.part.findMany({
    where: { id: { in: partIds } },
    /*
     * The routes come too, to answer one question: is this heat's
     * rejected-part weight the furnace's figure or the fettling shop's?
     * A decored casting cannot be judged until the sand is out of it.
     */
    include: {
      routeSteps: { select: { activityType: { select: { judgesRejects: true } } } },
    },
  });
  if (parts.length !== partIds.length) {
    return NextResponse.json({ error: "Part not found" }, { status: 404 });
  }
  const partById = new Map(parts.map((p) => [p.id, p]));

  /*
   * Scrap is only weighed at the closing stage. Recording the castings must
   * leave whatever scrap the batch already has alone - reading a missing field
   * as 0 would wipe it.
   */
  /*
   * `|| 0` on both sides on purpose. A missing field has to read as 0 rather
   * than NaN: these figures are added together and written to stock, and one
   * NaN turns a stock line into NaN, which no later correction can repair
   * because every comparison against it is false. The way that happens in
   * practice is a Prisma client older than the database - the gap between
   * `migrate deploy` and the server restart - where a column the schema has
   * reads as undefined.
   */
  const keep = (sent: unknown, current: number) =>
    closing || sent !== undefined
      ? parseFloat(String(sent)) || 0
      : Number(current) || 0;
  const spillageScrapNum = keep(spillageScrap, record.spillageScrap);
  const piggingScrapNum = keep(piggingScrap, record.piggingScrap);

  /*
   * The runner & riser is not this desk's figure any more.
   *
   * It is still attached to the casting when the heat closes - it comes off at
   * riser cutting, in the fettling shop, and goes on their scale. Asking the
   * furnace for it asked for a weight that does not exist yet, so it was
   * estimated from the part's drawing or left at nothing.
   *
   * What is already recorded stays recorded: every batch closed before this
   * carries a real figure here and booked real stock against it. An admin can
   * still correct one through Amend, which is a different path entirely.
   * Echoing the stored value back is fine - the form sends what it has on
   * screen - but changing it from here is refused rather than ignored, so a
   * misdirected weight is told where it belongs instead of disappearing.
   */
  const runnerRaiserScrapNum = record.runnerRaiserScrap;
  if (runnerRaiserScrap !== undefined) {
    const asked = parseFloat(String(runnerRaiserScrap)) || 0;
    if (asked !== record.runnerRaiserScrap) {
      return NextResponse.json(
        {
          error:
            "The runner & riser is cut off in the fettling shop, so it is weighed there - enter it on the fettling sheet against riser cutting, not on the batch",
        },
        { status: 400 }
      );
    }
  }

  /*
   * The rejected-part weight has an owner, and it is not always the same desk.
   *
   * Decored parts are judged in the fettling shop - until the core sand is
   * knocked out nobody can say whether a casting is sound, so the shop finds
   * the rejects and weighs them, and the figure arrives with the closing
   * stage. A part with no decoring step is judged at the furnace as the
   * castings come off, so that figure arrives with the castings count and the
   * closing stage must not touch it.
   *
   * Whichever stage does not own it keeps what is already recorded. Echoing
   * the recorded figure back is allowed, because the form sends every field it
   * has on screen; trying to CHANGE it from the wrong stage is refused, so a
   * misdirected correction is told where to go instead of vanishing.
   */
  const judgedInFettling = rejectsJudgedInFettling(parts);
  const ownsRejectedWeight = !judgedInFettling && !closing;
  let rejectedPartScrapNum = record.rejectedPartScrap;
  if (ownsRejectedWeight) {
    rejectedPartScrapNum = keep(rejectedPartScrap, record.rejectedPartScrap);
  } else if (rejectedPartScrap !== undefined) {
    const asked = parseFloat(String(rejectedPartScrap)) || 0;
    if (asked !== record.rejectedPartScrap) {
      return NextResponse.json(
        {
          error: judgedInFettling
            ? "These castings are decored, so their rejects are weighed in the fettling shop - the weight goes on the fettling sheet when the rejected castings are decored, not on the batch"
            : "Nothing in this heat is decored, so the rejected parts are weighed at the furnace - that figure goes in with the castings count",
        },
        { status: 400 }
      );
    }
  }

  for (const [label, value] of [
    ["Runner & raiser", runnerRaiserScrapNum],
    ["Spillage", spillageScrapNum],
    ["Pigging", piggingScrapNum],
    ["Rejected part", rejectedPartScrapNum],
  ] as const) {
    if (value < 0) {
      return NextResponse.json(
        { error: `${label} scrap cannot be negative` },
        { status: 400 }
      );
    }
  }

  // What the castings account for, from the parts' own weights. Used to work
  // out what is left in the furnace once they have been poured.
  const output = castingOutput(
    normalisedItems.map((i) => ({
      quantityProduced: i.quantityProduced,
      goodParts: i.goodParts,
      part: {
        weightPerPiece: partById.get(i.partId)?.weightPerPiece ?? 0,
        pouringWeight: partById.get(i.partId)?.pouringWeight ?? null,
      },
    }))
  );

  const charge = chargeOf(record);

  /**
   * Metal still in the furnace when this batch closed.
   *
   * Everything charged less everything poured, unless the operator says
   * otherwise - they can see the furnace and the estimate cannot account for
   * dross. Either way it moves no stock: this metal left inventory when the
   * batch was charged and has not come back.
   */
  const heelGiven =
    metalRemaining !== undefined &&
    metalRemaining !== null &&
    metalRemaining !== "";
  /*
   * What was in the furnace before any of it was pigged.
   *
   * The stored leftover is always NET of the pigging stored with it, so the
   * pigging already taken out is added back before the new figure is taken
   * off. That is what makes this safe to run twice: closing a batch again, or
   * correcting the pigging, lands on the same answer instead of eating into
   * the leftover each time.
   */
  const heelBeforePigging =
    (record.metalRemaining ?? suggestedHeel(charge, output.poured)) +
    record.piggingScrap;
  /*
   * Pigging comes OUT of the furnace.
   *
   * Surplus metal ladled out and cast into pigs is metal that was in the
   * bhatti a moment ago and is now on the floor as stock - so it cannot still
   * be in the bhatti. It was being counted in both places: booked into stock
   * AND left standing as the leftover, which the next heat is charged with.
   * 100 kg left with 50 kg pigged became 50 kg of stock and a full 100 kg
   * carried forward, inventing 50 kg of metal every time.
   *
   * Only when the leftover is not itself being typed. The castings stage and
   * an amendment both put that figure on screen, and a number somebody has
   * just typed while looking at the furnace is not something to adjust
   * underneath them - there, the two fields stand as entered.
   */
  const heel = heelGiven
    ? parseFloat(String(metalRemaining))
    : heelBeforePigging - piggingScrapNum;

  if (!Number.isFinite(heel) || heel < 0) {
    return NextResponse.json(
      {
        error: heelGiven
          ? "Metal left in the furnace cannot be negative"
          : `${formatWeight(piggingScrapNum)} cannot be pigged out of the ${formatWeight(heelBeforePigging)} left in the furnace. Correct the pigging, or the leftover recorded with the castings.`,
      },
      { status: 400 }
    );
  }
  if (heel > charge) {
    return NextResponse.json(
      {
        error: `More metal left in the furnace (${formatWeight(heel)}) than went into it (${formatWeight(charge)})`,
      },
      { status: 400 }
    );
  }
  /*
   * A leftover bigger than the bhatti itself.
   *
   * The check above already refuses a leftover bigger than the charge, but it
   * can only compare the batch against itself - and a charge that is later
   * reduced leaves that comparison looking fine while the leftover stays
   * enormous. The furnace's own size is the outside fact that does not move
   * when the paperwork does, so it catches the figure the batch cannot.
   * Nothing is checked for a furnace whose capacity nobody has recorded.
   */
  if (record.furnace) {
    const tooMuch = overCapacity(
      record.furnace,
      heel,
      "The metal left in the furnace"
    );
    if (tooMuch) {
      return NextResponse.json({ error: tooMuch }, { status: 400 });
    }
  }
  /*
   * The LEFTOVER is what this defends, not the casting count.
   *
   * Parts that need more metal than went in are usually a miscount, but not
   * always - metal gets added from another furnace, a drawing weight is wrong -
   * and the operator is the one who knows. The form asks them for a note and
   * saves what they say.
   *
   * Metal still in the furnace is different: the next heat is charged with it
   * as real metal. Claiming a leftover that the castings have already used up
   * would hand the next batch kilos that do not exist, so that is refused
   * whoever says it. Checking the pair also catches an amendment that leaves
   * the leftover alone and doubles the castings underneath it.
   */
  if (heel > 0 && output.poured + heel > charge + 1) {
    const claimed = record.carriedTo
      ? ` Batch ${record.carriedTo.batchNumber} is already using that leftover, so correct this batch or amend that one first.`
      : "";
    return NextResponse.json(
      {
        error: `The parts use ${formatWeight(output.poured)} of metal and ${formatWeight(heel)} is said to be left in the furnace, but only ${formatWeight(charge)} went in. Lower one of them.${claimed}`,
      },
      { status: 400 }
    );
  }

  // Changing the leftover after the next heat has already melted it would
  // rewrite that batch's charge behind its back
  if (
    record.carriedTo &&
    record.metalRemaining !== null &&
    heel !== record.metalRemaining
  ) {
    return NextResponse.json(
      {
        error: `Batch ${record.carriedTo.batchNumber} has already melted this leftover metal, so it cannot be changed. Amend that batch first.`,
      },
      { status: 400 }
    );
  }

  // Batch totals rolled up from the lines
  const quantityProducedNum = normalisedItems.reduce((s, i) => s + i.quantityProduced, 0);
  const goodPartsNum = normalisedItems.reduce((s, i) => s + i.goodParts, 0);
  const rejectedPartsNum = normalisedItems.reduce((s, i) => s + i.rejectedParts, 0);

  const totalScrap =
    runnerRaiserScrapNum +
    spillageScrapNum +
    piggingScrapNum +
    rejectedPartScrapNum;

  // Expected output weight is the sum of each line's good parts x its weight
  const expectedOutput = normalisedItems.reduce(
    (sum, i) => sum + i.goodParts * (partById.get(i.partId)?.weightPerPiece ?? 0),
    0
  );
  // Everything charged into the furnace counts as input: the fresh ingot, the
  // scrap re-melted at stage 1, and any metal carried over from the previous
  // heat. Metal left behind was never available to this batch's castings, so it
  // comes off the input rather than counting against it.
  const meltInput = charge - heel;
  const efficiency = meltInput > 0 ? (expectedOutput / meltInput) * 100 : 0;


  // Scrap takes the grade of the heat it came off
  const heatGrade = gradeName(record.ingotGrade as never);

  /*
   * Where this batch's scrap goes - and it is decided ONCE, then written down.
   *
   * A batch keeps the destination it first booked to for the rest of its
   * life, whatever the pooling switch says later. Three cases:
   *
   *  - already carries a scrapGrade: it was booked to SCRAP0, and it stays
   *    booked to SCRAP0, so a correction adjusts the line that holds the
   *    metal instead of moving kilos between two lines;
   *  - already has a scrap figure but no scrapGrade: it was booked per alloy
   *    before pooling was turned on, and that is where its metal is;
   *  - nothing booked yet: today's setting decides.
   *
   * Without the first two, turning the switch over would silently restate
   * batches that are already on the shelf.
   */
  const scrapAlreadyBooked =
    record.runnerRaiserScrap +
    record.spillageScrap +
    (record.piggingScrap ?? 0) +
    record.rejectedPartScrap;
  const pooledGradeId =
    record.scrapGradeId ??
    (scrapAlreadyBooked > 0 ? null : await scrapDestinationGradeId());
  const batchGrade = record.scrapGrade?.name
    ?? (pooledGradeId ? SCRAP_POOL_GRADE : heatGrade);

  /*
   * A correction that lowers a scrap figure takes metal back out of stock, and
   * that stock may already have been re-melted into another heat. Check before
   * writing anything rather than leaving a line negative.
   *
   * Runs for any batch, not just a closed one: a figure first entered at the
   * castings stage can be lowered while the batch is still open, and that
   * takes real metal back out of a real stock line.
   */
  {
    const reductions = [
      { form: "RUNNER_RAISER" as const, was: record.runnerRaiserScrap, now: runnerRaiserScrapNum },
      { form: "SPILLAGE" as const, was: record.spillageScrap, now: spillageScrapNum },
      { form: "PIGGING" as const, was: record.piggingScrap, now: piggingScrapNum },
      { form: "REJECTED_PART" as const, was: record.rejectedPartScrap, now: rejectedPartScrapNum },
    ];
    for (const r of reductions) {
      const delta = r.now - r.was;
      if (delta >= 0) continue;
      const type = scrapLineFor(r.form, batchGrade);
      const stock = await prisma.inventory.findUnique({ where: { type } });
      const available = stock?.quantity ?? 0;
      if (available + delta < 0) {
        return NextResponse.json(
          {
            error: `Lowering that scrap figure would take ${type} below zero - only ${available} g is in stock and some has already been used.`,
          },
          { status: 400 }
        );
      }
    }
  }

  /*
   * Good castings become pieces on the shop floor, waiting at the first
   * station of each part's route. A part with no route has nothing defined to
   * do to it, so its castings go straight to finished stock.
   *
   * Rejected castings usually do not: they were judged at the furnace, weighed
   * there and booked to the melt as metal, so they never became pieces.
   * A DECORED part is the exception - its rejects still have their cores in
   * them and cannot be melted until the sand is out, so they queue at the
   * decoring station in a pile of their own. See productionMoves.
   *
   * On an amendment only the difference moves, so correcting 10 good to 8
   * takes 2 back out - and is refused if a station has already worked them.
   */
  const routes = await routesFor(normalisedItems.map((i) => i.partId));
  const processNames = await processNamesFor(routes);
  /*
   * What this batch has already put on the floor.
   *
   * Keyed on whether castings were recorded, not on whether the batch is
   * closed: they are now counted at their own stage, so an open batch can
   * already have pieces standing at a station. Reading this as "nothing"
   * would book the same castings a second time when the batch is closed.
   */
  const pieceBefore =
    record.items.length > 0
      ? productionMoves(
          record.items.map((i) => ({
            partId: i.partId,
            goodParts: i.goodParts,
            // Carried through because a decored part's rejects are pieces on
            // the floor now. Without them, recording the castings a second
            // time would stack a fresh reject pile on top of the first.
            rejectedParts: i.rejectedParts,
          })),
          routes
        )
      : new Map();
  const pieceAfter = productionMoves(normalisedItems, routes);
  const pieceDeltas = stageDelta(pieceBefore, pieceAfter);

  const result = await prisma.$transaction(async (tx) => {
    // Replace the lines outright: completing a batch is the first time parts
    // are recorded, and re-running it should not double them up.
    await tx.productionItem.deleteMany({ where: { productionRecordId: id } });

    const updated = await tx.productionRecord.update({
      where: { id },
      data: {
        /*
         * The castings stage leaves the batch open - there is more to come -
         * but it is no longer merely charged, so a batch that was still
         * PENDING moves on. Leaving it there would have the list saying
         * "nothing known but the charge" about a heat whose castings are
         * counted and whose leftover metal the next heat can already claim.
         */
        status: closing
          ? "COMPLETED"
          : record.status === "PENDING"
          ? "UPDATED"
          : record.status,
        items: { create: normalisedItems },
        quantityProduced: quantityProducedNum,
        goodParts: goodPartsNum,
        rejectedParts: rejectedPartsNum,
        runnerRaiserScrap: runnerRaiserScrapNum,
        spillageScrap: spillageScrapNum,
        piggingScrap: piggingScrapNum,
        rejectedPartScrap: rejectedPartScrapNum,
        /*
         * Written the first time this batch books any scrap, and never
         * rewritten: `pooledGradeId` is the batch's own stored value when it
         * has one. This is what DELETE and amend read to give the metal back
         * to the line that actually holds it.
         */
        scrapGradeId: pooledGradeId,
        metalRemaining: heel,
        totalScrap,
        efficiency,
        ...(typeof notes === "string" ? { notes: notes || null } : {}),
      },
      include: recordInclude,
    });

    /*
     * Book the scrap this batch generated, onto this grade's stock lines.
     *
     * Only the DIFFERENCE moves. `already` is what this batch has booked so
     * far, and that is simply the figure it has stored - whichever stage put
     * it there, the stored value and the booked value are the same number.
     *
     * It used to read `wasCompleted ? record.x : 0`, which was right only
     * while the closing stage was the first and last place any scrap figure
     * was entered. Once the rejected-part weight moved to the CASTINGS stage,
     * closing the batch found a stored 2 kg, an `already` of 0, and booked the
     * same 2 kg a second time - and re-saving the castings count did it again.
     * The stock line then held metal no batch could account for, and deleting
     * the batch gave back only one of the two credits.
     */
    const scrapGenerated = [
      {
        type: scrapLineFor("RUNNER_RAISER", batchGrade),
        amount: runnerRaiserScrapNum,
        already: record.runnerRaiserScrap,
      },
      {
        type: scrapLineFor("SPILLAGE", batchGrade),
        amount: spillageScrapNum,
        already: record.spillageScrap,
      },
      {
        // Its own line, so a later heat can be charged with pigs by name
        type: scrapLineFor("PIGGING", batchGrade),
        amount: piggingScrapNum,
        already: record.piggingScrap,
      },
      {
        type: scrapLineFor("REJECTED_PART", batchGrade),
        amount: rejectedPartScrapNum,
        already: record.rejectedPartScrap,
      },
    ];

    for (const scrap of scrapGenerated) {
      const delta = scrap.amount - scrap.already;
      if (delta === 0) continue;

      const stock = await tx.inventory.findUnique({ where: { type: scrap.type } });
      const prevQty = stock?.quantity || 0;

      await tx.inventory.upsert({
        where: { type: scrap.type },
        update: { quantity: { increment: delta }, lastUpdated: new Date() },
        create: { type: scrap.type, quantity: Math.max(0, delta) },
      });

      await tx.inventoryLog.create({
        data: {
          type: scrap.type,
          // A correction, if this line had a figure before; otherwise the
          // first booking. Reads off the figures rather than the status, which
          // said "ADD" for a correction made before the batch was closed.
          action: scrap.already !== 0 ? "ADJUST" : "ADD",
          quantity: delta,
          previousQty: prevQty,
          newQty: prevQty + delta,
          reference: "Production",
          referenceId: id,
          notes:
            scrap.already !== 0
              ? `Corrected on production batch ${updated.batchNumber} (was ${scrap.already} g, now ${scrap.amount} g)`
              : `Generated from production batch ${updated.batchNumber}`,
          createdBy: userId,
        },
      });
    }

    const refusal = await applyStageMoves(tx, pieceDeltas, {
      reference: "PRODUCTION",
      referenceId: id,
      notes: `Castings from batch ${updated.batchNumber}`,
      userId,
      describe: (partId, stageKey) =>
        describeStage(stageKey, routes.get(partId) ?? [], processNames),
      partLabel: (partId) => partById.get(partId)?.partCode ?? "that part",
    });
    if (refusal) throw new PieceMoveRefused(refusal);

    return updated;
  });

  return NextResponse.json({ success: true, data: result });
}

/**
 * DELETE - remove a batch and put back the metal it moved.
 *
 * Admin only, for the same reason amending is: this reverses stock movements
 * that have already been booked, which is a correction rather than routine
 * work.
 *
 * The batch's original inventory log entries are LEFT IN PLACE and reversing
 * entries are written alongside them. Deleting them would make the stock
 * figures unexplainable - the metal would move with nothing in the history
 * saying why. The reversal notes name the batch, so the pair reads as what it
 * is: booked, then undone.
 */
export async function DELETE(
  request: NextRequest,
  ctx: RouteContext<"/api/production/[id]">
) {
  try {
    const session = await getSession();
    if (!session) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }
    if (!canAmendCompletedBatch(session)) {
      return NextResponse.json(
        { error: "Only an admin can delete a production batch" },
        { status: 403 }
      );
    }

    const { id } = await ctx.params;
    /*
     * The shared shape, and it matters here more than anywhere.
     *
     * This handler used to select items and carriedTo only. batchMovements
     * reads the charge off `charges`, which was therefore always undefined -
     * so deleting a batch reversed the scrap it generated but silently left
     * the metal it was CHARGED with out of stock. The books lost the charge
     * of every deleted batch.
     */
    const record = await prisma.productionRecord.findUnique({
      where: { id },
      include: recordInclude,
    });
    if (!record) {
      return NextResponse.json({ error: "Batch not found" }, { status: 404 });
    }

    // A later heat is built on the metal this one left behind. Deleting it
    // would leave that batch charged with metal from a batch that no longer
    // exists - so the later one has to go, or be amended, first.
    if (record.carriedTo) {
      return NextResponse.json(
        {
          error: `Batch ${record.carriedTo.batchNumber} was charged with the metal this batch left in the furnace. Delete or amend that batch first.`,
        },
        { status: 400 }
      );
    }

    // What this batch put on the shop floor, so it can be taken back off
    const routes = await routesFor(record.items.map((i) => i.partId));
    const processNames = await processNamesFor(routes);
    // Castings are recorded before the batch closes, so an open batch may
    // have put pieces on the floor that have to come back off
    const pieceMoves =
      record.items.length > 0
        ? productionMoves(record.items, routes)
        : new Map();
    const partCodes = new Map(
      (
        await prisma.part.findMany({
          where: { id: { in: record.items.map((i) => i.partId) } },
          select: { id: true, partCode: true },
        })
      ).map((p) => [p.id, p.partCode])
    );

    // Undo exactly what this batch did: the reverse of its own movements
    const moves = batchMovements(record);
    const reversals = new Map<AluminumType, number>();
    for (const [type, amount] of moves) {
      if (amount !== 0) reversals.set(type, -amount);
    }

    // Metal this batch generated may already have gone into another heat, so
    // taking it back out could leave a line short. Checked before anything is
    // written rather than failing halfway.
    for (const [type, delta] of reversals) {
      if (delta >= 0) continue;
      const stock = await prisma.inventory.findUnique({ where: { type } });
      const available = stock?.quantity ?? 0;
      if (available + delta < 0) {
        return NextResponse.json(
          {
            error: `Deleting this batch would take ${type} below zero - it produced ${formatWeight(-delta)} but only ${formatWeight(available)} is left, so some has already been used.`,
          },
          { status: 400 }
        );
      }
    }

    await prisma.$transaction(async (tx) => {
      for (const [type, delta] of reversals) {
        const stock = await tx.inventory.findUnique({ where: { type } });
        const prevQty = stock?.quantity ?? 0;

        await tx.inventory.upsert({
          where: { type },
          update: { quantity: { increment: delta }, lastUpdated: new Date() },
          create: { type, quantity: Math.max(0, delta) },
        });

        await tx.inventoryLog.create({
          data: {
            type,
            action: "ADJUST",
            quantity: delta,
            previousQty: prevQty,
            newQty: prevQty + delta,
            reference: "Production",
            referenceId: id,
            notes: `Reversed - production batch ${record.batchNumber} was deleted`,
            createdBy: session.id,
          },
        });
      }

      // The castings this batch put on the floor come back off it. Refused if
      // a station has already worked them - those pieces are past the point
      // where deleting the batch can pretend they never existed.
      const pieceRefusal = await applyStageMoves(tx, reverseMoves(pieceMoves), {
        reference: "PRODUCTION",
        referenceId: id,
        notes: `Reversed - production batch ${record.batchNumber} was deleted`,
        userId: session.id,
        describe: (partId, stageKey) =>
          describeStage(stageKey, routes.get(partId) ?? [], processNames),
        partLabel: (partId) => partCodes.get(partId) ?? "that part",
      });
      if (pieceRefusal) throw new PieceMoveRefused(pieceRefusal);

      // The line items go with it; the log entries above deliberately do not
      await tx.productionItem.deleteMany({ where: { productionRecordId: id } });
      await tx.productionRecord.delete({ where: { id } });
    });

    return NextResponse.json({
      success: true,
      message: `Batch ${record.batchNumber} deleted and its metal returned to stock`,
    });
  } catch (error) {
    if (error instanceof PieceMoveRefused) {
      return NextResponse.json({ error: error.message }, { status: 400 });
    }
    console.error("Error deleting production record:", error);
    return NextResponse.json(
      { error: "Failed to delete production record" },
      { status: 500 }
    );
  }
}
