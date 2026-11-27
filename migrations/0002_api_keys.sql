-- API keys for scripts and tools (e.g. an AI assistant doing fleet analysis).
-- A key opens the data API only (/api/admin/*), never passkey / key / hand-over management.
CREATE TABLE api_keys (
    id          TEXT PRIMARY KEY,
    name        TEXT NOT NULL,
    hash        TEXT NOT NULL UNIQUE,      -- SHA-256 of the key
    prefix      TEXT NOT NULL,             -- first characters, to recognise a key in the list
    scope       TEXT NOT NULL,             -- 'read' | 'write'
    created_at  INTEGER NOT NULL,
    last_used   INTEGER
);
