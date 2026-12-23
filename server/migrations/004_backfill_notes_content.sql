-- Backfill notes.content from legacy notes.body for rows missed by migration 003.
-- Preserve all existing non-NULL content.
UPDATE notes SET content = body WHERE content IS NULL;
