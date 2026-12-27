-- A man may work the same station twice in one day.
--
-- fettling_activities was unique on (employeeId, date, activityTypeId), so a
-- second entry for the same station on the same day was refused as a
-- duplicate. That rule was protecting against a correction being typed as a
-- new row.
--
-- Repair breaks it. A casting rejected at riser cutting goes to the welding
-- bench and comes back to riser cutting, so the same man genuinely cuts
-- risers on the same part twice in a day - the second pass on pieces that
-- were not work when he made the first entry. The constraint forced the shop
-- to lose the repair pass or type it over the morning's count, which is the
-- double-counting it existed to prevent.
--
-- Dropping an index removes a restriction: every existing row stays valid and
-- no data moves. The index is replaced with a plain one so the lookups that
-- used it keep their access path.

DROP INDEX IF EXISTS "fettling_activities_employee_date_activity_key";

CREATE INDEX IF NOT EXISTS "fettling_activities_employeeId_date_idx"
  ON "fettling_activities" ("employeeId", "date");
