// SPDX-License-Identifier: GPL-3.0-or-later
// Clock settings the portal may change on a device: the fields of the clock's POST /api/v1/clock/config, with the
// same rules as the firmware (GruApi.cpp applyClockConfig). Wi-Fi, the API token and the portal URL are not
// changeable from here. The clock checks everything again and reports an error instead of applying a bad value.

import { HttpError } from "./util";

/** largest change the firmware accepts (bytes of the JSON text) */
export const MAX_CHANGE_BYTES = 1024;

const PAGE_COUNT = 3;
const POSIX_TZ_RE = /^[A-Za-z0-9+\-,./:<>]{1,63}$/;
const HOST_RE = /^[A-Za-z0-9.-]{1,63}$/;
const COLOR_RE = /^#[0-9A-Fa-f]{6}$/;
const DATETIME_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/;
// eslint-disable-next-line no-control-regex
const CONTROL_RE = /[\u0000-\u001f\u007f]/;

export type ClockSettings = Record<string, unknown>;

function bad(message: string): never {
    throw new HttpError(400, message);
}

function int(value: unknown, min: number, max: number, field: string): number {
    if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
        bad(`${field}: whole number ${min}..${max}`);
    }
    return value;
}

function bool(value: unknown, field: string): boolean {
    if (typeof value !== "boolean") {
        bad(`${field}: true or false`);
    }
    return value;
}

function str(value: unknown, field: string): string {
    if (typeof value !== "string") {
        bad(`${field}: text expected`);
    }
    return value;
}

function validDate(text: string): boolean {
    const m = DATETIME_RE.exec(text);
    if (!m) {
        return false;
    }
    const [year, month, day, hour, minute] = m.slice(1).map(Number);
    const days = new Date(Date.UTC(year, month, 0)).getUTCDate();
    return year >= 2000 && year <= 2199 && month >= 1 && month <= 12 && day >= 1 && day <= days && hour <= 23 &&
        minute <= 59;
}

const RULES: Record<string, (value: unknown) => unknown> = {
    tz_name: (v) => {
        const s = str(v, "tz_name");
        return Buffer.byteLength(s) <= 40 && !CONTROL_RE.test(s) ? s : bad("tz_name: max 40 bytes");
    },
    timezone: (v) => (POSIX_TZ_RE.test(str(v, "timezone")) ? v : bad("timezone: invalid POSIX TZ string")),
    ntp_server: (v) => (HOST_RE.test(str(v, "ntp_server")) ? v : bad("ntp_server: invalid host name")),
    ntp_server2: (v) => {
        const s = str(v, "ntp_server2");
        return s === "" || HOST_RE.test(s) ? s : bad("ntp_server2: invalid host name");
    },
    pages: (v) => int(v, 1, 7, "pages"),
    page_durations: (v) => {
        if (!Array.isArray(v) || v.length !== PAGE_COUNT) {
            bad("page_durations: array of 3 numbers (clock, date, countdown)");
        }
        return v.map((d, i) => int(d, 3, 3600, `page_durations[${i}]`));
    },
    clock_show_seconds: (v) => bool(v, "clock_show_seconds"),
    clock_blink_colon: (v) => bool(v, "clock_blink_colon"),
    clock_seconds_bar: (v) => bool(v, "clock_seconds_bar"),
    color_rotate_seconds: (v) => int(v, 2, 3600, "color_rotate_seconds"),
    colors: (v) => {
        if (!Array.isArray(v) || v.length !== PAGE_COUNT) {
            bad("colors: array of 3 {mode, color} (clock, date, countdown)");
        }
        return v.map((entry: unknown, i) => {
            const e = (entry ?? {}) as Record<string, unknown>;
            const color = str(e.color, `colors[${i}].color`);
            if (!COLOR_RE.test(color)) {
                bad(`colors[${i}].color: #RRGGBB`);
            }
            return { mode: int(e.mode, 0, 2, `colors[${i}].mode`), color: color.toUpperCase() };
        });
    },
    countdown_target: (v) => {
        const s = str(v, "countdown_target");
        return s === "" || validDate(s) ? s : bad("countdown_target: YYYY-MM-DDTHH:MM (2000..2199) or empty");
    },
    countdown_title: (v) => {
        const s = str(v, "countdown_title");
        return Buffer.byteLength(s) <= 24 && !CONTROL_RE.test(s) ? s : bad("countdown_title: max 24 bytes");
    },
};

export const CHANGEABLE = Object.keys(RULES);

/** Check a partial set of clock settings; throws HttpError(400) with the first problem. */
export function validateClockSettings(input: unknown): ClockSettings {
    if (input === null || typeof input !== "object" || Array.isArray(input)) {
        bad("expected an object with clock settings");
    }
    const out: ClockSettings = {};
    for (const [key, value] of Object.entries(input as Record<string, unknown>)) {
        const rule = RULES[key];
        if (!rule) {
            bad(`${key}: cannot be changed from the portal (allowed: ${CHANGEABLE.join(", ")})`);
        }
        out[key] = rule(value);
    }
    if (Object.keys(out).length === 0) {
        bad("no settings given");
    }
    return out;
}
