-- Which fettling process is the one that decides whether a casting is good.
--
-- Decoring is the usual answer: until the core sand is knocked out nobody can
-- see whether the casting is sound, and it cannot be weighed honestly either.
-- So when a part is decored, the rejected-part weight is the fettling shop's
-- figure. A part with no such step is judged at the furnace, and the
-- production manager enters the weight with the castings count.
--
-- Additive and defaulted: every existing process keeps behaving exactly as it
-- did (nothing judges rejects until somebody ticks it in Settings), so this
-- cannot change or lose a single row of production data.
ALTER TABLE "activity_types"
  ADD COLUMN IF NOT EXISTS "judgesRejects" BOOLEAN NOT NULL DEFAULT false;
