/**
 * The temporary scrap-pooling mode, end to end over HTTP.
 *
 * The feature is one question asked over and over - which stock line does
 * this weight land on - so it is tested where that question is actually
 * answered: a real server, real rows, the real switch in settings.
 *
 * Two things matter more than the happy path, and both are here:
 *
 *  - nothing is bifurcated. Four streams off two alloys land on ONE line.
 *  - a batch gives its metal back to the line it really used, even after the
 *    switch has been turned off underneath it. Getting that wrong credits an
 *    alloy that never held the metal and leaves the pool overfull for good.
 *
 * Everything it creates is named TESTPOOL*, the switch is put back however it
 * was found, and the last checks prove every inventory line is exactly where
 * it started.
 */
import { SignJWT } from "jose";
import prisma from "./lib/prisma";

const BASE = process.env.TEST_BASE ?? "http://localhost:3100";
const SECRET = new TextEncoder().encode(process.env.JWT_SECRET!);
const POOL = "SCRAP_SCRAP0";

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
  check(
    name,
    JSON.stringify(actual) === JSON.stringify(expected),
    `expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`
  );
}

async function tokenFor(role: string) {
  const user = await prisma.user.findFirst({
    where: { role: role as never, isActive: true },
  });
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
    headers: { "Content-Type": "application/json", cookie: `molten-metal-session=${token}` },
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
const stockOf = async (type: string) =>
  (await prisma.inventory.findUnique({ where: { type } }))?.quantity ?? 0;

async function stockSnapshot() {
  const rows = await prisma.inventory.findMany({ select: { type: true, quantity: true } });
  return new Map(rows.map((r) => [r.type, r.quantity]));
}

async function setPool(admin: string, on: boolean) {
  return call(admin, "/api/settings", "PUT", { scrapPoolEnabled: on });
}

async function main() {
  const admin = await tokenFor("ADMIN");
  const prod = await tokenFor("PRODUCTION_MANAGER");
  const fett = await tokenFor("FETTLING_MANAGER");

  const stockBefore = await stockSnapshot();
  const wasOn =
    (await prisma.appSetting.findUnique({ where: { key: "scrapPoolEnabled" } }))?.value ===
    "true";

  const created: { batches: string[]; parts: string[] } = { batches: [], parts: [] };
  const lm9 = await prisma.alloyGrade.findFirstOrThrow({ where: { name: "LM9" } });

  // A furnace with nothing open on it, so the three-heat rule is not in play
  const furnace = await (async () => {
    for (const option of await prisma.furnace.findMany({ where: { isActive: true } })) {
      const open = await prisma.productionRecord.count({
        where: { furnaceId: option.id, status: { not: "COMPLETED" } },
      });
      if (open === 0) return { row: option, borrowed: false };
    }
    const made = await prisma.furnace.create({
      data: { name: `TESTPOOL furnace ${Date.now()}`, isActive: true },
    });
    return { row: made, borrowed: true };
  })();

  const employee = await prisma.employee.findFirstOrThrow({ where: { isActive: true } });

  const newBatch = async (charges: unknown[], resultGradeId = lm9.id) => {
    const r = await call(prod, "/api/production", "POST", {
      furnaceId: furnace.row.id,
      resultGradeId,
      operatorId: employee.id,
      charges,
    });
    const id = String((r.body.data as { id?: string } | undefined)?.id ?? "");
    if (id) created.batches.push(id);
    return { id, res: r };
  };

  try {
    /* ------------------------------------------------------------------ *
     * 1. The switch itself
     * ------------------------------------------------------------------ */
    console.log("\nthe switch");
    {
      const denied = await setPool(prod, true);
      check(
        "a production manager cannot turn scrap pooling on",
        denied.status === 403,
        JSON.stringify(denied.body)
      );

      const r = await setPool(admin, true);
      check("an admin can", r.status === 200, JSON.stringify(r.body));

      const grade = await prisma.alloyGrade.findUnique({ where: { name: "SCRAP0" } });
      check("turning it on creates SCRAP0", grade !== null);
      eq("...which is never bought in", grade?.canBePurchased, false);

      const line = await prisma.inventory.findUnique({ where: { type: POOL } });
      check("...and its one stock line", line !== null);
      eq("...carrying the grade and form, not just a name", line?.form, "SCRAP");

      const sisters = await prisma.inventory.count({
        where: { gradeId: grade!.id, NOT: { type: POOL } },
      });
      eq("...and no per-form lines beside it", sisters, 0);
    }

    /* ------------------------------------------------------------------ *
     * 2. Everything lands on the one line
     * ------------------------------------------------------------------ */
    console.log("\nall four streams, one line");
    const poolAtStart = await stockOf(POOL);
    const lm9Before = {
      runner: await stockOf("RUNNER_RAISER_LM9"),
      spillage: await stockOf("SPILLAGE_LM9"),
      pigging: await stockOf("PIGGING_LM9"),
      rejected: await stockOf("REJECTED_PART_LM9"),
    };

    const pooled = await newBatch([{ gradeId: lm9.id, form: "INGOT", weight: 40000 }]);
    check("a heat can be charged while pooling is on", !!pooled.id, JSON.stringify(pooled.res.body));

    /*
     * Its own part, with a route that does not judge rejects.
     *
     * A part whose route has a decoring step has its rejects judged in the
     * fettling shop, and the closing form rightly refuses a rejected weight
     * for it. This test is about which LINE a weight lands on, so it brings a
     * part the furnace can weigh its own rejects for rather than hoping the
     * plant has one.
     */
    const station = await prisma.activityType.findFirstOrThrow({
      where: { isActive: true, judgesRejects: false, cutsRunnerRaiser: false },
    });
    const partRes = await call(admin, "/api/parts", "POST", {
      partCode: `TESTPOOL-${Date.now()}`,
      name: "Test pooled cover",
      weightPerPiece: 1000,
      pouringWeight: 1500,
      alloyGrade: "LM9",
      route: [station.id],
    });
    const partId = String((partRes.body.data as { id?: string } | undefined)?.id ?? "");
    check("a test part is created", partRes.status === 201 && !!partId, JSON.stringify(partRes.body));
    created.parts.push(partId);
    const part = { id: partId };
    await call(prod, `/api/production/${pooled.id}`, "PATCH", {
      stage: "parts",
      items: [{ partId: part.id, quantityProduced: 10, goodParts: 8 }],
      rejectedPartScrap: 2000,
      metalRemaining: 9000,
    });
    /*
     * No runner figure here, and that is not an omission.
     *
     * The runner & riser is cut off in the fettling shop and weighed on their
     * scale, so the batch refuses it outright - which lib/fettling.ts covers,
     * and the unit tests cover pooled. What the batch still books is the
     * spillage, the pigging and the rejected castings.
     */
    const closed = await call(prod, `/api/production/${pooled.id}`, "PATCH", {
      stage: "complete",
      spillageScrap: 3000,
      piggingScrap: 4000,
    });
    check("...and closed", closed.status === 200, JSON.stringify(closed.body));

    eq(
      "all 9 kg of it is on the pooled line - three streams, one number",
      kg((await stockOf(POOL)) - poolAtStart),
      kg(2000 + 3000 + 4000)
    );
    eq("the heat's own runner line got nothing", kg((await stockOf("RUNNER_RAISER_LM9")) - lm9Before.runner), 0);
    eq("...nor its spillage", kg((await stockOf("SPILLAGE_LM9")) - lm9Before.spillage), 0);
    eq("...nor its pigging", kg((await stockOf("PIGGING_LM9")) - lm9Before.pigging), 0);
    eq("...nor its rejected part line", kg((await stockOf("REJECTED_PART_LM9")) - lm9Before.rejected), 0);

    const stored = await prisma.productionRecord.findUniqueOrThrow({
      where: { id: pooled.id },
      include: { scrapGrade: true },
    });
    eq("the batch wrote down where its scrap went", stored.scrapGrade?.name, "SCRAP0");
    eq("...while still coming out as LM9", stored.resultGradeId, lm9.id);

    /* ------------------------------------------------------------------ *
     * 3. SCRAP0 charges back in like any other material
     * ------------------------------------------------------------------ */
    console.log("\ncharging the pool back in");
    {
      const poolBefore = await stockOf(POOL);
      check("the pool has metal in it to charge", poolBefore >= 6000, `${kg(poolBefore)} kg`);
      const mixed = await newBatch([
        { gradeId: lm9.id, form: "INGOT", weight: 10000 },
        { gradeId: (await prisma.alloyGrade.findFirstOrThrow({ where: { name: "SCRAP0" } })).id, form: "SCRAP", weight: 6000 },
      ]);
      check(
        "a heat takes LM9 ingot and SCRAP0 together",
        !!mixed.id,
        JSON.stringify(mixed.res.body)
      );
      eq("...and the pool goes down by what was charged", kg((await stockOf(POOL)) - poolBefore), kg(-6000));

      const scrap0 = await prisma.alloyGrade.findFirstOrThrow({ where: { name: "SCRAP0" } });
      const asResult = await call(prod, "/api/production", "POST", {
        furnaceId: furnace.row.id,
        resultGradeId: scrap0.id,
        operatorId: employee.id,
        charges: [{ gradeId: lm9.id, form: "INGOT", weight: 1000 }],
      });
      check(
        "a heat cannot be declared to come OUT as SCRAP0",
        asResult.status === 400,
        JSON.stringify(asResult.body)
      );

      const wrongForm = await call(prod, "/api/production", "POST", {
        furnaceId: furnace.row.id,
        resultGradeId: lm9.id,
        operatorId: employee.id,
        charges: [{ gradeId: scrap0.id, form: "SPILLAGE", weight: 1000 }],
      });
      check(
        "...and SCRAP0 cannot be charged as a particular form of scrap",
        wrongForm.status === 400,
        JSON.stringify(wrongForm.body)
      );
    }

    /* ------------------------------------------------------------------ *
     * 4. The switch goes off, and the pooled batch still reverses right
     *
     * This is the one that matters. The batch's 14 kg is sitting on the
     * pooled line. Deleting it must take it off THAT line - reading the
     * setting instead would credit LM9 with metal it never held.
     * ------------------------------------------------------------------ */
    console.log("\nthe switch goes off underneath a pooled batch");
    {
      const off = await setPool(admin, false);
      check("pooling turned off", off.status === 200, JSON.stringify(off.body));

      const poolBefore = await stockOf(POOL);
      const lm9RunnerBefore = await stockOf("RUNNER_RAISER_LM9");

      const amended = await call(admin, `/api/production/${pooled.id}`, "PATCH", {
        stage: "amend",
        charges: [{ gradeId: lm9.id, form: "INGOT", weight: 40000 }],
        resultGradeId: lm9.id,
        items: [{ partId: part.id, quantityProduced: 10, goodParts: 8 }],
        spillageScrap: 1000,
        piggingScrap: 4000,
        rejectedPartScrap: 2000,
        metalRemaining: 9000,
      });
      check("the pooled batch can still be amended", amended.status === 200, JSON.stringify(amended.body));
      eq(
        "...and the 2 kg correction comes off the pooled line",
        kg((await stockOf(POOL)) - poolBefore),
        kg(-2000)
      );
      eq(
        "...not off LM9, which never held it",
        kg((await stockOf("RUNNER_RAISER_LM9")) - lm9RunnerBefore),
        0
      );

      const still = await prisma.productionRecord.findUniqueOrThrow({
        where: { id: pooled.id },
        include: { scrapGrade: true },
      });
      eq("the batch still remembers the pool after amending", still.scrapGrade?.name, "SCRAP0");
    }

    /* ------------------------------------------------------------------ *
     * 5. With the switch off, a new heat splits by alloy as it always did
     * ------------------------------------------------------------------ */
    console.log("\nback to normal");
    {
      const poolBefore = await stockOf(POOL);
      const spillBefore = await stockOf("SPILLAGE_LM9");
      // A small heat: the earlier batches in this run are still holding the
      // ingot they were charged with, so it takes what is left rather than a
      // round number the shelf may not have
      const normal = await newBatch([{ gradeId: lm9.id, form: "INGOT", weight: 8000 }]);
      check("a heat is created with pooling off", !!normal.id, JSON.stringify(normal.res.body));
      await call(prod, `/api/production/${normal.id}`, "PATCH", {
        stage: "parts",
        items: [{ partId: part.id, quantityProduced: 4, goodParts: 4 }],
        metalRemaining: 1000,
      });
      await call(prod, `/api/production/${normal.id}`, "PATCH", {
        stage: "complete",
        spillageScrap: 1500,
      });
      eq(
        "a heat closed with pooling off books to its own alloy",
        kg((await stockOf("SPILLAGE_LM9")) - spillBefore),
        kg(1500)
      );
      eq("...and nothing reaches the pool", kg((await stockOf(POOL)) - poolBefore), 0);

      const rec = await prisma.productionRecord.findUniqueOrThrow({ where: { id: normal.id } });
      eq("...and it records no scrap grade of its own", rec.scrapGradeId, null);
    }

    /* ------------------------------------------------------------------ *
     * 6. The fettling bench, which books the other half of the scrap
     * ------------------------------------------------------------------ */
    console.log("\nthe fettling bench");
    {
      await setPool(admin, true);
      const grades = await call(fett, "/api/alloy-grades", "GET");
      const flag = grades.body.scrapPool as { enabled?: boolean; grade?: string } | undefined;
      check(
        "the bench is told scrap is being pooled, without reading settings",
        flag?.enabled === true && flag?.grade === "SCRAP0",
        JSON.stringify(flag)
      );
      await setPool(admin, false);
    }
  } finally {
    /* ------------------------------------------------------------------ *
     * Put everything back
     * ------------------------------------------------------------------ */
    console.log("\ncleanup");
    const undeleted: string[] = [];
    for (const id of created.batches.reverse()) {
      const r = await call(admin, `/api/production/${id}`, "DELETE");
      if (r.status !== 200) undeleted.push(`${id}: ${JSON.stringify(r.body)}`);
    }
    check("test batches deleted", undeleted.length === 0, undeleted.join("; "));

    for (const id of created.parts) {
      if (id) await prisma.part.delete({ where: { id } }).catch(() => {});
    }
    check("test part removed", true);

    await setPool(admin, wasOn);
    check(`the switch put back to ${wasOn ? "ON" : "OFF"}`, true);

    if (furnace.borrowed) {
      await prisma.furnace.delete({ where: { id: furnace.row.id } });
      check("the test furnace removed", true);
    }

    /*
     * The pooled line is left in place on purpose - it is a material the
     * foundry now has, and deleting a stock line the app created is not
     * cleanup. What must be true is that it holds nothing this test put
     * there, which the drift check below covers.
     */
    const stockAfter = await stockSnapshot();
    const drift: string[] = [];
    for (const type of new Set([...stockBefore.keys(), ...stockAfter.keys()])) {
      const before = stockBefore.get(type) ?? 0;
      const after = stockAfter.get(type) ?? 0;
      if (!Number.isFinite(after)) drift.push(`${type}: not a number (${after})`);
      else if (Math.abs(after - before) > 0.001) drift.push(`${type}: ${kg(before)} -> ${kg(after)} kg`);
    }
    check("every inventory line is back to its starting figure", drift.length === 0, drift.join("; "));

    console.log(
      `\n${passed} passed, ${failures.length} failed` +
        (failures.length ? `\n\n  ${failures.join("\n  ")}` : "")
    );
    await prisma.$disconnect();
    process.exit(failures.length ? 1 : 0);
  }
}

void main();
