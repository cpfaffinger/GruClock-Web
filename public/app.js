// SPDX-License-Identifier: GPL-3.0-or-later
// GruClock-Web portal UI (no build step, no external dependencies)

const app = document.getElementById("app");
const nav = document.getElementById("nav");
let refreshTimer = null;

// ---------- helpers ----------

function h(tag, attrs = {}, ...children) {
    const el = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) {
        if (v === null || v === undefined || v === false) continue;
        if (k === "class") el.className = v;
        else if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
        else if (k === "text") el.textContent = v;
        else el.setAttribute(k, v === true ? "" : v);
    }
    for (const c of children.flat()) {
        if (c === null || c === undefined || c === false) continue;
        el.append(c instanceof Node ? c : document.createTextNode(String(c)));
    }
    return el;
}

async function api(path, { method = "GET", body } = {}) {
    const res = await fetch(path, {
        method,
        headers: { "X-GruClock": "1", ...(body !== undefined ? { "Content-Type": "application/json" } : {}) },
        body: body !== undefined ? JSON.stringify(body) : undefined,
        credentials: "same-origin",
    });
    let data = null;
    try {
        data = await res.json();
    } catch {
        data = null;
    }
    if (!res.ok) {
        const err = new Error((data && data.error) || `HTTP ${res.status}`);
        err.status = res.status;
        throw err;
    }
    return data;
}

const b64urlToBuf = (s) => {
    const b64 = s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4);
    return Uint8Array.from(atob(b64), (c) => c.charCodeAt(0)).buffer;
};
const bufToB64url = (buf) =>
    btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

function fmtAgo(ms) {
    if (!ms) return "nie";
    const s = Math.max(0, Math.round((Date.now() - ms) / 1000));
    if (s < 60) return `vor ${s} s`;
    if (s < 3600) return `vor ${Math.round(s / 60)} min`;
    if (s < 86400) return `vor ${Math.round(s / 3600)} h`;
    return `vor ${Math.round(s / 86400)} d`;
}
const fmtDate = (ms) => (ms ? new Date(ms).toLocaleString("de-AT") : "–");
function fmtUptime(s) {
    if (s === null || s === undefined) return "–";
    const d = Math.floor(s / 86400), hh = Math.floor((s % 86400) / 3600), mm = Math.floor((s % 3600) / 60);
    return d > 0 ? `${d} d ${hh} h` : hh > 0 ? `${hh} h ${mm} min` : `${mm} min`;
}
const fmtBytes = (n) => (n === null || n === undefined ? "–" : `${(n / 1024).toFixed(1)} KB`);

function online(device) {
    const grace = Math.max(device.interval_s || 300, 60) * 2.5 * 1000;
    return Date.now() - device.last_seen < grace;
}

function notice(msg, kind = "error") {
    return h("p", { class: `notice ${kind}`, role: kind === "error" ? "alert" : "status" }, msg);
}

function setView(...nodes) {
    clearInterval(refreshTimer);
    refreshTimer = null;
    app.replaceChildren(...nodes);
}

// Auto refresh only while the tab is visible: no load from tabs nobody looks at.
function autoRefresh(fn, ms) {
    refreshTimer = setInterval(() => {
        if (!document.hidden) fn().catch(() => {});
    }, ms);
}

// ---------- WebAuthn ----------

async function createPasskey(options) {
    const publicKey = {
        ...options,
        challenge: b64urlToBuf(options.challenge),
        user: { ...options.user, id: b64urlToBuf(options.user.id) },
        excludeCredentials: (options.excludeCredentials || []).map((c) => ({ ...c, id: b64urlToBuf(c.id) })),
    };
    const cred = await navigator.credentials.create({ publicKey });
    const r = cred.response;
    return {
        id: cred.id,
        rawId: bufToB64url(cred.rawId),
        type: cred.type,
        clientExtensionResults: cred.getClientExtensionResults(),
        authenticatorAttachment: cred.authenticatorAttachment ?? undefined,
        response: {
            clientDataJSON: bufToB64url(r.clientDataJSON),
            attestationObject: bufToB64url(r.attestationObject),
            transports: typeof r.getTransports === "function" ? r.getTransports() : [],
        },
    };
}

async function getPasskey(options) {
    const publicKey = {
        ...options,
        challenge: b64urlToBuf(options.challenge),
        allowCredentials: (options.allowCredentials || []).map((c) => ({ ...c, id: b64urlToBuf(c.id) })),
    };
    const cred = await navigator.credentials.get({ publicKey });
    const r = cred.response;
    return {
        id: cred.id,
        rawId: bufToB64url(cred.rawId),
        type: cred.type,
        clientExtensionResults: cred.getClientExtensionResults(),
        authenticatorAttachment: cred.authenticatorAttachment ?? undefined,
        response: {
            clientDataJSON: bufToB64url(r.clientDataJSON),
            authenticatorData: bufToB64url(r.authenticatorData),
            signature: bufToB64url(r.signature),
            userHandle: r.userHandle ? bufToB64url(r.userHandle) : undefined,
        },
    };
}

function defaultPasskeyName() {
    const ua = navigator.userAgent;
    const os = /iPhone/.test(ua) ? "iPhone" : /iPad/.test(ua) ? "iPad" : /Android/.test(ua) ? "Android"
        : /Mac/.test(ua) ? "Mac" : /Windows/.test(ua) ? "Windows" : /Linux/.test(ua) ? "Linux" : "Gerät";
    return `${os} (${new Date().toLocaleDateString("de-AT")})`;
}

async function registerPasskey(token, name) {
    const { challengeId, options } = await api("/api/auth/register/options", { method: "POST", body: { token } });
    const response = await createPasskey(options);
    await api("/api/auth/register/verify", { method: "POST", body: { challengeId, response, name } });
}

// ---------- views: login / enroll ----------

