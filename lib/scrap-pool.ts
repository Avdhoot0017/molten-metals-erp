/**
 * TEMPORARY MODE: all scrap in one bucket.
 *
 * The foundry's real material model keeps a stock line per alloy and form,
 * because a runner cut off an LM6 casting is LM6 metal and charging it into an
 * LM9 heat puts the alloy out of spec - lib/ingot.ts says why at length.
 *
 * While this mode is on, that is set aside: every kilo of scrap, whatever
 * alloy it came off and whichever stream it came from, is booked to one line
 * called SCRAP0. Runner & riser, spillage, pigging and rejected castings all
 * add into the same number, and the foundry charges it back as one material
 * alongside its LM6 and LM9 ingot.
 *
 * Three rules hold the mode together, and each of them is a thing that went
 * wrong once already:
 *
 *  1. The switch is manual and admin-only. It lives in Settings > System,
 *     which no other role can even open, and nothing flips it automatically.
 *
 *  2. It only ever decides where NEW scrap goes. Stock already on the shelf
 *     stays exactly where it is, and stays chargeable.
 *
 *  3. A record remembers where its own scrap went, and reversals read that
 *     rather than the switch. Booking to SCRAP0, turning the switch off, then
 *     deleting the batch would otherwise give the kilos back to LM9 - a line
 *     that never had them - and leave SCRAP0 permanently overfull. That is
 *     the same failure as booking fettling scrap to the part's alloy instead
 *     of the heat's, and it is the reason both the batch and the fettling
 *     line carry a grade of their own.
 */
import prisma from "@/lib/prisma";
import type { Prisma } from "@prisma/client";
import { getSettings } from "@/lib/settings";
import { gradeSelect, type GradeRow } from "@/lib/grades";
import {
  SCRAP_POOL_FORM,
  SCRAP_POOL_GRADE,
  SCRAP_POOL_TYPE,
  isScrapPoolGrade,
  scrapLineFor,
} from "@/lib/ingot";

/*
 * Re-exported so a caller that already deals in the pool has one import.
 * scrapLineFor itself lives in lib/ingot.ts because it is pure name
 * arithmetic, and lib/fettling.ts - which has no business touching the
 * database - needs it.
 */
export { SCRAP_POOL_GRADE, SCRAP_POOL_TYPE, isScrapPoolGrade, scrapLineFor };

/** Whether new scrap is being pooled. Off unless an admin has said otherwise. */
export async function isScrapPoolOn(): Promise<boolean> {
  const settings = await getSettings();
  return settings.scrapPoolEnabled;
}

/** The SCRAP0 row, or null when the mode has never been turned on. */
export async function scrapPoolGrade(): Promise<GradeRow | null> {
  return prisma.alloyGrade.findUnique({
    where: { name: SCRAP_POOL_GRADE },
    select: gradeSelect,
  });
}

/**
 * Creates SCRAP0 and its single stock line if they are not there yet.
 *
 * Called when the switch is turned on, so the material exists before any heat
 * can book to it. Idempotent, and it never touches a quantity: turning the
 * mode off and on again finds the same line with whatever is in it.
 *
 * It is not purchasable - no supplier sells mixed scrap back to the foundry -
 * and it is created active so it can be charged into a heat straight away.
 */
export async function ensureScrapPoolGrade(
  client: Prisma.TransactionClient | typeof prisma = prisma
): Promise<GradeRow> {
  const grade = await client.alloyGrade.upsert({
    where: { name: SCRAP_POOL_GRADE },
    update: {},
    create: {
      name: SCRAP_POOL_GRADE,
      description: "Pooled scrap - every alloy, every stream, one line",
      colorHex: "#64748B",
      /*
       * Last in every list. It is a holding bucket, not an alloy anyone casts
       * to, so it should not sit between LM6 and LM9 in a picker.
       */
      sortOrder: 9000,
      isActive: true,
      canBePurchased: false,
    },
    select: gradeSelect,
  });

  await client.inventory.createMany({
    data: [
      {
        type: SCRAP_POOL_TYPE,
        gradeId: grade.id,
        form: SCRAP_POOL_FORM,
        quantity: 0,
      },
    ],
    skipDuplicates: true,
  });

  return grade;
}

/**
 * Where a batch's or a fettling line's scrap should go, as a grade id.
 *
 * Null means "the alloy of the heat it came off", which is what every record
 * written before this mode existed means, and what the app does when the
 * switch is off. A record stores whatever this returns, once, and reversals
 * read the stored value rather than calling this again.
 */
export async function scrapDestinationGradeId(): Promise<string | null> {
  if (!(await isScrapPoolOn())) return null;
  const grade = (await scrapPoolGrade()) ?? (await ensureScrapPoolGrade());
  return grade.id;
}
