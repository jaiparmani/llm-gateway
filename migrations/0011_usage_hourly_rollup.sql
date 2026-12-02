-- Run once against an already-deployed database, BEFORE deploying the code
-- that writes to usage_hourly:
--
--   wrangler d1 execute llm-gateway --remote --file=migrations/0011_usage_hourly_rollup.sql
--
-- Moves every analytics view off the raw per-call ledger onto an hourly
-- rollup, so the console's reads stay a few hundred rows however much traffic
-- there is — the fix for exhausting D1's free 5M rows/day read quota.

-- One row per (hour, client, provider, key, model): the running totals every
-- analytics view reads (summary, reliability, cost, dashboard windows,
-- limits). Upserted in the same batch as each usage row. Reading a week of
-- this is a few hundred rows however busy the gateway is, where the raw
-- ledger is one row per call. WITHOUT ROWID so the table itself is ordered by
-- hour and a window is a range read with no secondary index to write.
-- provider '' / key_id 0 / model '' mean "none" (a request that never reached
-- a key), since NULLs make a poor primary key.
CREATE TABLE IF NOT EXISTS usage_hourly (
    hour             TEXT    NOT NULL,           -- "2026-12-02T18", UTC
    client           TEXT    NOT NULL,
    provider         TEXT    NOT NULL DEFAULT '',
    key_id           INTEGER NOT NULL DEFAULT 0,
    model            TEXT    NOT NULL DEFAULT '',
    key_masked       TEXT,
    calls            INTEGER NOT NULL DEFAULT 0,
    ok               INTEGER NOT NULL DEFAULT 0,
    input_tokens     INTEGER NOT NULL DEFAULT 0,
    output_tokens    INTEGER NOT NULL DEFAULT 0,
    attempt_calls    INTEGER NOT NULL DEFAULT 0, -- calls with a known key_attempts
    attempt_ok       INTEGER NOT NULL DEFAULT 0,
    first_attempt_ok INTEGER NOT NULL DEFAULT 0,
    needed_retry     INTEGER NOT NULL DEFAULT 0,
    retry_rescued    INTEGER NOT NULL DEFAULT 0,
    attempts_sum     INTEGER NOT NULL DEFAULT 0,
    latency_sum      INTEGER NOT NULL DEFAULT 0,
    latency_n        INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (hour, client, provider, key_id, model)
) WITHOUT ROWID;

-- Backfill from whatever the ledger still holds (pruned to 30 days first, so
-- this is one bounded read). INSERT OR IGNORE so a re-run is harmless.
DELETE FROM usage WHERE at < strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-30 days');

INSERT OR IGNORE INTO usage_hourly (hour, client, provider, key_id, model, key_masked, calls, ok,
                                    input_tokens, output_tokens, attempt_calls, attempt_ok, first_attempt_ok,
                                    needed_retry, retry_rescued, attempts_sum, latency_sum, latency_n)
SELECT substr(at, 1, 13), client, COALESCE(provider, ''), COALESCE(key_id, 0), COALESCE(model, ''), MAX(key_masked),
       COUNT(*), SUM(ok), COALESCE(SUM(input_tokens), 0), COALESCE(SUM(output_tokens), 0),
       SUM(CASE WHEN key_attempts IS NOT NULL THEN 1 ELSE 0 END),
       SUM(CASE WHEN key_attempts IS NOT NULL AND ok = 1 THEN 1 ELSE 0 END),
       SUM(CASE WHEN key_attempts = 1 AND ok = 1 THEN 1 ELSE 0 END),
       SUM(CASE WHEN key_attempts > 1 THEN 1 ELSE 0 END),
       SUM(CASE WHEN key_attempts > 1 AND ok = 1 THEN 1 ELSE 0 END),
       COALESCE(SUM(key_attempts), 0),
       COALESCE(SUM(latency_ms), 0),
       SUM(CASE WHEN latency_ms IS NOT NULL THEN 1 ELSE 0 END)
  FROM usage
 GROUP BY 1, 2, 3, 4, 5;

-- Indexes nothing needs any more; each one was an extra written row per call.
DROP INDEX IF EXISTS usage_provider_at;
DROP INDEX IF EXISTS usage_ok_at;
DROP INDEX IF EXISTS usage_error_code_at;