function viewLogin(status, message) {
    nav.hidden = true;
    const msg = h("div");
    if (message) msg.append(message);
    const btn = h("button", { class: "primary big" }, "Mit Passkey anmelden");
    btn.addEventListener("click", async () => {
        btn.disabled = true;
        msg.replaceChildren();
        try {
            const { challengeId, options } = await api("/api/auth/login/options", { method: "POST", body: {} });
            const response = await getPasskey(options);
            await api("/api/auth/login/verify", { method: "POST", body: { challengeId, response } });
            location.hash = "#/";
            route();
        } catch (e) {
            msg.append(notice(e.name === "NotAllowedError" ? "Anmeldung abgebrochen." : e.message));
        } finally {
            btn.disabled = false;
        }
    });
    setView(
        h("section", { class: "card narrow" },
            h("h1", {}, "Anmelden"),
            status.passkeys === 0
                ? h("p", {}, "Noch kein Passkey eingerichtet. Richte zuerst einen mit dem Token aus der Installation ein.")
                : h("p", { class: "muted" }, "Die Anmeldung erfolgt nur mit einem Passkey (Face ID, Touch ID, Windows Hello, Sicherheitsschlüssel)."),
            status.passkeys > 0 ? btn : null,
            msg,
            h("hr"),
            h("p", { class: "muted" }, "Neues Gerät ohne Passkey? Mit einem Einrichtungs- oder Übergabe-Code einen Passkey anlegen:"),
            h("a", { class: "button", href: "#enroll" }, "Passkey mit Code einrichten"),
        ),
    );
}

function viewEnroll(prefill) {
    nav.hidden = true;
    const token = h("input", { id: "token", autocomplete: "one-time-code", placeholder: "XXXX-XXXX-…", value: prefill || "", spellcheck: "false" });
    const name = h("input", { id: "pkname", value: defaultPasskeyName(), maxlength: "64" });
    const msg = h("div");
    const btn = h("button", { class: "primary big", type: "submit" }, "Passkey anlegen");
    const form = h("form", { class: "stack" },
        h("label", { for: "token" }, "Einrichtungs- oder Übergabe-Code"), token,
        h("label", { for: "pkname" }, "Name dieses Passkeys"), name,
        btn, msg);
    form.addEventListener("submit", async (ev) => {
        ev.preventDefault();
        btn.disabled = true;
        msg.replaceChildren();
        try {
            await registerPasskey(token.value.trim(), name.value.trim());
            history.replaceState(null, "", "/#/");
            route();
        } catch (e) {
            msg.append(notice(e.name === "NotAllowedError" ? "Vorgang abgebrochen." : e.message));
        } finally {
            btn.disabled = false;
        }
    });
    setView(h("section", { class: "card narrow" },
        h("h1", {}, "Passkey einrichten"),
        h("p", { class: "muted" }, "Der Code gilt genau einmal. Danach meldest du dich auf diesem Gerät mit dem Passkey an."),
        form,
        h("p", {}, h("a", { href: "#/" }, "Zurück zur Anmeldung"))));
    if (!prefill) token.focus();
}

// ---------- views: fleet ----------

async function viewDevices() {
    const table = h("tbody");
    const summary = h("p", { class: "muted" });
    const wrap = h("section", {},
        h("div", { class: "row between" }, h("h1", {}, "Geräte"), summary),
        h("div", { class: "table-wrap" },
            h("table", { class: "devices" },
                h("thead", {}, h("tr", {},
                    h("th", {}, ""), h("th", {}, "Gerät"), h("th", {}, "Firmware"), h("th", {}, "IP"),
                    h("th", {}, "WLAN"), h("th", {}, "Uptime"), h("th", {}, "Heap"), h("th", {}, "Warn 24 h"),
                    h("th", {}, "Zuletzt"))),
                table)));
    setView(wrap);

    // one set of small charts per device, kept across refreshes
    const minis = new Map();
    const miniCharts = (id) => {
        if (!minis.has(id)) {
            minis.set(id, {
                rssi: historyChart("WLAN-Signal", "rssi", (v) => `${v} dBm`, () => ({ unit: 1, suffix: "dBm" }), { mini: true }),
                uptime_s: historyChart("Uptime", "uptime_s", fmtUptime, () => ({ unit: 60, suffix: "min" }), { mini: true }),
                free_heap: historyChart("Heap frei", "free_heap", fmtBytes, () => ({ unit: 1024, suffix: "KB" }), { mini: true }),
            });
        }
        return minis.get(id);
    };

    async function load() {
        const { devices, now } = await api("/api/admin/devices");
        // the rows share time window and value range per column, so they can be compared at a glance
        const histories = new Map(devices.map((d) => [d.id,
            (d.history || []).map(([at, free_heap, rssi, uptime_s]) => ({ at, free_heap, rssi, uptime_s }))]));
        const all = [...histories.values()].flat();
        const range = (key) => {
            const vs = all.map((p) => p[key]).filter((v) => typeof v === "number");
            return { from: now - 48 * 3600 * 1000, to: now, min: key === "uptime_s" ? 0 : Math.min(...vs), max: Math.max(...vs) };
        };
        const views = { rssi: range("rssi"), uptime_s: range("uptime_s"), free_heap: range("free_heap") };
        const cell = (d, key, text) => {
            const chart = miniCharts(d.id)[key];
            return h("td", { class: "with-chart" }, text, chart.el);
        };
        const up = devices.filter(online).length;
        summary.textContent = `${devices.length} Geräte · ${up} online`;
        if (devices.length === 0) {
            table.replaceChildren(h("tr", {}, h("td", { colspan: "9", class: "muted" },
                "Noch keine Uhr hat sich gemeldet. Trage auf der Uhr unter „Call-Home“ diese Adresse ein: ",
                h("code", {}, `${location.origin}`))));
            return;
        }
        table.replaceChildren(...devices.map((d) => h("tr", { class: "click", onclick: () => (location.hash = `#/device/${d.id}`) },
            h("td", {}, h("span", { class: `dot ${online(d) ? "on" : "off"}`, title: online(d) ? "online" : "offline" })),
            h("td", {}, h("a", { href: `#/device/${d.id}` }, d.name || d.id),
                d.config_pending_set ? h("span", { class: "badge", title: "Konfigurationsänderung wartet auf die Uhr" }, "Änderung offen") : null,
                locating(d) ? h("span", { class: "badge locate", title: "Die Uhr zeigt ihren Locate-Bildschirm" }, "leuchtet") : null,
                d.name ? h("div", { class: "muted small" }, d.id) : null),
            h("td", { class: "mono small" }, d.fw || "–"),
            h("td", { class: "mono small" }, d.ip || "–", h("div", { class: "muted small" }, d.public_ip || "")),
            cell(d, "rssi", h("div", {}, d.ssid || "–", d.rssi !== null ? h("span", { class: "muted small" }, ` ${d.rssi} dBm`) : null)),
            cell(d, "uptime_s", h("div", {}, fmtUptime(d.uptime_s))),
            cell(d, "free_heap", h("div", {}, fmtBytes(d.free_heap))),
            h("td", {}, d.warnings_24h > 0 ? h("span", { class: "badge warn" }, d.warnings_24h) : "0"),
            h("td", { title: fmtDate(d.last_seen) }, fmtAgo(d.last_seen)),
        )));
        for (const d of devices) {
            const charts = miniCharts(d.id);
            for (const key of Object.keys(charts)) charts[key].update(histories.get(d.id), views[key]);
        }
    }
    await load();
    autoRefresh(load, 30000);
}

