-- Remote configuration: the portal queues a change of the clock settings, the clock fetches it with its next
-- check-in (signed with a per-device key, see src/device.ts) and reports the result.

ALTER TABLE devices
    ADD COLUMN remote_config        BOOLEAN NOT NULL DEFAULT FALSE, -- firmware supports remote configuration
    ADD COLUMN config_key           TEXT,                           -- signing key sent to the clock once (hex)
    ADD COLUMN config_pending       TEXT,                           -- JSON settings waiting for the clock
    ADD COLUMN config_rev           BIGINT NOT NULL DEFAULT 0,      -- revision of the newest queued change
    ADD COLUMN config_device_rev    BIGINT NOT NULL DEFAULT 0,      -- newest revision the clock reported as handled
    ADD COLUMN config_result        TEXT NOT NULL DEFAULT '',       -- "ok" or "error: ..." from the clock
    ADD COLUMN config_requested_at  BIGINT NOT NULL DEFAULT 0,      -- ms: change queued
    ADD COLUMN config_applied_at    BIGINT NOT NULL DEFAULT 0,      -- ms: clock reported the queued change handled
    ADD COLUMN config_reported_at   BIGINT NOT NULL DEFAULT 0,      -- ms: last check-in that carried the config
    ADD COLUMN config_wanted        BOOLEAN NOT NULL DEFAULT FALSE; -- ask the clock to send its config again

-- rows from before: the stored configuration came with some earlier check-in
UPDATE devices SET config_reported_at = last_seen WHERE config <> '{}';
