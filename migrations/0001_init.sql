-- GruClock-Web schema

-- One row per clock. The device key is bound on first contact (trust on first use).
CREATE TABLE devices (
    id            TEXT PRIMARY KEY,          -- e.g. "gc-a1b2c3" (from the chip id)
    key_hash      TEXT NOT NULL,             -- SHA-256 of the device key
    name          TEXT NOT NULL DEFAULT '',  -- set in the portal
    notes         TEXT NOT NULL DEFAULT '',
    mac           TEXT NOT NULL DEFAULT '',
    model         TEXT NOT NULL DEFAULT '',
    fw            TEXT NOT NULL DEFAULT '',
    ip            TEXT NOT NULL DEFAULT '',  -- address in the local network
    public_ip     TEXT NOT NULL DEFAULT '',  -- address the check-in came from
    ssid          TEXT NOT NULL DEFAULT '',
    rssi          INTEGER,
    uptime_s      INTEGER,
    free_heap     INTEGER,
    max_block     INTEGER,
    reset_reason  TEXT NOT NULL DEFAULT '',
    time_valid    INTEGER NOT NULL DEFAULT 0,
    boot_id       TEXT NOT NULL DEFAULT '',
    interval_s    INTEGER NOT NULL DEFAULT 300,
    config        TEXT NOT NULL DEFAULT '{}', -- JSON, without secrets
    first_seen    INTEGER NOT NULL,          -- unix ms
    last_seen     INTEGER NOT NULL,
    boot_seen     INTEGER NOT NULL DEFAULT 0, -- unix ms of the first check-in of the current boot
    checkins      INTEGER NOT NULL DEFAULT 0
);

-- Log lines streamed by the devices. (device_id, boot_id, seq) makes re-sent lines idempotent.
CREATE TABLE logs (
    id           INTEGER PRIMARY KEY AUTOINCREMENT,
    device_id    TEXT NOT NULL,
    boot_id      TEXT NOT NULL,
    seq          INTEGER NOT NULL,
    received_at  INTEGER NOT NULL,
    level        TEXT NOT NULL DEFAULT '',
    line         TEXT NOT NULL,
    UNIQUE (device_id, boot_id, seq)
);
CREATE INDEX logs_device ON logs (device_id, id);
CREATE INDEX logs_received ON logs (received_at);

-- Heartbeat history for trends (uptime, heap, signal)
CREATE TABLE checkins (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    device_id   TEXT NOT NULL,
    at          INTEGER NOT NULL,
    uptime_s    INTEGER,
    free_heap   INTEGER,
    rssi        INTEGER,
    ip          TEXT NOT NULL DEFAULT ''
);
CREATE INDEX checkins_device ON checkins (device_id, at);

-- Passkeys of the single portal user
CREATE TABLE credentials (
    id          TEXT PRIMARY KEY,            -- credential id (base64url)
    public_key  TEXT NOT NULL,               -- base64url COSE key
    counter     INTEGER NOT NULL DEFAULT 0,
    transports  TEXT NOT NULL DEFAULT '[]',
    name        TEXT NOT NULL DEFAULT '',
    created_at  INTEGER NOT NULL,
    last_used   INTEGER
);

-- One-time enrollment tokens: the initial token from the deployment and hand-over tokens
CREATE TABLE enroll_tokens (
    hash        TEXT PRIMARY KEY,            -- SHA-256 of the token
    kind        TEXT NOT NULL,               -- 'bootstrap' | 'handover'
    created_at  INTEGER NOT NULL,
    expires_at  INTEGER,                     -- NULL = no expiry (bootstrap)
    used_at     INTEGER
);

-- WebAuthn challenges (short-lived)
CREATE TABLE challenges (
    id          TEXT PRIMARY KEY,
    challenge   TEXT NOT NULL,
    purpose     TEXT NOT NULL,               -- 'register' | 'login'
    token_hash  TEXT,                        -- enrollment token used for this registration
    expires_at  INTEGER NOT NULL
);

CREATE TABLE sessions (
    hash          TEXT PRIMARY KEY,          -- SHA-256 of the session cookie
    credential_id TEXT,
    created_at    INTEGER NOT NULL,
    expires_at    INTEGER NOT NULL
);

-- Small key/value store (WebAuthn user handle etc.)
CREATE TABLE meta (
    key    TEXT PRIMARY KEY,
    value  TEXT NOT NULL
);
