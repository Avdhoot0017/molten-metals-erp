import { NextRequest, NextResponse } from "next/server";
import prisma from "@/lib/prisma";
import { getSession } from "@/lib/auth";
import { canRead, canWrite } from "@/lib/permissions";
import { furnaceCapacity } from "@/lib/production";
import { formatWeight } from "@/lib/units";

/**
 * GET - the furnace list.
 *
 * Readable by anyone who can record production OR manage settings. A batch
 * cannot be entered without choosing the furnace it ran on, and the role that
 * runs the shop floor does not necessarily hold settings access - gating this
 * on settings alone left the fettling manager with an empty dropdown and no
 * way to record anything.
 *
 * Creating, renaming and removing furnaces stays with settings write, below.
 */
export async function GET(request: NextRequest) {
  try {
    const session = await getSession();
    if (!session) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    if (!canRead(session, "settings") && !canRead(session, "production")) {
      return NextResponse.json(
        { error: "You do not have access to this data" },
        { status: 403 }
      );
    }
const { searchParams } = new URL(request.url);
    const includeInactive = searchParams.get("includeInactive") === "true";

    const furnaces = await prisma.furnace.findMany({
      where: includeInactive ? {} : { isActive: true },
      orderBy: [{ isActive: "desc" }, { name: "asc" }],
    });

    // How many batches each furnace still has open. A furnace can only hold so
    // much unfinished paperwork before the records stop meaning anything, so
    // the production form uses this to stop a fourth being opened on it.
    const openBatches = await prisma.productionRecord.groupBy({
      by: ["furnaceId"],
      where: { status: { in: ["PENDING", "UPDATED"] } },
      _count: { _all: true },
    });
    const openByFurnace = new Map(
      openBatches.map((row) => [row.furnaceId, row._count._all])
    );

    return NextResponse.json({
      success: true,
      data: furnaces.map((f) => ({
        ...f,
        openBatches: openByFurnace.get(f.id) ?? 0,
      })),
    });
  } catch (error) {
    console.error("Error fetching furnaces:", error);
    return NextResponse.json(
      { error: "Failed to fetch furnaces" },
      { status: 500 }
    );
  }
}

/**
 * Read the capacity field off a request body, in grams.
 *
 * Returns `{ value }` with null meaning "no capacity recorded" - which is what
 * an empty box, a zero and an explicit null all mean. A furnace that holds
 * nothing is not a furnace, so 0 can only be an unfilled field, and recording
 * it as 0 rather than null would leave the checks unable to tell the two
 * apart. `{ error }` comes back for anything that is not a number, so a typo
 * is refused rather than silently storing NaN and disabling the limit.
 *
 * `undefined` is returned as `undefined`, so a PUT that does not mention
 * capacity leaves whatever is on record alone.
 */
function parseCapacity(
  raw: unknown
): { value: number | null | undefined } | { error: string } {
  if (raw === undefined) return { value: undefined };
  if (raw === null || raw === "") return { value: null };

  const grams = typeof raw === "number" ? raw : Number(String(raw).trim());
  if (!Number.isFinite(grams)) {
    return { error: "Furnace capacity must be a number" };
  }
  if (grams < 0) {
    return { error: "Furnace capacity cannot be negative" };
  }
  return { value: grams > 0 ? grams : null };
}

// POST - Add a furnace (admin only)
export async function POST(request: NextRequest) {
  try {
    const session = await getSession();
    if (!session) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }
    
    if (!canWrite(session, "settings")) {
      return NextResponse.json(
        { error: "You do not have permission to change this data" },
        { status: 403 }
      );
    }

    const { name, capacity } = await request.json();
    if (!name?.trim()) {
      return NextResponse.json({ error: "Furnace name is required" }, { status: 400 });
    }

    const parsedCapacity = parseCapacity(capacity);
    if ("error" in parsedCapacity) {
      return NextResponse.json({ error: parsedCapacity.error }, { status: 400 });
    }

    const existing = await prisma.furnace.findUnique({ where: { name: name.trim() } });
    if (existing) {
      return NextResponse.json(
        { error: "A furnace with this name already exists" },
        { status: 409 }
      );
    }

    const furnace = await prisma.furnace.create({
      data: {
        name: name.trim(),
        capacity: parsedCapacity.value ?? null,
      },
    });
    return NextResponse.json({ success: true, data: furnace }, { status: 201 });
  } catch (error) {
    console.error("Error creating furnace:", error);
    return NextResponse.json({ error: "Failed to create furnace" }, { status: 500 });
  }
}