// ---------- history charts ----------

const SVG_NS = "http://www.w3.org/2000/svg";
const WEEKDAYS = ["So", "Mo", "Di", "Mi", "Do", "Fr", "Sa"];
const pad2 = (n) => String(n).padStart(2, "0");
const fmtClock = (ms) => { const d = new Date(ms); return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`; };
const fmtWhen = (ms) => { const d = new Date(ms); return `${WEEKDAYS[d.getDay()]} ${d.getDate()}.${d.getMonth() + 1}., ${fmtClock(ms)}`; };

function svgEl(tag, attrs = {}) {
    const el = document.createElementNS(SVG_NS, tag);
    for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, String(v));
    return el;
}

/** round tick values: about `count` steps of 1, 2, 2.5 or 5 x 10^n covering [min, max] */
function niceTicks(min, max, count = 3) {
    if (min === max) { min -= 1; max += 1; }
    const raw = (max - min) / count;
    const mag = 10 ** Math.floor(Math.log10(raw));
    const step = [1, 2, 2.5, 5, 10].map((m) => m * mag).find((s) => s >= raw);
    const lo = Math.floor(min / step) * step, hi = Math.ceil(max / step) * step;
    const ticks = [];
    for (let v = lo; v <= hi + step / 2; v += step) ticks.push(Number(v.toFixed(6)));
    return ticks;
}

/**
 * Line chart of one value over time (48 h of check-in history): y axis with units, time axis (weekday at
 * midnight), gaps where the clock did not report, crosshair + tooltip on hover and keyboard (arrow keys).
 * `fmt` formats the exact value in the tooltip. `axis(max)` returns the axis unit for the value range:
 * {unit, suffix} - ticks are round numbers in that unit (KB, hours, days), not in raw bytes or seconds.
 */
function historyChart(label, key, fmt, axis, { mini = false } = {}) {
    const H = mini ? 30 : 110;
    const M = mini ? { top: 4, right: 4, bottom: 4, left: 4 } : { top: 8, right: 10, bottom: 20, left: 58 };
    const title = h("strong", {}, label);
    const current = h("span", { class: "muted" });
    const plot = h("div", { class: mini ? "chart-plot mini" : "chart-plot" });
    const tip = h("div", { class: "chart-tip", role: "status" });
    const wrap = mini ? plot : h("div", { class: "chart" }, h("div", { class: "small" }, title, current), plot);
    let points = [];
    let lastWidth = 0;
    let view = {}; // mini: {from, to, min, max} shared by all rows, so the rows compare

    function render() {
        const width = plot.clientWidth;
        lastWidth = width;
        plot.replaceChildren();
        if (width === 0) return; // not on screen yet: the resize observer renders it
        if (points.length < 2) {
            if (!mini) plot.append(h("div", { class: "muted small" }, "zu wenig Daten"));
            return;
        }
        const t0 = view.from ?? points[0].at, t1 = view.to ?? points[points.length - 1].at;
        const values = points.map((p) => p.v);
        const { unit, suffix } = axis(Math.max(...values.map(Math.abs)));
        const ticks = mini ? [] : niceTicks(Math.min(...values) / unit, Math.max(...values) / unit).map((t) => t * unit);
        let y0 = mini ? (view.min ?? Math.min(...values)) : ticks[0];
        let y1 = mini ? (view.max ?? Math.max(...values)) : ticks[ticks.length - 1];
        if (y0 === y1) { y0 -= 1; y1 += 1; }
        const iw = width - M.left - M.right, ih = H - M.top - M.bottom;
        const x = (t) => M.left + ((t - t0) / Math.max(t1 - t0, 1)) * iw;
        const y = (v) => M.top + ih - ((v - y0) / (y1 - y0)) * ih;

        const svg = svgEl("svg", { width, height: H, viewBox: `0 0 ${width} ${H}`, class: "chart-svg", tabindex: mini ? -1 : 0,
            "aria-label": `${label}, Verlauf ${fmtWhen(t0)} bis ${fmtWhen(t1)}` });
        // y axis: gridlines + labels
        for (const v of ticks) {
            svg.append(svgEl("line", { x1: M.left, x2: width - M.right, y1: y(v), y2: y(v), class: "chart-grid" }));
            const t = svgEl("text", { x: M.left - 6, y: y(v) + 4, "text-anchor": "end", class: "chart-label" });
            t.textContent = `${Number((v / unit).toFixed(2))} ${suffix}`;
            svg.append(t);
        }
        // time axis: every 6 h (12 h when narrow), the weekday at midnight
        const stepH = iw < 420 ? 12 : 6;
        const first = new Date(t0);
        first.setMinutes(0, 0, 0);
        while (first.getTime() < t0 || first.getHours() % stepH !== 0) first.setHours(first.getHours() + 1);
        for (let t = first.getTime(); !mini && t <= t1; t += stepH * 3600 * 1000) {
            const d = new Date(t);
            const lbl = svgEl("text", { x: x(t), y: H - 5, "text-anchor": "middle", class: "chart-label" });
            lbl.textContent = d.getHours() === 0 ? WEEKDAYS[d.getDay()] : fmtClock(t);
            svg.append(svgEl("line", { x1: x(t), x2: x(t), y1: M.top + ih, y2: M.top + ih + 3, class: "chart-grid" }), lbl);
        }
        // the line, broken where the clock did not report for a while
        const gaps = points.slice(1).map((p, i) => p.at - points[i].at).sort((a, b) => a - b);
        const maxGap = Math.max(3 * (gaps[Math.floor(gaps.length / 2)] || 0), 20 * 60 * 1000);
        let d = "";
        points.forEach((p, i) => {
            const jump = i === 0 || p.at - points[i - 1].at > maxGap;
            d += `${jump ? "M" : "L"}${x(p.at).toFixed(1)},${y(p.v).toFixed(1)}`;
        });
        svg.append(svgEl("path", { d, class: "chart-line" }));

        // hover layer: crosshair snaps to the nearest check-in
        const cross = svgEl("line", { y1: M.top, y2: M.top + ih, class: "chart-cross" });
        const dot = svgEl("circle", { r: mini ? 3 : 4, class: "chart-dot" });
        const hover = svgEl("g", { class: "chart-hover" });
        hover.append(cross, dot);
        hover.setAttribute("visibility", "hidden");
        const hit = svgEl("rect", { x: M.left, y: 0, width: iw, height: H, class: "chart-hit" });
        svg.append(hover, hit);
        let idx = points.length - 1;
        function show(i) {
            idx = Math.max(0, Math.min(points.length - 1, i));
            const p = points[idx], px = x(p.at), py = y(p.v);
            cross.setAttribute("x1", px); cross.setAttribute("x2", px);
            dot.setAttribute("cx", px); dot.setAttribute("cy", py);
            hover.setAttribute("visibility", "visible");
            tip.replaceChildren(h("strong", {}, fmt(p.v)), h("span", { class: "muted" }, mini ? `${label} · ${fmtWhen(p.at)}` : fmtWhen(p.at)));
            tip.hidden = false;
            const tw = tip.offsetWidth;
            tip.style.transform = `translate(${Math.round(Math.min(Math.max(px - tw / 2, 0), width - tw))}px, 0)`;
        }
        function hide() { hover.setAttribute("visibility", "hidden"); tip.hidden = true; }
        function nearest(clientX) {
            const t = t0 + ((clientX - svg.getBoundingClientRect().left - M.left) / iw) * (t1 - t0);
            let lo = 0, hi = points.length - 1;
            while (hi - lo > 1) { const mid = (lo + hi) >> 1; if (points[mid].at < t) lo = mid; else hi = mid; }
            return t - points[lo].at <= points[hi].at - t ? lo : hi;
        }
        hit.addEventListener("pointermove", (e) => show(nearest(e.clientX)));
        hit.addEventListener("pointerdown", (e) => show(nearest(e.clientX)));
        hit.addEventListener("pointerleave", hide);
        svg.addEventListener("focus", () => show(idx));
        svg.addEventListener("blur", hide);
        svg.addEventListener("keydown", (e) => {
            const move = { ArrowLeft: -1, ArrowRight: 1, Home: -Infinity, End: Infinity }[e.key];
            if (move === undefined) return;
            e.preventDefault();
            show(Number.isFinite(move) ? idx + move : move < 0 ? 0 : points.length - 1);
        });
        tip.hidden = true;
        plot.append(svg, tip);
    }

    new ResizeObserver(() => { if (plot.clientWidth !== lastWidth) render(); }).observe(plot);
    return {
        el: wrap,
        update(history, shared = {}) {
            view = shared;
            points = history.filter((p) => typeof p[key] === "number").map((p) => ({ at: p.at, v: p[key] }));
            current.textContent = points.length ? ` aktuell ${fmt(points[points.length - 1].v)}` : "";
            render();
        },
    };
}

// ---------- locate ----------

const locateWanted = (d) => d.locate_until > Date.now();
// the clock reported its locate screen and that report is still current
const locating = (d) => d.locate_s > 0 && Date.now() - d.last_seen < d.locate_s * 1000;

function locateControl(id, reload) {
    const button = h("button", {});
    const duration = h("select", { title: "Dauer" },
        h("option", { value: "300" }, "5 min"), h("option", { value: "900" }, "15 min"), h("option", { value: "3600" }, "60 min"));
    const msg = h("span", { class: "small muted" });
    const wrap = h("div", { class: "row locate-control" }, button, duration, msg);
    let current = null;

    function show(d) {
        current = d;
        wrap.hidden = d.locate_s === null || d.locate_s === undefined;
        const wanted = locateWanted(d);
        button.textContent = wanted ? "Finden beenden" : "Uhr finden";
        button.className = wanted ? "locating" : "primary";
        duration.hidden = wanted;
        if (wanted && locating(d)) {
            msg.textContent = `leuchtet · noch ${Math.max(1, Math.ceil((d.locate_until - Date.now()) / 60000))} min · meldet sich alle ${d.interval_s} s`;
        } else if (wanted) {
            const eta = Math.round((d.last_seen + (d.interval_s || 60) * 1000 - Date.now()) / 1000);
            msg.textContent = eta > 0 ? `startet mit der nächsten Meldung (in etwa ${eta} s)` : "startet mit der nächsten Meldung";
        } else if (locating(d)) {
            msg.textContent = `leuchtet noch (an der Uhr gestartet oder geht mit der nächsten Meldung aus) · meldet sich alle ${d.interval_s} s`;
        } else {
            msg.textContent = "";
        }
    }
    button.addEventListener("click", async () => {
        button.disabled = true;
        try {
            const seconds = current && locateWanted(current) ? 0 : Number(duration.value);
            await api(`/api/admin/devices/${encodeURIComponent(id)}/locate`, { method: "POST", body: { seconds } });
            show(await reload());
        } catch (e) {
            msg.textContent = e.message;
        } finally {
            button.disabled = false;
        }
    });
    return { el: wrap, show };
}

// ---------- remote configuration ----------

// same list as the clock's own web UI (data/web/js/clockHandler.js in the firmware)
const TIMEZONES = [
    ["Europe/Vienna", "CET-1CEST,M3.5.0,M10.5.0/3"], ["Europe/Berlin", "CET-1CEST,M3.5.0,M10.5.0/3"],
    ["Europe/Zurich", "CET-1CEST,M3.5.0,M10.5.0/3"], ["Europe/Paris", "CET-1CEST,M3.5.0,M10.5.0/3"],
    ["Europe/Rome", "CET-1CEST,M3.5.0,M10.5.0/3"], ["Europe/London", "GMT0BST,M3.5.0/1,M10.5.0"],
    ["Europe/Lisbon", "WET0WEST,M3.5.0/1,M10.5.0"], ["Europe/Helsinki", "EET-2EEST,M3.5.0/3,M10.5.0/4"],
    ["Europe/Istanbul", "<+03>-3"], ["UTC", "UTC0"], ["America/New_York", "EST5EDT,M3.2.0,M11.1.0"],
    ["America/Los_Angeles", "PST8PDT,M3.2.0,M11.1.0"], ["Asia/Tokyo", "JST-9"],
    ["Australia/Sydney", "AEST-10AEDT,M10.1.0,M4.1.0/3"],
];
const PAGES = ["Uhr", "Datum", "Countdown"];
const COLOR_MODES = [["0", "feste Farbe"], ["1", "Verlauf mit den Sekunden"], ["2", "rotierend"]];

/** status of remote configuration for a device (text + css class) */
function configStatus(d) {
    if (!d.remote_config) return ["Die Firmware dieser Uhr kann noch nicht vom Portal aus eingestellt werden.", "muted"];
    if (d.config_pending) {
        if (d.config_result && d.config_result.startsWith("error")) {
            return [`Änderung ${d.config_rev} von der Uhr abgelehnt: ${d.config_result}`, "lv-error"];
        }
        return [`Änderung ${d.config_rev} wartet auf die Uhr (eingestellt ${fmtAgo(d.config_requested_at)}). Sie holt sie mit der nächsten Meldung ab.`, "lv-warn"];
    }
    if (d.config_applied_at) {
        const ok = !d.config_result || d.config_result === "ok";
        return ok ? [`Änderung ${d.config_rev} übernommen ${fmtAgo(d.config_applied_at)}.`, "ok-text"]
            : [`Änderung ${d.config_rev} nicht übernommen: ${d.config_result}`, "lv-error"];
    }
    return ["Noch keine Änderung vom Portal aus.", "muted"];
}

function configEditor(d, onQueued) {
    const cfg = { ...(d.config || {}), ...(d.config_pending || {}) };
    const field = (label, input, hint) => h("label", { class: "field" }, h("span", {}, label), input, hint ? h("span", { class: "muted small" }, hint) : null);
    const num = (value, min, max) => h("input", { type: "number", min: String(min), max: String(max), step: "1", value: value ?? "" });
    const check = (value) => h("input", { type: "checkbox", checked: !!value });

    const tz = h("select", {}, ...TIMEZONES.map(([n]) => h("option", { value: n }, n)));
    if (cfg.tz_name && !TIMEZONES.some(([n]) => n === cfg.tz_name)) tz.prepend(h("option", { value: cfg.tz_name }, `${cfg.tz_name} (eigene)`));
    tz.value = cfg.tz_name || "Europe/Vienna";
    const ntp1 = h("input", { value: cfg.ntp_server || "", maxlength: "63" });
    const ntp2 = h("input", { value: cfg.ntp_server2 || "", maxlength: "63", placeholder: "keiner" });

    const durations = cfg.page_durations || [10, 10, 10];
    const colors = cfg.colors || PAGES.map(() => ({ mode: 0, color: "#FFFFFF" }));
    const pageRows = PAGES.map((name, i) => {
        const on = check(((cfg.pages ?? 7) >> i) & 1);
        const secs = num(durations[i], 3, 3600);
        const mode = h("select", {}, ...COLOR_MODES.map(([v, t]) => h("option", { value: v }, t)));
        mode.value = String(colors[i]?.mode ?? 0);
        const color = h("input", { type: "color", value: (colors[i]?.color || "#FFFFFF").toLowerCase() });
        return { name, on, secs, mode, color };
    });
    const showSeconds = check(cfg.clock_show_seconds);
    const blinkColon = check(cfg.clock_blink_colon);
    const secondsBar = check(cfg.clock_seconds_bar);
    const rotate = num(cfg.color_rotate_seconds ?? 60, 2, 3600);
    const target = h("input", { type: "datetime-local", value: cfg.countdown_target || "" });
    const title = h("input", { value: cfg.countdown_title || "", maxlength: "24" });
    const all = h("input", { type: "checkbox" });
    const msg = h("span", { class: "small" });
    const send = h("button", { class: "primary" }, "An Uhr senden");

    function collect() {
        const tzPosix = (TIMEZONES.find(([n]) => n === tz.value) || [null, cfg.timezone])[1];
        return {
            tz_name: tz.value, timezone: tzPosix, ntp_server: ntp1.value.trim(), ntp_server2: ntp2.value.trim(),
            pages: pageRows.reduce((m, r, i) => m | (r.on.checked ? 1 << i : 0), 0),
            page_durations: pageRows.map((r) => Number(r.secs.value)),
            clock_show_seconds: showSeconds.checked, clock_blink_colon: blinkColon.checked, clock_seconds_bar: secondsBar.checked,
            color_rotate_seconds: Number(rotate.value),
            colors: pageRows.map((r) => ({ mode: Number(r.mode.value), color: r.color.value.toUpperCase() })),
            countdown_target: target.value.slice(0, 16), countdown_title: title.value,
        };
    }
    // only what differs from the clock's reported configuration (and from a change still waiting)
    function changes() {
        const now = collect();
        const base = d.config || {};
        const out = {};
        for (const [k, v] of Object.entries(now)) {
            if (JSON.stringify(v) !== JSON.stringify(base[k]) || (d.config_pending && k in d.config_pending)) out[k] = v;
        }
        return out;
    }
    send.addEventListener("click", async () => {
        const settings = changes();
        if (Object.keys(settings).length === 0) { msg.className = "small muted"; msg.textContent = "Keine Änderung."; return; }
        if (all.checked && !confirm(`Diese Einstellungen (${Object.keys(settings).join(", ")}) an alle Uhren senden?`)) return;
        send.disabled = true;
        try {
            if (all.checked) {
                const res = await api("/api/admin/config", { method: "PUT", body: { devices: "all", settings } });
                msg.className = res.failed.length ? "small lv-error" : "small ok-text";
                msg.textContent = `Für ${res.queued.length} Uhren eingestellt.` + (res.failed.length ? ` Fehler: ${res.failed.map((f) => `${f.id}: ${f.error}`).join("; ")}` : "");
            } else {
                const res = await api(`/api/admin/devices/${encodeURIComponent(d.id)}/config`, { method: "PUT", body: settings });
                msg.className = "small ok-text";
                msg.textContent = `Änderung ${res.rev} eingestellt.`;
            }
            await onQueued();
        } catch (e) {
            msg.className = "small lv-error";
            msg.textContent = e.message;
        } finally {
            send.disabled = false;
        }
    });

    return h("div", { class: "stack" },
        h("div", { class: "form-grid" },
            field("Zeitzone", tz), field("NTP-Server", ntp1), field("NTP-Server 2", ntp2),
            field("Countdown-Ziel", target, "leer = kein Countdown"), field("Countdown-Titel", title, "max. 24 Zeichen")),
        h("div", { class: "table-wrap" }, h("table", {},
            h("thead", {}, h("tr", {}, h("th", {}, "Seite"), h("th", {}, "aktiv"), h("th", {}, "Sekunden"), h("th", {}, "Farbe"), h("th", {}, ""))),
            h("tbody", {}, ...pageRows.map((r) => h("tr", {},
                h("td", {}, r.name), h("td", {}, r.on), h("td", {}, r.secs), h("td", {}, r.mode), h("td", {}, r.color)))))),
        h("div", { class: "row" },
            h("label", {}, showSeconds, " Sekunden anzeigen"), h("label", {}, blinkColon, " Doppelpunkt blinkt"),
            h("label", {}, secondsBar, " Sekundenbalken"),
            h("label", {}, "Farbwechsel alle ", rotate, " s")),
        h("div", { class: "row" }, send, h("label", {}, all, " an alle Uhren senden"), msg));
}

async function viewDevice(id) {
    const data = await api(`/api/admin/devices/${encodeURIComponent(id)}`);
    const d = data.device;
    const name = h("input", { value: d.name || "", placeholder: d.id, maxlength: "64" });
    const notes = h("textarea", { rows: "2", maxlength: "2000", placeholder: "Notizen (Standort, Besitzer …)" }, d.notes || "");
    const saveMsg = h("span", { class: "muted small" });
    const save = h("button", {}, "Speichern");
    save.addEventListener("click", async () => {
        await api(`/api/admin/devices/${encodeURIComponent(id)}`, { method: "PATCH", body: { name: name.value, notes: notes.value } });
        saveMsg.textContent = "gespeichert";
    });
    const del = h("button", { class: "danger" }, "Gerät entfernen");
    del.addEventListener("click", async () => {
        if (!confirm(`${d.name || d.id} mit allen Logs entfernen? Meldet sich die Uhr wieder, wird sie neu angelegt.`)) return;
        await api(`/api/admin/devices/${encodeURIComponent(id)}`, { method: "DELETE" });
        location.hash = "#/";
    });

    const kv = (k, v) => [h("dt", {}, k), h("dd", {}, v)];
    const charts = [
        historyChart("Heap frei", "free_heap", fmtBytes, () => ({ unit: 1024, suffix: "KB" })),
        historyChart("WLAN-Signal", "rssi", (v) => `${v} dBm`, () => ({ unit: 1, suffix: "dBm" })),
        historyChart("Uptime", "uptime_s", fmtUptime,
            (max) => (max >= 2 * 86400 ? { unit: 86400, suffix: "d" } : max >= 2 * 3600 ? { unit: 3600, suffix: "h" } : { unit: 60, suffix: "min" })),
    ];
    const updateCharts = (history) => charts.forEach((c) => c.update(history));

    const statusLine = h("p", { class: "small" });
    const reported = h("span", { class: "muted small" });
    const rawConfig = h("pre", { class: "config" });
    const cancel = h("button", { class: "small" }, "Änderung zurückziehen");
    const refresh = h("button", { class: "small" }, "Config neu anfordern");
    function showConfigState(dev) {
        const [text, cls] = configStatus(dev);
        statusLine.className = `small ${cls}`;
        statusLine.textContent = text;
        cancel.hidden = !dev.config_pending;
        reported.textContent = dev.config_wanted ? "von der Uhr angefordert …"
            : `gemeldet ${fmtAgo(dev.config_reported_at)} · ohne Passwörter / Token`;
        rawConfig.textContent = JSON.stringify(dev.config, null, 2);
    }
    async function reloadDevice() {
        const fresh = await api(`/api/admin/devices/${encodeURIComponent(id)}`);
        showConfigState(fresh.device);
        locateUi.show(fresh.device);
        updateCharts(fresh.history);
        return fresh.device;
    }
    const locateUi = locateControl(id, async () => (await api(`/api/admin/devices/${encodeURIComponent(id)}`)).device);
    locateUi.show(d);
    cancel.addEventListener("click", async () => {
        await api(`/api/admin/devices/${encodeURIComponent(id)}/config`, { method: "DELETE" });
        await reloadDevice();
    });
    refresh.addEventListener("click", async () => {
        await api(`/api/admin/devices/${encodeURIComponent(id)}/config/refresh`, { method: "POST" });
        await reloadDevice();
    });
    showConfigState(d);
    const configCard = h("div", { class: "card" },
        h("div", { class: "row between" }, h("h2", {}, "Konfiguration"), h("div", { class: "row" }, reported, refresh)),
        h("div", { class: "row between" }, statusLine, cancel),
        d.remote_config ? configEditor(d, reloadDevice) : null,
        h("details", {}, h("summary", { class: "small muted" }, "Gemeldete Konfiguration (Rohdaten)"), rawConfig));

    const logBox = h("pre", { class: "logs" });
    const follow = h("input", { type: "checkbox", id: "follow", checked: true });
    let lastId = 0;
    let firstId = null;
    const older = h("button", { class: "small" }, "Ältere laden");

    function renderLines(rows, prepend) {
        const frag = document.createDocumentFragment();
        for (const r of rows) {
            const cls = r.level === "ERROR" ? "lv-error" : r.level === "WARN" ? "lv-warn" : "";
            frag.append(h("div", { class: cls, title: `empfangen ${fmtDate(r.received_at)} · Boot ${r.boot_id} · #${r.seq}` }, r.line));
        }
        if (prepend) logBox.prepend(frag); else logBox.append(frag);
    }
    async function loadLogs() {
        const res = await api(`/api/admin/devices/${encodeURIComponent(id)}/logs?${lastId ? `after=${lastId}` : "limit=300"}`);
        if (res.logs.length === 0) return;
        if (firstId === null) firstId = res.logs[0].id;
        lastId = res.logs[res.logs.length - 1].id;
        const atBottom = logBox.scrollTop + logBox.clientHeight >= logBox.scrollHeight - 30;
        renderLines(res.logs, false);
        if (follow.checked && atBottom) logBox.scrollTop = logBox.scrollHeight;
    }
    older.addEventListener("click", async () => {
        if (firstId === null) return;
        const res = await api(`/api/admin/devices/${encodeURIComponent(id)}/logs?before=${firstId}&limit=300`);
        if (res.logs.length === 0) { older.disabled = true; return; }
        firstId = res.logs[0].id;
        const prevHeight = logBox.scrollHeight;
        renderLines(res.logs, true);
        logBox.scrollTop += logBox.scrollHeight - prevHeight;
    });

    setView(h("section", {},
        h("p", {}, h("a", { href: "#/" }, "← Geräte")),
        h("div", { class: "row between" },
            h("h1", {}, h("span", { class: `dot ${online(d) ? "on" : "off"}` }), " ", d.name || d.id),
            h("span", { class: "muted" }, `zuletzt ${fmtAgo(d.last_seen)}`)),
        locateUi.el,
        h("div", { class: "grid" },
            h("div", { class: "card" },
                h("h2", {}, "Status"),
                h("dl", { class: "kv" },
                    kv("ID", h("code", {}, d.id)), kv("MAC", d.mac || "–"), kv("Modell", d.model || "–"),
                    kv("Firmware", h("code", {}, d.fw || "–")), kv("IP (lokal)", d.ip || "–"),
                    kv("IP (öffentlich)", d.public_ip || "–"), kv("WLAN", `${d.ssid || "–"}${d.rssi !== null ? ` (${d.rssi} dBm)` : ""}`),
                    kv("Uptime", fmtUptime(d.uptime_s)), kv("Heap frei", `${fmtBytes(d.free_heap)} (größter Block ${fmtBytes(d.max_block)})`),
                    kv("Letzter Neustart", `${d.reset_reason || "–"} · ${fmtDate(d.boot_seen)}`),
                    kv("Uhrzeit gültig", d.time_valid ? "ja" : "nein"),
                    kv("Erstmals gesehen", fmtDate(d.first_seen)), kv("Meldungen", String(d.checkins)))),
            h("div", { class: "card" },
                h("h2", {}, "Verlauf"),
                ...charts.map((c) => c.el),
                h("h2", {}, "Name & Notizen"),
                h("div", { class: "stack" }, name, notes, h("div", { class: "row" }, save, saveMsg)))),
        configCard,
        h("div", { class: "card" },
            h("div", { class: "row between" },
                h("h2", {}, "Log"),
                h("div", { class: "row" },
                    older,
                    h("label", { class: "small" }, follow, " mitlaufen"),
                    h("a", { class: "button small", href: `/api/admin/devices/${encodeURIComponent(id)}/logs.txt` }, "Als Text herunterladen"))),
            logBox),
        h("div", { class: "row" }, del),
    ));
    updateCharts(data.history);
    await loadLogs();
    logBox.scrollTop = logBox.scrollHeight;
    autoRefresh(async () => { await loadLogs(); await reloadDevice(); }, 10000);
}

