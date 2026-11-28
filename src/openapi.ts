// SPDX-License-Identifier: GPL-3.0-or-later
// OpenAPI 3.1 description of the data API (served at /api/openapi.json).

const errorResponse = {
    description: "Error",
    content: {
        "application/json": {
            schema: { type: "object", properties: { ok: { const: false }, error: { type: "string" } } },
        },
    },
};

const device = {
    type: "object",
    properties: {
        id: { type: "string", example: "gc-179f08", description: "gc- + ESP8266 chip id" },
        name: { type: "string" },
        notes: { type: "string" },
        mac: { type: "string" },
        model: { type: "string" },
        fw: { type: "string", example: "gruclock-v1.0.0-3-gacb5" },
        ip: { type: "string", description: "address in the local network" },
        public_ip: { type: "string", description: "address the check-in came from" },
        ssid: { type: "string" },
        rssi: { type: ["integer", "null"], description: "dBm" },
        uptime_s: { type: ["integer", "null"] },
        free_heap: { type: ["integer", "null"], description: "bytes" },
        max_block: { type: ["integer", "null"], description: "largest free heap block, bytes" },
        reset_reason: { type: "string" },
        time_valid: { type: "integer", enum: [0, 1] },
        interval_s: { type: "integer" },
        first_seen: { type: "integer", description: "unix ms" },
        last_seen: { type: "integer", description: "unix ms" },
        boot_seen: { type: "integer", description: "unix ms of the first check-in of the current boot" },
        checkins: { type: "integer" },
        last_warning: { type: "integer", description: "unix ms of the last WARN/ERROR line, 0 = none" },
    },
};

const logLine = {
    type: "object",
    properties: {
        id: {
            type: "integer",
            description: "cursor for paging: id of the stored chunk (the lines of one check-in share it)",
        },
        device_id: { type: "string" },
        boot_id: { type: "string" },
        seq: { type: "integer", description: "sequence number within the boot" },
        received_at: { type: "integer", description: "unix ms" },
        level: { type: "string", enum: ["", "DEBUG", "INFO", "WARN", "ERROR"] },
        line: { type: "string", example: "[09:20:24](INFO)::ClockPages: Clock pages started" },
    },
};

const idParam = { name: "id", in: "path", required: true, schema: { type: "string" }, example: "gc-179f08" };

export function openApiSpec(origin: string, version: string) {
    return {
        openapi: "3.1.0",
        info: {
            title: "GruClock-Web API",
            version,
            description:
                "Fleet data of GruClock clocks. Authenticate with an API key created in the portal " +
                "(Zugang → API-Schlüssel): `Authorization: Bearer gck_...`. Read-only keys can use all GET " +
                "endpoints; PATCH/DELETE need a read + write key. Passkeys, API keys and hand-over codes can only " +
                "be managed in the portal with a passkey.",
            license: { name: "GPL-3.0-or-later" },
        },
        servers: [{ url: origin }],
        components: {
            securitySchemes: { apiKey: { type: "http", scheme: "bearer", description: "gck_... key" } },
            schemas: { Device: device, LogLine: logLine },
        },
        security: [{ apiKey: [] }],
        paths: {
            "/api/admin/stats": {
                get: {
                    summary:
                        "Fleet summary: device count, online, warnings 24 h, expected check-ins per day, firmware " +
                        "versions, reset reasons, log chunks of the last 24 h by their highest level",
                    responses: { "200": { description: "Summary" }, "401": errorResponse },
                },
            },
            "/api/admin/devices": {
                get: {
                    summary: "All devices, most recently seen first",
                    responses: {
                        "200": {
                            description: "Devices",
                            content: {
                                "application/json": {
                                    schema: {
                                        type: "object",
                                        properties: {
                                            devices: {
                                                type: "array",
                                                items: {
                                                    allOf: [
                                                        { $ref: "#/components/schemas/Device" },
                                                        { type: "object", properties: { warnings_24h: { type: "integer" } } },
                                                    ],
                                                },
                                            },
                                            now: { type: "integer" },
                                        },
                                    },
                                },
                            },
                        },
                        "401": errorResponse,
                    },
                },
            },
            "/api/admin/devices/{id}": {
                parameters: [idParam],
                get: {
                    summary: "One device with its configuration (without secrets) and 48 h check-in history",
                    responses: { "200": { description: "Device" }, "404": errorResponse },
                },
                patch: {
                    summary: "Set name and/or notes (read + write key)",
                    requestBody: {
                        content: {
                            "application/json": {
                                schema: { type: "object", properties: { name: { type: "string" }, notes: { type: "string" } } },
                            },
                        },
                    },
                    responses: { "200": { description: "Saved" }, "403": errorResponse, "404": errorResponse },
                },
                delete: {
                    summary: "Remove the device and its logs; it registers again with its next check-in (read + write key)",
                    responses: { "200": { description: "Removed" }, "403": errorResponse },
                },
            },
            "/api/admin/devices/{id}/logs": {
                parameters: [idParam],
                get: {
                    summary: "Log lines of a device (newest page by default, oldest first within the page)",
                    parameters: [
                        {
                            name: "limit",
                            in: "query",
                            schema: { type: "integer", default: 300, maximum: 500 },
                            description: "number of chunks (check-ins with log lines), each with one or more lines",
                        },
                        { name: "before", in: "query", schema: { type: "integer" }, description: "older lines than this id" },
                        { name: "after", in: "query", schema: { type: "integer" }, description: "newer lines than this id (follow)" },
                    ],
                    responses: {
                        "200": {
                            description: "Lines",
                            content: {
                                "application/json": {
                                    schema: {
                                        type: "object",
                                        properties: { logs: { type: "array", items: { $ref: "#/components/schemas/LogLine" } } },
                                    },
                                },
                            },
                        },
                    },
                },
            },
            "/api/admin/devices/{id}/logs.txt": {
                parameters: [idParam],
                get: { summary: "Whole log of a device as text", responses: { "200": { description: "text/plain" } } },
            },
            "/api/admin/logs": {
                get: {
                    summary: "Search the logs of all devices",
                    parameters: [
                        { name: "q", in: "query", schema: { type: "string" }, description: "substring" },
                        { name: "level", in: "query", schema: { type: "string", enum: ["INFO", "WARN", "ERROR"] }, description: "WARN = warnings and errors" },
                        { name: "device", in: "query", schema: { type: "string" } },
                        { name: "limit", in: "query", schema: { type: "integer", default: 200, maximum: 1000 } },
                    ],
                    responses: { "200": { description: "Lines, newest first" } },
                },
            },
            "/api/v1/device/checkin": {
                post: {
                    summary: "Device check-in (used by the clocks, open, HTTP allowed)",
                    security: [],
                    responses: { "200": { description: "Accepted, with the intervals the device should use" } },
                },
            },
        },
    };
}
