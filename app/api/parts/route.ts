import { NextRequest, NextResponse } from "next/server";
import prisma from "@/lib/prisma";
import { activeGrades } from "@/lib/grades";
import { getSession, isAdmin } from "@/lib/auth";
import { canRead, canWrite } from "@/lib/permissions";
import { parsePagination, buildPaginationMeta } from "@/lib/pagination";
import { Prisma } from "@prisma/client";

// GET - List all parts
export async function GET(request: NextRequest) {
  try {
    const session = await getSession();
    if (!session) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    
    if (!canRead(session, "parts")) {
      return NextResponse.json(
        { error: "You do not have access to this data" },
        { status: 403 }
      );
    }
const { searchParams } = new URL(request.url);
    const { paginated, page, pageSize, skip, take } = parsePagination(searchParams);
    const search = searchParams.get("search")?.trim();
    const status = searchParams.get("status")?.trim();
    const alloy = searchParams.get("alloy")?.trim();

    /*
     * Filters are applied in the database so they span every page, not just
     * the rows already loaded in the browser.
     *
     * Active-only stays the DEFAULT rather than the rule: the production form
     * reads this list to fill its part dropdown and must never offer a retired
     * part. But the catalogue has a Status column, and with the rule hard-coded
     * that column could only ever say "Active" - a retired part simply vanished
     * with nothing to say where it went.
     */
    const where: Prisma.PartWhereInput = {
      ...(status === "all" ? {} : { isActive: status !== "inactive" }),
      ...(alloy ? { alloyGrade: alloy } : {}),
      ...(search
        ? {
            OR: [
              { name: { contains: search, mode: "insensitive" as const } },
              { partCode: { contains: search, mode: "insensitive" as const } },
              { description: { contains: search, mode: "insensitive" as const } },
            ],
          }
        : {}),
    };

    // Unpaginated callers (the production part dropdown) still get everything
    if (!paginated) {
      const parts = await prisma.part.findMany({
        where,
        orderBy: { createdAt: "desc" },
        include: routeInclude,
      });

      /*
       * The grade of the last heat that poured each part, for callers that
       * book scrap against it.
       *
       * Scrap carries the grade of the metal, not of the drawing: the fettling
       * sheet needs to know that a part listed as LM6 was last poured out of
       * an LM9 heat, or it books LM9 runner to the LM6 line and puts the next
       * heat out of spec.
       *
       * Opt-in, and one DISTINCT ON rather than a sub-select per row: the
       * catalogue page reads this list too and has no use for it.
       */
      if (searchParams.get("withLastHeat") === "1" && parts.length > 0) {
        const latest = await prisma.$queryRaw<
          Array<{ partId: string; gradeId: string; gradeName: string; date: Date }>
        >`
          SELECT DISTINCT ON (pi."partId")
                 pi."partId"   AS "partId",
                 g."id"        AS "gradeId",
                 g."name"      AS "gradeName",
                 pr."date"     AS "date"
            FROM "production_items" pi
            JOIN "production_records" pr ON pr."id" = pi."productionRecordId"
            JOIN "alloy_grades" g        ON g."id" = pr."resultGradeId"
           WHERE pi."partId" IN (${Prisma.join(parts.map((p) => p.id))})
           ORDER BY pi."partId", pr."date" DESC, pr."createdAt" DESC
        `;
        const byPart = new Map(latest.map((r) => [r.partId, r]));
        return NextResponse.json({
          success: true,
          data: parts.map((part) => {
            const heat = byPart.get(part.id);
            return {
              ...part,
              // Null for a part no heat has poured yet - the form then has
              // nothing better to offer than the part master
              lastHeatGrade: heat
                ? { id: heat.gradeId, name: heat.gradeName, date: heat.date }
                : null,
            };
          }),
        });
      }

      return NextResponse.json({ success: true, data: parts });
    }

    /*
     * Headline figures for the catalogue page.
     *
     * Counted in the database over every part, not over the ten rows on
     * screen - the cards used to read "Total Parts 10, Active Parts 17",
     * because one was the page and the other the catalogue.
     */
    const summary = searchParams.get("summary") === "1"
      ? await (async () => {
          const [partCount, unmapped, madeByPart, readyStock] = await Promise.all([
            prisma.part.count({ where: { isActive: true } }),
            prisma.part.count({
              where: { isActive: true, routeSteps: { none: {} } },
            }),
            prisma.productionItem.groupBy({
              by: ["partId"],
              _sum: { quantityProduced: true },
              orderBy: { _sum: { quantityProduced: "desc" } },
              take: 1,
            }),
            prisma.partStage.aggregate({
              where: { stageKey: "READY" },
              _sum: { quantity: true },
            }),
          ]);

          const top = madeByPart[0];
          const topPart = top
            ? await prisma.part.findUnique({
                where: { id: top.partId },
                select: { partCode: true, name: true },
              })
            : null;

          const madeTotal = await prisma.productionItem.aggregate({
            _sum: { quantityProduced: true },
          });

          return {
            parts: partCount,
            /** Active parts nobody has mapped out yet - they cannot be tracked. */
            withoutSteps: unmapped,
            totalMade: madeTotal._sum.quantityProduced ?? 0,
            readyStock: readyStock._sum.quantity ?? 0,
            mostMade: topPart
              ? {
                  partCode: topPart.partCode,
                  name: topPart.name,
                  quantity: top?._sum.quantityProduced ?? 0,
                }
              : null,
          };
        })()
      : undefined;

    const [parts, total] = await Promise.all([
      prisma.part.findMany({
        where,
        orderBy: { createdAt: "desc" },
        skip,
        take,
        include: routeInclude,
      }),
      prisma.part.count({ where }),
    ]);

    return NextResponse.json({
      success: true,
      data: parts,
      ...(summary ? { summary } : {}),
      pagination: buildPaginationMeta(total, { page, pageSize }),
    });
  } catch (error) {
    console.error("Error fetching parts:", error);
    return NextResponse.json(
      { error: "Failed to fetch parts" },
      { status: 500 }
    );
  }
}

