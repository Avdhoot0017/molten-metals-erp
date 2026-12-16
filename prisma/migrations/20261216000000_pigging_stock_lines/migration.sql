-- Pigging becomes a material in its own right.
--
-- Surplus metal cast into pigs used to be added to the spillage stock line:
-- both are metal that never reached a mould, so one line covered them and the
-- batch kept the two figures apart on its own. But they are not the same
-- material. Spillage is spilt - dirty, oxidised, whatever it picked up off the
-- floor. A pig is clean metal cast on purpose, in a known shape, and the
-- foundry charges it back into a later heat deliberately. A heat charged with
-- "spillage" could not say which of the two it was really melting.
--
-- ADDITIVE ONLY. This creates the empty PIGGING_<grade> stock lines, one per
-- alloy, and touches nothing else. No existing quantity is read or written.
--
-- Nothing has to be moved OUT of the spillage lines: no batch in this database
-- has ever recorded a pigging figure (every production_records."piggingScrap"
-- is 0), so every kilo now sitting in SPILLAGE really is spillage. Were that
-- not true, this migration would have to split those lines, and that is a
-- decision for the foundry rather than a migration.

INSERT INTO "inventory" ("id", "type", "gradeId", "form", "quantity", "lastUpdated")
SELECT
  -- Matches the cuid-ish ids Prisma writes closely enough to be opaque, and is
  -- unique per grade so a re-run collides with itself rather than inventing a
  -- second row
  'pigseed' || substr(md5(g."id" || '_PIGGING'), 1, 18),
  'PIGGING_' || g."name",
  g."id",
  'PIGGING',
  0,
  CURRENT_TIMESTAMP
FROM "alloy_grades" g
ON CONFLICT ("type") DO NOTHING;
