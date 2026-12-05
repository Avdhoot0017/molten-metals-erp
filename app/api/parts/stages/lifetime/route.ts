import { NextRequest, NextResponse } from "next/server";
import prisma from "@/lib/prisma";
import { getSession } from "@/lib/auth";
import { canRead } from "@/lib/permissions";

/**
 * One part's whole life, in three figures: asked for, made, sent out.
 *
 * The shop-floor table answers "where are the pieces now" and "what moved in
 * these dates". Neither answers the question the floor actually opens with -
 * are we ahead or behind on this part - because that is a lifetime question
 * and both of those are windowed. So this is deliberately NOT date-filtered:
 * it is every order, every batch and every dispatch there has ever been.
 *
 * Read per selected part rather than added to the table, because it is three
 * more aggregates and the table draws fifty rows.
 */
export async function GET(request: NextRequest) {
  try {
    const session = await getSession();
    if (!session) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }
    if (!canRead(session, "fettling") && !canRead(session, "production")) {
      return NextResponse.json(
        { error: "You do not have permission to view this data" },
        { status: 403 }
      );
    }

    const partId = request.nextUrl.searchParams.get("partId");
    if (!partId) {
      return NextResponse.json({ error: "A part is required" }, { status: 400 });
    }
    const part = await prisma.part.findUnique({
      where: { id: partId },
      select: { id: true, partCode: true },
    });
    if (!part) {
      return NextResponse.json({ error: "Part not found" }, { status: 404 });
    }

    /*
     * What customers have asked for.
     *
     * Behind the order permission, not the shop-floor one: a PO quantity is
     * commercial information, and the role matrix says who may see it. A role
     * without it gets null and the card is simply not drawn, rather than a
     * zero that would read as "nobody has ordered any".
     */
    const maySeeOrders = canRead(session, "customerOrders");

    const [ordered, openOrdered, orderLines, made, dispatched] = await Promise.all([
      maySeeOrders
        ? prisma.customerOrderItem.aggregate({
            where: { partId },
            _sum: { quantity: true },
            _count: { _all: true },
          })
        : null,
      maySeeOrders
        ? prisma.customerOrderItem.aggregate({
            where: { partId, order: { status: "OPEN" } },
            _sum: { quantity: true },
          })
        : null,
      maySeeOrders
        ? prisma.customerOrderItem.findMany({
            where: { partId },
            select: { order: { select: { companyId: true, poNumber: true, poDate: true } } },
            orderBy: { order: { poDate: "desc" } },
            take: 1,
          })
        : null,
      // Good castings, not pieces poured: a rejected casting was never made
      prisma.productionItem.aggregate({
        where: { partId },
        _sum: { goodParts: true, quantityProduced: true, rejectedParts: true },
        _count: { _all: true },
      }),
      prisma.dispatchItem.aggregate({
        where: { partId },
        _sum: { quantity: true },
        _count: { _all: true },
      }),
    ]);

    const lastDispatch = await prisma.dispatchItem.findFirst({
      where: { partId },
      orderBy: { dispatch: { dispatchDate: "desc" } },
      select: {
        dispatch: {
          select: { dispatchNumber: true, dispatchDate: true, company: { select: { name: true } } },
        },
      },
    });

    const lastBatch = await prisma.productionItem.findFirst({
      where: { partId },
      orderBy: { productionRecord: { date: "desc" } },
      select: {
        productionRecord: { select: { batchNumber: true, date: true } },
      },
    });

    /*
     * How many distinct customers have asked for it - "one customer's part"
     * and "everybody's part" are different things to be short of.
     */
    const customers = maySeeOrders
      ? (
          await prisma.customerOrderItem.findMany({
            where: { partId },
            select: { order: { select: { companyId: true } } },
            distinct: ["orderId"],
          })
        ).reduce((set, row) => set.add(row.order.companyId), new Set<string>()).size
      : null;

    const orderedQty = ordered?._sum.quantity ?? null;
    const sentQty = dispatched._sum.quantity ?? 0;

    return NextResponse.json({
      success: true,
      data: {
        partCode: part.partCode,
        requested:
          orderedQty === null
            ? null
            : {
                quantity: orderedQty,
                stillOpen: openOrdered?._sum.quantity ?? 0,
                lines: ordered?._count._all ?? 0,
                customers: customers ?? 0,
                lastPo: orderLines?.[0]?.order
                  ? {
                      poNumber: orderLines[0].order.poNumber,
                      poDate: orderLines[0].order.poDate,
                    }
                  : null,
              },
        manufactured: {
          good: made._sum.goodParts ?? 0,
          poured: made._sum.quantityProduced ?? 0,
          rejected: made._sum.rejectedParts ?? 0,
          batches: made._count._all,
          lastBatch: lastBatch?.productionRecord
            ? {
                batchNumber: lastBatch.productionRecord.batchNumber,
                date: lastBatch.productionRecord.date,
              }
            : null,
        },
        sentOut: {
          quantity: sentQty,
          dispatches: dispatched._count._all,
          lastDispatch: lastDispatch?.dispatch
            ? {
                dispatchNumber: lastDispatch.dispatch.dispatchNumber,
                dispatchDate: lastDispatch.dispatch.dispatchDate,
                company: lastDispatch.dispatch.company.name,
              }
            : null,
        },
        /**
         * Still owed: ordered less sent, never below zero.
         *
         * Null when the reader may not see orders, because "owed" is
         * meaningless without the figure it is measured against.
         */
        stillToSend: orderedQty === null ? null : Math.max(0, orderedQty - sentQty),
      },
    });
  } catch (error) {
    console.error("Error loading the part's lifetime figures:", error);
    return NextResponse.json(
      { error: "Failed to load this part's totals" },
      { status: 500 }
    );
  }
}
