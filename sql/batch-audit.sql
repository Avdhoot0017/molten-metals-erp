-- ============================================================================
-- Batch audit - everything the system believes about one heat.
--
-- Usage:
--   psql -d moltenmetalerp -v batch="'B-2026-0042'" -f batch-audit.sql
--
-- Read-only: nothing here writes. All weights are printed in kg (the database
-- stores grams).
-- ============================================================================

\set ON_ERROR_STOP on
\pset null '-'

\echo ''
\echo '=============== 1. BATCH HEADER ==============='
SELECT
  r."batchNumber"                        AS batch,
  to_char(r.date, 'YYYY-MM-DD HH24:MI')  AS run_at,
  r.status,
  f.name                                 AS furnace,
  e.name                                 AS operator,
  COALESCE(g.name, r."ingotGrade")       AS result_alloy,
  r."ingotGrade"                         AS legacy_alloy_col,
  round((r."aluminumUsed"  / 1000.0)::numeric, 3) AS aluminium_used_kg,
  round((r."totalScrapUsed"/ 1000.0)::numeric, 3) AS scrap_charged_kg,
  round((r."carriedInWeight"/1000.0)::numeric, 3) AS heel_in_kg,
  round((r."metalRemaining"/ 1000.0)::numeric, 3) AS heel_left_kg,
  r."quantityProduced" AS qty, r."goodParts" AS good, r."rejectedParts" AS rejected,
  round((r."totalScrap"/1000.0)::numeric, 3)      AS scrap_out_kg,
  round(r.efficiency::numeric, 2)                 AS efficiency_pct,
  r.id                                   AS record_id
FROM production_records r
LEFT JOIN furnaces     f ON f.id = r."furnaceId"
LEFT JOIN employees    e ON e.id = r."operatorId"
LEFT JOIN alloy_grades g ON g.id = r."resultGradeId"
WHERE r."batchNumber" = :batch;

\echo ''
\echo '=============== 2. CHARGE LINES (what went in) ==============='
SELECT
  g.name                                   AS alloy,
  c.form,
  round((c.weight/1000.0)::numeric, 3)     AS kg,
  c."fromHeel"                             AS from_furnace_heel,
  CASE WHEN c."fromHeel" THEN 'no stock movement (already deducted by the earlier heat)'
       ELSE 'deducted from inventory' END  AS stock_effect
FROM production_charges c
JOIN alloy_grades g ON g.id = c."gradeId"
JOIN production_records r ON r.id = c."productionRecordId"
WHERE r."batchNumber" = :batch
ORDER BY c."fromHeel", g.name, c.form;

\echo ''
\echo '--- charge totals, and the legacy columns they must reconcile with ---'
SELECT
  round((SUM(CASE WHEN NOT c."fromHeel" THEN c.weight ELSE 0 END)/1000.0)::numeric, 3) AS charged_from_stock_kg,
  round((SUM(CASE WHEN     c."fromHeel" THEN c.weight ELSE 0 END)/1000.0)::numeric, 3) AS charged_from_heel_kg,
  round((SUM(c.weight)/1000.0)::numeric, 3)                                            AS total_in_furnace_kg,
  round((r."aluminumUsed"/1000.0)::numeric, 3)                                         AS header_aluminium_used_kg,
  round((r."carriedInWeight"/1000.0)::numeric, 3)                                      AS header_heel_in_kg,
  round(((SUM(CASE WHEN NOT c."fromHeel" AND c.form = 'INGOT' THEN c.weight ELSE 0 END)
          - r."aluminumUsed")/1000.0)::numeric, 3)                                     AS ingot_vs_header_diff_kg,
  round(((SUM(CASE WHEN c."fromHeel" THEN c.weight ELSE 0 END)
          - r."carriedInWeight")/1000.0)::numeric, 3)                                  AS heel_vs_header_diff_kg
FROM production_charges c
JOIN production_records r ON r.id = c."productionRecordId"
WHERE r."batchNumber" = :batch
GROUP BY r."aluminumUsed", r."carriedInWeight";

