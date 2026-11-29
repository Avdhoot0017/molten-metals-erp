WITH want AS (
  SELECT '26K06'::text  AS batch,
         '26K07'::text  AS next_batch,
         'LM9'::text    AS charged_alloy,
         'LM6'::text    AS result_alloy,
         130000::float8 AS ingot_g,
          30000::float8 AS remelt_g,
          89500::float8 AS heel_in_g,
         249500::float8 AS charge_g,
           4200::float8 AS finished_each_g,
          11000::float8 AS pouring_each_g,
         220000::float8 AS poured_g,
          67200::float8 AS good_g,
         108800::float8 AS runner_out_g,
          44000::float8 AS rejected_out_g,
              0::float8 AS spillage_out_g,
         152800::float8 AS scrap_out_g,
          29050::float8 AS heel_left_g,
            450::float8 AS loss_g
),
r  AS (SELECT pr.* FROM production_records pr JOIN want w ON pr."batchNumber" = w.batch),
ch AS (SELECT c.*, g.name AS alloy FROM production_charges c
       JOIN alloy_grades g ON g.id = c."gradeId" JOIN r ON r.id = c."productionRecordId"),
o  AS (SELECT COALESCE(SUM(LEAST(i."goodParts",i."quantityProduced") * pt."weightPerPiece"),0) AS good_g,
              COALESCE(SUM(i."quantityProduced" * COALESCE(pt."pouringWeight",pt."weightPerPiece")),0) AS poured_g,
              COALESCE(SUM(LEAST(i."goodParts",i."quantityProduced")
                           * GREATEST(COALESCE(pt."pouringWeight",pt."weightPerPiece") - pt."weightPerPiece",0)),0) AS gating_g,
              COALESCE(SUM((i."quantityProduced"-LEAST(i."goodParts",i."quantityProduced"))
                           * COALESCE(pt."pouringWeight",pt."weightPerPiece")),0) AS rej_g,
              MIN(pt."weightPerPiece") AS finished_each_g,
              MIN(pt."pouringWeight")  AS pouring_each_g
       FROM production_items i JOIN parts pt ON pt.id = i."partId" JOIN r ON r.id = i."productionRecordId"),
