WITH want AS (
  SELECT '26K07'::text  AS batch,
         '26K06'::text  AS heel_from,
         'LM6'::text    AS result_alloy,
         120000::float8 AS ingot_g,
         108000::float8 AS remelt_g,
          29050::float8 AS heel_in_g,
         257050::float8 AS charge_g,
           4200::float8 AS finished_each_g,
          11000::float8 AS pouring_each_g,
         165000::float8 AS poured_g,
          58800::float8 AS good_g,
          95200::float8 AS runner_out_g,
          11000::float8 AS rejected_out_g,
              0::float8 AS spillage_out_g,
         106200::float8 AS scrap_out_g,
          92050::float8 AS heel_left_g,
              0::float8 AS loss_g
),
-- the charge as it should be: alloy, form, kg, from the heel?
want_charge (alloy, form, weight, from_heel) AS (
  VALUES ('LM9','INGOT',         120000::float8, false),
         ('LM6','RUNNER_RAISER', 108000::float8, false),
         ('LM6','INGOT',          29050::float8, true)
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
              MIN(pt."pouringWeight")  AS pouring_each_g,
              SUM(i."quantityProduced") AS poured_n, SUM(i."goodParts") AS good_n
       FROM production_items i JOIN parts pt ON pt.id = i."partId" JOIN r ON r.id = i."productionRecordId"),