/**
 * Validates a part's route - the ordered processes its castings pass through.
 *
 * The route is what makes piece tracking possible: ten castings moving through
 * three stations are ten pieces, not thirty, and knowing the order is the only
 * way to tell those apart. It is replaced wholesale on save rather than
 * patched step by step, so the stored sequence is always contiguous and in
 * order - there is no way to leave a gap behind.
 *
 * An empty route is allowed. A part that has not been mapped out yet is an
 * ordinary state, especially before the shop has worked through its catalogue.
 */
async function validateRoute(
  raw: unknown
): Promise<
  | { ok: true; steps: Array<{ activityTypeId: string; sequence: number }> }
  | { ok: false; error: string }
> {
  if (raw === undefined || raw === null) return { ok: true, steps: [] };
  if (!Array.isArray(raw)) {
    return { ok: false, error: "The route must be a list of processes" };
  }
  if (raw.length === 0) return { ok: true, steps: [] };

  const ids: string[] = [];
  for (const step of raw) {
    const id = typeof step === "string" ? step : step?.activityTypeId;
    if (!id || typeof id !== "string") {
      return { ok: false, error: "Every step in the route needs a process" };
    }
    // The same station twice would make an entry for it ambiguous - which of
    // the two is this? The database refuses it as well.
    if (ids.includes(id)) {
      return {
        ok: false,
        error: "A process can only appear once in a route",
      };
    }
    ids.push(id);
  }

  const known = await prisma.activityType.findMany({
    where: { id: { in: ids } },
    select: { id: true, isActive: true, name: true },
  });
  if (known.length !== ids.length) {
    return { ok: false, error: "That process no longer exists" };
  }
  const inactive = known.find((a) => !a.isActive);
  if (inactive) {
    return {
      ok: false,
      error: `${inactive.name} is switched off - turn it back on in Settings before routing parts through it`,
    };
  }

  // Position comes from the order they were sent in, so the caller never has
  // to keep sequence numbers straight
  return {
    ok: true,
    steps: ids.map((activityTypeId, index) => ({
      activityTypeId,
      sequence: index + 1,
    })),
  };
}

