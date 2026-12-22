-- Migration: astronaut location for feed templates ('iss' | 'tiangong' | 'free_flying', NULL = all)
-- Run with: wrangler d1 execute launchcraft-db --remote --file=src/db/alter-feed-templates-v7.sql
-- Templates with a location are only returned to apps that send ?astronautLocations=1.

ALTER TABLE feed_templates ADD COLUMN astronaut_location TEXT;
