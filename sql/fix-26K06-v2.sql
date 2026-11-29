-- ============================================================================
-- Correct batch 26K06  (revision 2 - restated output after the part weight change)
--
--   charged   130.00 kg LM9 ingot
-- + re-melt    30.00 kg LM9 runner/riser
-- + heel       89.50 kg LM9 from 26K05
-- = charge    249.50 kg
--
--   result alloy LM6
--
--   good castings      67.20 kg   (16 x 4.20)
--   runner/riser out  108.80 kg   (16 x (11.00 - 4.20))
--   rejected out       44.00 kg   (4 x 11.00)
--   poured            220.00 kg
--   left in furnace    29.05 kg   as reported by the operator
--   metal loss          0.45 kg   dross (249.50 - 220.00 - 29.05)
--
-- Run with DBeaver "Execute script" (Alt+X), NOT Ctrl+Enter.
-- All inside BEGIN/COMMIT - it either all lands or none of it does.
-- ============================================================================

BEGIN;

-- ---------------------------------------------------------------- the figures
-- THE ONLY PLACE TO EDIT. Weights in GRAMS.
CREATE TEMP TABLE fix ON COMMIT DROP AS
SELECT '26K06'::text    AS batch,
       'LM9'::text      AS charged_alloy,
       'LM6'::text      AS result_alloy,
       130000::float8   AS ingot_g,              -- 130.00 kg fresh ingot
        30000::float8   AS remelt_runner_g,      --  30.00 kg runner/riser re-melted
        89500::float8   AS heel_in_g,            --  89.50 kg carried in from 26K05
       108800::float8   AS scrap_runner_out_g,   -- 108.80 kg runner/riser generated
        44000::float8   AS scrap_rejected_out_g, --  44.00 kg rejected castings
            0::float8   AS scrap_spillage_out_g, --   0.00 kg spillage
        29050::float8   AS heel_left_g,          --  29.05 kg left in the furnace
                                                 --  <-- set 29500 to close the
                                                 --      balance to exactly zero
        67200::float8   AS expect_good_g;        --  67.20 kg good castings, as a
                                                 --      cross-check on part weights

-- ------------------------------------------------------- resolve ids, refuse early
CREATE TEMP TABLE ctx ON COMMIT DROP AS
SELECT r.id          AS rec_id,
       r."createdBy" AS user_id,
       gin.id        AS charged_grade_id,
       gout.id       AS result_grade_id,
       f.*,
       (f.ingot_g + f.remelt_runner_g + f.heel_in_g) AS total_charge_g,
       (f.scrap_runner_out_g + f.scrap_rejected_out_g + f.scrap_spillage_out_g) AS total_scrap_out_g
FROM fix f
JOIN production_records r   ON r."batchNumber" = f.batch
JOIN alloy_grades      gin  ON gin.name  = f.charged_alloy
JOIN alloy_grades      gout ON gout.name = f.result_alloy;

DO $$
BEGIN
  IF (SELECT count(*) FROM ctx) <> 1 THEN
    RAISE EXCEPTION 'Expected exactly one batch and both alloys to resolve, got % row(s).',
      (SELECT count(*) FROM ctx);
  END IF;
END $$;

-- ------------------------------------- what the CURRENT part weights produce
CREATE TEMP TABLE out_calc ON COMMIT DROP AS
SELECT
  COALESCE(SUM(i."quantityProduced" * COALESCE(pt."pouringWeight", pt."weightPerPiece")), 0) AS poured_g,
  COALESCE(SUM(LEAST(i."goodParts", i."quantityProduced") * pt."weightPerPiece"), 0)         AS good_g,
  string_agg(pt."partCode"||': finished '||round((pt."weightPerPiece"/1000.0)::numeric,3)
             ||' kg, pouring '||COALESCE(round((pt."pouringWeight"/1000.0)::numeric,3)::text,'NOT SET')
             ||' kg, '||i."quantityProduced"||' poured / '||i."goodParts"||' good', '; ')     AS detail
