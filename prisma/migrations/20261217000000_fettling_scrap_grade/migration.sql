-- Which alloy a fettling line's scrap is booked to.
--
-- Scrap carries the grade of the HEAT it came off, not the grade the part is
-- nominally cast in. The two were assumed to be the same; they are not. A part
-- listed as LM6 poured out of an LM9 heat yields LM9 runner and LM9 rejects,
-- and booking those to LM6 put the next heat that re-melted them out of spec.
--
-- ADDITIVE AND NULLABLE ON PURPOSE. Every existing row stays NULL, which the
-- code reads as "fall back to the part's alloyGrade" - exactly what those rows
-- were booked under. So deploying this moves no stock and corrects no history:
-- it only changes what NEW work is booked to. Correcting the already-misbooked
-- weight is a separate, deliberate step, because it has to move real stock
-- between real lines.

ALTER TABLE "fettling_activity_items"
  ADD COLUMN IF NOT EXISTS "gradeId" TEXT;

CREATE INDEX IF NOT EXISTS "fettling_activity_items_gradeId_idx"
  ON "fettling_activity_items" ("gradeId");

DO $$
BEGIN
  ALTER TABLE "fettling_activity_items"
    ADD CONSTRAINT "fettling_activity_items_gradeId_fkey"
    FOREIGN KEY ("gradeId") REFERENCES "alloy_grades" ("id")
    ON UPDATE CASCADE ON DELETE SET NULL;
EXCEPTION
  WHEN duplicate_object THEN NULL;
END $$;
