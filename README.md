# GruClock-Web

**Offenes Call-Home-Portal für [GruClock](https://github.com/cpfaffinger/gruclock)-Uhren.** Die Uhren melden sich regelmäßig. Das Portal zeigt, welche Uhren es gibt und wann sich jede zuletzt gemeldet hat, außerdem IP, WLAN, Firmware, Laufzeit, Speicher, Konfiguration und ihr Log. Damit lassen sich Fehler in einer ganzen Flotte von Uhren finden.

> **English:** Open call-home portal for GruClock clocks. A Cloudflare Worker with D1 (serverless): clocks report their state, configuration (without secrets) and log lines. The portal shows the fleet with logs and search. Login is passkey-only for a single admin user with any number of passkeys. New devices are onboarded with a one-time hand-over code. GPL-3.0.

Läuft unter **https://gruclock.ogb.net**. Jeder kann eine eigene Instanz betreiben, siehe unten.

## Funktionen

- **Geräteübersicht:** online/offline, Firmware, lokale und öffentliche IP, WLAN und Signal, Laufzeit, freier Speicher, Warnungen der letzten 24 h, letzte Meldung
- **Gerätedetail:** Status, Verlauf über 48 h (Speicher, Signal, Laufzeit), Konfiguration als JSON (ohne Passwörter/Token), Log live mitlaufend, als Text herunterladbar, Name und Notizen pro Gerät
- **Log-Suche über alle Geräte**, z. B. nach „Reset reason“, „Exception“ oder nur Warnungen und Fehler
- **Login nur mit Passkey** (Face ID, Touch ID, Windows Hello, Sicherheitsschlüssel). Es gibt einen Benutzer mit beliebig vielen Passkeys.
- **Übergabe-Code mit QR-Code:** Auf einem angemeldeten Gerät einen Code erzeugen und auf dem neuen Gerät (z. B. Handy) scannen oder eingeben, um dort einen Passkey anzulegen. Der Code ist einmal gültig, 15 Minuten lang.
- **API-Schlüssel und OpenAPI:** Unter *Zugang → API-Schlüssel* erzeugst du Schlüssel für Skripte oder einen KI-Assistenten, mit den Rechten *nur lesen* oder *lesen + ändern*. Benutzung: `Authorization: Bearer gck_…`. Die API-Beschreibung steht unter [`/api/openapi.json`](https://gruclock.ogb.net/api/openapi.json). Ein Schlüssel öffnet nur die Gerätedaten (`/api/admin/*`, z. B. `/api/admin/stats`, `/api/admin/logs?level=WARN`). Passkeys, Schlüssel und Übergabe-Codes lassen sich damit nie verwalten. Für den Betreiber gibt es zusätzlich `npm run key:create -- "Name" [--write]`.
- **Aufräumen:** Logs und Verlauf werden nach 30 Tagen gelöscht, höchstens 5000 Log-Zeilen pro Gerät (täglicher Cron)

## Architektur

```
GruClock (ESP8266) ──HTTP POST /api/v1/device/checkin──▶ Cloudflare Worker ──▶ D1 (SQLite)
Browser ──HTTPS + Passkey──▶ Worker (/api/auth/*, /api/admin/*) + statische Seiten (public/)
```

| Teil | Datei |
|---|---|
| Router, HTTP→HTTPS, CSRF-Schutz | `src/index.ts` |
| Geräte-Endpunkt (offen), Aufräumen | `src/device.ts` |
| Passkeys (WebAuthn), Sitzungen, Einrichtungs-/Übergabe-Codes | `src/auth.ts` |
| Portal-API | `src/admin.ts` |
| OpenAPI-Beschreibung | `src/openapi.ts` |
| Datenbankschema | `migrations/` |
| Oberfläche (ohne Build-Schritt) | `public/` |

### Geräte-Endpunkt

`POST /api/v1/device/checkin` ist **offen**, damit sich jede Uhr ohne Einrichtung melden kann:

- Die Uhr schickt ihre ID (`gc-` + Chip-ID) und einen zufälligen Geräteschlüssel. Das Portal bindet den Schlüssel bei der ersten Meldung an die ID (*trust on first use*). Danach werden andere Schlüssel für dieselbe ID abgelehnt. Wird das Gerät im Portal gelöscht, meldet sich die Uhr neu an.
- Die Log-Zeilen tragen Boot-ID und Sequenznummer. Doppelt gesendete Zeilen werden ignoriert.
- Schutz: höchstens eine Meldung alle 5 s pro Gerät, 32 KB pro Anfrage, 100 Log-Zeilen pro Meldung, `MAX_DEVICES` Geräte. Felder, die nach Passwort, Token oder Schlüssel aussehen, werden in der Konfiguration zusätzlich maskiert.
- **HTTP statt HTTPS** nur für diesen Endpunkt: Auf dem ESP8266 passt eine TLS-Bibliothek nicht neben ein OTA-Update. Die Uhr sendet keine Passwörter. Alles andere (Portal, Passkeys, Sitzungs-Cookie) wird auf HTTPS umgeleitet und ist mit HSTS geschützt.

> Für die HTTP-Meldungen darf in der Cloudflare-Zone **„Always Use HTTPS“** nicht aktiv sein (die Umleitung auf HTTPS übernimmt der Worker für alle anderen Pfade).

## Eigene Instanz

Voraussetzungen: Node.js 22+, ein Cloudflare-Konto mit einer Zone für deine Domain.

```sh
npm install
npx wrangler login
npx wrangler d1 create gruclock          # die database_id in wrangler.toml eintragen
# wrangler.toml: routes, RP_ID und ORIGIN auf deine Domain ändern
npm run deploy                           # D1-Migrationen + Worker deployen
npm run token:bootstrap                  # gibt das Einrichtungs-Token einmal aus
```

Dann das Portal öffnen, **„Passkey mit Code einrichten“** wählen und das Token eingeben. Das Token gilt einmal. Ein neues Token erzeugt `npm run token:bootstrap` (ältere, noch unbenutzte Tokens werden dabei ungültig).

Auf jeder Uhr unter **Call-Home** die Adresse eintragen, z. B. `http://gruclock.ogb.net`, oder per API:

```sh
curl -X POST http://<IP-der-Uhr>/api/v1/callhome -H 'Content-Type: application/json' -d '{"url":"http://gruclock.ogb.net"}'
```

### Automatisches Deployment (GitHub Actions)

Jeder Push auf `main` wird geprüft (Typecheck, Tests). Ist im Repository das Secret `CLOUDFLARE_API_TOKEN` gesetzt, deployt die CI danach auch. Dazu brauchst du ein Cloudflare-API-Token mit den Rechten *Workers Scripts: Edit*, *D1: Edit*, *Workers Routes: Edit* und *Zone: Read*. Zusätzlich muss die Variable `CLOUDFLARE_ACCOUNT_ID` gesetzt sein.

### Entwicklung

```sh
npx wrangler d1 migrations apply gruclock --local
npm run dev                 # http://localhost:8787 (für Passkeys `.dev.vars.example` nach `.dev.vars` kopieren)
npm run check               # Typecheck + Tests
```

## Lizenz

GPL-3.0-or-later, siehe [LICENSE](LICENSE).
