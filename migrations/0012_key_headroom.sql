-- Headroom: how many requests a key serves before it is hit (a 429 or a real
-- failure). Nothing here guesses a provider quota; it only measures runs that
-- already happened.
--
-- calls_since_hit counts calls a key served since its last hit. -1 means the
-- key is inside a hit episode (hit, not yet served a call since), so a key
-- that 429s five times in a row records one run, not four extra zeros.
-- Existing keys start at 0, so runs are measured from when this is applied.
ALTER TABLE api_keys ADD COLUMN calls_since_hit INTEGER NOT NULL DEFAULT 0;

-- One row per finished run: `run` calls served, then a hit of `kind`.
CREATE TABLE IF NOT EXISTS key_hits (
    id       INTEGER PRIMARY KEY AUTOINCREMENT,
    key_id   INTEGER NOT NULL,
    provider TEXT    NOT NULL,
    at       TEXT    NOT NULL,
    kind     TEXT    NOT NULL,  -- 'rate_limited' | 'failure'
    run      INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS key_hits_at ON key_hits (at DESC);
CREATE INDEX IF NOT EXISTS key_hits_key_at ON key_hits (key_id, at DESC);
