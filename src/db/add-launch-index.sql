-- Searchable index of every LL2 launch, past and upcoming.
-- Separate from `launches` (which only holds launches we notify about) so the
-- notification poller and this index cannot affect each other.
--
-- Run once against the remote DB:
--   wrangler d1 execute launchcraft-db --remote --file=src/db/add-launch-index.sql

CREATE TABLE IF NOT EXISTS launch_index (
  id               TEXT PRIMARY KEY,      -- LL2 launch UUID (same id the app uses for launch detail)
  name             TEXT NOT NULL,         -- e.g. "Falcon 9 Block 5 | Starlink Group 6-1"
  slug             TEXT,
  mission_name     TEXT,
  mission_type     TEXT,                  -- e.g. "Resupply", "Communications"
  orbit            TEXT,                  -- e.g. "Low Earth Orbit"
  orbit_abbrev     TEXT,                  -- e.g. "LEO"
  rocket           TEXT,                  -- launcher configuration full name
  rocket_config_id INTEGER,
  rocket_family    TEXT,                  -- first LL2 family name, e.g. "Falcon"
  provider         TEXT,
  provider_abbrev  TEXT,
  provider_id      INTEGER,
  provider_type    TEXT,                  -- Government / Commercial / ...
  pad              TEXT,
  location         TEXT,                  -- pad location name
  location_id      INTEGER,
  country          TEXT,                  -- pad country
  t0               INTEGER,               -- unix NET; NULL if unknown
  status_id        INTEGER NOT NULL DEFAULT 1,  -- LL2 status: 1 Go, 2 TBD, 3 Success, 4 Failure, 5 Hold, 6 In Flight, 7 Partial Failure, 8 TBC
  status_abbrev    TEXT,
  image_url        TEXT,
  ll2_last_updated INTEGER,               -- LL2 last_updated as unix seconds
  indexed_at       INTEGER NOT NULL DEFAULT (unixepoch())
);

CREATE INDEX IF NOT EXISTS idx_launch_index_t0          ON launch_index(t0);
CREATE INDEX IF NOT EXISTS idx_launch_index_provider    ON launch_index(provider_id, t0);
CREATE INDEX IF NOT EXISTS idx_launch_index_rocket      ON launch_index(rocket_config_id, t0);
CREATE INDEX IF NOT EXISTS idx_launch_index_status      ON launch_index(status_id);
CREATE INDEX IF NOT EXISTS idx_launch_index_updated     ON launch_index(ll2_last_updated);

-- Full-text index. External-content: it stores only the search tokens and reads
-- the text back from launch_index, so rows are not duplicated.
-- prefix='2 3 4' makes type-ahead ("fal", "star") fast.
CREATE VIRTUAL TABLE IF NOT EXISTS launch_index_fts USING fts5(
  name, mission_name, mission_type, orbit, rocket, rocket_family, provider, provider_abbrev, pad, location, country,
  content='launch_index',
  content_rowid='rowid',
  tokenize='unicode61 remove_diacritics 2',
  prefix='2 3 4'
);

-- Keep the FTS table in sync. Upserts must use ON CONFLICT DO UPDATE (not
-- INSERT OR REPLACE) so the rowid stays stable and the UPDATE trigger fires.
CREATE TRIGGER IF NOT EXISTS launch_index_ai AFTER INSERT ON launch_index BEGIN
  INSERT INTO launch_index_fts(rowid, name, mission_name, mission_type, orbit, rocket, rocket_family, provider, provider_abbrev, pad, location, country)
  VALUES (new.rowid, new.name, new.mission_name, new.mission_type, new.orbit, new.rocket, new.rocket_family, new.provider, new.provider_abbrev, new.pad, new.location, new.country);
END;

CREATE TRIGGER IF NOT EXISTS launch_index_ad AFTER DELETE ON launch_index BEGIN
  INSERT INTO launch_index_fts(launch_index_fts, rowid, name, mission_name, mission_type, orbit, rocket, rocket_family, provider, provider_abbrev, pad, location, country)
  VALUES ('delete', old.rowid, old.name, old.mission_name, old.mission_type, old.orbit, old.rocket, old.rocket_family, old.provider, old.provider_abbrev, old.pad, old.location, old.country);
END;

CREATE TRIGGER IF NOT EXISTS launch_index_au AFTER UPDATE ON launch_index BEGIN
  INSERT INTO launch_index_fts(launch_index_fts, rowid, name, mission_name, mission_type, orbit, rocket, rocket_family, provider, provider_abbrev, pad, location, country)
  VALUES ('delete', old.rowid, old.name, old.mission_name, old.mission_type, old.orbit, old.rocket, old.rocket_family, old.provider, old.provider_abbrev, old.pad, old.location, old.country);
  INSERT INTO launch_index_fts(rowid, name, mission_name, mission_type, orbit, rocket, rocket_family, provider, provider_abbrev, pad, location, country)
  VALUES (new.rowid, new.name, new.mission_name, new.mission_type, new.orbit, new.rocket, new.rocket_family, new.provider, new.provider_abbrev, new.pad, new.location, new.country);
END;

-- Small key/value store for backfill + sync progress.
CREATE TABLE IF NOT EXISTS launch_index_state (
  key        TEXT PRIMARY KEY,
  value      TEXT,
  updated_at INTEGER NOT NULL DEFAULT (unixepoch())
);