tgt AS (
  SELECT t.type, SUM(t.amt) AS amt FROM (
    SELECT wc.form||'_'||wc.alloy AS type, -wc.weight AS amt FROM want_charge wc WHERE NOT wc.from_heel
    UNION ALL SELECT 'RUNNER_RAISER_'||w.result_alloy, w.runner_out_g   FROM want w
    UNION ALL SELECT 'REJECTED_PART_'||w.result_alloy, w.rejected_out_g FROM want w
    UNION ALL SELECT 'SPILLAGE_'     ||w.result_alloy, w.spillage_out_g FROM want w
  ) t GROUP BY t.type HAVING SUM(t.amt) <> 0
),
got AS (SELECT l.type, SUM(l.quantity) AS amt FROM inventory_logs l JOIN r ON r.id = l."referenceId" GROUP BY l.type),
checks AS (
SELECT 1 AS seq,'Result alloy' AS item, w.result_alloy AS expected, COALESCE(g.name,'(none)') AS actual,
       CASE WHEN g.name = w.result_alloy THEN 'PASS' ELSE 'FAIL' END AS result
FROM want w, r LEFT JOIN alloy_grades g ON g.id = r."resultGradeId"
UNION ALL SELECT 2,'Legacy ingotGrade column','INGOT_'||w.result_alloy, r."ingotGrade",
  CASE WHEN r."ingotGrade"='INGOT_'||w.result_alloy THEN 'PASS' ELSE 'FAIL' END FROM want w, r
UNION ALL SELECT 3,'Pieces poured / good', '15 / 14', o.poured_n||' / '||o.good_n,
  CASE WHEN o.poured_n=15 AND o.good_n=14 THEN 'PASS' ELSE 'FAIL' END FROM o
UNION ALL SELECT 4,'Part finished weight each (kg)', round((w.finished_each_g/1000)::numeric,3)::text,
  round((o.finished_each_g/1000)::numeric,3)::text,
  CASE WHEN abs(o.finished_each_g-w.finished_each_g)<0.5 THEN 'PASS' ELSE 'FAIL' END FROM want w, o
UNION ALL SELECT 5,'Part pouring weight each (kg)', round((w.pouring_each_g/1000)::numeric,3)::text,
  round((o.pouring_each_g/1000)::numeric,3)::text,
  CASE WHEN abs(COALESCE(o.pouring_each_g,-1)-w.pouring_each_g)<0.5 THEN 'PASS' ELSE 'FAIL' END FROM want w, o
-- the charge, line by line
UNION ALL SELECT 6,'Charge line count','3', count(*)::text,
  CASE WHEN count(*)=3 THEN 'PASS' ELSE 'FAIL' END FROM ch
UNION ALL
SELECT 7,'Charge line '||wc.alloy||' '||wc.form||CASE WHEN wc.from_heel THEN ' (heel)' ELSE '' END||' (kg)',
  round((wc.weight/1000)::numeric,3)::text,
  COALESCE(round((c2.weight/1000)::numeric,3)::text,'(missing)'),
  CASE WHEN c2.id IS NULL THEN 'FAIL' WHEN abs(c2.weight-wc.weight)<0.5 THEN 'PASS' ELSE 'FAIL' END
FROM want_charge wc
LEFT JOIN ch c2 ON c2.alloy = wc.alloy AND c2.form = wc.form AND c2."fromHeel" = wc.from_heel
UNION ALL SELECT 8,'TOTAL in furnace (kg)', round((w.charge_g/1000)::numeric,3)::text,
  round((COALESCE((SELECT SUM(weight) FROM ch),0)/1000)::numeric,3)::text,
  CASE WHEN abs(COALESCE((SELECT SUM(weight) FROM ch),0)-w.charge_g)<0.5 THEN 'PASS' ELSE 'FAIL' END FROM want w
UNION ALL SELECT 9,'Legacy aluminumUsed (kg)', round((w.ingot_g/1000)::numeric,3)::text,
  round((r."aluminumUsed"/1000)::numeric,3)::text,
  CASE WHEN abs(r."aluminumUsed"-w.ingot_g)<0.5 THEN 'PASS' ELSE 'FAIL' END FROM want w, r
UNION ALL SELECT 10,'Legacy totalScrapUsed (kg)', round((w.remelt_g/1000)::numeric,3)::text,
  round((r."totalScrapUsed"/1000)::numeric,3)::text,
  CASE WHEN abs(r."totalScrapUsed"-w.remelt_g)<0.5 THEN 'PASS' ELSE 'FAIL' END FROM want w, r
UNION ALL SELECT 11,'Legacy carriedInWeight (kg)', round((w.heel_in_g/1000)::numeric,3)::text,
  round((r."carriedInWeight"/1000)::numeric,3)::text,
  CASE WHEN abs(r."carriedInWeight"-w.heel_in_g)<0.5 THEN 'PASS' ELSE 'FAIL' END FROM want w, r
-- the chain back to 26K06
UNION ALL SELECT 12,'Heel source batch', w.heel_from, COALESCE(src."batchNumber",'(not linked)'),
  CASE WHEN src."batchNumber"=w.heel_from THEN 'PASS' ELSE 'FAIL' END
FROM want w, r LEFT JOIN production_records src ON src.id = r."carriedFromId"
UNION ALL SELECT 13,'  ... and that batch left (kg)', round((w.heel_in_g/1000)::numeric,3)::text,
  COALESCE(round((src."metalRemaining"/1000)::numeric,3)::text,'(none)'),
  CASE WHEN abs(COALESCE(src."metalRemaining",-1)-w.heel_in_g)<0.5 THEN 'PASS' ELSE 'FAIL' END
FROM want w, r LEFT JOIN production_records src ON src.id = r."carriedFromId"
-- the output
UNION ALL SELECT 14,'Metal poured into moulds (kg)', round((w.poured_g/1000)::numeric,3)::text,
  round((o.poured_g/1000)::numeric,3)::text,
  CASE WHEN abs(o.poured_g-w.poured_g)<0.5 THEN 'PASS' ELSE 'FAIL' END FROM want w, o
UNION ALL SELECT 15,'Good castings received (kg)', round((w.good_g/1000)::numeric,3)::text,
  round((o.good_g/1000)::numeric,3)::text,
  CASE WHEN abs(o.good_g-w.good_g)<0.5 THEN 'PASS' ELSE 'FAIL' END FROM want w, o
UNION ALL SELECT 16,'Runner/riser generated (kg)', round((w.runner_out_g/1000)::numeric,3)::text,
  round((r."runnerRaiserScrap"/1000)::numeric,3)::text,
  CASE WHEN abs(r."runnerRaiserScrap"-w.runner_out_g)<0.5 THEN 'PASS' ELSE 'FAIL' END FROM want w, r
UNION ALL SELECT 17,'  ... matches part weights', round((w.runner_out_g/1000)::numeric,3)::text,
  round((o.gating_g/1000)::numeric,3)::text,
  CASE WHEN abs(o.gating_g-w.runner_out_g)<0.5 THEN 'PASS' ELSE 'FAIL' END FROM want w, o
UNION ALL SELECT 18,'Rejected castings (kg)', round((w.rejected_out_g/1000)::numeric,3)::text,
  round((r."rejectedPartScrap"/1000)::numeric,3)::text,
  CASE WHEN abs(r."rejectedPartScrap"-w.rejected_out_g)<0.5 THEN 'PASS' ELSE 'FAIL' END FROM want w, r
UNION ALL SELECT 19,'  ... matches part weights', round((w.rejected_out_g/1000)::numeric,3)::text,
  round((o.rej_g/1000)::numeric,3)::text,
  CASE WHEN abs(o.rej_g-w.rejected_out_g)<0.5 THEN 'PASS' ELSE 'FAIL' END FROM want w, o
UNION ALL SELECT 20,'Total scrap generated (kg)', round((w.scrap_out_g/1000)::numeric,3)::text,
  round((r."totalScrap"/1000)::numeric,3)::text,
  CASE WHEN abs(r."totalScrap"-w.scrap_out_g)<0.5 THEN 'PASS' ELSE 'FAIL' END FROM want w, r
UNION ALL SELECT 21,'Metal left in furnace (kg)', round((w.heel_left_g/1000)::numeric,3)::text,
  round((r."metalRemaining"/1000)::numeric,3)::text,
  CASE WHEN abs(COALESCE(r."metalRemaining",-1)-w.heel_left_g)<0.5 THEN 'PASS' ELSE 'FAIL' END FROM want w, r
UNION ALL SELECT 22,'Metal loss / dross (kg)', round((w.loss_g/1000)::numeric,3)::text,
  round((((SELECT SUM(weight) FROM ch) - (o.good_g + r."totalScrap" + COALESCE(r."metalRemaining",0)))/1000)::numeric,3)::text,
  CASE WHEN abs(((SELECT SUM(weight) FROM ch) - (o.good_g + r."totalScrap" + COALESCE(r."metalRemaining",0))) - w.loss_g)<0.5
       THEN 'PASS' ELSE 'FAIL' END FROM want w, r, o
UNION ALL SELECT 23,'Efficiency % (good / poured)',
  round((w.good_g/w.poured_g*100)::numeric,2)::text, round(r.efficiency::numeric,2)::text,
  CASE WHEN abs(r.efficiency - w.good_g/w.poured_g*100)<0.05 THEN 'PASS' ELSE 'FAIL' END FROM want w, r
-- stock
UNION ALL
SELECT 30,'Stock line '||COALESCE(t.type,gt.type),
  round((COALESCE(t.amt,0)/1000)::numeric,3)::text, round((COALESCE(gt.amt,0)/1000)::numeric,3)::text,
  CASE WHEN abs(COALESCE(gt.amt,0)-COALESCE(t.amt,0))<0.5 THEN 'PASS' ELSE 'FAIL' END
FROM tgt t FULL OUTER JOIN got gt ON gt.type = t.type
-- anything downstream
UNION ALL
SELECT 40,'Heel claimed by next batch', round((r."metalRemaining"/1000)::numeric,3)::text,
  COALESCE(nx."batchNumber"||' takes '||round((nx."carriedInWeight"/1000)::numeric,3)::text||' kg',
           '(nothing claims it yet)'),
  CASE WHEN nx.id IS NULL THEN 'n/a'
       WHEN abs(nx."carriedInWeight"-r."metalRemaining")<0.5 THEN 'PASS' ELSE 'NEEDS FIX' END
FROM r LEFT JOIN production_records nx ON nx."carriedFromId" = r.id
)
SELECT item, expected, actual, result FROM checks ORDER BY seq, item;
