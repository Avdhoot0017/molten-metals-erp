-- ============================================================================
-- Correct batch 26K06.
--
-- The figures, as given by the shop:
--     charged  130.00 kg LM9 ingot
--   + re-melt   30.00 kg LM9 runner/riser scrap
--   + heel      89.50 kg LM9 carried over from 26K05
--   = charge   249.50 kg in the furnace
--
--   result alloy LM6  -> the scrap coming off and the metal left behind are LM6
--
--   poured      49.00 kg  (20 pieces x 2.45)
--     of which  18.40 kg good castings  (16 x 1.15)
--               30.60 kg scrap back     (20.80 runner + 9.80 rejected)
--   left in furnace 200.50 kg of LM6
--
-- Run with DBeaver "Execute script" (Alt+X), NOT Ctrl+Enter - it is a script.
-- Everything is inside BEGIN/COMMIT, so it either all lands or none of it does.
-- ============================================================================

BEGIN;

-- ---------------------------------------------------------------- the figures
-- THE ONLY PLACE TO EDIT. Weights in GRAMS (the database stores grams).
CREATE TEMP TABLE fix ON COMMIT DROP AS
SELECT '26K06'::text    AS batch,
       'LM9'::text      AS charged_alloy,   -- what went in
       'LM6'::text      AS result_alloy,    -- what it came out as
       130000::float8   AS ingot_g,         -- 130.00 kg fresh ingot
        30000::float8   AS remelt_runner_g, --  30.00 kg runner/riser re-melted
        89500::float8   AS heel_in_g;       --  89.50 kg carried in from 26K05

-- ------------------------------------------------------- resolve ids, refuse early
CREATE TEMP TABLE ctx ON COMMIT DROP AS
SELECT r.id                                   AS rec_id,
       r."batchNumber"                        AS batch,
       r."createdBy"                          AS user_id,
       gin.id                                 AS charged_grade_id,
       gout.id                                AS result_grade_id,
       f.charged_alloy, f.result_alloy,
       f.ingot_g, f.remelt_runner_g, f.heel_in_g,
       (f.ingot_g + f.remelt_runner_g + f.heel_in_g) AS total_charge_g,
       r."runnerRaiserScrap"                  AS scrap_runner_g,
       r."rejectedPartScrap"                  AS scrap_rejected_g,
       r."spillageScrap"                      AS scrap_spillage_g
FROM fix f
JOIN production_records r  ON r."batchNumber" = f.batch
JOIN alloy_grades      gin  ON gin.name  = f.charged_alloy
JOIN alloy_grades      gout ON gout.name = f.result_alloy;

DO $$
BEGIN
  IF (SELECT count(*) FROM ctx) <> 1 THEN
    RAISE EXCEPTION 'Expected exactly one batch / both alloys to resolve, got % row(s). Check the batch number and that LM9 and LM6 both exist in alloy_grades.', (SELECT count(*) FROM ctx);
  END IF;
END $$;

-- ------------------------------------------- what the castings actually weigh
CREATE TEMP TABLE out_calc ON COMMIT DROP AS
SELECT
  COALESCE(SUM(i."quantityProduced" * COALESCE(pt."pouringWeight", pt."weightPerPiece")), 0) AS poured_g,
  COALESCE(SUM(LEAST(i."goodParts", i."quantityProduced") * pt."weightPerPiece"), 0)         AS good_g
FROM production_items i
JOIN parts pt ON pt.id = i."partId"
JOIN ctx c ON c.rec_id = i."productionRecordId";

DO $$
DECLARE v_charge float8; v_poured float8;
BEGIN
  SELECT total_charge_g INTO v_charge FROM ctx;
  SELECT o.poured_g     INTO v_poured FROM out_calc o;
  IF v_poured > v_charge THEN
    RAISE EXCEPTION 'The castings use % kg but only % kg is being charged - the figures do not add up.',
      round((v_poured/1000.0)::numeric,3), round((v_charge/1000.0)::numeric,3);
  END IF;
END $$;

-- ================================================================== 1. CHARGE
DELETE FROM production_charges WHERE "productionRecordId" IN (SELECT rec_id FROM ctx);

INSERT INTO production_charges (id, "productionRecordId", "gradeId", form, weight, "fromHeel", "createdAt")
SELECT gen_random_uuid()::text, c.rec_id, c.charged_grade_id, 'INGOT', c.ingot_g, false, now()
FROM ctx c WHERE c.ingot_g > 0
UNION ALL
SELECT gen_random_uuid()::text, c.rec_id, c.charged_grade_id, 'RUNNER_RAISER', c.remelt_runner_g, false, now()
FROM ctx c WHERE c.remelt_runner_g > 0
UNION ALL
SELECT gen_random_uuid()::text, c.rec_id, c.charged_grade_id, 'INGOT', c.heel_in_g, true, now()
FROM ctx c WHERE c.heel_in_g > 0;