// ---------- views: fleet logs ----------

async function viewLogs() {
    const params = new URLSearchParams(location.hash.split("?")[1] || "");
    const q = h("input", { placeholder: "Suchtext, z. B. „Reset reason“ oder „Exception“", value: params.get("q") || "" });
    const level = h("select", {},
        h("option", { value: "" }, "alle Stufen"),
        h("option", { value: "WARN" }, "Warnung + Fehler"),
        h("option", { value: "ERROR" }, "nur Fehler"));
    level.value = params.get("level") || "";
    const out = h("tbody");
    const form = h("form", { class: "row" }, q, level, h("button", { class: "primary", type: "submit" }, "Suchen"));
    async function run() {
        const qs = new URLSearchParams({ q: q.value, level: level.value, limit: "500" });
        const res = await api(`/api/admin/logs?${qs}`);
        out.replaceChildren(...(res.logs.length ? res.logs.map((r) => h("tr", {},
            h("td", { class: "small nowrap" }, fmtDate(r.received_at)),
            h("td", { class: "small" }, h("a", { href: `#/device/${r.device_id}` }, r.device_name || r.device_id)),
            h("td", { class: `mono small ${r.level === "ERROR" ? "lv-error" : r.level === "WARN" ? "lv-warn" : ""}` }, r.line),
        )) : [h("tr", {}, h("td", { colspan: "3", class: "muted" }, "Keine Treffer."))]));
    }
    form.addEventListener("submit", (ev) => { ev.preventDefault(); run(); });
    setView(h("section", {},
        h("h1", {}, "Logs aller Geräte"),
        form,
        h("div", { class: "table-wrap" }, h("table", { class: "loglist" },
            h("thead", {}, h("tr", {}, h("th", {}, "Empfangen"), h("th", {}, "Gerät"), h("th", {}, "Zeile"))), out))));
    await run();
}