/** Route steps, in order, with the process named. */
const routeInclude = {
  routeSteps: {
    orderBy: { sequence: "asc" },
    include: {
      activityType: {
        // judgesRejects comes too: the production screen reads it to work out
        // whether this part's rejected-part weight is the furnace's figure or
        // the fettling shop's. See lib/parts.ts.
        //
        // cutsRunnerRaiser with it, because WHERE that station sits in the
        // route decides what a rejected casting weighs when it goes to the
        // melt: still gated if the runner has not been cut off it yet, just
        // the casting once it has. See meltWeightOf in lib/parts.ts.
        select: {
          id: true,
          name: true,
          judgesRejects: true,
          cutsRunnerRaiser: true,
        },
      },
    },
  },
} satisfies Prisma.PartInclude;

/**
 * Validates the two weights a part is described by.
 *
 * Expected scrap is not among them: it is the gating poured with the casting
 * and cut off again, so it is exactly the difference between these two, and
 * lib/parts.ts works it out wherever it is shown. Nothing writes it, so nothing
 * can write a value that contradicts the weights.
 *
 * Both inputs arrive in grams; callers convert from the kg the operator types.
 */
function castingWeights(
  weightPerPieceInput: unknown,
  pouringWeightInput: unknown
): { ok: true; value: { weightPerPiece: number; pouringWeight: number | null } } | { ok: false; error: string } {
  const weightPerPiece = parseFloat(String(weightPerPieceInput));
  if (!Number.isFinite(weightPerPiece) || weightPerPiece <= 0) {
    return { ok: false, error: "Part weight must be a number greater than zero" };
  }

  // Left blank stays blank. A part whose gating nobody has measured is a real
  // state, and null records it honestly - substituting the finished weight
  // would assert the mould takes no extra metal, which is never true.
  if (pouringWeightInput === undefined || pouringWeightInput === null || pouringWeightInput === "") {
    return { ok: true, value: { weightPerPiece, pouringWeight: null } };
  }

  const pouringWeight = parseFloat(String(pouringWeightInput));
  if (!Number.isFinite(pouringWeight) || pouringWeight <= 0) {
    return { ok: false, error: "Pouring weight must be a number greater than zero" };
  }

  // Less metal poured than the casting weighs is not a tolerance question -
  // it is a typo, and it would otherwise produce negative expected scrap.
  if (pouringWeight < weightPerPiece) {
    return {
      ok: false,
      error: "Pouring weight cannot be less than the finished part weight - the gating is poured on top of the casting",
    };
  }

  return { ok: true, value: { weightPerPiece, pouringWeight } };
}

// POST - Create new part
export async function POST(request: NextRequest) {
  try {
    const session = await getSession();
    if (!session) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    
    if (!canWrite(session, "parts")) {
      return NextResponse.json(
        { error: "You do not have permission to change this data" },
        { status: 403 }
      );
    }

    const body = await request.json();
    const {
      partCode,
      name,
      description,
      weightPerPiece,
      pouringWeight,
      alloyGrade,
      // The ordered processes this part's castings pass through
      route,
    } = body;

    // The alloy decides which scrap line a rejected casting is booked to, so
    // an unknown one would quietly send metal to the wrong place
    /*
     * The alloy has to be one the foundry actually runs. Read from the master
     * rather than a constant, so a grade added in Settings can be specified
     * on a part the same day.
     */
    if (alloyGrade !== undefined) {
      const names = (await activeGrades()).map((g) => g.name);
      if (!names.includes(String(alloyGrade))) {
        return NextResponse.json(
          { error: `Alloy must be one of ${names.join(", ")}` },
          { status: 400 }
        );
      }
    }

    if (!partCode || !name || !weightPerPiece) {
      return NextResponse.json(
        { error: "Part code, name, and weight are required" },
        { status: 400 }
      );
    }

    const existingPart = await prisma.part.findUnique({
      where: { partCode },
    });

    if (existingPart) {
      return NextResponse.json(
        { error: "Part code already exists" },
        { status: 400 }
      );
    }

    const weights = castingWeights(weightPerPiece, pouringWeight);
    if (!weights.ok) {
      return NextResponse.json({ error: weights.error }, { status: 400 });
    }

    const routeCheck = await validateRoute(route);
    if (!routeCheck.ok) {
      return NextResponse.json({ error: routeCheck.error }, { status: 400 });
    }

    const part = await prisma.part.create({
      data: {
        partCode,
        name,
        description: description || null,
        ...weights.value,
        ...(alloyGrade !== undefined ? { alloyGrade: String(alloyGrade) } : {}),
        isActive: true,
        routeSteps: { create: routeCheck.steps },
      },
      include: routeInclude,
    });

    return NextResponse.json({ success: true, data: part }, { status: 201 });
  } catch (error) {
    console.error("Error creating part:", error);
    return NextResponse.json(
      { error: "Failed to create part" },
      { status: 500 }
    );
  }
}

