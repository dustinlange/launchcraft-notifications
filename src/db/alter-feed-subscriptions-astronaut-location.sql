-- Migration: location filter for astronaut feed subscriptions.
-- Run with: wrangler d1 execute launchcraft-db --remote --file=src/db/alter-feed-subscriptions-astronaut-location.sql
-- NULL = all locations (and every subscription from older app versions).
ALTER TABLE feed_subscriptions ADD COLUMN astronaut_location TEXT;  -- 'iss' | 'tiangong' | 'free_flying' | NULL
