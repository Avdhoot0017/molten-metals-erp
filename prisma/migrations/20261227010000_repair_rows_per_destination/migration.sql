-- A repair row is one queue AND one destination, not one queue.
--
-- fettling_items_one_row_per_repair_pile allowed a single row per repair
-- queue per part per entry. That held while every repaired piece went back to
-- the bench that rejected it: one queue in, one destination out.
--
-- The bench now says where the pieces it saved go next - "2 to riser cutting,
-- 3 to manual filing" - so six pieces taken off the de-coring queue can leave
-- for two different stations. That is two rows with the same queue, which the
-- old index refused.
--
-- Widening a unique index to include returnStepId removes a restriction: every
-- existing row stays valid, because a row that kept its own queue as its
-- destination is still unique on the pair.

DROP INDEX IF EXISTS "fettling_items_one_row_per_repair_pile";

CREATE UNIQUE INDEX IF NOT EXISTS "fettling_items_one_row_per_repair_route"
  ON "fettling_activity_items" ("activityId", "partId", "reworkFromStepId", "returnStepId")
  WHERE ("reworkFromStepId" IS NOT NULL);