// PUT - Update part
export async function PUT(request: NextRequest) {
  try {
    const session = await getSession();
    if (!session) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    
    if (!canWrite(session, "parts")) {
      return NextResponse.json(
        { error: "You do not have permission to change this data" },
        { status: 403 }
      );
    }

    const body = await request.json();
    const {
      id,
      partCode,
      name,
      description,
      weightPerPiece,
      pouringWeight,
      isActive,
      alloyGrade,
      route,
    } = body;

    if (!id) {
      return NextResponse.json({ error: "Part ID is required" }, { status: 400 });
    }

    // Same check as on create - an unknown alloy would send a rejected
    // casting's metal to a stock line that does not exist
    /*
     * The alloy has to be one the foundry actually runs. Read from the master
     * rather than a constant, so a grade added in Settings can be specified
     * on a part the same day.
     */
    if (alloyGrade !== undefined) {
      const names = (await activeGrades()).map((g) => g.name);
      if (!names.includes(String(alloyGrade))) {
        return NextResponse.json(
          { error: `Alloy must be one of ${names.join(", ")}` },
          { status: 400 }
        );
      }
    }

    const weights = castingWeights(weightPerPiece, pouringWeight);
    if (!weights.ok) {
      return NextResponse.json({ error: weights.error }, { status: 400 });
    }

    const routeCheck = await validateRoute(route);
    if (!routeCheck.ok) {
      return NextResponse.json({ error: routeCheck.error }, { status: 400 });
    }

    /*
     * The part code is how the shop, the customer POs and every piece of
     * paper name this casting, so renaming it is an admin's decision alone.
     *
     * For anyone else the code that came in is ignored and the stored one
     * kept, rather than refused: the edit form sends the whole part back, so
     * refusing would block an ordinary name or weight correction. The code is
     * only touched when it actually differs, and never to one another part
     * already holds - its history travels with the part's id, not its code,
     * so a rename keeps every batch, movement and order line attached.
     */
    const current = await prisma.part.findUnique({
      where: { id },
      select: { partCode: true },
    });
    if (!current) {
      return NextResponse.json({ error: "Part not found" }, { status: 404 });
    }

    let codeChange: { partCode?: string } = {};
    const wantedCode = partCode === undefined ? "" : String(partCode).trim();
    if (wantedCode && wantedCode !== current.partCode) {
      if (!isAdmin(session)) {
        return NextResponse.json(
          { error: "Only an admin can change a part code" },
          { status: 403 }
        );
      }
      const clash = await prisma.part.findUnique({
        where: { partCode: wantedCode },
        select: { id: true },
      });
      if (clash && clash.id !== id) {
        return NextResponse.json(
          { error: "Part code already exists" },
          { status: 400 }
        );
      }
      codeChange = { partCode: wantedCode };
    }

    /*
     * The route is amended step by step, NOT wiped and recreated.
     *
     * It used to delete every step and create them again, on the stated
     * grounds that "route steps carry no history of their own". They carry
     * something worse than history: PartStage.routeStepId cascades on delete,
     * so wiping the route destroyed the queue balances with pieces standing
     * in them. Every route edit - even one that only reordered it, or a save
     * that resent the same route unchanged - silently emptied the shop floor
     * for that part. The pieces disappeared from the live table while the
     * piece ledger kept reporting their last balance forever, which is how a
     * part came to show 38 on the floor with nothing visible at any station.
     *
     * So: steps that stay keep their ids and their queues. Steps genuinely
     * removed are refused while pieces stand on them, because moving somebody
     * else's work-in-progress is a decision for the shop, not a side effect of
     * editing a route.
     *
     * The reordering problem the old comment describes is real -
     * (partId, sequence) is unique, so shuffling collides halfway through -
     * and is solved by parking the survivors on negative sequences first.
     * Nothing else can hold a negative, so the placeholders cannot collide.
     */
    const existingSteps =
      route !== undefined
        ? await prisma.partRouteStep.findMany({
            where: { partId: id },
            select: {
              id: true,
              activityTypeId: true,
              sequence: true,
              activityType: { select: { name: true } },
            },
          })
        : [];

    if (route !== undefined) {
      const wanted = new Set(routeCheck.steps.map((s) => s.activityTypeId));
      const removed = existingSteps.filter((s) => !wanted.has(s.activityTypeId));

      if (removed.length > 0) {
        // Pieces standing at, or in repair from, a step about to go
        const stranded = await prisma.partStage.findMany({
          where: {
            partId: id,
            routeStepId: { in: removed.map((s) => s.id) },
            quantity: { not: 0 },
          },
          select: { routeStepId: true, quantity: true, stageKey: true },
        });
        if (stranded.length > 0) {
          const nameOf = new Map(removed.map((s) => [s.id, s.activityType.name]));
          const where = stranded
            .map(
              (st) =>
                `${st.quantity} at ${nameOf.get(st.routeStepId ?? "") ?? "a step"}${
                  st.stageKey.startsWith("REWORK:") ? " (repair)" : ""
                }`
            )
            .join(", ");
          return NextResponse.json(
            {
              error: `This part still has pieces on steps you are removing - ${where}. Move or count them off those stations on the Shop Floor page first, then change the route.`,
            },
            { status: 409 }
          );
        }
      }
    }

    const part = await prisma.$transaction(async (tx) => {
      if (route !== undefined) {
        const wanted = new Set(routeCheck.steps.map((s) => s.activityTypeId));
        const keep = existingSteps.filter((s) => wanted.has(s.activityTypeId));

        // Only steps the new route does not contain. Their queues are empty -
        // checked above - so cascading their stage rows loses nothing.
        const removedIds = existingSteps
          .filter((s) => !wanted.has(s.activityTypeId))
          .map((s) => s.id);
        if (removedIds.length > 0) {
          await tx.partRouteStep.deleteMany({ where: { id: { in: removedIds } } });
        }

        // Park the survivors out of the way so the final sequences cannot
        // collide with a sequence somebody else still holds
        for (const [index, step] of keep.entries()) {
          await tx.partRouteStep.update({
            where: { id: step.id },
            data: { sequence: -(index + 1) },
          });
        }

        const byActivity = new Map(keep.map((s) => [s.activityTypeId, s.id]));
        for (const step of routeCheck.steps) {
          const existingId = byActivity.get(step.activityTypeId);
          if (existingId) {
            await tx.partRouteStep.update({
              where: { id: existingId },
              data: { sequence: step.sequence },
            });
          } else {
            await tx.partRouteStep.create({
              data: {
                partId: id,
                activityTypeId: step.activityTypeId,
                sequence: step.sequence,
              },
            });
          }
        }
      }

      return tx.part.update({
        where: { id },
        data: {
          ...codeChange,
          name,
          description,
          ...weights.value,
          ...(alloyGrade !== undefined ? { alloyGrade: String(alloyGrade) } : {}),
          isActive: isActive ?? true,
        },
        include: routeInclude,
      });
    });

    return NextResponse.json({ success: true, data: part });
  } catch (error) {
    console.error("Error updating part:", error);
    return NextResponse.json(
      { error: "Failed to update part" },
      { status: 500 }
    );
  }
}

// DELETE - Soft delete part
export async function DELETE(request: NextRequest) {
  try {
    const session = await getSession();
    if (!session) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    
    if (!canWrite(session, "parts")) {
      return NextResponse.json(
        { error: "You do not have permission to change this data" },
        { status: 403 }
      );
    }

    const { searchParams } = new URL(request.url);
    const id = searchParams.get("id");

    if (!id) {
      return NextResponse.json({ error: "Part ID is required" }, { status: 400 });
    }

    await prisma.part.update({
      where: { id },
      data: { isActive: false },
    });

    return NextResponse.json({ success: true, message: "Part deleted" });
  } catch (error) {
    console.error("Error deleting part:", error);
    return NextResponse.json(
      { error: "Failed to delete part" },
      { status: 500 }
    );
  }
}
