-- Locate: the portal can make a clock show its locate screen (like the UID light of a server).

ALTER TABLE devices
    ADD COLUMN locate_until BIGINT NOT NULL DEFAULT 0, -- ms: the portal wants the clock to locate until then
    ADD COLUMN locate_s     INTEGER;                   -- seconds left as reported by the clock, NULL = cannot locate
