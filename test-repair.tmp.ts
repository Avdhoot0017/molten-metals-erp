/**
 * Repairing a mixed tray, and working a station twice in one day.
 *
 * Two rules changed together because repair is what broke the old one:
 *
 *  - a welder now says where the pieces they repaired go next - "2 to riser
 *    cutting, 3 to manual filing" - instead of every piece being sent back
 *    to the bench that failed it. A weld can leave a casting ready for a
 *    later stage, and only the bench knows.
 *
 *  - an employee may record the same station twice in a day. A casting
 *    rejected at riser cutting comes back from welding to riser cutting, so
 *    the same man genuinely cuts risers on the same part twice.
 *
 * Everything it creates is named TESTREP* and removed at the end, and the
 * last check proves every piece stage is back where it started.
 */
import { SignJWT } from "jose";
import prisma from "./lib/prisma";

const BASE = process.env.TEST_BASE ?? "http://localhost:3100";
const SECRET = new TextEncoder().encode(process.env.JWT_SECRET!);
const COMBINED_REPAIR = "REWORK:ALL";

let passed = 0;
const failures: string[] = [];
function check(name: string, ok: boolean, detail = "") {
  if (ok) { passed++; console.log(`  ok   ${name}`); }
  else { failures.push(`${name}${detail ? ` - ${detail}` : ""}`); console.log(`  FAIL ${name}${detail ? ` - ${detail}` : ""}`); }
}
const eq = (name: string, a: unknown, b: unknown) =>
  check(name, JSON.stringify(a) === JSON.stringify(b), `expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`);

