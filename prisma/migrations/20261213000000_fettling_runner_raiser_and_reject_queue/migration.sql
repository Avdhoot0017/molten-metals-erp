-- The runner & riser scrap, the rejected castings of a decored part, and
-- pigging - three figures moving to the desk that actually handles them.
--
-- 1. RUNNER & RISER moves from the production batch to the fettling sheet.
--    The runner is cut off the casting at riser cutting, in the fettling shop,
--    and weighed on their scale. The production manager closing a heat was
--    being asked for a weight that does not exist yet when the heat closes.
--    It goes per PART LINE, not per day: the alloy comes from the part, and
--    RUNNER_RAISER_LM6 and RUNNER_RAISER_LM9 are different stock lines - a
--    single figure for a day covering two alloys could not be booked at all.
--
-- 2. The REJECTED CASTINGS of a decored part become pieces on the floor.
--    A casting rejected at the furnace still has its core in it. It cannot be
--    melted until the sand is knocked out, so it queues at the decoring
--    station exactly as a good one does - in its own pile, because the two
--    have different destinations: the good ones go on down the route, these
--    go to the melt (or to the repair bench, if a weld can save one).
--    Until now a decored part's rejects left the piece ledger at the furnace
--    and nobody could record the work of decoring them.
--
-- 3. PIGGING is weighed separately from spillage on the batch.
--    Both are metal that never reached a mould and both land on the same
--    SPILLAGE stock line, but the foundry counts them apart: spillage is
--    spilt, pigging is deliberately poured into pigs. One box for the two
--    meant the split was lost the moment it was typed.
--
-- ADDITIVE ONLY. Every column is nullable or defaulted, no row is read,
-- written, moved or deleted, and every statement is guarded - so this can be
-- replayed and no existing data can be lost by it. Existing batches keep
-- their runnerRaiserScrap figure and the stock it booked; nothing recalculates.

-- 1 -------------------------------------------------------------------------
-- Nullable, not defaulted to 0: null says "nobody weighed a runner on this
-- line", which is true of every line recorded before today. A 0 would claim
-- the bench put a runner on the scale and read nothing.
ALTER TABLE "fettling_activity_items"
  ADD COLUMN IF NOT EXISTS "runnerRaiserWeight" DOUBLE PRECISION;

-- 2 -------------------------------------------------------------------------
-- Which station's REJECTED-CASTING pile this line worked. Null on every line
-- that is route work or repair work, which is all of them so far.
ALTER TABLE "fettling_activity_items"
  ADD COLUMN IF NOT EXISTS "rejectFromStepId" TEXT;

DO $$
BEGIN
  ALTER TABLE "fettling_activity_items"
    ADD CONSTRAINT "fettling_activity_items_rejectFromStepId_fkey"
    FOREIGN KEY ("rejectFromStepId") REFERENCES "part_route_steps"("id")
    ON DELETE SET NULL ON UPDATE CASCADE;
EXCEPTION
  WHEN duplicate_object THEN NULL;
END
$$;

CREATE INDEX IF NOT EXISTS "fettling_activity_items_rejectFromStepId_idx"
  ON "fettling_activity_items" ("rejectFromStepId");

-- The new place a piece can be standing: rejected at a station, waiting for
-- that station's work before it can go to the melt.
-- Safe inside a transaction on PostgreSQL 12 and later as long as the new
-- value is not USED in the same transaction - and nothing here uses it.
ALTER TYPE "StageKind" ADD VALUE IF NOT EXISTS 'REJECT';

-- 3 -------------------------------------------------------------------------
-- Defaulted to 0, which is not a guess: every batch recorded before this was
-- asked for genuinely has no pigging figure of its own, and whatever pigging
-- those heats produced is already inside their spillage weight. Nothing is
-- moved out of spillage - that would change stock history to no purpose.
ALTER TABLE "production_records"
  ADD COLUMN IF NOT EXISTS "piggingScrap" DOUBLE PRECISION NOT NULL DEFAULT 0;

-- 5 -------------------------------------------------------------------------
-- Uniqueness gains a third case. Route work is still one row per part, but a
-- line working the reject pile is NOT route work even though it names no
-- rework step - without this, decoring a part's good queue and its reject
-- pile on the same day would be refused as a duplicate.
--
-- INDEXES ONLY below. Verified before writing this that no existing row
-- breaks any of the three rules: every current row has rejectFromStepId NULL,
-- so the route-work index keeps exactly the rows it kept before.
DROP INDEX IF EXISTS "fettling_items_one_route_row_per_part";

CREATE UNIQUE INDEX IF NOT EXISTS "fettling_items_one_route_row_per_part"
  ON "fettling_activity_items" ("activityId", "partId")
  WHERE "reworkFromStepId" IS NULL AND "rejectFromStepId" IS NULL;

-- One row per part per reject pile, the same shape as the repair rule.
CREATE UNIQUE INDEX IF NOT EXISTS "fettling_items_one_row_per_reject_pile"
  ON "fettling_activity_items" ("activityId", "partId", "rejectFromStepId")
  WHERE "rejectFromStepId" IS NOT NULL;
