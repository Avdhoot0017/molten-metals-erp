-- ============================================================================
-- Correct batch 26K07.
--
--   charged   120.00 kg ingot
-- + re-melt   108.00 kg runner/riser scrap
-- + heel       29.05 kg carried over from 26K06
-- = charge    257.05 kg
--
--   15 poured, 14 good, 1 rejected   (part 4.20 kg finished / 11.00 kg pouring)
--   good castings      58.80 kg   (14 x 4.20)
--   runner/riser out   95.20 kg   (14 x 6.80)   <- was given as 95.02, digits swapped
--   rejected out       11.00 kg   (1 x 11.00)
--   poured            165.00 kg
--   left in furnace    92.05 kg
--   metal loss          0.00 kg   - the batch closes exactly
--
-- Run with DBeaver "Execute script" (Alt+X), NOT Ctrl+Enter.
-- All inside BEGIN/COMMIT - it either all lands or none of it does.
-- ============================================================================

BEGIN;

-- ======================== THE CHARGE =======================================
-- One row per material that went into the furnace.
-- >>> CONFIRM THE ALLOY NAMES. The weights are from your message; the alloys
-- >>> are my best reading and I could not check them against your data.
CREATE TEMP TABLE charge_lines (alloy text, form text, weight float8, from_heel boolean)
  ON COMMIT DROP;
INSERT INTO charge_lines VALUES
  ('LM9', 'INGOT',          120000, false),  -- 120.00 kg fresh ingot   <<< CONFIRM ALLOY
  ('LM6', 'RUNNER_RAISER',  108000, false),  -- 108.00 kg re-melted     <<< CONFIRM ALLOY + FORM
  ('LM6', 'INGOT',           29050, true);   --  29.05 kg heel from 26K06 (LM6 - verified)

-- ======================== EVERYTHING ELSE ==================================
CREATE TEMP TABLE fix ON COMMIT DROP AS
SELECT '26K07'::text    AS batch,
       '26K06'::text    AS heel_from_batch,
       'LM6'::text      AS result_alloy,         -- <<< CONFIRM: what it came out as
        95200::float8   AS scrap_runner_out_g,   --  95.20 kg runner/riser generated
        11000::float8   AS scrap_rejected_out_g, --  11.00 kg rejected castings
            0::float8   AS scrap_spillage_out_g, --   0.00 kg spillage
        92050::float8   AS heel_left_g,          --  92.05 kg left in the furnace
        58800::float8   AS expect_good_g,        --  58.80 kg good, as a cross-check
       165000::float8   AS expect_poured_g;      -- 165.00 kg poured, as a cross-check

-- ---------------------------------------------------------- resolve and refuse early
CREATE TEMP TABLE ctx ON COMMIT DROP AS
SELECT r.id            AS rec_id,
       r."createdBy"   AS user_id,
       r."carriedFromId" AS heel_src_id,
       gout.id         AS result_grade_id,
       f.*,
       (SELECT SUM(weight) FROM charge_lines)                               AS total_charge_g,
       (SELECT COALESCE(SUM(weight),0) FROM charge_lines WHERE NOT from_heel AND form='INGOT') AS ingot_g,
       (SELECT COALESCE(SUM(weight),0) FROM charge_lines WHERE from_heel)    AS heel_in_g,
       (f.scrap_runner_out_g + f.scrap_rejected_out_g + f.scrap_spillage_out_g) AS total_scrap_out_g
FROM fix f
JOIN production_records r  ON r."batchNumber" = f.batch
JOIN alloy_grades     gout ON gout.name = f.result_alloy;

DO $$
DECLARE v_missing text;
BEGIN
  IF (SELECT count(*) FROM ctx) <> 1 THEN
    RAISE EXCEPTION 'Expected exactly one batch and the result alloy to resolve, got % row(s).',
      (SELECT count(*) FROM ctx);
  END IF;
  SELECT string_agg(DISTINCT cl.alloy, ', ') INTO v_missing
  FROM charge_lines cl WHERE NOT EXISTS (SELECT 1 FROM alloy_grades g WHERE g.name = cl.alloy);
  IF v_missing IS NOT NULL THEN
    RAISE EXCEPTION 'These alloys are not in alloy_grades: %', v_missing;
  END IF;
END $$;