-- ============================================== 2. THE BATCH ROW (+ legacy mirrors)
UPDATE production_records r
SET "resultGradeId"        = c.result_grade_id,
    "ingotGrade"           = 'INGOT_' || c.result_alloy,
    "aluminumUsed"         = c.ingot_g,
    "aluminumUsedLM6"      = CASE WHEN c.charged_alloy = 'LM6'  THEN c.ingot_g ELSE 0 END,
    "aluminumUsedLM9"      = CASE WHEN c.charged_alloy = 'LM9'  THEN c.ingot_g ELSE 0 END,
    "aluminumUsedLM25"     = CASE WHEN c.charged_alloy = 'LM25' THEN c.ingot_g ELSE 0 END,
    "runnerRaiserScrapUsed"= c.remelt_runner_g,
    "spillageScrapUsed"    = 0,
    "rejectedPartScrapUsed"= 0,
    "totalScrapUsed"       = c.remelt_runner_g,
    "carriedInWeight"      = c.heel_in_g,
    -- everything charged, less everything poured into moulds
    "metalRemaining"       = c.total_charge_g - o.poured_g,
    "totalScrap"           = c.scrap_runner_g + c.scrap_rejected_g + c.scrap_spillage_g,
    efficiency             = CASE WHEN o.poured_g > 0 THEN (o.good_g / o.poured_g) * 100 ELSE 0 END,
    "updatedAt"            = now()
FROM ctx c, out_calc o
WHERE r.id = c.rec_id;

-- ============================ 3. INVENTORY: target movements minus what was logged
-- What this batch SHOULD have moved: the charge leaves its own alloy, the
-- scrap coming off arrives on the RESULT alloy.
CREATE TEMP TABLE target ON COMMIT DROP AS
SELECT t.type, min(t.grade_id) AS grade_id, min(t.form) AS form, SUM(t.amt) AS amt
FROM (
  SELECT 'INGOT_'         ||c.charged_alloy AS type, c.charged_grade_id AS grade_id, 'INGOT'         AS form, -c.ingot_g          AS amt FROM ctx c
  UNION ALL SELECT 'RUNNER_RAISER_'||c.charged_alloy, c.charged_grade_id, 'RUNNER_RAISER', -c.remelt_runner_g FROM ctx c
  UNION ALL SELECT 'RUNNER_RAISER_'||c.result_alloy,  c.result_grade_id,  'RUNNER_RAISER',  c.scrap_runner_g   FROM ctx c
  UNION ALL SELECT 'REJECTED_PART_'||c.result_alloy,  c.result_grade_id,  'REJECTED_PART',  c.scrap_rejected_g FROM ctx c
  UNION ALL SELECT 'SPILLAGE_'     ||c.result_alloy,  c.result_grade_id,  'SPILLAGE',       c.scrap_spillage_g FROM ctx c
) t
GROUP BY t.type;

-- What it HAS moved so far, from its own log trail
CREATE TEMP TABLE already ON COMMIT DROP AS
SELECT l.type, SUM(l.quantity) AS amt
FROM inventory_logs l JOIN ctx c ON c.rec_id = l."referenceId"
GROUP BY l.type;

-- The difference, which is all that needs applying
CREATE TEMP TABLE delta ON COMMIT DROP AS
SELECT COALESCE(t.type, a.type)                 AS type,
       COALESCE(t.grade_id, iv."gradeId")       AS grade_id,
       COALESCE(t.form, iv.form)                AS form,
       COALESCE(t.amt, 0) - COALESCE(a.amt, 0)  AS amt,
       COALESCE(iv.quantity, 0)                 AS before_g
FROM target t
FULL OUTER JOIN already a ON a.type = t.type
LEFT JOIN inventory iv ON iv.type = COALESCE(t.type, a.type)
WHERE COALESCE(t.amt, 0) - COALESCE(a.amt, 0) <> 0;

-- Refuse rather than drive a stock line negative
DO $$
DECLARE v_bad text;
BEGIN
  SELECT string_agg(format('%s: %s kg on hand, change %s kg', d.type,
                           round((d.before_g/1000.0)::numeric,3),
                           round((d.amt/1000.0)::numeric,3)), E'\n')
  INTO v_bad FROM delta d WHERE d.before_g + d.amt < 0;
  IF v_bad IS NOT NULL THEN
    RAISE EXCEPTION E'This correction would push stock below zero:\n%\nNothing has been changed.', v_bad;
  END IF;
END $$;

-- A stock line that does not exist yet
INSERT INTO inventory (id, type, "gradeId", form, quantity, "lastUpdated")
SELECT gen_random_uuid()::text, d.type, d.grade_id, d.form, 0, now()
FROM delta d
WHERE NOT EXISTS (SELECT 1 FROM inventory i WHERE i.type = d.type);

UPDATE inventory i
SET quantity = i.quantity + d.amt,
    "gradeId" = COALESCE(i."gradeId", d.grade_id),
    form      = COALESCE(i.form, d.form),
    "lastUpdated" = now()
FROM delta d
WHERE i.type = d.type;

-- One audit row per line, so the correction is on the record
INSERT INTO inventory_logs (id, type, "gradeId", form, action, quantity, "previousQty", "newQty",
                            reference, "referenceId", notes, "createdBy", "createdAt")
SELECT gen_random_uuid()::text, d.type, d.grade_id, d.form, 'ADJUST', d.amt,
       d.before_g, d.before_g + d.amt,
       'Production', c.rec_id,
       'Manual correction of batch ' || c.batch
         || ': charge restated as ' || round((c.ingot_g/1000.0)::numeric,2) || ' kg ' || c.charged_alloy
         || ' ingot + ' || round((c.remelt_runner_g/1000.0)::numeric,2) || ' kg ' || c.charged_alloy
         || ' runner/riser + ' || round((c.heel_in_g/1000.0)::numeric,2) || ' kg heel, result alloy '
         || c.result_alloy,
       c.user_id, now()
FROM delta d, ctx c;

COMMIT;
