-- Temporary scrap-pooling mode.
--
-- Additive and nullable, so deploying it moves no stock and rewrites no
-- history. Every existing batch keeps scrapGradeId NULL, and NULL means what
-- the app has always done: this heat's scrap went to this heat's own alloy,
-- one line per form. Nothing changes until an admin turns the mode on.
--
-- The switch itself needs no migration - it is a row in app_settings, and an
-- absent row reads as off.

ALTER TABLE "production_records"
  ADD COLUMN IF NOT EXISTS "scrapGradeId" TEXT;

CREATE INDEX IF NOT EXISTS "production_records_scrapGradeId_idx"
  ON "production_records" ("scrapGradeId");

-- Guarded: re-running the migration must not fail on an existing constraint
DO $$
BEGIN
  ALTER TABLE "production_records"
    ADD CONSTRAINT "production_records_scrapGradeId_fkey"
    FOREIGN KEY ("scrapGradeId") REFERENCES "alloy_grades"("id")
    ON DELETE SET NULL ON UPDATE CASCADE;
EXCEPTION
  WHEN duplicate_object THEN NULL;
END $$;
