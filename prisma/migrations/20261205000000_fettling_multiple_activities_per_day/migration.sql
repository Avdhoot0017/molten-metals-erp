-- One employee may do several jobs in a day.
--
-- The sheet was built on one entry per employee per day, carrying a single
-- activity type. The shop does not work that way: a man spends the morning on
-- riser cutting and the afternoon on fettling, and both counts belong to him.
-- The old constraint made the second job unrecordable - the API answered
-- "already has an entry for this day" - so the work either went unrecorded or
-- was typed over the first job's figures.
--
-- The uniqueness moves down a level: one entry per employee, per day, per
-- activity. A second entry for the same activity on the same day is still a
-- correction of the first rather than a new row, which is what the old rule
-- was protecting.
--
-- No data is read, written or dropped. Loosening a uniqueness rule cannot
-- invalidate rows that already satisfied the stricter one, and the new index
-- cannot be violated by them either: every existing row is unique on
-- (employeeId, date) already, so it is unique on the three columns too.
-- Verified before writing this: 0 employees have more than one entry on a day.
--
-- Replayable: both statements are guarded, so running it twice is a no-op.
DROP INDEX IF EXISTS "fettling_activities_employeeId_date_key";

CREATE UNIQUE INDEX IF NOT EXISTS "fettling_activities_employee_date_activity_key"
  ON "fettling_activities" ("employeeId", "date", "activityTypeId");

-- The old 2-column index also served lookups by employee and day, which the
-- daily sheet still does. The new one covers that as a prefix, so nothing
-- else is needed.