// ---------- views: passkeys ----------

async function viewSettings() {
    const list = h("tbody");
    const msg = h("div");
    const handover = h("div");

    async function load() {
        const { passkeys } = await api("/api/auth/passkeys");
        list.replaceChildren(...passkeys.map((p) => {
            const rename = h("button", { class: "small" }, "Umbenennen");
            rename.addEventListener("click", async () => {
                const name = prompt("Neuer Name", p.name);
                if (!name) return;
                await api(`/api/auth/passkeys/${encodeURIComponent(p.id)}`, { method: "PATCH", body: { name } });
                load();
            });
            const del = h("button", { class: "small danger", disabled: passkeys.length <= 1 }, "Löschen");
            del.addEventListener("click", async () => {
                if (!confirm(`Passkey „${p.name}“ löschen?`)) return;
                try {
                    await api(`/api/auth/passkeys/${encodeURIComponent(p.id)}`, { method: "DELETE" });
                    if (p.current) { location.reload(); return; }
                    load();
                } catch (e) { msg.replaceChildren(notice(e.message)); }
            });
            return h("tr", {},
                h("td", {}, p.name, p.current ? h("span", { class: "badge" }, "diese Sitzung") : null),
                h("td", { class: "small" }, fmtDate(p.created_at)),
                h("td", { class: "small" }, p.last_used ? fmtAgo(p.last_used) : "–"),
                h("td", { class: "row" }, rename, del));
        }));
    }

    const addHere = h("button", {}, "Weiteren Passkey auf diesem Gerät");
    addHere.addEventListener("click", async () => {
        msg.replaceChildren();
        try {
            await registerPasskey(undefined, defaultPasskeyName());
            msg.append(notice("Passkey hinzugefügt.", "ok"));
            load();
        } catch (e) {
            msg.append(notice(e.name === "NotAllowedError" ? "Vorgang abgebrochen." : e.message));
        }
    });

    const makeCode = h("button", { class: "primary" }, "Übergabe-Code für ein neues Gerät");
    makeCode.addEventListener("click", async () => {
        const res = await api("/api/auth/handover", { method: "POST", body: {} });
        const img = h("img", { class: "qr", alt: "QR-Code mit dem Einrichtungslink", src: `data:image/svg+xml;base64,${btoa(res.qr_svg)}` });
        const copy = h("button", { class: "small" }, "Link kopieren");
        copy.addEventListener("click", () => navigator.clipboard.writeText(res.url).then(() => (copy.textContent = "kopiert")));
        handover.replaceChildren(h("div", { class: "card handover" },
            img,
            h("div", { class: "stack" },
                h("p", {}, "Auf dem neuen Gerät (z. B. Handy) den QR-Code scannen oder ", h("code", {}, `${location.origin}/#enroll`), " öffnen und diesen Code eingeben:"),
                h("p", { class: "code" }, res.token),
                h("p", { class: "muted small" }, `Einmal gültig, bis ${new Date(res.expires_at).toLocaleTimeString("de-AT")}.`),
                h("div", { class: "row" }, copy))));
    });

    // API keys
    const keyList = h("tbody");
    const keyMsg = h("div");
    const newKey = h("div");
    async function loadKeys() {
        const { keys } = await api("/api/auth/apikeys");
        keyList.replaceChildren(...(keys.length ? keys.map((k) => {
            const del = h("button", { class: "small danger" }, "Widerrufen");
            del.addEventListener("click", async () => {
                if (!confirm(`API-Schlüssel „${k.name}“ widerrufen? Programme, die ihn benutzen, verlieren sofort den Zugang.`)) return;
                await api(`/api/auth/apikeys/${encodeURIComponent(k.id)}`, { method: "DELETE" });
                loadKeys();
            });
            return h("tr", {},
                h("td", {}, k.name),
                h("td", { class: "mono small" }, `${k.prefix}…`),
                h("td", {}, k.scope === "write" ? "lesen + ändern" : "nur lesen"),
                h("td", { class: "small" }, fmtDate(k.created_at)),
                h("td", { class: "small" }, k.last_used ? fmtAgo(k.last_used) : "–"),
                h("td", {}, del));
        }) : [h("tr", {}, h("td", { colspan: "6", class: "muted" }, "Keine API-Schlüssel."))]));
    }
    const keyName = h("input", { placeholder: "Name, z. B. Analyse-Skript", maxlength: "64" });
    const keyScope = h("select", {}, h("option", { value: "read" }, "nur lesen"), h("option", { value: "write" }, "lesen + ändern"));
    const keyForm = h("form", { class: "row" }, keyName, keyScope, h("button", { class: "primary", type: "submit" }, "Schlüssel erzeugen"));
    keyForm.addEventListener("submit", async (ev) => {
        ev.preventDefault();
        keyMsg.replaceChildren();
        try {
            const res = await api("/api/auth/apikeys", { method: "POST", body: { name: keyName.value, scope: keyScope.value } });
            const copy = h("button", { class: "small" }, "Kopieren");
            copy.addEventListener("click", () => navigator.clipboard.writeText(res.key).then(() => (copy.textContent = "kopiert")));
            newKey.replaceChildren(h("div", { class: "card" },
                h("p", {}, `Neuer Schlüssel „${res.name}“. Er wird nur jetzt angezeigt:`),
                h("p", { class: "row" }, h("code", { class: "secret" }, res.key), copy),
                h("p", { class: "muted small" }, "Benutzung: Header ", h("code", {}, "Authorization: Bearer <Schlüssel>"), ", Beschreibung der API: ", h("a", { href: "/api/openapi.json" }, "/api/openapi.json"))));
            keyName.value = "";
            loadKeys();
        } catch (e) {
            keyMsg.append(notice(e.message));
        }
    });

    setView(h("section", {},
        h("h1", {}, "Passkeys"),
        h("p", { class: "muted" }, "Es gibt einen Benutzer mit beliebig vielen Passkeys. Ein neues Gerät ohne Passkey richtest du mit einem Übergabe-Code ein."),
        h("div", { class: "table-wrap" }, h("table", {},
            h("thead", {}, h("tr", {}, h("th", {}, "Name"), h("th", {}, "Angelegt"), h("th", {}, "Zuletzt benutzt"), h("th", {}, ""))),
            list)),
        h("div", { class: "row" }, makeCode, addHere),
        msg, handover,
        h("h1", { class: "spaced" }, "API-Schlüssel"),
        h("p", { class: "muted" }, "Für Skripte und Werkzeuge (z. B. einen KI-Assistenten für Flotten-Analysen). Ein Schlüssel öffnet nur die Daten der Geräte, nie Passkeys, Schlüssel oder Übergabe-Codes. ",
            h("a", { href: "/api/openapi.json" }, "OpenAPI-Beschreibung")),
        h("div", { class: "table-wrap" }, h("table", {},
            h("thead", {}, h("tr", {}, h("th", {}, "Name"), h("th", {}, "Schlüssel"), h("th", {}, "Rechte"), h("th", {}, "Angelegt"), h("th", {}, "Zuletzt benutzt"), h("th", {}, ""))),
            keyList)),
        keyForm, keyMsg, newKey));
    await load();
    await loadKeys();
}