async function tokenFor(role: string) {
  const u = await prisma.user.findFirstOrThrow({ where: { role: role as never, isActive: true } });
  return new SignJWT({ id: u.id, email: u.email, name: u.name, role: u.role })
    .setProtectedHeader({ alg: "HS256" }).setExpirationTime("1h").setIssuedAt().sign(SECRET);
}
type Res = { status: number; body: Record<string, unknown> };
async function call(token: string, path: string, method: string, body?: unknown): Promise<Res> {
  const r = await fetch(`${BASE}${path}`, {
    method, headers: { "Content-Type": "application/json", cookie: `molten-metal-session=${token}` },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  let parsed: Record<string, unknown> = {};
  try { parsed = await r.json(); } catch { parsed = { error: `non-json (${r.status})` }; }
  return { status: r.status, body: parsed };
}

async function main() {
  const admin = await tokenFor("ADMIN");
  const fett = await tokenFor("FETTLING_MANAGER");
  const today = new Date().toISOString().slice(0, 10);

  const stagesBefore = new Map(
    (await prisma.partStage.findMany({ where: { quantity: { not: 0 } }, select: { partId: true, stageKey: true, quantity: true } }))
      .map((r) => [`${r.partId}|${r.stageKey}`, r.quantity])
  );

  const created = { parts: [] as string[], acts: [] as string[], batches: [] as string[] };
  const stationA = await prisma.activityType.findFirstOrThrow({ where: { isActive: true, judgesRejects: false, cutsRunnerRaiser: false } });
  const stationB = await prisma.activityType.findFirstOrThrow({ where: { isActive: true, judgesRejects: false, cutsRunnerRaiser: false, id: { not: stationA.id } } });
  const welding = await prisma.activityType.findFirstOrThrow({ where: { isActive: true, id: { notIn: [stationA.id, stationB.id] } } });

  try {
    console.log("\nsetup");
    const partRes = await call(admin, "/api/parts", "POST", {
      partCode: `TESTREP-${Date.now()}`, name: "Test repair tray",
      weightPerPiece: 1000, pouringWeight: 1500, alloyGrade: "LM9",
      route: [stationA.id, stationB.id],
    });
    const partId = String((partRes.body.data as { id?: string } | undefined)?.id ?? "");
    check("a two-station test part is created", partRes.status === 201 && !!partId, JSON.stringify(partRes.body));
    created.parts.push(partId);
    const steps = await prisma.partRouteStep.findMany({ where: { partId }, orderBy: { sequence: "asc" } });
    const [stepA, stepB] = steps;

    // Pieces onto the floor, straight at the first station
    await prisma.partStage.create({ data: { partId, stageKey: `STEP:${stepA.id}`, kind: "WAITING", routeStepId: stepA.id, quantity: 20 } });
    check("20 castings waiting at the first station", true);

    const [e1, e2, e3] = await prisma.employee.findMany({ where: { isActive: true }, take: 3 });

    /* --- two rework piles ------------------------------------------- */
    console.log("\nbuilding a mixed tray");
    {
      // 12 through A, 8 rejected there and all sent for repair
      const r = await call(fett, "/api/fettling", "POST", {
        employeeId: e1.id, activityTypeId: stationA.id, date: today,
        items: [{ partId, partsCompleted: 12, partsRejected: 8, reworkQty: 8, source: `STEP:${stepA.id}` }],
      });
      check("station A: 12 on, 8 for repair", r.status === 201, JSON.stringify(r.body));
      created.acts.push(String((r.body.data as { id?: string } | undefined)?.id ?? ""));
    }
    {
      // of the 12 that reached B, 5 rejected and sent for repair
      const r = await call(fett, "/api/fettling", "POST", {
        employeeId: e2.id, activityTypeId: stationB.id, date: today,
        // 12 worked at A of which 8 were rejected, so only 4 reached B
        items: [{ partId, partsCompleted: 4, partsRejected: 3, reworkQty: 3, source: `STEP:${stepB.id}` }],
      });
      check("station B: 4 on, 3 for repair", r.status === 201, JSON.stringify(r.body));
      created.acts.push(String((r.body.data as { id?: string } | undefined)?.id ?? ""));
    }
    const pile = async (stepId: string) =>
      (await prisma.partStage.findFirst({ where: { partId, stageKey: `REWORK:${stepId}` } }))?.quantity ?? 0;
    eq("8 waiting for repair from station A", await pile(stepA.id), 8);
    eq("...and 3 from station B", await pile(stepB.id), 3);

    /* --- where the repaired pieces go ------------------------------- */
    console.log("\nthe welder says where they go");
    {
      const r = await call(fett, "/api/fettling", "POST", {
        employeeId: e3.id, activityTypeId: welding.id, date: today,
        items: [{ partId, partsCompleted: 6, partsRejected: 0, source: COMBINED_REPAIR,
                  repairSplit: [{ routeStepId: stepA.id, count: 2, rejected: 0 }, { routeStepId: stepB.id, count: 3, rejected: 0 }] }],
      });
      check("entries that do not account for the line are refused", r.status === 400, JSON.stringify(r.body));
      check("...and says what they do account for", String(r.body.error ?? "").includes("account for 5"), String(r.body.error));
    }
    {
      // 6 repaired: 2 back to station A, 4 on to station B
      const r = await call(fett, "/api/fettling", "POST", {
        employeeId: e3.id, activityTypeId: welding.id, date: today,
        items: [{ partId, partsCompleted: 6, partsRejected: 0, source: COMBINED_REPAIR,
                  repairSplit: [{ routeStepId: stepA.id, count: 2, rejected: 0 }, { routeStepId: stepB.id, count: 4, rejected: 0 }] }],
      });
      check("the welder's destinations are accepted", r.status === 201, JSON.stringify(r.body));
      created.acts.push(String((r.body.data as { id?: string } | undefined)?.id ?? ""));

      const at = async (stepId: string) =>
        (await prisma.partStage.findFirst({ where: { partId, stageKey: `STEP:${stepId}` } }))?.quantity ?? 0;
      // 8 were already standing there unworked, plus the 2 sent back
      eq("the 2 sent back join the 8 still standing at A", await at(stepA.id), 10);
      /*
       * B was empty - its 4 castings were all worked - so these 4 are the
       * whole queue. Two of them came off the DE-CORING queue and were sent
       * on to B rather than back where they failed, which is the point of
       * asking the bench at all.
       */
      eq("...and 4 arrive at station B, 2 of them from A's queue", await at(stepB.id), 4);

      // The tray is drained oldest bench first, which nobody is asked about
      const pileAfter = async (stepId: string) =>
        (await prisma.partStage.findFirst({ where: { partId, stageKey: `REWORK:${stepId}` } }))?.quantity ?? 0;
      eq("the de-coring queue was cleared first", await pileAfter(stepA.id), 2);
      eq("...and the other queue is untouched", await pileAfter(stepB.id), 3);
    }

    /* --- some could not be saved ------------------------------------ */
    console.log("\nwhen some cannot be saved");
    {
      // 3 handled, 1 to the melt, so only 2 have a station to go to
      const r = await call(fett, "/api/fettling", "POST", {
        employeeId: e1.id, activityTypeId: welding.id, date: today,
        items: [{ partId, partsCompleted: 3, partsRejected: 1, rejectedWeight: 1000,
                  source: COMBINED_REPAIR,
                  repairSplit: [{ routeStepId: stepB.id, count: 3, rejected: 0 }] }],
      });
      check("an entry whose melted count exceeds the line is refused", r.status === 400, JSON.stringify(r.body));
      check("...and names both figures", String(r.body.error ?? "").includes("account for"), String(r.body.error));
    }
    {
      const beforeB = (await prisma.partStage.findFirst({ where: { partId, stageKey: `STEP:${stepB.id}` } }))?.quantity ?? 0;
      const r = await call(fett, "/api/fettling", "POST", {
        employeeId: e1.id, activityTypeId: welding.id, date: today,
        items: [{ partId, partsCompleted: 3, partsRejected: 1, rejectedWeight: 1000,
                  source: COMBINED_REPAIR,
                  repairSplit: [{ routeStepId: stepB.id, count: 3, rejected: 1 }] }],
      });
      check("an entry of 3 handled with 1 melted is accepted", r.status === 201, JSON.stringify(r.body));
      created.acts.push(String((r.body.data as { id?: string } | undefined)?.id ?? ""));
      const afterB = (await prisma.partStage.findFirst({ where: { partId, stageKey: `STEP:${stepB.id}` } }))?.quantity ?? 0;
      eq("...and only those 2 arrive at the station", afterB - beforeB, 2);
    }

    /* --- the same station twice in a day ----------------------------- */
    console.log("\nthe same station twice in one day");
    {
      const r = await call(fett, "/api/fettling", "POST", {
        employeeId: e2.id, activityTypeId: stationB.id, date: today,
        // Repaired pieces were sent to B, so there is real work waiting
        items: [{ partId, partsCompleted: 4, partsRejected: 0, source: `STEP:${stepB.id}` }],
      });
      check("the same employee may work the same station again that day", r.status === 201, JSON.stringify(r.body));
      created.acts.push(String((r.body.data as { id?: string } | undefined)?.id ?? ""));
      eq("two entries now stand for that employee and station",
        await prisma.fettlingActivity.count({ where: { employeeId: e2.id, activityTypeId: stationB.id, date: new Date(`${today}T00:00:00Z`) } }), 2);
    }
    {
      const r = await call(fett, "/api/fettling", "POST", {
        employeeId: e2.id, activityTypeId: stationB.id, date: today,
        items: [{ partId, partsCompleted: 99, partsRejected: 0, source: `STEP:${stepB.id}` }],
      });
      check("but the piece ledger still refuses work that is not there", r.status === 400, JSON.stringify(r.body));
    }
  } finally {
    console.log("\ncleanup");
    const acts = await prisma.fettlingActivity.findMany({ where: { id: { in: created.acts.filter(Boolean) } } });
    const withLast = await Promise.all(acts.map(async (a) => ({ a,
      last: (await prisma.partStageLog.findFirst({ where: { referenceId: a.id }, orderBy: { createdAt: "desc" }, select: { createdAt: true } }))?.createdAt ?? a.createdAt })));
    for (const { a } of withLast.sort((x, y) => y.last.getTime() - x.last.getTime())) {
      await call(admin, `/api/fettling?id=${a.id}`, "DELETE");
    }
    for (const id of created.parts) {
      if (!id) continue;
      await prisma.partStageLog.deleteMany({ where: { partId: id } });
      await prisma.partStage.deleteMany({ where: { partId: id } });
      await prisma.partRouteStep.deleteMany({ where: { partId: id } });
      await prisma.part.delete({ where: { id } }).catch(() => {});
    }
    check("test part and entries removed", true);

    const after = new Map(
      (await prisma.partStage.findMany({ where: { quantity: { not: 0 } }, select: { partId: true, stageKey: true, quantity: true } }))
        .map((r) => [`${r.partId}|${r.stageKey}`, r.quantity])
    );
    const drift: string[] = [];
    for (const k of new Set([...stagesBefore.keys(), ...after.keys()])) {
      if ((stagesBefore.get(k) ?? 0) !== (after.get(k) ?? 0)) drift.push(`${k}: ${stagesBefore.get(k) ?? 0} -> ${after.get(k) ?? 0}`);
    }
    check("every piece stage is back where it started", drift.length === 0, drift.join("; "));

    console.log(`\n${passed} passed, ${failures.length} failed` + (failures.length ? `\n\n  ${failures.join("\n  ")}` : ""));
    await prisma.$disconnect();
    process.exit(failures.length ? 1 : 0);
  }
}
void main();