FROM production_items i
JOIN parts pt ON pt.id = i."partId"
JOIN ctx c ON c.rec_id = i."productionRecordId";

-- The part weights must be the NEW ones, or every figure below is wrong
DO $$
DECLARE v_good float8; v_want float8; v_detail text;
BEGIN
  SELECT o.good_g, o.detail INTO v_good, v_detail FROM out_calc o;
  SELECT expect_good_g INTO v_want FROM ctx;
  IF abs(v_good - v_want) > 1 THEN
    RAISE EXCEPTION E'The part weights do not give the expected good castings.\n  expected % kg, the parts give % kg\n  %\nUpdate the part weight first, then re-run this.',
      round((v_want/1000.0)::numeric,3), round((v_good/1000.0)::numeric,3), v_detail;
  END IF;
END $$;

-- Good + gating + rejected must equal what was poured
DO $$
DECLARE v_poured float8; v_sum float8;
BEGIN
  SELECT o.poured_g INTO v_poured FROM out_calc o;
  SELECT o.good_g + c.scrap_runner_out_g + c.scrap_rejected_out_g
    INTO v_sum FROM out_calc o, ctx c;
  IF abs(v_poured - v_sum) > 1 THEN
    RAISE EXCEPTION 'Good castings + runner/riser + rejected = % kg, but the parts say % kg was poured. The scrap figures do not match the part weights.',
      round((v_sum/1000.0)::numeric,3), round((v_poured/1000.0)::numeric,3);
  END IF;
END $$;

-- The furnace cannot hold back more than was left over
DO $$
DECLARE v_charge float8; v_poured float8; v_heel float8;
BEGIN
  SELECT c.total_charge_g, c.heel_left_g INTO v_charge, v_heel FROM ctx c;
  SELECT o.poured_g INTO v_poured FROM out_calc o;
  IF v_heel > v_charge - v_poured + 1 THEN
    RAISE EXCEPTION 'Metal left in the furnace (% kg) is more than the charge less what was poured (% kg).',
      round((v_heel/1000.0)::numeric,3), round(((v_charge-v_poured)/1000.0)::numeric,3);
  END IF;
  RAISE NOTICE 'charge % kg | poured % kg | heel left % kg | metal loss (dross) % kg',
    round((v_charge/1000.0)::numeric,3), round((v_poured/1000.0)::numeric,3),
    round((v_heel/1000.0)::numeric,3),
    round(((v_charge - v_poured - v_heel)/1000.0)::numeric,3);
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

-- ============================================ 2. THE BATCH ROW (+ legacy mirrors)
UPDATE production_records r
SET "resultGradeId"         = c.result_grade_id,
    "ingotGrade"            = 'INGOT_' || c.result_alloy,
    "aluminumUsed"          = c.ingot_g,
    "aluminumUsedLM6"       = CASE WHEN c.charged_alloy = 'LM6'  THEN c.ingot_g ELSE 0 END,
    "aluminumUsedLM9"       = CASE WHEN c.charged_alloy = 'LM9'  THEN c.ingot_g ELSE 0 END,
    "aluminumUsedLM25"      = CASE WHEN c.charged_alloy = 'LM25' THEN c.ingot_g ELSE 0 END,
    "runnerRaiserScrapUsed" = c.remelt_runner_g,
    "spillageScrapUsed"     = 0,
    "rejectedPartScrapUsed" = 0,
    "totalScrapUsed"        = c.remelt_runner_g,
    "carriedInWeight"       = c.heel_in_g,
    "runnerRaiserScrap"     = c.scrap_runner_out_g,
    "rejectedPartScrap"     = c.scrap_rejected_out_g,
    "spillageScrap"         = c.scrap_spillage_out_g,
    "totalScrap"            = c.total_scrap_out_g,
    "metalRemaining"        = c.heel_left_g,
    efficiency              = CASE WHEN o.poured_g > 0 THEN (o.good_g / o.poured_g) * 100 ELSE 0 END,
    "updatedAt"             = now()
