/**
 * The shape a production record is read in, shared by every route that
 * returns one.
 *
 * It lives here because it drifted once, with real consequences. The list
 * endpoint was selecting a batch WITHOUT its charge lines, its declared
 * result alloy or its heel links, while the single-record endpoint included
 * all three. Every screen that reads a batch from the list - the table, the
 * detail panel, the admin's correction form - therefore saw a batch with an
 * empty charge. The correction form then showed a 257 kg heat as 121 kg,
 * offered the batch its OWN leftover as a carry-in, and would have saved the
 * 120 kg of ingot and 108 kg of re-melted scrap away to nothing.
 *
 * One include, used by both, so a field added for one screen cannot go
 * missing on another.
 */
import type { Prisma } from "@prisma/client";

export const recordInclude = {
  items: {
    include: {
      part: {
        select: {
          id: true,
          name: true,
          partCode: true,
          weightPerPiece: true,
          // The gating weight: without it every output figure on the batch
          // reads as the finished weight alone, understating the melt.
          pouringWeight: true,
        },
      },
    },
  },
  furnace: { select: { id: true, name: true, capacity: true } },
  operator: { select: { id: true, name: true, employeeCode: true } },
  user: { select: { name: true } },
  // Where this heat's metal came from, and where its leftover went. Both ends
  // are shown on the batch so a heel can be traced without another query.
  // Dates come too: a heat cannot be dated before the batch whose leftover it
  // melted, nor after the batch that melted its own.
  carriedFrom: { select: { id: true, batchNumber: true, date: true } },
  carriedTo: { select: { id: true, batchNumber: true, date: true } },
  // What went in, line by line, and what the operator declared it came out as
  charges: {
    include: { grade: { select: { id: true, name: true, colorHex: true } } },
    orderBy: [{ fromHeel: "asc" }, { form: "asc" }],
  },
  resultGrade: { select: { id: true, name: true, colorHex: true } },
  /*
   * The alloy this batch's scrap was booked to, when it is not the heat's own.
   *
   * Null on everything but a batch booked while scrap pooling was on. It is
   * included here rather than fetched where it is needed because the DELETE
   * and amend paths both have to give scrap back to the line it really went
   * to, and this include is what both of them read the batch with.
   */
  scrapGrade: { select: { id: true, name: true } },
} satisfies Prisma.ProductionRecordInclude;
