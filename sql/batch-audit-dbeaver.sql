WITH p AS (
  -- ======== PUT THE BATCH NUMBER HERE, NOWHERE ELSE ========
  SELECT '26K06'::text AS batch
),
rec AS (
  SELECT r.* FROM production_records r JOIN p ON r."batchNumber" = p.batch
),
ch AS (
  SELECT c.*, g.name AS alloy
  FROM production_charges c
  JOIN alloy_grades g ON g.id = c."gradeId"
  JOIN rec r ON r.id = c."productionRecordId"
),
it AS (
  SELECT i.*, pt."partCode", pt.name AS part_name,
         pt."weightPerPiece" AS wpp, pt."pouringWeight" AS pw,
         LEAST(i."goodParts", i."quantityProduced") AS good,
         i."quantityProduced" - LEAST(i."goodParts", i."quantityProduced") AS rej
  FROM production_items i
  JOIN parts pt ON pt.id = i."partId"
  JOIN rec r ON r.id = i."productionRecordId"
),
cin AS (
  SELECT COALESCE(SUM(CASE WHEN NOT "fromHeel" THEN weight END), 0) AS from_stock,
         COALESCE(SUM(CASE WHEN     "fromHeel" THEN weight END), 0) AS from_heel,
         COALESCE(SUM(weight), 0)                                   AS total_in
  FROM ch
),
cout AS (
  SELECT COALESCE(SUM(good * wpp), 0)                                AS good_metal,
         COALESCE(SUM(good * GREATEST(COALESCE(pw, wpp) - wpp, 0)), 0) AS gating,
         COALESCE(SUM(rej * COALESCE(pw, wpp)), 0)                   AS rej_metal,
         COALESCE(SUM("quantityProduced" * COALESCE(pw, wpp)), 0)    AS poured,
         COALESCE(bool_or(pw IS NULL OR pw < wpp), false)            AS incomplete
  FROM it
),
logged AS (
  SELECT l.type, SUM(l.quantity) AS net
  FROM inventory_logs l JOIN rec r ON r.id = l."referenceId"
  GROUP BY l.type
),
expected AS (
  SELECT ch.form || '_' || ch.alloy AS type, -SUM(ch.weight) AS amt
  FROM ch WHERE NOT ch."fromHeel" GROUP BY 1
  UNION ALL
  SELECT 'RUNNER_RAISER_' || COALESCE(g.name, replace(r."ingotGrade", 'INGOT_', '')), r."runnerRaiserScrap"
  FROM rec r LEFT JOIN alloy_grades g ON g.id = r."resultGradeId" WHERE r."runnerRaiserScrap" <> 0
  UNION ALL
  SELECT 'SPILLAGE_' || COALESCE(g.name, replace(r."ingotGrade", 'INGOT_', '')), r."spillageScrap"
  FROM rec r LEFT JOIN alloy_grades g ON g.id = r."resultGradeId" WHERE r."spillageScrap" <> 0
  UNION ALL
  SELECT 'REJECTED_PART_' || COALESCE(g.name, replace(r."ingotGrade", 'INGOT_', '')), r."rejectedPartScrap"
  FROM rec r LEFT JOIN alloy_grades g ON g.id = r."resultGradeId" WHERE r."rejectedPartScrap" <> 0
),
exp AS (SELECT type, SUM(amt) AS amt FROM expected GROUP BY type),
report AS (

-- 1 ------------------------------------------------------------ batch header
SELECT 10 AS seq, '1. BATCH' AS section, 'Batch number' AS item,
       NULL::numeric AS kg, r."batchNumber" AS detail FROM rec r
UNION ALL SELECT 11,'1. BATCH','Run at', NULL, to_char(r.date,'YYYY-MM-DD HH24:MI') FROM rec r
UNION ALL SELECT 12,'1. BATCH','Status', NULL, r.status::text FROM rec r
UNION ALL SELECT 13,'1. BATCH','Furnace', NULL, COALESCE(f.name,'(none)') FROM rec r LEFT JOIN furnaces f ON f.id=r."furnaceId"
UNION ALL SELECT 14,'1. BATCH','Operator', NULL, COALESCE(e.name,'(not recorded)') FROM rec r LEFT JOIN employees e ON e.id=r."operatorId"
UNION ALL SELECT 15,'1. BATCH','Result alloy (declared)', NULL, COALESCE(g.name, r."ingotGrade") FROM rec r LEFT JOIN alloy_grades g ON g.id=r."resultGradeId"
UNION ALL SELECT 16,'1. BATCH','Pieces poured / good / rejected', NULL,
       r."quantityProduced"||' / '||r."goodParts"||' / '||r."rejectedParts" FROM rec r
UNION ALL SELECT 17,'1. BATCH','Efficiency %', round(r.efficiency::numeric,2), NULL FROM rec r
UNION ALL SELECT 18,'1. BATCH','Record id', NULL, r.id FROM rec r

-- 2 ------------------------------------------------------------- charge lines
UNION ALL
SELECT 20, '2. CHARGED IN',
       ch.alloy||'  '||ch.form||CASE WHEN ch."fromHeel" THEN '   <- furnace heel' ELSE '' END,
       round((ch.weight/1000.0)::numeric,3),
       CASE WHEN ch."fromHeel" THEN 'from last bhatti - moves NO stock'
            ELSE 'taken out of inventory' END
FROM ch
UNION ALL SELECT 28,'2. CHARGED IN','  = from stock',  round((cin.from_stock/1000.0)::numeric,3), NULL FROM cin
UNION ALL SELECT 29,'2. CHARGED IN','  = from heel',   round((cin.from_heel /1000.0)::numeric,3), NULL FROM cin
UNION ALL SELECT 30,'2. CHARGED IN','  = TOTAL IN FURNACE', round((cin.total_in/1000.0)::numeric,3), NULL FROM cin

-- 2b ------------------------------------------- legacy columns reconciliation
UNION ALL SELECT 31,'2. CHARGED IN','(check) header aluminumUsed', round((r."aluminumUsed"/1000.0)::numeric,3),
       CASE WHEN abs(r."aluminumUsed" - COALESCE((SELECT SUM(weight) FROM ch WHERE NOT "fromHeel" AND form='INGOT'),0)) > 0.5
            THEN 'MISMATCH vs ingot charge lines' ELSE 'agrees with charge lines' END FROM rec r
UNION ALL SELECT 32,'2. CHARGED IN','(check) header carriedInWeight', round((r."carriedInWeight"/1000.0)::numeric,3),
       CASE WHEN abs(r."carriedInWeight" - cin.from_heel) > 0.5 THEN 'MISMATCH vs heel line' ELSE 'agrees with heel line' END
FROM rec r, cin

-- 3 --------------------------------------------------------------- heel in/out
UNION ALL
SELECT 40, '3. FURNACE HEEL', 'Came IN from batch '||src."batchNumber",
       round((r."carriedInWeight"/1000.0)::numeric,3),
       'that batch left '||round((src."metalRemaining"/1000.0)::numeric,3)||' kg of '
       ||COALESCE(sg.name, src."ingotGrade")||'; unclaimed '
       ||round(((COALESCE(src."metalRemaining",0) - r."carriedInWeight")/1000.0)::numeric,3)||' kg'
FROM rec r JOIN production_records src ON src.id = r."carriedFromId"
LEFT JOIN alloy_grades sg ON sg.id = src."resultGradeId"
UNION ALL
SELECT 41, '3. FURNACE HEEL', 'Left in furnace by THIS batch',
       round((r."metalRemaining"/1000.0)::numeric,3),
       CASE WHEN r."metalRemaining" IS NULL THEN 'NULL - nobody recorded it'
            ELSE COALESCE((SELECT 'claimed by batch '||nxt."batchNumber"
                           FROM production_records nxt WHERE nxt."carriedFromId" = r.id),
                          'still unclaimed') END
FROM rec r

-- 4 ----------------------------------------------------------------- castings
UNION ALL
SELECT 50, '4. CASTINGS', it."partCode"||'  ('||it.part_name||')', NULL,
       'poured '||it."quantityProduced"||', good '||it.good||', rejected '||it.rej
       ||' | finished '||round((it.wpp/1000.0)::numeric,3)||' kg each'
       ||' | pouring '||COALESCE(round((it.pw/1000.0)::numeric,3)::text,'NOT SET')||' kg each'
       ||CASE WHEN it.pw IS NULL OR it.pw < it.wpp THEN '  <<< POURING WEIGHT MISSING/BAD' ELSE '' END
FROM it
UNION ALL SELECT 55,'4. CASTINGS','  metal poured into moulds', round((cout.poured/1000.0)::numeric,3), NULL FROM cout
UNION ALL SELECT 56,'4. CASTINGS','  GOOD CASTINGS RECEIVED',  round((cout.good_metal/1000.0)::numeric,3), NULL FROM cout
UNION ALL SELECT 57,'4. CASTINGS','  gating/runners back',     round((cout.gating/1000.0)::numeric,3), NULL FROM cout
UNION ALL SELECT 58,'4. CASTINGS','  rejected castings back',  round((cout.rej_metal/1000.0)::numeric,3), NULL FROM cout

-- 5 ---------------------------------------------- scrap recorded vs implied
UNION ALL SELECT 60,'5. SCRAP','Runner/riser  recorded', round((r."runnerRaiserScrap"/1000.0)::numeric,3),
       'implied by part weights '||round((cout.gating/1000.0)::numeric,3)||' kg  | diff '
       ||round(((r."runnerRaiserScrap"-cout.gating)/1000.0)::numeric,3)||' kg'
FROM rec r, cout
UNION ALL SELECT 61,'5. SCRAP','Rejected part recorded', round((r."rejectedPartScrap"/1000.0)::numeric,3),
       'implied by part weights '||round((cout.rej_metal/1000.0)::numeric,3)||' kg  | diff '
       ||round(((r."rejectedPartScrap"-cout.rej_metal)/1000.0)::numeric,3)||' kg'
FROM rec r, cout
UNION ALL SELECT 62,'5. SCRAP','Spillage recorded', round((r."spillageScrap"/1000.0)::numeric,3), 'hand-entered, nothing to compare' FROM rec r
UNION ALL SELECT 63,'5. SCRAP','Total scrap recorded', round((r."totalScrap"/1000.0)::numeric,3), NULL FROM rec r
UNION ALL SELECT 64,'5. SCRAP','Scrap charged back INTO this melt', round((r."totalScrapUsed"/1000.0)::numeric,3), NULL FROM rec r

-- 6 ------------------------------------------------------------ metal balance
UNION ALL SELECT 70,'6. BALANCE','IN  total charged', round((cin.total_in/1000.0)::numeric,3), NULL FROM cin
UNION ALL SELECT 71,'6. BALANCE','OUT good castings', round((cout.good_metal/1000.0)::numeric,3), NULL FROM cout
UNION ALL SELECT 72,'6. BALANCE','OUT runner/riser', round((r."runnerRaiserScrap"/1000.0)::numeric,3), NULL FROM rec r
UNION ALL SELECT 73,'6. BALANCE','OUT rejected', round((r."rejectedPartScrap"/1000.0)::numeric,3), NULL FROM rec r
UNION ALL SELECT 74,'6. BALANCE','OUT spillage', round((r."spillageScrap"/1000.0)::numeric,3), NULL FROM rec r
UNION ALL SELECT 75,'6. BALANCE','OUT left in furnace', round((COALESCE(r."metalRemaining",0)/1000.0)::numeric,3),
       CASE WHEN r."metalRemaining" IS NULL THEN 'NULL treated as 0' END FROM rec r
UNION ALL SELECT 76,'6. BALANCE','= total accounted for',
       round(((cout.good_metal + r."runnerRaiserScrap" + r."rejectedPartScrap" + r."spillageScrap"
               + COALESCE(r."metalRemaining",0))/1000.0)::numeric,3), NULL FROM rec r, cout
UNION ALL SELECT 77,'6. BALANCE','>>> UNACCOUNTED (in - out)',
       round(((cin.total_in - (cout.good_metal + r."runnerRaiserScrap" + r."rejectedPartScrap"
               + r."spillageScrap" + COALESCE(r."metalRemaining",0)))/1000.0)::numeric,3),
       CASE WHEN cout.incomplete THEN 'a part has no pouring weight, so OUT is understated'
            ELSE 'positive = metal vanished, negative = more poured than charged' END
FROM rec r, cin, cout

-- 7 ------------------------------------------------- stock movements vs logs
UNION ALL
SELECT 80, '7. STOCK MOVED', COALESCE(e.type, l.type),
       round((COALESCE(l.net,0)/1000.0)::numeric,3),
       'should have moved '||round((COALESCE(e.amt,0)/1000.0)::numeric,3)||' kg | diff '
       ||round(((COALESCE(l.net,0)-COALESCE(e.amt,0))/1000.0)::numeric,3)||' kg'
       ||CASE WHEN l.type IS NULL THEN '  <<< NEVER LOGGED'
              WHEN e.type IS NULL THEN '  <<< LOGGED BUT NOT EXPECTED'
              WHEN abs(COALESCE(l.net,0)-COALESCE(e.amt,0)) > 0.5 THEN '  <<< MISMATCH'
              ELSE '  ok' END
FROM exp e FULL OUTER JOIN logged l ON l.type = e.type

-- 8 --------------------------------------------------------- stock on hand now
UNION ALL
SELECT 90, '8. STOCK NOW', inv.type, round((inv.quantity/1000.0)::numeric,3),
       'last updated '||to_char(inv."lastUpdated",'YYYY-MM-DD HH24:MI')
FROM inventory inv
WHERE inv."gradeId" IN (SELECT "gradeId" FROM ch UNION SELECT "resultGradeId" FROM rec)

-- 9 ------------------------------------------------------------- melt quality
UNION ALL SELECT 95,'9. MELT','Density index %', round(r."densityIndex"::numeric,2),
       'rho_A '||COALESCE(r."densityAtmospheric"::text,'-')||' / rho_B '||COALESCE(r."densityVacuum"::text,'-') FROM rec r
UNION ALL SELECT 96,'9. MELT','Composition', NULL, COALESCE(r.composition::text,'(none)') FROM rec r
UNION ALL SELECT 97,'9. MELT','Notes', NULL, COALESCE(r.notes,'(none)') FROM rec r
)
SELECT section, item, kg, detail
FROM report
ORDER BY seq, item;
