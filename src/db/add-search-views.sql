-- Free-tier metering for launch search: which launches a user has opened from search results.
-- A launch counts once per user, so reopening the same result is free.
--
-- Run once against the remote DB:
--   wrangler d1 execute launchcraft-db --remote --file=src/db/add-search-views.sql

CREATE TABLE IF NOT EXISTS search_views (
  user_id    TEXT NOT NULL,
  launch_id  TEXT NOT NULL,
  viewed_at  INTEGER NOT NULL DEFAULT (unixepoch()),
  PRIMARY KEY (user_id, launch_id)
);
