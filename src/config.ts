// SPDX-License-Identifier: GPL-3.0-or-later
// Settings from the environment (.env of the docker compose project). Defaults are sized for a small fleet.

import type { Database } from "./db";
import type { Assets, Env } from "./util";

export const DEFAULTS = {
    RP_ID: "localhost",
    ORIGIN: "http://localhost:3000",
    RP_NAME: "GruClock Fleet",
    // check-in interval the devices are told to use (seconds); INFO log lines and queued configuration changes
    // ride along with it
    CHECKIN_INTERVAL_S: "60",
    // earliest extra check-in when a warning or error is waiting to be sent (seconds)
    LOG_INTERVAL_S: "15",
    // log retention by severity (highest level of a chunk = the lines of one check-in)
    LOG_RETENTION_INFO_DAYS: "7",
    LOG_RETENTION_WARN_DAYS: "30",
    LOG_RETENTION_ERROR_DAYS: "90",
    LOG_MAX_CHUNKS_PER_DEVICE: "3000",
    // sparkline history in the device row: one point per 5 min at most, 48 h
    HISTORY_STEP_S: "300",
    HISTORY_HOURS: "48",
    // protection of the open device endpoint
    MAX_DEVICES: "500",
};

type Settings = Omit<Env, "DB" | "ASSETS">;

export function loadEnv(db: Database, assets: Assets, source: Record<string, string | undefined> = process.env): Env {
    const settings = {} as Settings;
    for (const [key, fallback] of Object.entries(DEFAULTS) as [keyof Settings, string][]) {
        const value = source[key];
        settings[key] = value !== undefined && value.trim() !== "" ? value.trim() : fallback;
    }
    settings.ORIGIN = settings.ORIGIN.replace(/\/+$/, "");
    return { ...settings, DB: db, ASSETS: assets };
}