tgt AS (
  SELECT t.type, SUM(t.amt) AS amt FROM (
    SELECT 'INGOT_'||w.charged_alloy AS type, -w.ingot_g AS amt FROM want w
    UNION ALL SELECT 'RUNNER_RAISER_'||w.charged_alloy, -w.remelt_g      FROM want w
    UNION ALL SELECT 'RUNNER_RAISER_'||w.result_alloy,   w.runner_out_g  FROM want w
    UNION ALL SELECT 'REJECTED_PART_'||w.result_alloy,   w.rejected_out_g FROM want w
    UNION ALL SELECT 'SPILLAGE_'     ||w.result_alloy,   w.spillage_out_g FROM want w
  ) t GROUP BY t.type HAVING SUM(t.amt) <> 0
),
got AS (SELECT l.type, SUM(l.quantity) AS amt FROM inventory_logs l JOIN r ON r.id = l."referenceId" GROUP BY l.type),
kg  AS (SELECT 0 AS z),
checks AS (
SELECT 1 AS seq,'Result alloy' AS item, w.result_alloy AS expected, COALESCE(g.name,'(none)') AS actual,
       CASE WHEN g.name = w.result_alloy THEN 'PASS' ELSE 'FAIL' END AS result
FROM want w, r LEFT JOIN alloy_grades g ON g.id = r."resultGradeId"
UNION ALL SELECT 2,'Legacy ingotGrade column','INGOT_'||w.result_alloy, r."ingotGrade",
  CASE WHEN r."ingotGrade"='INGOT_'||w.result_alloy THEN 'PASS' ELSE 'FAIL' END FROM want w, r
-- part weights, which everything below depends on
UNION ALL SELECT 3,'Part finished weight each (kg)', round((w.finished_each_g/1000)::numeric,3)::text,
  round((o.finished_each_g/1000)::numeric,3)::text,
  CASE WHEN abs(o.finished_each_g - w.finished_each_g) < 0.5 THEN 'PASS' ELSE 'FAIL' END FROM want w, o
UNION ALL SELECT 4,'Part pouring weight each (kg)', round((w.pouring_each_g/1000)::numeric,3)::text,
  round((o.pouring_each_g/1000)::numeric,3)::text,
  CASE WHEN abs(COALESCE(o.pouring_each_g,-1) - w.pouring_each_g) < 0.5 THEN 'PASS' ELSE 'FAIL' END FROM want w, o
-- the charge
UNION ALL SELECT 5,'Charge line count','3', count(*)::text,
  CASE WHEN count(*)=3 THEN 'PASS' ELSE 'FAIL' END FROM ch
UNION ALL SELECT 6,'Fresh ingot charged (kg)', round((w.ingot_g/1000)::numeric,3)::text,
  round((COALESCE((SELECT SUM(weight) FROM ch WHERE NOT "fromHeel" AND form='INGOT'),0)/1000)::numeric,3)::text,
  CASE WHEN abs(COALESCE((SELECT SUM(weight) FROM ch WHERE NOT "fromHeel" AND form='INGOT'),0)-w.ingot_g)<0.5 THEN 'PASS' ELSE 'FAIL' END FROM want w
UNION ALL SELECT 7,'Scrap re-melted in (kg)', round((w.remelt_g/1000)::numeric,3)::text,
  round((COALESCE((SELECT SUM(weight) FROM ch WHERE NOT "fromHeel" AND form='RUNNER_RAISER'),0)/1000)::numeric,3)::text,
  CASE WHEN abs(COALESCE((SELECT SUM(weight) FROM ch WHERE NOT "fromHeel" AND form='RUNNER_RAISER'),0)-w.remelt_g)<0.5 THEN 'PASS' ELSE 'FAIL' END FROM want w
UNION ALL SELECT 8,'Heel carried in (kg)', round((w.heel_in_g/1000)::numeric,3)::text,
  round((COALESCE((SELECT SUM(weight) FROM ch WHERE "fromHeel"),0)/1000)::numeric,3)::text,
  CASE WHEN abs(COALESCE((SELECT SUM(weight) FROM ch WHERE "fromHeel"),0)-w.heel_in_g)<0.5 THEN 'PASS' ELSE 'FAIL' END FROM want w
UNION ALL SELECT 9,'Charge alloy on every line', w.charged_alloy,
  COALESCE((SELECT string_agg(DISTINCT c2.alloy,',') FROM ch c2),'(none)'),
  CASE WHEN (SELECT count(*) FROM ch c2 WHERE c2.alloy <> w.charged_alloy)=0 THEN 'PASS' ELSE 'FAIL' END FROM want w
UNION ALL SELECT 10,'TOTAL in furnace (kg)', round((w.charge_g/1000)::numeric,3)::text,
  round((COALESCE((SELECT SUM(weight) FROM ch),0)/1000)::numeric,3)::text,
  CASE WHEN abs(COALESCE((SELECT SUM(weight) FROM ch),0)-w.charge_g)<0.5 THEN 'PASS' ELSE 'FAIL' END FROM want w
UNION ALL SELECT 11,'Legacy aluminumUsed (kg)', round((w.ingot_g/1000)::numeric,3)::text,
  round((r."aluminumUsed"/1000)::numeric,3)::text,
  CASE WHEN abs(r."aluminumUsed"-w.ingot_g)<0.5 THEN 'PASS' ELSE 'FAIL' END FROM want w, r
UNION ALL SELECT 12,'Legacy totalScrapUsed (kg)', round((w.remelt_g/1000)::numeric,3)::text,
  round((r."totalScrapUsed"/1000)::numeric,3)::text,
  CASE WHEN abs(r."totalScrapUsed"-w.remelt_g)<0.5 THEN 'PASS' ELSE 'FAIL' END FROM want w, r
-- the output
UNION ALL SELECT 13,'Metal poured into moulds (kg)', round((w.poured_g/1000)::numeric,3)::text,
  round((o.poured_g/1000)::numeric,3)::text,
  CASE WHEN abs(o.poured_g-w.poured_g)<0.5 THEN 'PASS' ELSE 'FAIL' END FROM want w, o
UNION ALL SELECT 14,'Good castings received (kg)', round((w.good_g/1000)::numeric,3)::text,
  round((o.good_g/1000)::numeric,3)::text,
  CASE WHEN abs(o.good_g-w.good_g)<0.5 THEN 'PASS' ELSE 'FAIL' END FROM want w, o
UNION ALL SELECT 15,'Runner/riser generated (kg)', round((w.runner_out_g/1000)::numeric,3)::text,
  round((r."runnerRaiserScrap"/1000)::numeric,3)::text,
  CASE WHEN abs(r."runnerRaiserScrap"-w.runner_out_g)<0.5 THEN 'PASS' ELSE 'FAIL' END FROM want w, r
UNION ALL SELECT 16,'  ... matches part weights', round((w.runner_out_g/1000)::numeric,3)::text,
  round((o.gating_g/1000)::numeric,3)::text,
  CASE WHEN abs(o.gating_g-w.runner_out_g)<0.5 THEN 'PASS' ELSE 'FAIL' END FROM want w, o
UNION ALL SELECT 17,'Rejected castings (kg)', round((w.rejected_out_g/1000)::numeric,3)::text,
  round((r."rejectedPartScrap"/1000)::numeric,3)::text,
  CASE WHEN abs(r."rejectedPartScrap"-w.rejected_out_g)<0.5 THEN 'PASS' ELSE 'FAIL' END FROM want w, r
UNION ALL SELECT 18,'  ... matches part weights', round((w.rejected_out_g/1000)::numeric,3)::text,
  round((o.rej_g/1000)::numeric,3)::text,
  CASE WHEN abs(o.rej_g-w.rejected_out_g)<0.5 THEN 'PASS' ELSE 'FAIL' END FROM want w, o
UNION ALL SELECT 19,'Total scrap generated (kg)', round((w.scrap_out_g/1000)::numeric,3)::text,
  round((r."totalScrap"/1000)::numeric,3)::text,
  CASE WHEN abs(r."totalScrap"-w.scrap_out_g)<0.5 THEN 'PASS' ELSE 'FAIL' END FROM want w, r
UNION ALL SELECT 20,'Metal left in furnace (kg)', round((w.heel_left_g/1000)::numeric,3)::text,
  round((r."metalRemaining"/1000)::numeric,3)::text,
  CASE WHEN abs(COALESCE(r."metalRemaining",-1)-w.heel_left_g)<0.5 THEN 'PASS' ELSE 'FAIL' END FROM want w, r
UNION ALL SELECT 21,'Metal loss / dross (kg)', round((w.loss_g/1000)::numeric,3)::text,
  round(((SELECT SUM(weight) FROM ch) - (o.good_g + r."totalScrap" + COALESCE(r."metalRemaining",0)))::numeric/1000,3)::text,
  CASE WHEN abs(((SELECT SUM(weight) FROM ch) - (o.good_g + r."totalScrap" + COALESCE(r."metalRemaining",0))) - w.loss_g) < 0.5
       THEN 'PASS' ELSE 'FAIL' END FROM want w, r, o
UNION ALL SELECT 22,'Efficiency % (good / poured)',
  round((w.good_g/w.poured_g*100)::numeric,2)::text, round(r.efficiency::numeric,2)::text,
  CASE WHEN abs(r.efficiency - w.good_g/w.poured_g*100) < 0.05 THEN 'PASS' ELSE 'FAIL' END FROM want w, r
-- stock
UNION ALL
SELECT 30,'Stock line '||COALESCE(t.type,gt.type),
  round((COALESCE(t.amt,0)/1000)::numeric,3)::text, round((COALESCE(gt.amt,0)/1000)::numeric,3)::text,
  CASE WHEN abs(COALESCE(gt.amt,0)-COALESCE(t.amt,0))<0.5 THEN 'PASS' ELSE 'FAIL' END
FROM tgt t FULL OUTER JOIN got gt ON gt.type = t.type
-- the next batch in the chain
UNION ALL
SELECT 40,'NEXT BATCH '||w.next_batch||' heel taken (kg)',
  round((r."metalRemaining"/1000)::numeric,3)::text,
  COALESCE(round((nx."carriedInWeight"/1000)::numeric,3)::text,'(does not claim it)'),
  CASE WHEN nx.id IS NULL THEN 'n/a'
       WHEN abs(nx."carriedInWeight"-r."metalRemaining")<0.5 THEN 'PASS' ELSE 'NEEDS FIX' END
FROM want w, r LEFT JOIN production_records nx ON nx."carriedFromId" = r.id
UNION ALL
SELECT 41,'NEXT BATCH '||w.next_batch||' heel alloy', w.result_alloy,
  COALESCE((SELECT g2.name FROM production_charges c2 JOIN alloy_grades g2 ON g2.id=c2."gradeId"
            WHERE c2."productionRecordId"=nx.id AND c2."fromHeel" LIMIT 1),'(none)'),
  CASE WHEN nx.id IS NULL THEN 'n/a'
       WHEN (SELECT g2.name FROM production_charges c2 JOIN alloy_grades g2 ON g2.id=c2."gradeId"
             WHERE c2."productionRecordId"=nx.id AND c2."fromHeel" LIMIT 1)=w.result_alloy
       THEN 'PASS' ELSE 'NEEDS FIX' END
FROM want w, r LEFT JOIN production_records nx ON nx."carriedFromId" = r.id
)
SELECT item, expected, actual, result FROM checks ORDER BY seq, item;