-- -------------------------------------------- the heel must match its source batch
DO $$
DECLARE v_src text; v_src_left float8; v_src_alloy text; v_heel float8; v_heel_alloy text; v_want_src text;
BEGIN
  SELECT c.heel_from_batch, c.heel_in_g INTO v_want_src, v_heel FROM ctx c;
  SELECT cl.alloy INTO v_heel_alloy FROM charge_lines cl WHERE cl.from_heel LIMIT 1;
  SELECT src."batchNumber", src."metalRemaining", COALESCE(g.name, src."ingotGrade")
    INTO v_src, v_src_left, v_src_alloy
  FROM ctx c JOIN production_records src ON src.id = c.heel_src_id
  LEFT JOIN alloy_grades g ON g.id = src."resultGradeId";

  IF v_src IS NULL THEN
    RAISE EXCEPTION 'This batch is not linked to a source batch, so it cannot carry a heel. Expected %.', v_want_src;
  END IF;
  IF v_src <> v_want_src THEN
    RAISE EXCEPTION 'The heel is linked to batch %, not % as stated.', v_src, v_want_src;
  END IF;
  IF abs(COALESCE(v_src_left,-1) - v_heel) > 0.5 THEN
    RAISE EXCEPTION 'Batch % left % kg in the furnace, but this batch is being given % kg. Correct % first.',
      v_src, round((v_src_left/1000.0)::numeric,3), round((v_heel/1000.0)::numeric,3), v_src;
  END IF;
  IF v_src_alloy <> v_heel_alloy THEN
    RAISE EXCEPTION 'Batch % came out as %, but the heel line here says %.', v_src, v_src_alloy, v_heel_alloy;
  END IF;
  RAISE NOTICE 'heel: % kg of % carried in from % - agrees with that batch',
    round((v_heel/1000.0)::numeric,3), v_heel_alloy, v_src;
END $$;

-- ------------------------------------- what the CURRENT part weights produce
CREATE TEMP TABLE out_calc ON COMMIT DROP AS
SELECT
  COALESCE(SUM(i."quantityProduced" * COALESCE(pt."pouringWeight", pt."weightPerPiece")), 0) AS poured_g,
  COALESCE(SUM(LEAST(i."goodParts", i."quantityProduced") * pt."weightPerPiece"), 0)         AS good_g,
  COALESCE(SUM(LEAST(i."goodParts", i."quantityProduced")
               * GREATEST(COALESCE(pt."pouringWeight",pt."weightPerPiece") - pt."weightPerPiece",0)),0) AS gating_g,
  COALESCE(SUM((i."quantityProduced" - LEAST(i."goodParts", i."quantityProduced"))
               * COALESCE(pt."pouringWeight",pt."weightPerPiece")),0)                        AS rej_g,
  string_agg(pt."partCode"||': finished '||round((pt."weightPerPiece"/1000.0)::numeric,3)
             ||' kg, pouring '||COALESCE(round((pt."pouringWeight"/1000.0)::numeric,3)::text,'NOT SET')
             ||' kg, '||i."quantityProduced"||' poured / '||i."goodParts"||' good', '; ')     AS detail
FROM production_items i
JOIN parts pt ON pt.id = i."partId"
JOIN ctx c ON c.rec_id = i."productionRecordId";

DO $$
DECLARE v_good float8; v_poured float8; v_wg float8; v_wp float8; v_detail text;
BEGIN
  SELECT o.good_g, o.poured_g, o.detail INTO v_good, v_poured, v_detail FROM out_calc o;
  SELECT c.expect_good_g, c.expect_poured_g INTO v_wg, v_wp FROM ctx c;
  IF abs(v_good - v_wg) > 1 OR abs(v_poured - v_wp) > 1 THEN
    RAISE EXCEPTION E'The recorded castings do not give the expected weights.\n  good: expected % kg, parts give % kg\n  poured: expected % kg, parts give % kg\n  %\nFix the piece counts or the part weight first, then re-run this.',
      round((v_wg/1000.0)::numeric,3), round((v_good/1000.0)::numeric,3),
      round((v_wp/1000.0)::numeric,3), round((v_poured/1000.0)::numeric,3), v_detail;
  END IF;
END $$;

