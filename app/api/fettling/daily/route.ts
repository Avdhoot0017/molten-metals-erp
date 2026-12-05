import { NextRequest, NextResponse } from "next/server";
import prisma from "@/lib/prisma";
import { getSession } from "@/lib/auth";
import { canRead } from "@/lib/permissions";
import { parseDateOnly, canEditSheetForDate, todayUtc } from "@/lib/fettling";


/**
 * GET - One day's fettling: every active employee, with whatever has been
 * recorded for them, broken down by part.
 *
 * Read-only. Entries are created and edited one employee at a time through
 * /api/fettling, so there is no second write path here to drift out of step
 * with the validation that lives there.
 */
export async function GET(request: NextRequest) {
  try {
    const session = await getSession();
    if (!session) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    
    if (!canRead(session, "fettling")) {
      return NextResponse.json(
        { error: "You do not have access to this data" },
        { status: 403 }
      );
    }
const { searchParams } = new URL(request.url);
    const dateParam = searchParams.get("date");
    if (!dateParam) {
      return NextResponse.json(
        { error: "A date in YYYY-MM-DD format is required" },
        { status: 400 }
      );
    }

    const date = parseDateOnly(dateParam);
    if (!date) {
      return NextResponse.json(
        { error: "Date must be in YYYY-MM-DD format" },
        { status: 400 }
      );
    }

    const [employees, activities] = await Promise.all([
      prisma.employee.findMany({
        where: { isActive: true },
        orderBy: [{ activityType: { sortOrder: "asc" } }, { employeeCode: "asc" }],
        include: { activityType: { select: { id: true, name: true } } },
      }),
      prisma.fettlingActivity.findMany({
        where: { date },
        include: {
          user: { select: { name: true } },
          activityType: { select: { id: true, name: true } },
          items: {
            include: { part: { select: { id: true, name: true, partCode: true } } },
          },
        },
      }),
    ]);

    /*
     * Several entries per employee, not one.
     *
     * A man may cut risers in the morning and fettle in the afternoon. This
     * used to be a Map keyed by employee id, which silently kept whichever
     * entry happened to come last and dropped the rest - so the moment the
     * database allowed a second job, the sheet would have hidden it.
     */
    const byEmployee = new Map<string, typeof activities>();
    for (const activity of activities) {
      const list = byEmployee.get(activity.employeeId) ?? [];
      list.push(activity);
      byEmployee.set(activity.employeeId, list);
    }

    const rows = employees.map((employee) => {
      const entries = (byEmployee.get(employee.id) ?? [])
        // Oldest first, so the morning's job reads above the afternoon's
        .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());

      const completed = entries.reduce((sum, e) => sum + e.partsCompleted, 0);
      const rejected = entries.reduce((sum, e) => sum + e.partsRejected, 0);

      return {
        employeeId: employee.id,
        employeeCode: employee.employeeCode,
        name: employee.name,
        // The job this employee is normally assigned to, which is what a new
        // entry starts on
        activityTypeId: employee.activityTypeId,
        activityTypeName: employee.activityType.name,

        /** Every job this employee did on the day, each with its own counts. */
        entries: entries.map((entry) => ({
          activityId: entry.id,
          activityTypeId: entry.activityTypeId,
          activityTypeName: entry.activityType.name,
          partsCompleted: entry.partsCompleted,
          partsRejected: entry.partsRejected,
          notes: entry.notes ?? "",
          recordedAt: entry.createdAt,
          recordedBy: entry.user?.name ?? null,
          // The per-part breakdown, so the list can show what was worked on
          // without a second request per row
          items: entry.items,
        })),

        /*
         * The employee's day, summed across their jobs. Null rather than 0
         * when nothing is recorded: "did no work" and "not written up yet"
         * are different answers, and the sheet colours them differently.
         */
        partsCompleted: entries.length > 0 ? completed : null,
        partsRejected: entries.length > 0 ? rejected : null,
        /** Newest write across their entries, for ordering the recorded list. */
        recordedAt:
          entries.length > 0
            ? entries.reduce(
                (latest, e) => (e.createdAt > latest ? e.createdAt : latest),
                entries[0].createdAt
              )
            : null,
      };
    });

    return NextResponse.json({
      success: true,
      data: {
        date: dateParam,
        isToday: date.getTime() === todayUtc().getTime(),
        editable: canEditSheetForDate(session, date),
        rows,
        /*
         * Operations, not pieces.
         *
         * Ten castings worked at two stations is twenty operations and ten
         * pieces. Reporting this as "parts" is exactly how a day's work came
         * to look like double the output, so it is named for what it measures.
         */
        totalOperations: rows.reduce((sum, r) => sum + (r.partsCompleted ?? 0), 0),
        totalParts: rows.reduce((sum, r) => sum + (r.partsCompleted ?? 0), 0),
        // Accepted is derived, never stored, so it cannot drift from the two
        // figures the operator actually typed
        totalRejected: rows.reduce((sum, r) => sum + (r.partsRejected ?? 0), 0),
        totalAccepted: rows.reduce(
          (sum, r) => sum + ((r.partsCompleted ?? 0) - (r.partsRejected ?? 0)),
          0
        ),
        filledCount: rows.filter((r) => r.partsCompleted !== null).length,
      },
    });
  } catch (error) {
    console.error("Error loading daily sheet:", error);
    return NextResponse.json(
      { error: "Failed to load daily sheet" },
      { status: 500 }
    );
  }
}