\echo ''
\echo '=============== 3. FURNACE HEEL - WHERE IT CAME FROM / WENT ==============='
SELECT
  'came IN from'                            AS direction,
  src."batchNumber"                         AS other_batch,
  to_char(src.date,'YYYY-MM-DD HH24:MI')    AS other_batch_date,
  COALESCE(sg.name, src."ingotGrade")       AS other_batch_alloy,
  round((src."metalRemaining"/1000.0)::numeric, 3) AS that_batch_left_kg,
  round((r."carriedInWeight"/1000.0)::numeric, 3)  AS this_batch_took_kg,
  round(((src."metalRemaining" - r."carriedInWeight")/1000.0)::numeric, 3) AS unclaimed_kg
FROM production_records r
JOIN production_records src ON src.id = r."carriedFromId"
LEFT JOIN alloy_grades sg ON sg.id = src."resultGradeId"
WHERE r."batchNumber" = :batch
UNION ALL
SELECT
  'went OUT to',
  nxt."batchNumber",
  to_char(nxt.date,'YYYY-MM-DD HH24:MI'),
  COALESCE(ng.name, nxt."ingotGrade"),
  round((r."metalRemaining"/1000.0)::numeric, 3),
  round((nxt."carriedInWeight"/1000.0)::numeric, 3),
  round(((r."metalRemaining" - nxt."carriedInWeight")/1000.0)::numeric, 3)
FROM production_records r
JOIN production_records nxt ON nxt."carriedFromId" = r.id
LEFT JOIN alloy_grades ng ON ng.id = nxt."resultGradeId"
WHERE r."batchNumber" = :batch;

\echo '(no "went OUT to" row = this heat''s heel is still unclaimed and available)'

\echo ''
\echo '=============== 4. CASTINGS PRODUCED (what came out) ==============='
SELECT
  p."partCode",
  p.name                                           AS part,
  i."quantityProduced"                             AS poured_qty,
  i."goodParts"                                    AS good,
  i."rejectedParts"                                AS rejected,
  round((p."weightPerPiece"/1000.0)::numeric, 3)   AS finished_kg_each,
  round((p."pouringWeight" /1000.0)::numeric, 3)   AS pouring_kg_each,
  round((i."quantityProduced" * COALESCE(p."pouringWeight", p."weightPerPiece")/1000.0)::numeric, 3) AS metal_poured_kg,
  round((i."goodParts" * p."weightPerPiece"/1000.0)::numeric, 3) AS good_metal_kg,
  round((i."goodParts" * GREATEST(COALESCE(p."pouringWeight", p."weightPerPiece") - p."weightPerPiece", 0)/1000.0)::numeric, 3) AS gating_back_kg,
  round((i."rejectedParts" * COALESCE(p."pouringWeight", p."weightPerPiece")/1000.0)::numeric, 3) AS rejected_metal_kg,
  CASE WHEN p."pouringWeight" IS NULL OR p."pouringWeight" < p."weightPerPiece"
       THEN 'NO/BAD POURING WEIGHT - figures understated' END AS warning
FROM production_items i
JOIN parts p ON p.id = i."partId"
JOIN production_records r ON r.id = i."productionRecordId"
WHERE r."batchNumber" = :batch
ORDER BY p."partCode";