FROM ctx c, out_calc o
WHERE r.id = c.rec_id;

-- ============================ 3. INVENTORY: target movements minus what was logged
CREATE TEMP TABLE target ON COMMIT DROP AS
SELECT t.type, min(t.grade_id) AS grade_id, min(t.form) AS form, SUM(t.amt) AS amt
FROM (
  SELECT 'INGOT_'||c.charged_alloy AS type, c.charged_grade_id AS grade_id, 'INGOT' AS form, -c.ingot_g AS amt FROM ctx c
  UNION ALL SELECT 'RUNNER_RAISER_'||c.charged_alloy, c.charged_grade_id, 'RUNNER_RAISER', -c.remelt_runner_g FROM ctx c
  UNION ALL SELECT 'RUNNER_RAISER_'||c.result_alloy,  c.result_grade_id,  'RUNNER_RAISER',  c.scrap_runner_out_g   FROM ctx c
  UNION ALL SELECT 'REJECTED_PART_'||c.result_alloy,  c.result_grade_id,  'REJECTED_PART',  c.scrap_rejected_out_g FROM ctx c
  UNION ALL SELECT 'SPILLAGE_'     ||c.result_alloy,  c.result_grade_id,  'SPILLAGE',       c.scrap_spillage_out_g FROM ctx c
) t
GROUP BY t.type;

CREATE TEMP TABLE already ON COMMIT DROP AS
SELECT l.type, SUM(l.quantity) AS amt
FROM inventory_logs l JOIN ctx c ON c.rec_id = l."referenceId"
GROUP BY l.type;

CREATE TEMP TABLE delta ON COMMIT DROP AS
SELECT COALESCE(t.type, a.type)                AS type,
       COALESCE(t.grade_id, iv."gradeId")      AS grade_id,
       COALESCE(t.form, iv.form)               AS form,
       COALESCE(t.amt, 0) - COALESCE(a.amt, 0) AS amt,
       COALESCE(iv.quantity, 0)                AS before_g
FROM target t
FULL OUTER JOIN already a ON a.type = t.type
LEFT JOIN inventory iv ON iv.type = COALESCE(t.type, a.type)
WHERE COALESCE(t.amt, 0) - COALESCE(a.amt, 0) <> 0;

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

INSERT INTO inventory (id, type, "gradeId", form, quantity, "lastUpdated")
SELECT gen_random_uuid()::text, d.type, d.grade_id, d.form, 0, now()
FROM delta d
WHERE NOT EXISTS (SELECT 1 FROM inventory i WHERE i.type = d.type);

UPDATE inventory i
SET quantity      = i.quantity + d.amt,
    "gradeId"     = COALESCE(i."gradeId", d.grade_id),
    form          = COALESCE(i.form, d.form),
    "lastUpdated" = now()
FROM delta d
WHERE i.type = d.type;

INSERT INTO inventory_logs (id, type, "gradeId", form, action, quantity, "previousQty", "newQty",
                            reference, "referenceId", notes, "createdBy", "createdAt")
SELECT gen_random_uuid()::text, d.type, d.grade_id, d.form, 'ADJUST', d.amt,
       d.before_g, d.before_g + d.amt,
       'Production', c.rec_id,
       'Manual correction (rev 2) of batch ' || c.batch
         || ': output restated after part weight change - good '
         || round((o.good_g/1000.0)::numeric,2) || ' kg, runner/riser '
         || round((c.scrap_runner_out_g/1000.0)::numeric,2) || ' kg, rejected '
         || round((c.scrap_rejected_out_g/1000.0)::numeric,2) || ' kg, heel left '
         || round((c.heel_left_g/1000.0)::numeric,2) || ' kg of ' || c.result_alloy,
       c.user_id, now()
FROM delta d, ctx c, out_calc o;

COMMIT;
