import { NextRequest, NextResponse } from "next/server";
import { getSession } from "@/lib/auth";
import { canRead, canWrite } from "@/lib/permissions";
import { getSettings, saveSettings, settingsForForm } from "@/lib/settings";
import { parseWeightInput } from "@/lib/units";
import { ensureScrapPoolGrade } from "@/lib/scrap-pool";

// GET - the plant-wide settings, shaped for the form (weights in kg)
export async function GET() {
  try {
    const session = await getSession();
    if (!session) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }
    if (!canRead(session, "settings")) {
      return NextResponse.json(
        { error: "You do not have access to this data" },
        { status: 403 }
      );
    }

    const settings = await getSettings();
    return NextResponse.json({ success: true, data: settingsForForm(settings) });
  } catch (error) {
    console.error("Error fetching settings:", error);
    return NextResponse.json(
      { error: "Failed to fetch settings" },
      { status: 500 }
    );
  }
}

// PUT - save the settings the form sent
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

    const body = await request.json();

    // The form works in kg; storage is grams, like every other weight
    const payload = { ...body };
    if (payload.lowStockThreshold !== undefined) {
      const raw = String(payload.lowStockThreshold).trim();
      if (raw === "" || !Number.isFinite(Number(raw))) {
        return NextResponse.json(
          { error: "Low stock threshold must be a number of kilograms" },
          { status: 400 }
        );
      }
      payload.lowStockThreshold = parseWeightInput(raw);
    }

    /*
     * Turning scrap pooling on creates SCRAP0 and its stock line first.
     *
     * Before the switch is saved, not after: the moment it is on, the next
     * heat closed or fettling sheet saved books to that line, and a booking
     * that has to invent its own material is how a line ends up with no grade
     * and no form on it. Idempotent, so flipping the switch back and forth
     * finds the same line with whatever is in it.
     */
    if (payload.scrapPoolEnabled === true || payload.scrapPoolEnabled === "true") {
      await ensureScrapPoolGrade();
    }

    const { error } = await saveSettings(payload);
    if (error) {
      return NextResponse.json({ error }, { status: 400 });
    }

    const settings = await getSettings();
    return NextResponse.json({ success: true, data: settingsForForm(settings) });
  } catch (error) {
    console.error("Error saving settings:", error);
    return NextResponse.json(
      { error: "Failed to save settings" },
      { status: 500 }
    );
  }
}