// ---------- router ----------

async function route() {
    const hash = location.hash || "#/";
    try {
        if (hash.startsWith("#enroll")) {
            const token = decodeURIComponent(hash.split("=")[1] || "");
            viewEnroll(token);
            return;
        }
        const status = await api("/api/auth/status");
        if (!status.loggedIn) {
            viewLogin(status);
            return;
        }
        nav.hidden = false;
        for (const a of nav.querySelectorAll("a")) {
            a.classList.toggle("active", a.getAttribute("href") === hash.split("?")[0] || (a.getAttribute("href") === "#/" && hash.startsWith("#/device")));
        }
        const m = /^#\/device\/([A-Za-z0-9_-]+)/.exec(hash);
        if (m) await viewDevice(m[1]);
        else if (hash.startsWith("#/logs")) await viewLogs();
        else if (hash.startsWith("#/settings")) await viewSettings();
        else await viewDevices();
    } catch (e) {
        if (e.status === 401) {
            viewLogin({ passkeys: 1 }, notice("Sitzung abgelaufen, bitte neu anmelden."));
            return;
        }
        setView(notice(e.message));
    }
}

document.getElementById("logout").addEventListener("click", async () => {
    await api("/api/auth/logout", { method: "POST", body: {} });
    location.hash = "#/";
    route();
});
window.addEventListener("hashchange", route);
route();
