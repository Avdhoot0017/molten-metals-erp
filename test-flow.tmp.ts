/**
 * The three changes, end to end over HTTP.
 *
 * Runs against the dev server with real rows, because that is the only place
 * the permissions, the route resolution, the piece ledger and the stock
 * movements all meet. Everything it creates is named TESTRR* and deleted at
 * the end, and the last thing it does is prove every inventory line and every
 * piece stage is back exactly where it started - the restored production data
 * has to be untouched by having been tested against.
 */
import { SignJWT } from "jose";
import prisma from "./lib/prisma";
import { parseDateOnly } from "./lib/fettling";

const BASE = process.env.TEST_BASE ?? "http://localhost:3100";
const SECRET = new TextEncoder().encode(process.env.JWT_SECRET!);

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
function eq(name: string, actual: unknown, expected: unknown) {
  check(name, JSON.stringify(actual) === JSON.stringify(expected), `expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
}

async function tokenFor(role: string) {
  const user = await prisma.user.findFirst({ where: { role: role as never, isActive: true } });
  if (!user) throw new Error(`no ${role} in the database`);
  return new SignJWT({ id: user.id, email: user.email, name: user.name, role: user.role })
    .setProtectedHeader({ alg: "HS256" })
    .setExpirationTime("1h")
    .setIssuedAt()
    .sign(SECRET);
}

type Res = { status: number; body: Record<string, unknown> };
async function call(token: string, path: string, method: string, body?: unknown): Promise<Res> {
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers: {
      "Content-Type": "application/json",
      cookie: `molten-metal-session=${token}`,
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  let parsed: Record<string, unknown> = {};
  try {
    parsed = await res.json();
  } catch {
    parsed = { error: `non-json (${res.status})` };
  }
  return { status: res.status, body: parsed };
}

const kg = (g: number) => Math.round(g) / 1000;

async function stockSnapshot() {
  const rows = await prisma.inventory.findMany({ select: { type: true, quantity: true } });
  return new Map(rows.map((r) => [r.type, r.quantity]));
}
async function stageSnapshot() {
  const rows = await prisma.partStage.findMany({
    where: { quantity: { not: 0 } },
    select: { partId: true, stageKey: true, quantity: true },
  });
  return new Map(rows.map((r) => [`${r.partId}|${r.stageKey}`, r.quantity]));
}

async function main() {
  const admin = await tokenFor("ADMIN");
  const prod = await tokenFor("PRODUCTION_MANAGER");
  const fett = await tokenFor("FETTLING_MANAGER");

  const stockBefore = await stockSnapshot();
  const stagesBefore = await stageSnapshot();

  /*
   * A furnace with room for two more heats.
   *
   * The app refuses a fourth batch on a furnace that already has three open,
   * which is a real rule and not something to work around - but it is about
   * the plant's own work in progress, and taking the first active furnace
   * meant this run failed whenever the shop happened to have three heats
   * going. Picks one that is genuinely free instead.
   */
  const furnace = await (async () => {
    const candidates = await prisma.furnace.findMany({ where: { isActive: true } });
    for (const option of candidates) {
      const open = await prisma.productionRecord.count({
        where: { furnaceId: option.id, status: { not: "COMPLETED" } },
      });
      if (open === 0) return { row: option, borrowed: false };
    }
    /*
     * Every furnace is busy, so the test brings its own.
     *
     * This plant runs one bhatti and had three heats going, so there was no
     * free one to pour a test batch on - and completing one of the shop's own
     * heats to make room is not this script's business. Created here and
     * deleted in cleanup, after the test batches that stand on it.
     */
    const made = await prisma.furnace.create({
      data: { name: `TESTRR furnace ${Date.now()}`, isActive: true },
    });
    return { row: made, borrowed: true };
  })();
  const lm9 = await prisma.alloyGrade.findFirstOrThrow({ where: { name: "LM9" } });
  const decoring = await prisma.activityType.findFirstOrThrow({ where: { name: "De Coring" } });
  const riser = await prisma.activityType.findFirstOrThrow({ where: { name: "Riser Cutting" } });
  const employee = await prisma.employee.findFirstOrThrow({ where: { isActive: true } });
  const decoringWas = decoring.judgesRejects;
  const riserCutsWas = riser.cutsRunnerRaiser;
  /** Ingot lent to the test so two heats can be charged; see below. */
  const LENT_INGOT = 150_000;

  // Fixtures, all removed at the end
  const created = { parts: [] as string[], batches: [] as string[], activities: [] as string[] };

  /*
   * Scrap pooling is forced OFF for the duration, and put back afterwards.
   *
   * Every scrap assertion below is about the real material model - that an
   * LM9 heat's spillage lands on the LM9 spillage line and nowhere else. The
   * temporary pooling mode deliberately sends all of it to SCRAP0 instead, so
   * with the switch on this whole suite fails by design and says nothing
   * about whether the code is right. Pinning it here means the result does
   * not depend on how the plant happens to have the switch set today. The
   * pooling mode has its own suite - test-scrap-pool.tmp.ts.
   */
  const poolWas =
    (await prisma.appSetting.findUnique({ where: { key: "scrapPoolEnabled" } }))
      ?.value === "true";
  if (poolWas) {
    await call(admin, "/api/settings", "PUT", { scrapPoolEnabled: false });
  }

  try {
    console.log("\nsetup");
    check(`scrap pooling held off for this run (plant has it ${poolWas ? "ON" : "off"})`, true);
    {
      const r = await call(admin, "/api/activity-types", "PUT", {
        id: decoring.id,
        judgesRejects: true,
      });
      check("De Coring can be ticked as judging rejects", r.status === 200, JSON.stringify(r.body));
    }
    {
      const r = await call(admin, "/api/activity-types", "PUT", {
        id: riser.id,
        cutsRunnerRaiser: true,
      });
      check("Riser Cutting can be ticked as cutting the runner", r.status === 200, JSON.stringify(r.body));
    }

    // CORED: fettling-free route, decoring second so "first step" and "judging
    // step" are provably different places
    let coredId = "";
    let plainId = "";
    {
      /*
       * Drawn as LM6, but every heat below pours it in LM9 - on purpose.
       *
       * Scrap carries the grade of the HEAT, not of the drawing, and while the
       * two agreed here this suite could not tell the difference: the runner
       * and reject assertions further down passed whichever grade the code
       * picked. With them disagreeing, every one of them is now a regression
       * test for the bug where an LM6 part poured out of an LM9 heat booked
       * its LM9 runner to the LM6 line.
       */
      const r = await call(admin, "/api/parts", "POST", {
        partCode: "TESTRR-CORED",
        name: "Test cored housing",
        weightPerPiece: 1000,
        pouringWeight: 1500,
        alloyGrade: "LM6",
        route: [riser.id, decoring.id],
      });
      coredId = String((r.body.data as { id: string } | undefined)?.id ?? "");
      check("a cored test part is created", r.status === 201 && !!coredId, JSON.stringify(r.body));
      if (coredId) created.parts.push(coredId);
    }
    {
      const r = await call(admin, "/api/parts", "POST", {
        partCode: "TESTRR-PLAIN",
        name: "Test plain cover",
        weightPerPiece: 1000,
        pouringWeight: 1500,
        alloyGrade: "LM9",
        route: [riser.id],
      });
      plainId = String((r.body.data as { id: string } | undefined)?.id ?? "");
      check("a plain test part is created", r.status === 201 && !!plainId, JSON.stringify(r.body));
      if (plainId) created.parts.push(plainId);
    }

    /*
     * Enough ingot to charge two heats with.
     *
     * The restored database holds whatever LM9 ingot the plant happens to have
     * - 20 kg on the day this was written, which is less than two 30 kg
     * charges, so the second heat could not be created at all and the whole
     * cored-heat half of this run was skipped. Lent here and taken back in
     * cleanup, so the plant's own figure is the same at both ends.
     */
    await prisma.inventory.update({
      where: { type: "INGOT_LM9" },
      data: { quantity: { increment: LENT_INGOT } },
    });
    check("ingot lent to the test so two heats can be charged", true);
    if (furnace.borrowed) {
      check(`a test furnace was created (${furnace.row.name})`, true);
    }

    const newBatch = async () => {
      const r = await call(prod, "/api/production", "POST", {
        furnaceId: furnace.row.id,
        resultGradeId: lm9.id,
        operatorId: employee.id,
        charges: [{ gradeId: lm9.id, form: "INGOT", weight: 30000 }],
      });
      const id = String((r.body.data as { id: string } | undefined)?.id ?? "");
      if (!id) throw new Error(`batch create failed: ${JSON.stringify(r.body)}`);
      created.batches.push(id);
      return id;
    };

    /* ----------------------------------------------------------------- *
     * 1. A plain heat. Nothing is decored, so the furnace still weighs
     *    the rejects - and the runner has left the screen entirely.
     * ----------------------------------------------------------------- */
    console.log("\na plain heat (no decoring in it)");
    /*
     * Measured as a difference, not an absolute.
     *
     * These lines hold whatever the plant has booked - 109.8 kg of rejected
     * LM9 and 2 kg of spillage, both from batch 26L08, the day this was
     * written. Asserting they equal the test's own figures was asserting that
     * nobody had used the app, and it broke the moment somebody did.
     */
    const spillageBefore =
      (await prisma.inventory.findUnique({ where: { type: "SPILLAGE_LM9" } }))
        ?.quantity ?? 0;
    const piggingBefore =
      (await prisma.inventory.findUnique({ where: { type: "PIGGING_LM9" } }))
        ?.quantity ?? 0;
    const rejectedPartBefore =
      (await prisma.inventory.findUnique({ where: { type: "REJECTED_PART_LM9" } }))
        ?.quantity ?? 0;
    const plainBatch = await newBatch();
    {
      const r = await call(prod, `/api/production/${plainBatch}`, "PATCH", {
        stage: "parts",
        items: [{ partId: plainId, quantityProduced: 10, goodParts: 8 }],
        rejectedPartScrap: 2000,
        metalRemaining: 5000,
      });
      check("the castings stage takes the rejected weight", r.status === 200, JSON.stringify(r.body));
      const rec = await prisma.productionRecord.findUniqueOrThrow({ where: { id: plainBatch } });
      eq("...and stores it", rec.rejectedPartScrap, 2000);
    }
    {
      const r = await call(prod, `/api/production/${plainBatch}`, "PATCH", {
        stage: "complete",
        spillageScrap: 3000,
        piggingScrap: 4000,
      });
      check("a PRODUCTION MANAGER can close a batch again", r.status === 200, JSON.stringify(r.body));
      const rec = await prisma.productionRecord.findUniqueOrThrow({ where: { id: plainBatch } });
      eq("spillage is stored on its own", rec.spillageScrap, 3000);
      eq("pigging is stored on its own", rec.piggingScrap, 4000);
      /*
       * Pigged metal came OUT of the furnace, so the leftover goes down by it.
       * 5 kg was left with the castings, 4 kg was pigged into stock, so 1 kg
       * is still in the bhatti for the next heat to be charged with.
       */
      eq("the pigging comes out of the furnace leftover", rec.metalRemaining, 1000);
      eq("the runner figure was left at nothing", rec.runnerRaiserScrap, 0);
      eq("total scrap counts both", rec.totalScrap, 3000 + 4000 + 2000);
      /*
       * Each figure lands on its own stock line.
       *
       * They shared the spillage line to begin with. A pig is clean metal cast
       * on purpose and charged back into a later heat by name, which cannot be
       * done while it is mixed into the spillage the floor was swept for.
       */
      const spill = await prisma.inventory.findUnique({ where: { type: "SPILLAGE_LM9" } });
      eq(
        "spillage stock got the spillage only",
        kg((spill?.quantity ?? 0) - spillageBefore),
        kg(3000)
      );
      const pigs = await prisma.inventory.findUnique({ where: { type: "PIGGING_LM9" } });
      eq(
        "pigging stock got the pigging, on its own line",
        kg((pigs?.quantity ?? 0) - piggingBefore),
        kg(4000)
      );
      const runner = await prisma.inventory.findUnique({ where: { type: "RUNNER_RAISER_LM9" } });
      eq("runner stock got nothing from the batch", kg(runner?.quantity ?? 0), 0);
    }
    /*
     * The rejected weight must be booked ONCE, by whichever stage collected
     * it. This is the regression test for the closing stage re-booking what
     * the castings stage had already put into stock.
     */
    {
      const rej = await prisma.inventory.findUnique({
        where: { type: "REJECTED_PART_LM9" },
      });
      eq(
        "the 2 kg entered at the castings stage is in stock exactly once",
        kg((rej?.quantity ?? 0) - rejectedPartBefore),
        2
      );
      const books = await prisma.inventoryLog.findMany({
        where: { type: "REJECTED_PART_LM9", referenceId: plainBatch },
        select: { quantity: true },
      });
      eq(
        "...and the batch booked it in one movement, not two",
        books.map((b) => b.quantity),
        [2000]
      );
    }
    // Correcting the castings count moves the difference, not the whole figure
    {
      const r = await call(admin, `/api/production/${plainBatch}`, "PATCH", {
        stage: "parts",
        items: [{ partId: plainId, quantityProduced: 10, goodParts: 8 }],
        rejectedPartScrap: 2500,
        metalRemaining: 5000,
      });
      check("the castings stage can be corrected", r.status === 200, JSON.stringify(r.body));
      const rej = await prisma.inventory.findUnique({
        where: { type: "REJECTED_PART_LM9" },
      });
      eq(
        "a corrected weight moves only the difference",
        kg((rej?.quantity ?? 0) - rejectedPartBefore),
        2.5
      );
    }
    // A runner weight sent from an OPEN batch is refused on its merits
    const openBatch = await newBatch();
    {
      await call(prod, `/api/production/${openBatch}`, "PATCH", {
        stage: "parts",
        items: [{ partId: plainId, quantityProduced: 4, goodParts: 4 }],
        metalRemaining: 1000,
      });
      const r = await call(prod, `/api/production/${openBatch}`, "PATCH", {
        stage: "complete",
        spillageScrap: 500,
        piggingScrap: 0,
        runnerRaiserScrap: 9000,
      });
      eq("a runner weight sent from the batch is refused", r.status, 400);
      check(
        "...and says where it belongs",
        String(r.body.error).includes("fettling shop"),
        String(r.body.error)
      );
      const rec = await prisma.productionRecord.findUniqueOrThrow({
        where: { id: openBatch },
      });
      eq("...and the batch stayed open", rec.status, "UPDATED");
      eq("...and booked no spillage from the refused call", rec.spillageScrap, 0);
    }
    {
      const r = await call(prod, `/api/production/${openBatch}`, "PATCH", {
        stage: "complete",
        spillageScrap: 500,
        piggingScrap: 0,
        // Echoing the stored 0 back is what the form does, and must be allowed
        runnerRaiserScrap: 0,
      });
      check("echoing the stored runner figure is allowed", r.status === 200, JSON.stringify(r.body));
    }

    /*
     * The point of giving pigs their own line: charging them back.
     *
     * A pig is cast so it can be re-melted, which means a later heat has to be
     * able to ask for it by name. While pigging was folded into spillage the
     * furnace could only charge "spillage" and had no way to say which it was
     * actually melting.
     */
    {
      // Measured from here, not from the start of the run: the blocks between
      // have booked spillage of their own
      const spillNow =
        (await prisma.inventory.findUnique({ where: { type: "SPILLAGE_LM9" } }))
          ?.quantity ?? 0;
      const r = await call(prod, "/api/production", "POST", {
        furnaceId: furnace.row.id,
        resultGradeId: lm9.id,
        operatorId: employee.id,
        charges: [{ gradeId: lm9.id, form: "PIGGING", weight: 4000 }],
      });
      const id = String((r.body.data as { id: string } | undefined)?.id ?? "");
      check("a heat can be charged with pigs", r.status === 201 && !!id, JSON.stringify(r.body));

      const pigs = await prisma.inventory.findUnique({ where: { type: "PIGGING_LM9" } });
      eq(
        "...and the pigs leave pigging stock",
        kg((pigs?.quantity ?? 0) - piggingBefore),
        0
      );
      const spill = await prisma.inventory.findUnique({ where: { type: "SPILLAGE_LM9" } });
      eq("...without touching spillage", kg((spill?.quantity ?? 0) - spillNow), 0);
      const line = await prisma.productionCharge.findFirst({
        where: { productionRecordId: id },
        select: { form: true, weight: true },
      });
      eq("...recorded as a pigging charge line", line?.form, "PIGGING");

      // Put it back, so the rest of the run starts where it expects to
      const d = await call(admin, `/api/production/${id}`, "DELETE", {});
      check("the test heat is removed again", d.status === 200, JSON.stringify(d.body));
      const after = await prisma.inventory.findUnique({ where: { type: "PIGGING_LM9" } });
      eq(
        "...and deleting it returns the pigs",
        kg((after?.quantity ?? 0) - piggingBefore),
        kg(4000)
      );
    }

    /* ----------------------------------------------------------------- *
     * 1b. Pigging comes out of the furnace.
     *
     * On a batch of its own, because the leftover is typed explicitly at the
     * castings stage and stands as typed - so any later correction there is
     * a new starting point, and mixing the two in one batch measures nothing.
     * ----------------------------------------------------------------- */
    console.log("\npigging comes out of the furnace leftover");
    const pigBatch = await newBatch();
    {
      await call(prod, `/api/production/${pigBatch}`, "PATCH", {
        stage: "parts",
        items: [{ partId: plainId, quantityProduced: 4, goodParts: 4 }],
        rejectedPartScrap: 0,
        metalRemaining: 5000,
      });
      const r = await call(prod, `/api/production/${pigBatch}`, "PATCH", {
        stage: "complete",
        spillageScrap: 0,
        piggingScrap: 4000,
      });
      check("the heat closes with 4 kg pigged", r.status === 200, JSON.stringify(r.body));
      const rec = await prisma.productionRecord.findUniqueOrThrow({ where: { id: pigBatch } });
      eq("5 kg left, 4 kg pigged, 1 kg still in the bhatti", rec.metalRemaining, 1000);
      eq("...and the 4 kg is stored as pigging", rec.piggingScrap, 4000);
    }
    /*
     * Saving the same close again must land on the same leftover.
     *
     * This is the kind of subtraction that goes wrong on the second save:
     * taking the pigging off the stored figure every time would walk the
     * furnace down to nothing over a few corrections. Re-closing a completed
     * batch is an amendment, so the admin does it.
     */
    {
      const r = await call(admin, `/api/production/${pigBatch}`, "PATCH", {
        stage: "complete",
        spillageScrap: 0,
        piggingScrap: 4000,
      });
      check("the same close can be saved twice", r.status === 200, JSON.stringify(r.body));
      const rec = await prisma.productionRecord.findUniqueOrThrow({ where: { id: pigBatch } });
      eq("...and the leftover has not moved", rec.metalRemaining, 1000);
    }
    {
      const r = await call(admin, `/api/production/${pigBatch}`, "PATCH", {
        stage: "complete",
        spillageScrap: 0,
        piggingScrap: 1000,
      });
      check("the pigging can be corrected down", r.status === 200, JSON.stringify(r.body));
      const rec = await prisma.productionRecord.findUniqueOrThrow({ where: { id: pigBatch } });
      eq("...and the leftover is re-worked from the 5 kg", rec.metalRemaining, 4000);
    }
    {
      const r = await call(admin, `/api/production/${pigBatch}`, "PATCH", {
        stage: "complete",
        spillageScrap: 0,
        piggingScrap: 9000,
      });
      eq("more pigged than the furnace held is refused", r.status, 400);
      check(
        "...and says how much there was",
        String(r.body.error).includes("left in the furnace"),
        String(r.body.error)
      );
      const rec = await prisma.productionRecord.findUniqueOrThrow({ where: { id: pigBatch } });
      eq("...and nothing was changed by the refusal", rec.metalRemaining, 4000);
      eq("...nor the pigging", rec.piggingScrap, 1000);
    }
    /*
     * The leftover typed at the castings stage stands as typed.
     *
     * It is entered while looking into the bhatti, before anything has been
     * pigged out of it, so it is not adjusted underneath whoever typed it -
     * and the pigging is then taken off that new figure.
     */
    {
      await call(admin, `/api/production/${pigBatch}`, "PATCH", {
        stage: "parts",
        items: [{ partId: plainId, quantityProduced: 4, goodParts: 4 }],
        metalRemaining: 6000,
      });
      const rec = await prisma.productionRecord.findUniqueOrThrow({ where: { id: pigBatch } });
      eq("a leftover typed at the castings stage is taken as given", rec.metalRemaining, 6000);
      const r = await call(admin, `/api/production/${pigBatch}`, "PATCH", {
        stage: "complete",
        spillageScrap: 0,
        piggingScrap: 2000,
      });
      check("...and closing takes the pigging off it", r.status === 200, JSON.stringify(r.body));
      const after = await prisma.productionRecord.findUniqueOrThrow({ where: { id: pigBatch } });
      eq("...leaving 5 kg in the furnace", after.metalRemaining, 5000);
    }

    /* ----------------------------------------------------------------- *
     * 2. A cored heat. The rejects are the shop's, and they are pieces.
     * ----------------------------------------------------------------- */
    console.log("\na cored heat (De Coring in the route)");
    const coredBatch = await newBatch();
    {
      const r = await call(prod, `/api/production/${coredBatch}`, "PATCH", {
        stage: "parts",
        items: [{ partId: coredId, quantityProduced: 10, goodParts: 7 }],
        rejectedPartScrap: 3000,
        metalRemaining: 5000,
      });
      eq("the castings stage REFUSES the rejected weight", r.status, 400);
      check(
        "...and points at the fettling sheet",
        String(r.body.error).includes("fettling"),
        String(r.body.error)
      );
    }
    const route = await prisma.partRouteStep.findMany({
      where: { partId: coredId },
      orderBy: { sequence: "asc" },
      select: { id: true, sequence: true, activityTypeId: true },
    });
    const riserStep = route.find((s) => s.activityTypeId === riser.id)!;
    const decoreStep = route.find((s) => s.activityTypeId === decoring.id)!;
    {
      const r = await call(prod, `/api/production/${coredBatch}`, "PATCH", {
        stage: "parts",
        items: [{ partId: coredId, quantityProduced: 10, goodParts: 7 }],
        metalRemaining: 5000,
      });
      check("the castings stage saves without it", r.status === 200, JSON.stringify(r.body));
      const stages = await prisma.partStage.findMany({ where: { partId: coredId } });
      const at = (k: string) => stages.find((s) => s.stageKey === k)?.quantity ?? 0;
      eq("7 good castings queue at step 1", at(`STEP:${riserStep.id}`), 7);
      eq("3 rejects queue at the DECORING step, not step 1", at(`REJECT:${decoreStep.id}`), 3);
      const pile = stages.find((s) => s.stageKey === `REJECT:${decoreStep.id}`);
      eq("...recorded as a REJECT stage", pile?.kind, "REJECT");
      const rec = await prisma.productionRecord.findUniqueOrThrow({ where: { id: coredBatch } });
      eq("no rejected weight is on the batch", rec.rejectedPartScrap, 0);
    }
    {
      const r = await call(prod, `/api/production/${coredBatch}`, "PATCH", {
        stage: "complete",
        spillageScrap: 1000,
        piggingScrap: 0,
      });
      check("the cored heat closes", r.status === 200, JSON.stringify(r.body));
    }

    /* ----------------------------------------------------------------- *
     * 3. The fettling shop: the runner, and the two decoring piles.
     * ----------------------------------------------------------------- */
    console.log("\nthe fettling shop");
    /*
     * The day this suite books its work on.
     *
     * One entry per employee per process per day is enforced, so this needs a
     * day on which the real shop has booked nothing for the employees below.
     * Only today and yesterday are writable at all - anything older or in the
     * future is refused as a locked date - so if both are taken, clear the
     * colliding entries rather than reaching further back.
     */
    const today = new Date().toISOString().slice(0, 10);
    const lm6RunnerBefore =
      (await prisma.inventory.findUnique({ where: { type: "RUNNER_RAISER_LM6" } }))
        ?.quantity ?? 0;
    const runnerBefore =
      (await prisma.inventory.findUnique({ where: { type: "RUNNER_RAISER_LM9" } }))?.quantity ?? 0;
    const rejectedBefore =
      (await prisma.inventory.findUnique({ where: { type: "REJECTED_PART_LM9" } }))?.quantity ?? 0;

    /*
     * A runner weight on a bench that cuts no gating.
     *
     * The field is not on that sheet at all, but the screen is not the only
     * way in - and this figure goes straight into stock, so a weight from the
     * decoring sheet would be runner & riser metal no casting produced.
     */
    {
      const r = await call(fett, "/api/fettling", "POST", {
        employeeId: employee.id,
        activityTypeId: decoring.id,
        date: today,
        items: [
          {
            partId: coredId,
            partsCompleted: 1,
            partsRejected: 0,
            source: `STEP:${decoreStep.id}`,
            runnerRaiserWeight: 5000,
          },
        ],
      });
      eq("a runner weight on the decoring sheet is refused", r.status, 400);
      check(
        "...and names the bench that does cut it",
        String(r.body.error).includes("Riser Cutting"),
        String(r.body.error)
      );
      const runner = await prisma.inventory.findUnique({ where: { type: "RUNNER_RAISER_LM9" } });
      eq("nothing was booked by the refusal", kg((runner?.quantity ?? 0) - runnerBefore), 0);
    }

    // A zero is not a weight - it says nothing came off, true at every bench
    {
      const r = await call(fett, "/api/fettling", "POST", {
        employeeId: employee.id,
        activityTypeId: decoring.id,
        date: today,
        items: [
          {
            partId: coredId,
            partsCompleted: 0,
            partsRejected: 0,
            source: `STEP:${decoreStep.id}`,
            runnerRaiserWeight: 0,
          },
        ],
      });
      check(
        "a zero runner weight is not treated as a weight",
        !String(r.body.error ?? "").includes("Riser Cutting"),
        String(r.body.error)
      );
      const id = String((r.body.data as { id: string } | undefined)?.id ?? "");
      if (id) created.activities.push(id);
    }

    // Riser cutting on the good queue: this is where the runner comes off
    {
      const r = await call(fett, "/api/fettling", "POST", {
        employeeId: employee.id,
        activityTypeId: riser.id,
        date: today,
        items: [
          {
            partId: coredId,
            partsCompleted: 7,
            partsRejected: 0,
            source: `STEP:${riserStep.id}`,
            runnerRaiserWeight: 8400,
          },
        ],
      });
      const id = String((r.body.data as { id: string } | undefined)?.id ?? "");
      check("riser cutting records a runner weight", r.status === 201 && !!id, JSON.stringify(r.body));
      if (id) created.activities.push(id);
      const runner = await prisma.inventory.findUnique({ where: { type: "RUNNER_RAISER_LM9" } });
      eq("8.4 kg lands in runner & riser stock", kg((runner?.quantity ?? 0) - runnerBefore), 8.4);
      // The part is drawn as LM6; the heat was LM9. The metal decides.
      const nominal = await prisma.inventory.findUnique({
        where: { type: "RUNNER_RAISER_LM6" },
      });
      eq(
        "...and the part's own LM6 line got none of it",
        kg((nominal?.quantity ?? 0) - lm6RunnerBefore),
        0
      );
      const log = await prisma.inventoryLog.findFirst({
        where: { type: "RUNNER_RAISER_LM9", referenceId: id },
      });
      check("...with a log line naming the entry", !!log, "no inventory log written");
      const stages = await prisma.partStage.findMany({ where: { partId: coredId } });
      const at = (k: string) => stages.find((s) => s.stageKey === k)?.quantity ?? 0;
      eq("the 7 move on to the decoring queue", at(`STEP:${decoreStep.id}`), 7);
      eq("the reject pile is untouched by that", at(`REJECT:${decoreStep.id}`), 3);
    }

    // The reject pile, worked by a second employee so the day is a free slot
    const employee2 = await prisma.employee.findFirstOrThrow({
      where: { isActive: true, id: { not: employee.id } },
    });
    {
      const r = await call(fett, "/api/fettling", "POST", {
        employeeId: employee2.id,
        activityTypeId: decoring.id,
        date: today,
        items: [
          {
            partId: coredId,
            partsCompleted: 3,
            partsRejected: 1,
            source: `REJECT:${decoreStep.id}`,
            rejectedWeight: 1000,
          },
        ],
      });
      eq("a reject-pile line that claims some passed is refused", r.status, 400);
      check(
        "...and says why",
        String(r.body.error).includes("already rejected"),
        String(r.body.error)
      );
    }
    {
      const r = await call(fett, "/api/fettling", "POST", {
        employeeId: employee2.id,
        activityTypeId: decoring.id,
        date: today,
        items: [
          {
            partId: coredId,
            partsCompleted: 3,
            partsRejected: 3,
            reworkQty: 1,
            source: `REJECT:${decoreStep.id}`,
            rejectedWeight: 2000,
          },
        ],
      });
      const id = String((r.body.data as { id: string } | undefined)?.id ?? "");
      check("decoring the reject pile is recorded", r.status === 201 && !!id, JSON.stringify(r.body));
      if (id) created.activities.push(id);
      const stages = await prisma.partStage.findMany({ where: { partId: coredId } });
      const at = (k: string) => stages.find((s) => s.stageKey === k)?.quantity ?? 0;
      eq("the reject pile empties", at(`REJECT:${decoreStep.id}`), 0);
      eq("the one a weld can save waits at the repair bench", at(`REWORK:${decoreStep.id}`), 1);
      eq("nothing from that pile joined the good queue", at(`STEP:${decoreStep.id}`), 7);
      const rejected = await prisma.inventory.findUnique({ where: { type: "REJECTED_PART_LM9" } });
      eq(
        "the two melted are booked at the weighed figure",
        kg((rejected?.quantity ?? 0) - rejectedBefore),
        2
      );
    }
    /*
     * One sheet, both piles of the same part.
     *
     * The bench decores the good castings and the rejected ones in the same
     * shift. They are two jobs with two outcomes - one goes on down the route,
     * the other to the melt - so they are two lines, counted apart, and the
     * day has to be writable in one entry.
     */
    /*
     * Someone who has not already decored today.
     *
     * A sheet is one entry per employee per process per day, and only today
     * and yesterday are writable at all - so picking the first active name
     * collided with whatever the shop had genuinely booked against that
     * person this morning, and the suite failed on real work rather than on a
     * bug. Their entry is theirs; this finds a free hand instead.
     */
    const busyToday = await prisma.fettlingActivity.findMany({
      where: { activityTypeId: decoring.id, date: parseDateOnly(today) ?? undefined },
      select: { employeeId: true },
    });
    const employee3 = await prisma.employee.findFirst({
      where: {
        isActive: true,
        id: {
          notIn: [
            employee.id,
            employee2.id,
            ...busyToday.map((a) => a.employeeId),
          ],
        },
      },
    });
    if (employee3) {
      const before = await prisma.partStage.findMany({ where: { partId: coredId } });
      const was = (k: string) => before.find((s) => s.stageKey === k)?.quantity ?? 0;
      const goodWaiting = was(`STEP:${decoreStep.id}`);

      const r = await call(fett, "/api/fettling", "POST", {
        employeeId: employee3.id,
        activityTypeId: decoring.id,
        date: today,
        items: [
          {
            partId: coredId,
            partsCompleted: 2,
            partsRejected: 0,
            source: `STEP:${decoreStep.id}`,
          },
          {
            partId: coredId,
            partsCompleted: 0,
            partsRejected: 0,
            source: `REJECT:${decoreStep.id}`,
          },
        ],
      });
      const id = String((r.body.data as { id: string } | undefined)?.id ?? "");
      check(
        "both piles of one part go on a single sheet",
        r.status === 201 && !!id,
        JSON.stringify(r.body)
      );
      if (id) created.activities.push(id);
      const rows = await prisma.fettlingActivityItem.findMany({
        where: { activityId: id },
        select: { routeStepId: true, rejectFromStepId: true, partsCompleted: true },
      });
      eq("...as two separate lines", rows.length, 2);
      check(
        "...one on the route queue and one on the reject pile",
        rows.some((x) => x.routeStepId === decoreStep.id && !x.rejectFromStepId) &&
          rows.some((x) => x.rejectFromStepId === decoreStep.id),
        JSON.stringify(rows)
      );
      const after = await prisma.partStage.findMany({ where: { partId: coredId } });
      const at = (k: string) => after.find((s) => s.stageKey === k)?.quantity ?? 0;
      eq(
        "...and only the good queue moved",
        at(`STEP:${decoreStep.id}`),
        goodWaiting - 2
      );
    }
    {
      const r = await call(fett, "/api/fettling", "POST", {
        employeeId: employee2.id,
        activityTypeId: decoring.id,
        date: today,
        items: [
          {
            partId: coredId,
            partsCompleted: 99,
            partsRejected: 99,
            source: `REJECT:${decoreStep.id}`,
            rejectedWeight: 1000,
          },
        ],
      });
      check("working more than the pile holds is refused", r.status >= 400, JSON.stringify(r.body));
    }
  } catch (error) {
    /*
     * A throw used to vanish.
     *
     * The finally block below prints the tally and exits, so an exception
     * halfway through - a fixture that could not be created, say - ended the
     * run looking like a clean pass with fewer lines. Recorded as a failure
     * instead, which is what it is.
     */
    check(
      "the run reached the end without throwing",
      false,
      error instanceof Error ? `${error.message}\n${error.stack ?? ""}` : String(error)
    );
  } finally {
    /* ----------------------------------------------------------------- *
     * Put everything back. The restored production data must not notice
     * that any of this happened.
     * ----------------------------------------------------------------- */
    console.log("\ncleanup");
    if (poolWas) {
      const r = await call(admin, "/api/settings", "PUT", { scrapPoolEnabled: true });
      check("scrap pooling switched back ON, as the plant had it", r.status === 200, JSON.stringify(r.body));
    }
    for (const id of created.activities.reverse()) {
      const r = await call(admin, `/api/fettling?id=${id}`, "DELETE");
      check(`fettling entry ${id.slice(-6)} removed`, r.status === 200, JSON.stringify(r.body));
    }
    for (const id of created.batches.reverse()) {
      const r = await call(admin, `/api/production/${id}`, "DELETE");
      check(`batch ${id.slice(-6)} removed`, r.status === 200, JSON.stringify(r.body));
    }
    for (const id of created.parts) {
      await prisma.partStageLog.deleteMany({ where: { partId: id } });
      await prisma.partStage.deleteMany({ where: { partId: id } });
      await prisma.partRouteStep.deleteMany({ where: { partId: id } });
      await prisma.part.delete({ where: { id } });
    }
    check("test parts removed", true);
    await prisma.activityType.update({
      where: { id: decoring.id },
      data: { judgesRejects: decoringWas },
    });
    check(`De Coring's tick restored to ${decoringWas}`, true);
    await prisma.activityType.update({
      where: { id: riser.id },
      data: { cutsRunnerRaiser: riserCutsWas },
    });
    check(`Riser Cutting's tick restored to ${riserCutsWas}`, true);
    await prisma.inventory.update({
      where: { type: "INGOT_LM9" },
      data: { quantity: { decrement: LENT_INGOT } },
    });
    check("the lent ingot taken back", true);
    if (furnace.borrowed) {
      await prisma.furnace.delete({ where: { id: furnace.row.id } });
      check("the test furnace removed", true);
    }

    const stockAfter = await stockSnapshot();
    const drift: string[] = [];
    for (const type of new Set([...stockBefore.keys(), ...stockAfter.keys()])) {
      const before = stockBefore.get(type) ?? 0;
      const after = stockAfter.get(type) ?? 0;
      /*
       * Checked for being a number FIRST. Every comparison against NaN is
       * false, so `Math.abs(after - before) > 0.001` passes a line that has
       * been turned into NaN - which is the one kind of damage that cannot
       * then be corrected by any later arithmetic.
       */
      if (!Number.isFinite(after)) {
        drift.push(`${type}: not a number (${after})`);
      } else if (Math.abs(after - before) > 0.001) {
        drift.push(`${type}: ${kg(before)} -> ${kg(after)} kg`);
      }
    }
    check("every inventory line is back to its starting figure", drift.length === 0, drift.join("; "));

    const stagesAfter = await stageSnapshot();
    const stageDrift: string[] = [];
    for (const key of new Set([...stagesBefore.keys(), ...stagesAfter.keys()])) {
      const before = stagesBefore.get(key) ?? 0;
      const after = stagesAfter.get(key) ?? 0;
      if (before !== after) stageDrift.push(`${key}: ${before} -> ${after}`);
    }
    check("every piece stage is back where it was", stageDrift.length === 0, stageDrift.join("; "));

    console.log(
      `\n${passed} passed, ${failures.length} failed` +
        (failures.length ? `\n\n  ${failures.join("\n  ")}` : "")
    );
    await prisma.$disconnect();
    process.exit(failures.length ? 1 : 0);
  }
}

void main();
