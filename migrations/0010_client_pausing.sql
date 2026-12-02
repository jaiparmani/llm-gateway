-- Run once against an already-deployed database:
--
--   wrangler d1 execute llm-gateway --remote --file=migrations/0010_client_pausing.sql
--
-- A paused client keeps its token and history but is refused (403
-- client_paused) on every inference endpoint until resumed. NULL = serving,
-- which is the truthful state for every existing client.

ALTER TABLE clients ADD COLUMN paused_at TEXT;