\echo ''
\echo '=============== 5. SCRAP - RECORDED vs WHAT THE PART WEIGHTS IMPLY ==============='
WITH rec AS (
  SELECT * FROM production_records WHERE "batchNumber" = :batch
), calc AS (
  SELECT
    SUM(i."goodParts" * GREATEST(COALESCE(p."pouringWeight", p."weightPerPiece") - p."weightPerPiece", 0)) AS gating,
    SUM(i."rejectedParts" * COALESCE(p."pouringWeight", p."weightPerPiece"))                               AS rejected,
    SUM(i."goodParts" * p."weightPerPiece")                                                                AS good_metal,
    SUM(i."quantityProduced" * COALESCE(p."pouringWeight", p."weightPerPiece"))                            AS poured,
    bool_or(p."pouringWeight" IS NULL OR p."pouringWeight" < p."weightPerPiece")                           AS incomplete
  FROM production_items i JOIN parts p ON p.id = i."partId" JOIN rec r ON r.id = i."productionRecordId"
)
SELECT
  round((rec."runnerRaiserScrap"/1000.0)::numeric, 3) AS runner_recorded_kg,
  round((calc.gating/1000.0)::numeric, 3)             AS runner_implied_kg,
  round(((rec."runnerRaiserScrap" - calc.gating)/1000.0)::numeric, 3) AS runner_diff_kg,
  round((rec."rejectedPartScrap"/1000.0)::numeric, 3) AS rejected_recorded_kg,
  round((calc.rejected/1000.0)::numeric, 3)           AS rejected_implied_kg,
  round(((rec."rejectedPartScrap" - calc.rejected)/1000.0)::numeric, 3) AS rejected_diff_kg,
  round((rec."spillageScrap"/1000.0)::numeric, 3)     AS spillage_recorded_kg,
  round((rec."totalScrap"/1000.0)::numeric, 3)        AS total_scrap_recorded_kg,
  calc.incomplete                                     AS some_part_missing_pouring_weight
FROM rec, calc;

\echo ''
\echo '=============== 6. METAL BALANCE (the number to argue with) ==============='
WITH rec AS (
  SELECT * FROM production_records WHERE "batchNumber" = :batch
), ch AS (
  SELECT
    COALESCE(SUM(c.weight), 0)                                       AS total_in,
    COALESCE(SUM(CASE WHEN NOT c."fromHeel" THEN c.weight END), 0)   AS from_stock,
    COALESCE(SUM(CASE WHEN     c."fromHeel" THEN c.weight END), 0)   AS from_heel
  FROM production_charges c JOIN rec r ON r.id = c."productionRecordId"
), out AS (
  SELECT
    COALESCE(SUM(i."goodParts" * p."weightPerPiece"), 0) AS good_metal
  FROM production_items i JOIN parts p ON p.id = i."partId" JOIN rec r ON r.id = i."productionRecordId"
)
SELECT
  round((ch.from_stock/1000.0)::numeric, 3)                       AS in_from_stock_kg,
  round((ch.from_heel /1000.0)::numeric, 3)                       AS in_from_heel_kg,
  round((ch.total_in  /1000.0)::numeric, 3)                       AS total_charged_kg,
  round((out.good_metal/1000.0)::numeric, 3)                      AS out_good_castings_kg,
  round((rec."runnerRaiserScrap"/1000.0)::numeric, 3)             AS out_runner_riser_kg,
  round((rec."rejectedPartScrap"/1000.0)::numeric, 3)             AS out_rejected_kg,
  round((rec."spillageScrap"/1000.0)::numeric, 3)                 AS out_spillage_kg,
  round((COALESCE(rec."metalRemaining",0)/1000.0)::numeric, 3)    AS left_in_furnace_kg,
  round(((out.good_metal + rec."runnerRaiserScrap" + rec."rejectedPartScrap"
          + rec."spillageScrap" + COALESCE(rec."metalRemaining",0))/1000.0)::numeric, 3) AS total_accounted_kg,
  round(((ch.total_in
          - (out.good_metal + rec."runnerRaiserScrap" + rec."rejectedPartScrap"
             + rec."spillageScrap" + COALESCE(rec."metalRemaining",0)))/1000.0)::numeric, 3) AS unaccounted_kg,
  CASE WHEN rec."metalRemaining" IS NULL
       THEN 'metalRemaining is NULL - nobody recorded what was left, so unaccounted_kg includes it' END AS note
FROM rec, ch, out;

\echo ''
\echo '=============== 7. INVENTORY MOVEMENTS BOOKED BY THIS BATCH ==============='
SELECT
  to_char(l."createdAt",'YYYY-MM-DD HH24:MI:SS')  AS logged_at,
  l.type                                          AS stock_line,
  COALESCE(g.name, '?')                           AS alloy,
  l.form,
  l.action,
  round((l.quantity   /1000.0)::numeric, 3)       AS change_kg,
  round((l."previousQty"/1000.0)::numeric, 3)     AS before_kg,
  round((l."newQty"   /1000.0)::numeric, 3)       AS after_kg,
  l.notes
