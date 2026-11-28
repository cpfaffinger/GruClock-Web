-- Fewer rows written per check-in (Workers/D1 free plan):
--  * log lines are stored as one row per check-in ("chunk") instead of one row per line, with a single index;
--    re-sent lines are skipped with the device's log_next instead of a UNIQUE index
--  * the check-in history (sparklines) lives as compact JSON in the device row instead of its own table
--  * warning counters live in the device row, so the device list does not have to scan the logs

CREATE TABLE log_chunks (
    id           INTEGER PRIMARY KEY,         -- no AUTOINCREMENT: saves the sqlite_sequence write per insert
    device_id    TEXT NOT NULL,
    boot_id      TEXT NOT NULL,
    first_seq    INTEGER NOT NULL,            -- sequence number of the first line within the boot
    n            INTEGER NOT NULL,            -- number of lines
    received_at  INTEGER NOT NULL,            -- unix ms
    level        TEXT NOT NULL DEFAULT '',    -- highest level in the chunk: '', DEBUG, INFO, WARN, ERROR
    lines        TEXT NOT NULL                -- the lines, separated by "\n"
);
CREATE INDEX log_chunks_device ON log_chunks (device_id, id);

INSERT INTO log_chunks (device_id, boot_id, first_seq, n, received_at, level, lines)
    SELECT device_id, boot_id, seq, 1, received_at, level, line FROM logs ORDER BY id;

ALTER TABLE devices ADD COLUMN log_next INTEGER NOT NULL DEFAULT 0;          -- next expected seq of boot_id
ALTER TABLE devices ADD COLUMN last_warning INTEGER NOT NULL DEFAULT 0;      -- unix ms of the last WARN/ERROR line
ALTER TABLE devices ADD COLUMN warn_window_start INTEGER NOT NULL DEFAULT 0; -- start of the current 24 h window
ALTER TABLE devices ADD COLUMN warn_window_count INTEGER NOT NULL DEFAULT 0; -- WARN/ERROR lines in that window
ALTER TABLE devices ADD COLUMN history TEXT NOT NULL DEFAULT '[]';           -- [[unix s, free_heap, rssi, uptime_s], ...]

UPDATE devices SET
    log_next = COALESCE((SELECT MAX(seq) + 1 FROM logs l WHERE l.device_id = devices.id AND l.boot_id = devices.boot_id), 0),
    last_warning = COALESCE((SELECT MAX(received_at) FROM logs l WHERE l.device_id = devices.id AND l.level IN ('WARN', 'ERROR')), 0),
    history = COALESCE((
        SELECT json_group_array(json_array(at / 1000, free_heap, rssi, uptime_s))
        FROM (SELECT at, free_heap, rssi, uptime_s FROM checkins c
              WHERE c.device_id = devices.id AND c.at > (CAST(strftime('%s', 'now') AS INTEGER) - 172800) * 1000
              ORDER BY at)
    ), '[]');

DROP TABLE logs;
DROP TABLE checkins;
