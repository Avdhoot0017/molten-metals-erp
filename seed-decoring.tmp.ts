/*
 * Test fixtures for the decoring rule: a process that judges rejects, one part
 * routed through it, and one part routed without it.
 */
import prisma from "./lib/prisma";

async function main() {
  const decoring = await prisma.activityType.upsert({
    where: { name: "Decoring" },
    update: { judgesRejects: true, isActive: true },
    create: { name: "Decoring", judgesRejects: true, sortOrder: 99 },
  });
  console.log(`activity "Decoring" ${decoring.id} judgesRejects=${decoring.judgesRejects}`);

  const riser = await prisma.activityType.findUnique({ where: { name: "Riser Cutting" } });
  if (!riser) throw new Error("Riser Cutting missing");

  // A decored part - rejects are the fettling shop's
  const cored = await prisma.part.upsert({
    where: { partCode: "ZZ-CORED" },
    update: {},
    create: {
      partCode: "ZZ-CORED", name: "zz cored", weightPerPiece: 4000,
      pouringWeight: 6000, isActive: true,
    },
  });
  // And one with no decoring - judged at the furnace
  const plain = await prisma.part.upsert({
    where: { partCode: "ZZ-PLAIN" },
    update: {},
    create: {
      partCode: "ZZ-PLAIN", name: "zz plain", weightPerPiece: 4000,
      pouringWeight: 6000, isActive: true,
    },
  });

  await prisma.partRouteStep.deleteMany({ where: { partId: { in: [cored.id, plain.id] } } });
  await prisma.partRouteStep.create({
    data: { partId: cored.id, activityTypeId: decoring.id, sequence: 1 },
  });
  await prisma.partRouteStep.create({
    data: { partId: plain.id, activityTypeId: riser.id, sequence: 1 },
  });

  console.log(`part ${cored.partCode} ${cored.id}  -> route: Decoring`);
  console.log(`part ${plain.partCode} ${plain.id}  -> route: Riser Cutting`);
  await prisma.$disconnect();
}
void main();
