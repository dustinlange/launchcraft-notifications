-- Migration: per-device APNs environment.
-- Run with: wrangler d1 execute launchcraft-db --remote --file=src/db/alter-user-devices-apns-env.sql
-- NULL = unknown (older app versions) -> the worker falls back to the APNS_ENV secret.
ALTER TABLE user_devices ADD COLUMN apns_env TEXT;  -- 'sandbox' | 'production' | NULL
