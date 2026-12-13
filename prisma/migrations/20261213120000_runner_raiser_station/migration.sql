-- Which fettling process cuts the runner & riser off, and switching on the
-- process that judges rejects.
--
-- ADDITIVE AND IDEMPOTENT. One new column with a default, and two flag
-- backfills that touch nothing but those two boolean columns. No row is
-- deleted, no existing figure is read or rewritten, and re-running it on a
-- database an admin has since adjusted changes nothing (see the guards).

-- 1. The new flag.
--
-- The runner & riser is cut off at ONE bench - riser cutting - not at every
-- one. Asking for it on the belt sander or the leak-testing sheet invites a
-- weight against work that produced none, which would be runner & riser stock
-- no casting ever made. Same shape as judgesRejects: admin-managed in
-- Settings, defaulted false so nothing changes until it is ticked.
ALTER TABLE "activity_types"
  ADD COLUMN IF NOT EXISTS "cutsRunnerRaiser" BOOLEAN NOT NULL DEFAULT false;

-- 2. Tick it on riser cutting, if nothing is ticked yet.
--
-- A flag that starts false everywhere means the field appears nowhere until
-- somebody finds the checkbox, and the shop cannot record a riser weight in
-- the meantime. So the obvious one is ticked on the way in, by name.
--
-- Guarded two ways: it runs only when NO process is flagged yet, so an admin
-- who later unticks riser cutting (or moves the flag to a differently named
-- bench) does not have that decision undone by a replay; and it matches by
-- name, so a shop without a bench called anything like "riser cutting" gets
-- nothing ticked rather than a guess.
UPDATE "activity_types"
   SET "cutsRunnerRaiser" = true
 WHERE "name" ILIKE '%riser%cut%'
   AND NOT EXISTS (
     SELECT 1 FROM "activity_types" WHERE "cutsRunnerRaiser" = true
   );

-- 3. Tick judgesRejects on decoring, if nothing is ticked yet.
--
-- judgesRejects shipped defaulted false, which left the rule inert: a decored
-- part's rejects were still being weighed at the furnace, on the Castings
-- Poured screen, when the core sand has not even been knocked out yet and
-- nobody can see or weigh them honestly. Same two guards as above.
UPDATE "activity_types"
   SET "judgesRejects" = true
 WHERE "name" ILIKE '%coring%'
   AND NOT EXISTS (
     SELECT 1 FROM "activity_types" WHERE "judgesRejects" = true
   );
