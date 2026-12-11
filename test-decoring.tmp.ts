/*
 * Who owns a heat's rejected-part weight, read off real rows.
 *
 * The HTTP half of this needs the dev server restarted (it is still holding
 * the Prisma client from before judgesRejects existed). This covers the
 * decision itself, which is the part both the screen and the API call.
 */
import prisma from "./lib/prisma";
import { isJudgedInFettling, rejectsJudgedInFettling } from "./lib/parts";

let pass = 0, fail = 0;
const ok = (n: string, c: boolean, d = "") => {
  if (c) { pass++; console.log(`  PASS  ${n}`); }
  else { fail++; console.log(`  FAIL  ${n}${d ? "  -> " + d : ""}`); }
};

const routed = {
  routeSteps: { select: { activityType: { select: { name: true, judgesRejects: true } } } },
};

async function main() {
  const cored = await prisma.part.findUniqueOrThrow({
    where: { partCode: "ZZ-CORED" }, include: routed,
  });
  const plain = await prisma.part.findUniqueOrThrow({
    where: { partCode: "ZZ-PLAIN" }, include: routed,
  });

  console.log("\n--- a single part");
  ok("decored part is judged in the fettling shop", isJudgedInFettling(cored));
  ok("part routed only through riser cutting is not", !isJudgedInFettling(plain));
  ok("part with no route at all is not", !isJudgedInFettling({ routeSteps: [] }));

  console.log("\n--- a whole heat (one figure covers it)");
  ok("heat of plain parts -> the furnace weighs them",
     !rejectsJudgedInFettling([plain, plain]));
  ok("heat of decored parts -> the shop weighs them",
     rejectsJudgedInFettling([cored, cored]));
  ok("MIXED heat -> the shop, because one part cannot be judged yet",
     rejectsJudgedInFettling([plain, cored]));
  ok("mixed the other way round, same answer",
     rejectsJudgedInFettling([cored, plain]));
  ok("empty heat -> the furnace (nothing downstream exists)",
     !rejectsJudgedInFettling([]));

  console.log("\n--- which stage asks for the figure");
  // The two flags the screen derives, and the server's mirror of them
  for (const [label, parts, closing, owns] of [
    ["plain heat, castings stage", [plain], false, true],
    ["plain heat, closing stage", [plain], true, false],
    ["decored heat, castings stage", [cored], false, false],
    ["decored heat, closing stage", [cored], true, true],
  ] as const) {
    const judged = rejectsJudgedInFettling([...parts]);
    const ownsIt = judged ? closing : !closing;
    ok(`${label} -> ${owns ? "owns it" : "read-only"}`, ownsIt === owns,
       `judged=${judged} closing=${closing} owns=${ownsIt}`);
  }

  console.log("\n--- the flag really is off for everything else");
  const types = await prisma.activityType.findMany({ orderBy: { sortOrder: "asc" } });
  const ticked = types.filter((t) => t.judgesRejects).map((t) => t.name);
  ok("only Decoring is ticked", ticked.length === 1 && ticked[0] === "Decoring",
     `ticked = [${ticked.join(", ")}]`);
  ok("the five original processes are untouched",
     types.filter((t) => t.name !== "Decoring").every((t) => !t.judgesRejects));

  console.log(`\n${pass} passed, ${fail} failed\n`);
  await prisma.$disconnect();
  process.exit(fail ? 1 : 0);
}
void main();