// PUT - Rename or activate/deactivate a furnace (admin only)
export async function PUT(request: NextRequest) {
  try {
    const session = await getSession();
    if (!session) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }
    
    if (!canWrite(session, "settings")) {
      return NextResponse.json(
        { error: "You do not have permission to change this data" },
        { status: 403 }
      );
    }

    const { id, name, isActive, capacity } = await request.json();
    if (!id) {
      return NextResponse.json({ error: "Furnace ID is required" }, { status: 400 });
    }

    const parsedCapacity = parseCapacity(capacity);
    if ("error" in parsedCapacity) {
      return NextResponse.json({ error: parsedCapacity.error }, { status: 400 });
    }

    const furnace = await prisma.furnace.findUnique({ where: { id } });
    if (!furnace) {
      return NextResponse.json({ error: "Furnace not found" }, { status: 404 });
    }

    if (name !== undefined) {
      if (!name.trim()) {
        return NextResponse.json(
          { error: "Furnace name cannot be empty" },
          { status: 400 }
        );
      }
      if (name.trim() !== furnace.name) {
        const clash = await prisma.furnace.findUnique({ where: { name: name.trim() } });
        if (clash) {
          return NextResponse.json(
            { error: "A furnace with this name already exists" },
            { status: 409 }
          );
        }
      }
    }

    const updated = await prisma.furnace.update({
      where: { id },
      data: {
        ...(name !== undefined ? { name: name.trim() } : {}),
        ...(isActive !== undefined ? { isActive } : {}),
        ...(parsedCapacity.value !== undefined
          ? { capacity: parsedCapacity.value }
          : {}),
      },
    });

    /*
     * Setting a capacity for the first time is also the moment it becomes
     * possible to see which batches never fitted. Those are reported, not
     * refused: the figures are already on record and only the shop can say
     * whether the capacity is wrong or the batch is. Refusing the update
     * would leave the admin unable to enter the right capacity at all.
     */
    let warning: string | undefined;
    const capacityNow = furnaceCapacity(updated);
    if (capacityNow !== null) {
      const tooBig = await prisma.productionRecord.findMany({
        where: {
          furnaceId: id,
          OR: [
            { metalRemaining: { gt: capacityNow } },
            { aluminumUsed: { gt: capacityNow } },
          ],
        },
        select: { batchNumber: true, metalRemaining: true },
        orderBy: { date: "desc" },
        take: 5,
      });
      if (tooBig.length > 0) {
        warning =
          `Saved. Note that ${tooBig.length === 5 ? "at least 5" : tooBig.length} ` +
          `existing batch(es) on ${updated.name} record more metal than ` +
          `${formatWeight(capacityNow)}: ` +
          tooBig
            .map(
              (b) =>
                `${b.batchNumber}${
                  b.metalRemaining ? ` (${formatWeight(b.metalRemaining)} left)` : ""
                }`
            )
            .join(", ") +
          `. Those figures are worth checking.`;
      }
    }

    return NextResponse.json({ success: true, data: updated, warning });
  } catch (error) {
    console.error("Error updating furnace:", error);
    return NextResponse.json({ error: "Failed to update furnace" }, { status: 500 });
  }
}

// DELETE - Remove a furnace (admin only).
// Furnaces already used by a batch are deactivated instead, so history is kept.
export async function DELETE(request: NextRequest) {
  try {
    const session = await getSession();
    if (!session) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }
    
    if (!canWrite(session, "settings")) {
      return NextResponse.json(
        { error: "You do not have permission to change this data" },
        { status: 403 }
      );
    }

    const { searchParams } = new URL(request.url);
    const id = searchParams.get("id");
    if (!id) {
      return NextResponse.json({ error: "Furnace ID is required" }, { status: 400 });
    }

    const furnace = await prisma.furnace.findUnique({ where: { id } });
    if (!furnace) {
      return NextResponse.json({ error: "Furnace not found" }, { status: 404 });
    }

    const usedBy = await prisma.productionRecord.count({ where: { furnaceId: id } });
    if (usedBy > 0) {
      await prisma.furnace.update({ where: { id }, data: { isActive: false } });
      return NextResponse.json({
        success: true,
        deactivated: true,
        message: `Furnace is used by ${usedBy} batch(es), so it was deactivated instead of deleted`,
      });
    }

    await prisma.furnace.delete({ where: { id } });
    return NextResponse.json({ success: true, deactivated: false });
  } catch (error) {
    console.error("Error deleting furnace:", error);
    return NextResponse.json({ error: "Failed to delete furnace" }, { status: 500 });
  }
}
