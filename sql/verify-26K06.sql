WITH want AS (
  SELECT '26K06'::text  AS batch,
         '26K07'::text  AS next_batch,
         'LM9'::text    AS charged_alloy,
         'LM6'::text    AS result_alloy,
         130000::float8 AS ingot_g,
          30000::float8 AS remelt_g,
          89500::float8 AS heel_in_g,
         249500::float8 AS charge_g,
          18400::float8 AS good_g,
          30600::float8 AS scrap_out_g,
         200500::float8 AS heel_left_g
),
r AS (SELECT pr.* FROM production_records pr JOIN want w ON pr."batchNumber" = w.batch),
ch AS (SELECT c.*, g.name AS alloy FROM production_charges c
       JOIN alloy_grades g ON g.id = c."gradeId" JOIN r ON r.id = c."productionRecordId"),
o AS (SELECT COALESCE(SUM(LEAST(i."goodParts",i."quantityProduced") * pt."weightPerPiece"),0) AS good_g,
             COALESCE(SUM(i."quantityProduced" * COALESCE(pt."pouringWeight",pt."weightPerPiece")),0) AS poured_g
      FROM production_items i JOIN parts pt ON pt.id = i."partId" JOIN r ON r.id = i."productionRecordId"),
tgt AS (
  SELECT t.type, SUM(t.amt) AS amt FROM (
    SELECT 'INGOT_'||w.charged_alloy AS type, -w.ingot_g AS amt FROM want w
    UNION ALL SELECT 'RUNNER_RAISER_'||w.charged_alloy, -w.remelt_g FROM want w
    UNION ALL SELECT 'RUNNER_RAISER_'||w.result_alloy, r."runnerRaiserScrap" FROM want w, r
    UNION ALL SELECT 'REJECTED_PART_'||w.result_alloy, r."rejectedPartScrap" FROM want w, r
    UNION ALL SELECT 'SPILLAGE_'||w.result_alloy, r."spillageScrap" FROM want w, r
  ) t GROUP BY t.type HAVING SUM(t.amt) <> 0
),
got AS (SELECT l.type, SUM(l.quantity) AS amt FROM inventory_logs l JOIN r ON r.id = l."referenceId" GROUP BY l.type),
checks AS (
SELECT 1 AS seq, 'Result alloy' AS item,
       w.result_alloy AS expected, COALESCE(g.name,'(none)') AS actual,
       CASE WHEN g.name = w.result_alloy THEN 'PASS' ELSE 'FAIL' END AS result
FROM want w, r LEFT JOIN alloy_grades g ON g.id = r."resultGradeId"
UNION ALL SELECT 2,'Legacy ingotGrade column','INGOT_'||w.result_alloy, r."ingotGrade",
       CASE WHEN r."ingotGrade" = 'INGOT_'||w.result_alloy THEN 'PASS' ELSE 'FAIL' END FROM want w, r
UNION ALL SELECT 3,'Charge line count','3', count(*)::text,
       CASE WHEN count(*) = 3 THEN 'PASS' ELSE 'FAIL' END FROM ch
UNION ALL SELECT 4,'Fresh ingot charged (kg)', round((w.ingot_g/1000)::numeric,3)::text,
       round((COALESCE((SELECT SUM(weight) FROM ch WHERE NOT "fromHeel" AND form='INGOT'),0)/1000)::numeric,3)::text,
       CASE WHEN abs(COALESCE((SELECT SUM(weight) FROM ch WHERE NOT "fromHeel" AND form='INGOT'),0) - w.ingot_g) < 0.5 THEN 'PASS' ELSE 'FAIL' END FROM want w
UNION ALL SELECT 5,'Scrap re-melted in (kg)', round((w.remelt_g/1000)::numeric,3)::text,
       round((COALESCE((SELECT SUM(weight) FROM ch WHERE NOT "fromHeel" AND form='RUNNER_RAISER'),0)/1000)::numeric,3)::text,
       CASE WHEN abs(COALESCE((SELECT SUM(weight) FROM ch WHERE NOT "fromHeel" AND form='RUNNER_RAISER'),0) - w.remelt_g) < 0.5 THEN 'PASS' ELSE 'FAIL' END FROM want w
UNION ALL SELECT 6,'Heel carried in (kg)', round((w.heel_in_g/1000)::numeric,3)::text,
       round((COALESCE((SELECT SUM(weight) FROM ch WHERE "fromHeel"),0)/1000)::numeric,3)::text,
       CASE WHEN abs(COALESCE((SELECT SUM(weight) FROM ch WHERE "fromHeel"),0) - w.heel_in_g) < 0.5 THEN 'PASS' ELSE 'FAIL' END FROM want w
UNION ALL SELECT 7,'Charge alloy on every line', w.charged_alloy,
       COALESCE((SELECT string_agg(DISTINCT c2.alloy, ',') FROM ch c2),'(none)'),
       CASE WHEN (SELECT count(*) FROM ch c2 WHERE c2.alloy <> w.charged_alloy) = 0 THEN 'PASS' ELSE 'FAIL' END
FROM want w
UNION ALL SELECT 8,'TOTAL in furnace (kg)', round((w.charge_g/1000)::numeric,3)::text,
       round((COALESCE((SELECT SUM(weight) FROM ch),0)/1000)::numeric,3)::text,
       CASE WHEN abs(COALESCE((SELECT SUM(weight) FROM ch),0) - w.charge_g) < 0.5 THEN 'PASS' ELSE 'FAIL' END FROM want w
UNION ALL SELECT 9,'Legacy aluminumUsed (kg)', round((w.ingot_g/1000)::numeric,3)::text,
       round((r."aluminumUsed"/1000)::numeric,3)::text,
       CASE WHEN abs(r."aluminumUsed" - w.ingot_g) < 0.5 THEN 'PASS' ELSE 'FAIL' END FROM want w, r
UNION ALL SELECT 10,'Legacy totalScrapUsed (kg)', round((w.remelt_g/1000)::numeric,3)::text,
       round((r."totalScrapUsed"/1000)::numeric,3)::text,
       CASE WHEN abs(r."totalScrapUsed" - w.remelt_g) < 0.5 THEN 'PASS' ELSE 'FAIL' END FROM want w, r
UNION ALL SELECT 11,'Good castings received (kg)', round((w.good_g/1000)::numeric,3)::text,
       round((o.good_g/1000)::numeric,3)::text,
       CASE WHEN abs(o.good_g - w.good_g) < 0.5 THEN 'PASS' ELSE 'FAIL' END FROM want w, o
UNION ALL SELECT 12,'Scrap generated (kg)', round((w.scrap_out_g/1000)::numeric,3)::text,
       round((r."totalScrap"/1000)::numeric,3)::text,
       CASE WHEN abs(r."totalScrap" - w.scrap_out_g) < 0.5 THEN 'PASS' ELSE 'FAIL' END FROM want w, r
UNION ALL SELECT 13,'Metal left in furnace (kg)', round((w.heel_left_g/1000)::numeric,3)::text,
       round((r."metalRemaining"/1000)::numeric,3)::text,
       CASE WHEN abs(COALESCE(r."metalRemaining",-1) - w.heel_left_g) < 0.5 THEN 'PASS' ELSE 'FAIL' END FROM want w, r
UNION ALL SELECT 14,'BALANCE unaccounted (kg)','0.000',
       round(((SELECT SUM(weight) FROM ch) - (o.good_g + r."totalScrap" + COALESCE(r."metalRemaining",0))/1.0)::numeric,3)::text,
       CASE WHEN abs((SELECT SUM(weight) FROM ch) - (o.good_g + r."totalScrap" + COALESCE(r."metalRemaining",0))) < 1 THEN 'PASS' ELSE 'FAIL' END FROM r, o
UNION ALL SELECT 15,'Efficiency % (good / poured)',
       round(((SELECT good_g FROM o)/(SELECT poured_g FROM o)*100)::numeric,2)::text,
       round(r.efficiency::numeric,2)::text,
       CASE WHEN abs(r.efficiency - (SELECT good_g/poured_g*100 FROM o)) < 0.05 THEN 'PASS' ELSE 'FAIL' END FROM r
UNION ALL
SELECT 20,'Stock line '||COALESCE(t.type,gt.type),
       round((COALESCE(t.amt,0)/1000)::numeric,3)::text,
       round((COALESCE(gt.amt,0)/1000)::numeric,3)::text,
       CASE WHEN abs(COALESCE(gt.amt,0)-COALESCE(t.amt,0)) < 0.5 THEN 'PASS' ELSE 'FAIL' END
FROM tgt t FULL OUTER JOIN got gt ON gt.type = t.type
UNION ALL
SELECT 30,'NEXT BATCH '||w.next_batch||' heel taken (kg)',
       round((r."metalRemaining"/1000)::numeric,3)::text,
       COALESCE(round((nx."carriedInWeight"/1000)::numeric,3)::text,'(does not claim it)'),
       CASE WHEN nx.id IS NULL THEN 'n/a'
            WHEN abs(nx."carriedInWeight" - r."metalRemaining") < 0.5 THEN 'PASS'
            ELSE 'NEEDS FIX' END
FROM want w, r LEFT JOIN production_records nx ON nx."carriedFromId" = r.id
UNION ALL
SELECT 31,'NEXT BATCH '||w.next_batch||' heel alloy', w.result_alloy,
       COALESCE((SELECT g2.name FROM production_charges c2 JOIN alloy_grades g2 ON g2.id=c2."gradeId"
                 WHERE c2."productionRecordId" = nx.id AND c2."fromHeel" LIMIT 1),'(none)'),
       CASE WHEN nx.id IS NULL THEN 'n/a'
            WHEN (SELECT g2.name FROM production_charges c2 JOIN alloy_grades g2 ON g2.id=c2."gradeId"
                  WHERE c2."productionRecordId" = nx.id AND c2."fromHeel" LIMIT 1) = w.result_alloy
            THEN 'PASS' ELSE 'NEEDS FIX' END
FROM want w, r LEFT JOIN production_records nx ON nx."carriedFromId" = r.id
)
SELECT item, expected, actual, result FROM checks ORDER BY seq, item;
