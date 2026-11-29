WITH p AS (
  SELECT ARRAY['26K05','26K06','26K07']::text[] AS batches
)
SELECT
  'LOG' AS kind,
  r."batchNumber"                                  AS batch,
  to_char(l."createdAt",'YYYY-MM-DD HH24:MI:SS')   AS at,
  l.type                                           AS stock_line,
  l.action,
  round((l.quantity   /1000.0)::numeric,3)         AS change_kg,
  round((l."previousQty"/1000.0)::numeric,3)       AS before_kg,
  round((l."newQty"   /1000.0)::numeric,3)         AS after_kg,
  l.notes                                          AS note
FROM inventory_logs l
JOIN production_records r ON r.id = l."referenceId"
JOIN p ON r."batchNumber" = ANY (p.batches)

UNION ALL

SELECT
  'BATCH',
  r."batchNumber",
  to_char(r.date,'YYYY-MM-DD HH24:MI:SS'),
  COALESCE(g.name, r."ingotGrade"),
  r.status::text,
  round((r."aluminumUsed"/1000.0)::numeric,3),
  round((r."carriedInWeight"/1000.0)::numeric,3),
  round((r."metalRemaining"/1000.0)::numeric,3),
  'charge '||round(((r."aluminumUsed"+r."totalScrapUsed"+r."carriedInWeight")/1000.0)::numeric,3)
  ||' kg | heel left '||COALESCE(round((r."metalRemaining"/1000.0)::numeric,3)::text,'NULL')
  ||' kg | row last written '||to_char(r."updatedAt",'YYYY-MM-DD HH24:MI:SS')
  ||CASE WHEN r."metalRemaining" > (r."aluminumUsed"+r."totalScrapUsed"+r."carriedInWeight")
         THEN '   <<< HEEL BIGGER THAN CHARGE' ELSE '' END
FROM production_records r
LEFT JOIN alloy_grades g ON g.id = r."resultGradeId"
JOIN p ON r."batchNumber" = ANY (p.batches)

ORDER BY batch, kind DESC, at;