-- Good + gating + rejected must equal what was poured
DO $$
DECLARE v_poured float8; v_sum float8;
BEGIN
  SELECT o.poured_g INTO v_poured FROM out_calc o;
  SELECT o.good_g + c.scrap_runner_out_g + c.scrap_rejected_out_g INTO v_sum FROM out_calc o, ctx c;
  IF abs(v_poured - v_sum) > 1 THEN
    RAISE EXCEPTION 'Good + runner/riser + rejected = % kg but the parts say % kg was poured.',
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
    RAISE EXCEPTION 'Metal left in the furnace (% kg) exceeds the charge less what was poured (% kg).',
      round((v_heel/1000.0)::numeric,3), round(((v_charge-v_poured)/1000.0)::numeric,3);
  END IF;
  RAISE NOTICE 'charge % kg | poured % kg | heel left % kg | metal loss (dross) % kg',
    round((v_charge/1000.0)::numeric,3), round((v_poured/1000.0)::numeric,3),
    round((v_heel/1000.0)::numeric,3), round(((v_charge-v_poured-v_heel)/1000.0)::numeric,3);
END $$;

-- ================================================================== 1. CHARGE
DELETE FROM production_charges WHERE "productionRecordId" IN (SELECT rec_id FROM ctx);

INSERT INTO production_charges (id, "productionRecordId", "gradeId", form, weight, "fromHeel", "createdAt")
SELECT gen_random_uuid()::text, c.rec_id, g.id, cl.form, cl.weight, cl.from_heel, now()
FROM charge_lines cl JOIN alloy_grades g ON g.name = cl.alloy, ctx c
WHERE cl.weight > 0;

-- ============================================ 2. THE BATCH ROW (+ legacy mirrors)
UPDATE production_records r
SET "resultGradeId"         = c.result_grade_id,
    "ingotGrade"            = 'INGOT_' || c.result_alloy,
    "aluminumUsed"          = c.ingot_g,
    "aluminumUsedLM6"       = (SELECT COALESCE(SUM(weight),0) FROM charge_lines WHERE NOT from_heel AND form='INGOT' AND alloy='LM6'),
    "aluminumUsedLM9"       = (SELECT COALESCE(SUM(weight),0) FROM charge_lines WHERE NOT from_heel AND form='INGOT' AND alloy='LM9'),
    "aluminumUsedLM25"      = (SELECT COALESCE(SUM(weight),0) FROM charge_lines WHERE NOT from_heel AND form='INGOT' AND alloy='LM25'),
    "runnerRaiserScrapUsed" = (SELECT COALESCE(SUM(weight),0) FROM charge_lines WHERE NOT from_heel AND form='RUNNER_RAISER'),
    "spillageScrapUsed"     = (SELECT COALESCE(SUM(weight),0) FROM charge_lines WHERE NOT from_heel AND form='SPILLAGE'),
    "rejectedPartScrapUsed" = (SELECT COALESCE(SUM(weight),0) FROM charge_lines WHERE NOT from_heel AND form='REJECTED_PART'),
    "totalScrapUsed"        = (SELECT COALESCE(SUM(weight),0) FROM charge_lines WHERE NOT from_heel AND form <> 'INGOT'),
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
  -- every non-heel charge line leaves its own stock line
  SELECT cl.form||'_'||cl.alloy AS type, g.id AS grade_id, cl.form AS form, -cl.weight AS amt
  FROM charge_lines cl JOIN alloy_grades g ON g.name = cl.alloy
  WHERE NOT cl.from_heel
  -- the scrap coming off arrives on the RESULT alloy
  UNION ALL SELECT 'RUNNER_RAISER_'||c.result_alloy, c.result_grade_id, 'RUNNER_RAISER', c.scrap_runner_out_g   FROM ctx c
  UNION ALL SELECT 'REJECTED_PART_'||c.result_alloy, c.result_grade_id, 'REJECTED_PART', c.scrap_rejected_out_g FROM ctx c
  UNION ALL SELECT 'SPILLAGE_'     ||c.result_alloy, c.result_grade_id, 'SPILLAGE',      c.scrap_spillage_out_g FROM ctx c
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
FROM delta d WHERE NOT EXISTS (SELECT 1 FROM inventory i WHERE i.type = d.type);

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
       'Manual correction of batch ' || c.batch
         || ': charge restated as ' || (SELECT string_agg(round((cl.weight/1000.0)::numeric,2)||' kg '||cl.alloy||' '||cl.form
                                                          ||CASE WHEN cl.from_heel THEN ' (heel)' ELSE '' END, ' + ')
                                        FROM charge_lines cl)
         || ', result alloy ' || c.result_alloy
         || ', good ' || round((o.good_g/1000.0)::numeric,2) || ' kg, heel left '
         || round((c.heel_left_g/1000.0)::numeric,2) || ' kg',
       c.user_id, now()
FROM delta d, ctx c, out_calc o;

COMMIT;
