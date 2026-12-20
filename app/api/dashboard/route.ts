import { NextResponse } from "next/server";
import {
  SCRAP_POOL_TYPE,
  ingotSplit,
  materialType,
  scrapSplit,
  totalIngot,
  type MaterialForm,
} from "@/lib/ingot";
import { activeGrades } from "@/lib/grades";
import { expectedScrapOf } from "@/lib/parts";
import prisma from "@/lib/prisma";
import { getSettings } from "@/lib/settings";
import { getSession } from "@/lib/auth";

// GET - Dashboard statistics
export async function GET() {
  try {
    const session = await getSession();
    if (!session) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    // Get current inventory levels
    const inventory = await prisma.inventory.findMany();
    const inventoryMap = inventory.reduce((acc, inv) => {
      acc[inv.type] = inv.quantity;
      return acc;
    }, {} as Record<string, number>);

    // Get today's date range
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    const tomorrow = new Date(today);
    tomorrow.setDate(tomorrow.getDate() + 1);

    // Get this month's date range
    const monthStart = new Date(today.getFullYear(), today.getMonth(), 1);
    const monthEnd = new Date(today.getFullYear(), today.getMonth() + 1, 0);

    // Today's production
    const todayProduction = await prisma.productionRecord.aggregate({
      where: {
        date: {
          gte: today,
          lt: tomorrow,
        },
      },
      _sum: {
        goodParts: true,
        aluminumUsed: true,
        aluminumUsedLM6: true,
        aluminumUsedLM9: true,
        aluminumUsedLM25: true,
        totalScrap: true,
      },
      _count: true,
    });

    // This month's production
    const monthProduction = await prisma.productionRecord.aggregate({
      where: {
        date: {
          gte: monthStart,
          lte: monthEnd,
        },
      },
      _sum: {
        goodParts: true,
        rejectedParts: true,
        aluminumUsed: true,
        aluminumUsedLM6: true,
        aluminumUsedLM9: true,
        aluminumUsedLM25: true,
        totalScrap: true,
      },
      _avg: {
        efficiency: true,
      },
      _count: true,
    });

    /*
     * The alloys this foundry runs, read once and used by every split in this
     * handler - the charge breakdown just below, and the stock splits further
     * down. Declared here, above its first use: it was declared after the
     * charge breakdown and the breakdown closed over it, which threw
     * "Cannot access 'grades' before initialization" on every dashboard load.
     * A grade the admin added today has stock lines like any other, so the
     * list cannot be a constant or its metal would be invisible here.
     */
    const grades = await activeGrades();

    /*
     * What was charged today and this month, by alloy.
     *
     * Read from the charge rows rather than the three per-grade columns on the
     * batch: those can only name LM6, LM9 and LM25, so a heat charged with
     * anything else would simply not appear. Heel lines are left out - that
     * metal was charged, and counted, when the previous heat was recorded.
     */
    const chargedByGrade = async (from: Date, to: Date) => {
      const rows = await prisma.productionCharge.groupBy({
        by: ["gradeId"],
        where: {
          fromHeel: false,
          form: "INGOT",
          record: { date: { gte: from, lt: to } },
        },
        _sum: { weight: true },
      });
      const byType: Record<string, number> = {};
      for (const row of rows) {
        const grade = grades.find((g) => g.id === row.gradeId);
        if (!grade) continue;
        byType[materialType("INGOT", grade.name)] = row._sum.weight ?? 0;
      }
      return byType;
    };
    const todayCharged = await chargedByGrade(today, tomorrow);
    const monthCharged = await chargedByGrade(monthStart, monthEnd);

    // Pending purchase orders
    const pendingOrders = await prisma.purchaseOrder.count({
      where: {
        status: {
          in: ["PENDING", "CONFIRMED", "IN_TRANSIT"],
        },
      },
    });

    // Recent production records
    const recentProduction = await prisma.productionRecord.findMany({
      take: 5,
      orderBy: { createdAt: "desc" },
      include: {
        items: {
          include: { part: { select: { name: true, partCode: true } } },
        },
        user: { select: { name: true } },
      },
    });

    // Recent purchase orders
    const recentOrders = await prisma.purchaseOrder.findMany({
      take: 5,
      orderBy: { createdAt: "desc" },
      include: {
        supplier: { select: { name: true } },
      },
    });

    // Recent inventory logs
    const recentLogs = await prisma.inventoryLog.findMany({
      take: 10,
      orderBy: { createdAt: "desc" },
      include: {
        user: { select: { name: true } },
      },
    });

    // Low stock alerts. The threshold is set in Settings > System rather than
    // fixed here, so a foundry can pitch it at its own reorder point.
    const { lowStockThreshold } = await getSettings();

    // A line that has never held anything is not "running low" - it is a grade
    // this plant does not stock. Flagging all of them buries the one line that
    // genuinely dropped, which is the whole point of the alert.
    const lowStockItems = inventory.filter(
      (inv) => inv.quantity > 0 && inv.quantity < lowStockThreshold
    );

    // Calculate total aluminum (all types)
    const totalAluminum = inventory.reduce((sum, inv) => sum + inv.quantity, 0);

    // Ingot vs scrap breakdown
    // Every ingot grade rolls up into one headline ingot figure, and the grades
    // are also sent through separately - LM6, LM9 and LM25 are different metal,
    // so a single ingot number hides which alloy is actually running out.
    const ingotStock = totalIngot(inventoryMap, grades);
    const ingotByGrade = ingotSplit(inventoryMap, grades);

    // Scrap is graded too, so each headline scrap figure is the sum of that
    // form across the three alloys, and scrapByGrade gives the other cut.
    const scrapStockFor = (form: MaterialForm) =>
      grades.reduce(
        (sum, grade) => sum + (inventoryMap[materialType(form, grade.name)] ?? 0),
        0
      );
    const runnerRaiserStock = scrapStockFor("RUNNER_RAISER");
    const spillageStock = scrapStockFor("SPILLAGE");
    const rejectedPartStock = scrapStockFor("REJECTED_PART");
    /*
     * The pooled line, when the temporary pooling mode has been used.
     *
     * It belongs in the headline total and in none of the three figures above
     * it, because a pooled kilo has no stream recorded - that is the whole
     * point of the mode. Left out, the dashboard would report a plant with
     * hundreds of kilos in SCRAP0 as holding no scrap at all.
     */
    const pooledStock = inventoryMap[SCRAP_POOL_TYPE] ?? 0;
    const totalScrap =
      runnerRaiserStock + spillageStock + rejectedPartStock + pooledStock;
    const scrapByGrade = scrapSplit(inventoryMap, grades);

    // Parts count
    const partsCount = await prisma.part.count({ where: { isActive: true } });

    // Per-part production analytics
    const activeParts = await prisma.part.findMany({
      where: { isActive: true },
      select: {
        id: true,
        partCode: true,
        name: true,
        weightPerPiece: true,
        pouringWeight: true,
        alloyGrade: true,
      },
      orderBy: { partCode: "asc" },
    });

    // A batch can hold several parts, so per-part figures are rolled up from
    // the line items. Aluminium and scrap are recorded per batch, so they are
    // apportioned across a batch's parts by each part's share of the output
    // weight (good parts x weight per piece).
    const productionItems = await prisma.productionItem.findMany({
      include: {
        productionRecord: {
          select: { id: true, aluminumUsed: true, totalScrap: true, efficiency: true },
        },
        part: { select: { weightPerPiece: true } },
      },
    });

    // Output weight per batch, used as the apportioning denominator
    const batchOutputWeight = new Map<string, number>();
    for (const item of productionItems) {
      const weight = item.goodParts * item.part.weightPerPiece;
      const recordId = item.productionRecordId;
      batchOutputWeight.set(recordId, (batchOutputWeight.get(recordId) ?? 0) + weight);
    }

    interface PartRollup {
      batches: Set<string>;
      quantityProduced: number;
      goodParts: number;
      rejectedParts: number;
      aluminumUsed: number;
      totalScrap: number;
      efficiencySum: number;
      efficiencyCount: number;
    }
    const rollupByPart = new Map<string, PartRollup>();

    for (const item of productionItems) {
      const current: PartRollup = rollupByPart.get(item.partId) ?? {
        batches: new Set(),
        quantityProduced: 0,
        goodParts: 0,
        rejectedParts: 0,
        aluminumUsed: 0,
        totalScrap: 0,
        efficiencySum: 0,
        efficiencyCount: 0,
      };

      const batchWeight = batchOutputWeight.get(item.productionRecordId) ?? 0;
      const itemWeight = item.goodParts * item.part.weightPerPiece;
      // Fall back to an equal split when a batch produced no good parts
      const share = batchWeight > 0 ? itemWeight / batchWeight : 0;

      current.batches.add(item.productionRecordId);
      current.quantityProduced += item.quantityProduced;
      current.goodParts += item.goodParts;
      current.rejectedParts += item.rejectedParts;
      current.aluminumUsed += item.productionRecord.aluminumUsed * share;
      current.totalScrap += item.productionRecord.totalScrap * share;
      current.efficiencySum += item.productionRecord.efficiency;
      current.efficiencyCount += 1;

      rollupByPart.set(item.partId, current);
    }

    // Fettling rejects belong in a part's figures too. A casting scrapped at
    // the fettling bench is just as rejected as one scrapped at the furnace,
    // and counting only the latter flattered every part's rejection rate.
    const fettlingByPart = await prisma.fettlingActivityItem.groupBy({
      by: ["partId"],
      _sum: { partsCompleted: true, partsRejected: true, reworkQty: true },
    });
    const fettlingFor = new Map(
      fettlingByPart.map((row) => [
        row.partId,
        {
          /**
           * Operations performed, NOT pieces.
           *
           * Ten castings through three stations is thirty operations and ten
           * pieces. This figure used to be reported as the piece count, which
           * is the whole reason a day's work looked like it tripled stock. It
           * is kept because it is the right answer to "how much work was
           * done", and it is named accordingly everywhere it surfaces.
           */
          operations: row._sum.partsCompleted ?? 0,
          /**
           * Times a piece was turned down - not pieces lost.
           *
           * One casting can be rejected twice: failed at leak testing, sent to
           * the welding bench, and failed there too. Counting these as losses
           * would be the same double count in another place.
           */
          rejectEvents: row._sum.partsRejected ?? 0,
          /** Pieces that actually went to the melt: rejected, minus repaired. */
          scrapped:
            (row._sum.partsRejected ?? 0) - (row._sum.reworkQty ?? 0),
        },
      ])
    );

    /*
     * Where the pieces actually are.
     *
     * Read from the stage balances rather than summed from activity, so a
     * piece counts once no matter how many hands it passed through.
     */
    const stageRows = await prisma.partStage.findMany({
      where: { quantity: { not: 0 } },
      select: { partId: true, kind: true, quantity: true },
    });
    const piecesFor = new Map<
      string,
      { inProcess: number; inRework: number; ready: number }
    >();
    for (const row of stageRows) {
      const current =
        piecesFor.get(row.partId) ?? { inProcess: 0, inRework: 0, ready: 0 };
      if (row.kind === "WAITING") current.inProcess += row.quantity;
      else if (row.kind === "REWORK") current.inRework += row.quantity;
      else current.ready += row.quantity;
      piecesFor.set(row.partId, current);
    }

    const partAnalytics = activeParts.map((part) => {
      const agg = rollupByPart.get(part.id);
      const produced = agg?.quantityProduced ?? 0;
      const castingRejects = agg?.rejectedParts ?? 0;
      const fettling =
        fettlingFor.get(part.id) ?? { operations: 0, rejectEvents: 0, scrapped: 0 };
      const pieces =
        piecesFor.get(part.id) ?? { inProcess: 0, inRework: 0, ready: 0 };

      /*
       * Pieces lost, wherever they were lost.
       *
       * Counted as pieces that went to the melt, not as times something was
       * rejected: a casting that failed a leak test and was then saved by a
       * weld is not a loss at all, and one that failed both was lost once.
       */
      const rejected = castingRejects + Math.max(0, fettling.scrapped);
      /*
       * The rejection rate is measured against castings produced.
       *
       * It used to be measured against the larger of that and the number of
       * fettling operations, which flattered every part: a casting handled at
       * three stations counted three times in the denominator and once in the
       * numerator. Pieces produced is the only figure that means "castings
       * that existed to be judged".
       */
      const inspected = produced;

      return {
        id: part.id,
        partCode: part.partCode,
        name: part.name,
        weightPerPiece: part.weightPerPiece,
        alloyGrade: part.alloyGrade,
        pouringWeight: part.pouringWeight,
        // Gating per casting, worked out from the two weights rather than
        // stored - null where the pouring weight was never recorded
        expectedScrap: expectedScrapOf(part),
        batches: agg?.batches.size ?? 0,
        quantityProduced: produced,
        goodParts: agg?.goodParts ?? 0,
        rejectedParts: rejected,
        // Split out, because "where is it failing" is the useful question
        castingRejects,
        /** Pieces sent to the melt from the benches. */
        fettlingRejects: Math.max(0, fettling.scrapped),
        /** Times a piece was turned down, which may exceed pieces lost. */
        fettlingRejectEvents: fettling.rejectEvents,
        /** Operations at the benches - work done, not pieces. */
        fettlingOperations: fettling.operations,
        /** Pieces standing at a station, waiting to be worked. */
        piecesInProcess: pieces.inProcess,
        /** Pieces on the repair bench, not yet saved or scrapped. */
        piecesInRework: pieces.inRework,
        /** Pieces through the whole route - finished stock. */
        piecesReady: pieces.ready,
        /**
         * What the lost pieces weigh.
         *
         * Weighed differently depending on where they failed, because they
         * physically are different: a casting rejected at the furnace is
         * scrapped as it came out of the mould, runners and all, so it goes
         * back at its pouring weight. One rejected at a bench has already had
         * its gating cut off, so only the part itself is left.
         */
        rejectedWeight:
          castingRejects * (part.pouringWeight || part.weightPerPiece) +
          Math.max(0, fettling.scrapped) * part.weightPerPiece,
        aluminumUsed: agg?.aluminumUsed ?? 0,
        totalScrap: agg?.totalScrap ?? 0,
        avgEfficiency:
          agg && agg.efficiencyCount > 0 ? agg.efficiencySum / agg.efficiencyCount : 0,
        rejectionRate: inspected > 0 ? (rejected / inspected) * 100 : 0,
      };
    });

    // ---- Fettling shop -------------------------------------------------
    // Activity types are admin-managed rows, so the list is read from the table
    const activityTypes = await prisma.activityType.findMany({
      where: { isActive: true },
      orderBy: [{ sortOrder: "asc" }, { name: "asc" }],
      select: { id: true, name: true },
    });

    const activeEmployees = await prisma.employee.count({ where: { isActive: true } });

    const employeesByActivity = await prisma.employee.groupBy({
      by: ["activityTypeId"],
      where: { isActive: true },
      _count: { _all: true },
    });
    const headcountByActivity = new Map(
      employeesByActivity.map((row) => [row.activityTypeId, row._count._all])
    );

    // The activity date column is a DATE, so anchor "today" at UTC midnight to
    // match how entries are stored.
    const todayDateOnly = new Date(
      Date.UTC(today.getFullYear(), today.getMonth(), today.getDate())
    );
    const monthStartDateOnly = new Date(
      Date.UTC(monthStart.getFullYear(), monthStart.getMonth(), 1)
    );

    const [fettlingToday, fettlingMonth] = await Promise.all([
      prisma.fettlingActivity.groupBy({
        by: ["activityTypeId"],
        where: { date: todayDateOnly },
        _sum: { partsCompleted: true },
        _count: { _all: true },
      }),
      prisma.fettlingActivity.groupBy({
        by: ["activityTypeId"],
        where: { date: { gte: monthStartDateOnly } },
        _sum: { partsCompleted: true },
        _count: { _all: true },
      }),
    ]);

    const todayByActivity = new Map(fettlingToday.map((r) => [r.activityTypeId, r]));
    const monthByActivity = new Map(fettlingMonth.map((r) => [r.activityTypeId, r]));

    const fettlingByActivity = activityTypes.map((type) => ({
      activityTypeId: type.id,
      name: type.name,
      employees: headcountByActivity.get(type.id) ?? 0,
      todayParts: todayByActivity.get(type.id)?._sum.partsCompleted ?? 0,
      todayEntries: todayByActivity.get(type.id)?._count._all ?? 0,
      monthParts: monthByActivity.get(type.id)?._sum.partsCompleted ?? 0,
      monthEntries: monthByActivity.get(type.id)?._count._all ?? 0,
    }));

    // Top performers this month
    const topEmployeesRaw = await prisma.fettlingActivity.groupBy({
      by: ["employeeId"],
      where: { date: { gte: monthStartDateOnly } },
      _sum: { partsCompleted: true },
      _count: { _all: true },
      orderBy: { _sum: { partsCompleted: "desc" } },
      take: 5,
    });

    const topEmployeeRecords = await prisma.employee.findMany({
      where: { id: { in: topEmployeesRaw.map((r) => r.employeeId) } },
      select: {
        id: true,
        name: true,
        employeeCode: true,
        activityType: { select: { name: true } },
      },
    });
    const employeeById = new Map(topEmployeeRecords.map((e) => [e.id, e]));

    const topEmployees = topEmployeesRaw.map((row) => ({
      employeeId: row.employeeId,
      name: employeeById.get(row.employeeId)?.name ?? "Unknown",
      employeeCode: employeeById.get(row.employeeId)?.employeeCode ?? "-",
      activityName: employeeById.get(row.employeeId)?.activityType.name ?? null,
      parts: row._sum.partsCompleted ?? 0,
      entries: row._count._all,
    }));

    // Companies count
    const companiesCount = await prisma.company.count({ where: { isActive: true } });

    // Suppliers count
    const suppliersCount = await prisma.supplier.count({ where: { isActive: true } });

    const dashboardData = {
      inventory: {
        ingot: ingotStock,
        // Per-grade stock, always all three rows so an empty grade still shows
        ingotByGrade,
        runnerRaiser: runnerRaiserStock,
        spillage: spillageStock,
        rejectedPart: rejectedPartStock,
        // Scrap with no stream recorded, from the temporary pooling mode. Zero
        // unless it has been used, so the card draws only when there is some.
        pooled: pooledStock,
        // All recyclable scrap types combined
        totalScrap,
        // The same scrap, cut by alloy instead of by form
        scrapByGrade,
        total: totalAluminum,
      },
      production: {
        today: {
          parts: todayProduction._sum.goodParts || 0,
          batches: todayProduction._count,
          aluminumUsed: todayProduction._sum.aluminumUsed || 0,
          aluminumByGrade: ingotSplit(todayCharged, grades),
          scrapGenerated: todayProduction._sum.totalScrap || 0,
        },
        month: {
          parts: monthProduction._sum.goodParts || 0,
          rejectedParts: monthProduction._sum.rejectedParts || 0,
          batches: monthProduction._count,
          aluminumUsed: monthProduction._sum.aluminumUsed || 0,
          aluminumByGrade: ingotSplit(monthCharged, grades),
          scrapGenerated: monthProduction._sum.totalScrap || 0,
          avgEfficiency: monthProduction._avg.efficiency || 0,
        },
      },
      orders: {
        pending: pendingOrders,
      },
      parts: partAnalytics,
      fettling: {
        activeEmployees,
        todayParts: fettlingByActivity.reduce((sum, o) => sum + o.todayParts, 0),
        monthParts: fettlingByActivity.reduce((sum, o) => sum + o.monthParts, 0),
        byActivity: fettlingByActivity,
        topEmployees,
      },
      counts: {
        parts: partsCount,
        companies: companiesCount,
        suppliers: suppliersCount,
      },
      alerts: {
        lowStock: lowStockItems.map((item) => ({
          type: item.type,
          quantity: item.quantity,
          threshold: lowStockThreshold,
        })),
      },
      recent: {
        production: recentProduction,
        orders: recentOrders,
        logs: recentLogs,
      },
    };

    return NextResponse.json({ success: true, data: dashboardData });
  } catch (error) {
    console.error("Error fetching dashboard data:", error);
    return NextResponse.json(
      { error: "Failed to fetch dashboard data" },
      { status: 500 }
    );
  }
}
