-- Every LL2 agency, for provider search. Separate from launch_index so providers without an
-- indexed launch are found too, and so each one has its country and logos.
--
-- Run once against the remote DB:
--   wrangler d1 execute launchcraft-db --remote --file=src/db/add-provider-index.sql

CREATE TABLE IF NOT EXISTS provider_index (
  id              INTEGER PRIMARY KEY,   -- LL2 agency id
  name            TEXT NOT NULL,
  abbrev          TEXT,
  type            TEXT,                  -- Government / Commercial / ...
  country         TEXT,                  -- country names, comma separated
  logo_url        TEXT,
  social_logo_url TEXT,                  -- square logo, when LL2 has one
  administrator   TEXT,                  -- head of the agency, with title: "CEO: Elon Musk"
  indexed_at      INTEGER NOT NULL DEFAULT (unixepoch())
);
