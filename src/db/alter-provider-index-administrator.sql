-- Adds the head of each agency to provider_index, and restarts the sync so existing rows get it
-- now instead of at the next weekly pass.
--
-- Run once against the remote DB, before deploying the Worker:
--   wrangler d1 execute launchcraft-db --remote --file=src/db/alter-provider-index-administrator.sql

ALTER TABLE provider_index ADD COLUMN administrator TEXT;

DELETE FROM launch_index_state WHERE key IN ('provider_offset', 'provider_last_full');
