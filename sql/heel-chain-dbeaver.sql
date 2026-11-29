WITH r AS (
  SELECT pr.id, pr."batchNumber", pr.date, pr.status, pr."carriedFromId",
         pr."carriedInWeight", pr."metalRemaining", pr."updatedAt",
         COALESCE(g.name, pr."ingotGrade")                                   AS result_alloy,
         pr."aluminumUsed" + pr."totalScrapUsed" + pr."carriedInWeight"      AS charge_g,
         f.name                                                             AS furnace,
         (SELECT COALESCE(SUM(i."quantityProduced" * COALESCE(pt."pouringWeight", pt."weightPerPiece")),0)
          FROM production_items i JOIN parts pt ON pt.id = i."partId"
          WHERE i."productionRecordId" = pr.id)                             AS poured_g
  FROM production_records pr
  LEFT JOIN alloy_grades g ON g.id = pr."resultGradeId"
  LEFT JOIN furnaces f ON f.id = pr."furnaceId"
  WHERE pr.date >= DATE '2026-11-20'          -- <<< widen or narrow this window
)
SELECT
  r."batchNumber"                                   AS batch,
  to_char(r.date,'MM-DD HH24:MI')                   AS run_at,
  r.furnace,
  r.status,
  r.result_alloy                                    AS result,
  round((r.charge_g/1000)::numeric,3)               AS charge_kg,
  round((r."carriedInWeight"/1000)::numeric,3)      AS heel_in_kg,
  src."batchNumber"                                 AS heel_from,
  round((r.poured_g/1000)::numeric,3)               AS poured_kg,
  round((r."metalRemaining"/1000)::numeric,3)       AS heel_left_kg,
  round(((r.charge_g - r.poured_g)/1000)::numeric,3) AS heel_left_implied_kg,
  nxt."batchNumber"                                 AS heel_claimed_by,
  round((nxt."carriedInWeight"/1000)::numeric,3)    AS claimed_kg,
  to_char(r."updatedAt",'MM-DD HH24:MI')            AS row_last_written,
  concat_ws(' | ',
    CASE WHEN r."metalRemaining" > r.charge_g + 0.5          THEN 'HEEL > CHARGE' END,
    CASE WHEN nxt.id IS NOT NULL
          AND abs(nxt."carriedInWeight" - COALESCE(r."metalRemaining",0)) > 0.5
                                                             THEN 'NEXT BATCH TOOK A DIFFERENT AMOUNT' END,
    CASE WHEN r."metalRemaining" IS NOT NULL
          AND abs(r."metalRemaining" - (r.charge_g - r.poured_g)) > 0.5
                                                             THEN 'HEEL <> CHARGE - POURED' END,
    CASE WHEN r.poured_g > r.charge_g + 0.5                  THEN 'POURED MORE THAN CHARGED' END
  )                                                 AS flags
FROM r
LEFT JOIN production_records src ON src.id = r."carriedFromId"
LEFT JOIN production_records nxt ON nxt."carriedFromId" = r.id
ORDER BY r.date, r."batchNumber";