FROM inventory_logs l
LEFT JOIN alloy_grades g ON g.id = l."gradeId"
WHERE l."referenceId" = (SELECT id FROM production_records WHERE "batchNumber" = :batch)
ORDER BY l."createdAt", l.type;

\echo ''
\echo '--- net movement per stock line, vs what the batch SHOULD have moved ---'
WITH rec AS (
  SELECT * FROM production_records WHERE "batchNumber" = :batch
), logged AS (
  SELECT l.type, SUM(l.quantity) AS net
  FROM inventory_logs l JOIN rec r ON r.id = l."referenceId"
  GROUP BY l.type
), expected AS (
  -- out: every non-heel charge line leaves its own stock line
  SELECT c.form || '_' || g.name AS type, -SUM(c.weight) AS amt
  FROM production_charges c JOIN alloy_grades g ON g.id = c."gradeId" JOIN rec r ON r.id = c."productionRecordId"
  WHERE NOT c."fromHeel"
  GROUP BY g.name, c.form
  UNION ALL
  -- in: all three scrap forms arrive on the alloy the heat came out as
  SELECT 'RUNNER_RAISER_' || COALESCE(g.name, replace(r."ingotGrade",'INGOT_','')), r."runnerRaiserScrap"
  FROM rec r LEFT JOIN alloy_grades g ON g.id = r."resultGradeId" WHERE r."runnerRaiserScrap" <> 0
  UNION ALL
  SELECT 'SPILLAGE_' || COALESCE(g.name, replace(r."ingotGrade",'INGOT_','')), r."spillageScrap"
  FROM rec r LEFT JOIN alloy_grades g ON g.id = r."resultGradeId" WHERE r."spillageScrap" <> 0
  UNION ALL
  SELECT 'REJECTED_PART_' || COALESCE(g.name, replace(r."ingotGrade",'INGOT_','')), r."rejectedPartScrap"
  FROM rec r LEFT JOIN alloy_grades g ON g.id = r."resultGradeId" WHERE r."rejectedPartScrap" <> 0
), exp AS (
  SELECT type, SUM(amt) AS amt FROM expected GROUP BY type
)
SELECT
  COALESCE(e.type, l.type)                            AS stock_line,
  round((e.amt/1000.0)::numeric, 3)                   AS should_have_moved_kg,
  round((l.net/1000.0)::numeric, 3)                   AS actually_logged_kg,
  round(((COALESCE(l.net,0) - COALESCE(e.amt,0))/1000.0)::numeric, 3) AS diff_kg,
  CASE WHEN l.type IS NULL THEN 'NEVER LOGGED'
       WHEN e.type IS NULL THEN 'LOGGED BUT NOT EXPECTED'
       WHEN abs(COALESCE(l.net,0) - COALESCE(e.amt,0)) > 0.5 THEN 'MISMATCH' END AS flag
FROM exp e FULL OUTER JOIN logged l ON l.type = e.type
ORDER BY 1;

\echo ''
\echo '=============== 8. CURRENT STOCK ON THE ALLOYS THIS BATCH TOUCHED ==============='
SELECT
  inv.type AS stock_line,
  round((inv.quantity/1000.0)::numeric, 3) AS on_hand_kg,
  to_char(inv."lastUpdated",'YYYY-MM-DD HH24:MI') AS last_updated
FROM inventory inv
WHERE inv."gradeId" IN (
  SELECT c."gradeId" FROM production_charges c JOIN production_records r ON r.id = c."productionRecordId"
  WHERE r."batchNumber" = :batch
  UNION
  SELECT r."resultGradeId" FROM production_records r WHERE r."batchNumber" = :batch
)
ORDER BY inv.type;

\echo ''
\echo '=============== 9. MELT QUALITY / COMPOSITION ==============='
SELECT
  "densityAtmospheric" AS rho_a,
  "densityVacuum"      AS rho_b,
  round("densityIndex"::numeric, 2) AS density_index_pct,
  composition,
  notes
FROM production_records WHERE "batchNumber" = :batch;
