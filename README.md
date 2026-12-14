# GruClock-Web

**Offenes Call-Home-Portal für [GruClock](https://github.com/cpfaffinger/gruclock)-Uhren.** Die Uhren melden sich regelmäßig. Das Portal zeigt, welche Uhren es gibt und wann sich jede zuletzt gemeldet hat, außerdem IP, WLAN, Firmware, Laufzeit, Speicher, Konfiguration und ihr Log. Damit lassen sich Fehler in einer ganzen Flotte von Uhren finden.

> **English:** Open call-home portal for GruClock clocks. A Node.js app with PostgreSQL, run as a docker compose project behind nginx: clocks report their state, configuration (without secrets) and log lines. The portal shows the fleet with logs and search. Login is passkey-only for a single admin user with any number of passkeys. New devices are onboarded with a one-time hand-over code. GPL-3.0.

Läuft unter **https://gruclock-admin.gleesh.net**. Jeder kann eine eigene Instanz betreiben, siehe unten.

> Bis Version 1 lief das Portal als Cloudflare Worker mit D1. Version 2 läuft als Docker-Compose-Projekt mit eigener PostgreSQL-Datenbank. Der Routen-Code ist fast unverändert: `src/db.ts` bietet die benutzten Teile der D1-Schnittstelle (`prepare/bind/first/all/run/batch`) auf PostgreSQL an.

## Funktionen

- **Geräteübersicht:** online/offline, Firmware, lokale und öffentliche IP, WLAN und Signal, Laufzeit, freier Speicher, Warnungen der letzten 24 h, letzte Meldung
- **Gerätedetail:** Status, Verlauf über 48 h (Speicher, Signal, Laufzeit), gemeldete Konfiguration (ohne Passwörter/Token), Log live mitlaufend, als Text herunterladbar, Name und Notizen pro Gerät
- **Uhren aus dem Portal einstellen:** Zeitzone, NTP-Server, Seiten und ihre Dauer, Farben, Sekundenanzeige, Countdown, für eine Uhr oder alle auf einmal. Die Uhr holt die Änderung mit ihrer nächsten Meldung ab (höchstens 60 s) und meldet das Ergebnis. WLAN, API-Token und Portal-Adresse lassen sich so nie ändern (siehe [Fernkonfiguration](#fernkonfiguration)).
- **Uhr finden (Locate):** wie die UID-Leuchte am Server. Ein Klick auf „Uhr finden“ lässt die Uhr 5, 15 oder 60 Minuten lang einen blau pulsierenden Rahmen mit Sonar-Ringen, „HIER BIN ICH“, ihrer Geräte-ID und IP zeigen. Sie startet mit der nächsten Meldung (höchstens 60 s) und meldet sich währenddessen alle 10 s, damit „Finden beenden“ schnell greift. In der Geräteliste steht dann „leuchtet“.
- **Log-Suche über alle Geräte**, z. B. nach „Reset reason“, „Exception“ oder nur Warnungen und Fehler
- **Login nur mit Passkey** (Face ID, Touch ID, Windows Hello, Sicherheitsschlüssel). Es gibt einen Benutzer mit beliebig vielen Passkeys.
- **Übergabe-Code mit QR-Code:** Auf einem angemeldeten Gerät einen Code erzeugen und auf dem neuen Gerät (z. B. Handy) scannen oder eingeben, um dort einen Passkey anzulegen. Der Code ist einmal gültig, 15 Minuten lang.
- **API-Schlüssel und OpenAPI:** Unter *Zugang → API-Schlüssel* erzeugst du Schlüssel für Skripte oder einen KI-Assistenten, mit den Rechten *nur lesen* oder *lesen + ändern*. Benutzung: `Authorization: Bearer gck_…`. Die API-Beschreibung steht unter [`/api/openapi.json`](https://gruclock-admin.gleesh.net/api/openapi.json). Ein Schlüssel öffnet nur die Gerätedaten (`/api/admin/*`, z. B. `/api/admin/stats`, `/api/admin/logs?level=WARN`). Passkeys, Schlüssel und Übergabe-Codes lassen sich damit nie verwalten. Für den Betreiber gibt es zusätzlich `docker compose exec app node dist/cli.js api-key "Name" [--write]`.
- **Aufräumen nach Schwere:** Logs mit nur INFO-Zeilen werden nach 7 Tagen gelöscht, mit Warnungen nach 30, mit Fehlern nach 90 Tagen (täglich um 03:17, Werte in `.env`)
- **Sparsam:** eine Meldung liest eine Zeile und schreibt ein bis zwei (siehe [Last](#last)), läuft gut auf einem Server mit 1 GB RAM

## Architektur

```
GruClock (ESP8266) ──HTTP POST /api/v1/device/checkin──▶ nginx :80 ──▶ Node.js-App (127.0.0.1:33007) ──▶ PostgreSQL
Browser ──HTTPS + Passkey──▶ nginx :443 (Let's Encrypt) ──▶ App (/api/auth/*, /api/admin/*) + statische Seiten (public/)
```

| Teil | Datei |
|---|---|
| HTTP-Server, Migrationen beim Start, tägliches Aufräumen | `src/server.ts` |
| Einstellungen aus der Umgebung (`.env`) | `src/config.ts` |
| Datenbank: D1-artige Schnittstelle auf PostgreSQL, Migrationen | `src/db.ts` |
| Router, HTTP→HTTPS, CSRF-Schutz | `src/index.ts` |
| Geräte-Endpunkt (offen), Aufräumen | `src/device.ts` |
| Passkeys (WebAuthn), Sitzungen, Einrichtungs-/Übergabe-Codes | `src/auth.ts` |
| Portal-API | `src/admin.ts` |
| Regeln für fernänderbare Uhr-Einstellungen | `src/clockconfig.ts` |
| Statische Dateien mit den Headern aus `public/_headers` | `src/static.ts` |
| Befehle für den Betreiber (Einrichtungs-Code, API-Schlüssel) | `src/cli.ts` |
| OpenAPI-Beschreibung | `src/openapi.ts` |
| Datenbankschema | `migrations/` |
| Oberfläche (ohne Build-Schritt) | `public/` |
| nginx-Vorlage | `deploy/nginx/` |

### Geräte-Endpunkt

`POST /api/v1/device/checkin` ist **offen**, damit sich jede Uhr ohne Einrichtung melden kann:

- Die Uhr schickt ihre ID (`gc-` + Chip-ID) und einen zufälligen Geräteschlüssel. Das Portal bindet den Schlüssel bei der ersten Meldung an die ID (*trust on first use*). Danach werden andere Schlüssel für dieselbe ID abgelehnt. Wird das Gerät im Portal gelöscht, meldet sich die Uhr neu an.
- Die Log-Zeilen tragen Boot-ID und Sequenznummer. Doppelt gesendete Zeilen werden ignoriert. Die Zeilen einer Meldung werden zusammen als eine Datenbankzeile gespeichert.
- Schutz: höchstens eine Meldung alle 2 s pro Gerät, 32 KB pro Anfrage, 100 Log-Zeilen pro Meldung, `MAX_DEVICES` Geräte. Felder, die nach Passwort, Token oder Schlüssel aussehen, werden in der Konfiguration zusätzlich maskiert.
- **HTTP statt HTTPS** nur für diesen Endpunkt: Auf dem ESP8266 passt eine TLS-Bibliothek nicht neben ein OTA-Update. Die Uhr sendet keine Passwörter. Alles andere (Portal, Passkeys, Sitzungs-Cookie) wird auf HTTPS umgeleitet und ist mit HSTS geschützt.

> Der DNS-Eintrag darf **nicht über den Cloudflare-Proxy** laufen (graue Wolke): Mit „Always Use HTTPS“ in der Zone würde Cloudflare die Uhren auf HTTPS umleiten. nginx reicht nur die Geräte-Pfade per HTTP durch und leitet alles andere auf HTTPS um; die App tut dasselbe, sobald `ORIGIN` mit `https://` beginnt.

### Fernkonfiguration

Die Uhren sprechen reines HTTP. Damit niemand auf dem Weg eine Einstellung unterschieben kann, ist jede Änderung signiert:

1. Eine Uhr ohne Schlüssel meldet `"remote_config": {"key": false}`. Das Portal schickt ihr einmal einen zufälligen Schlüssel (`config_key`). Eine Uhr, die schon einen hat, nimmt keinen anderen an (*trust on first use*). Ändert man auf der Uhr die Portal-Adresse, löscht sie ihren Schlüssel.
2. Eine im Portal eingestellte Änderung geht mit der nächsten Antwort als `config_set: {rev, data, mac}` hinaus, `mac` = HMAC-SHA256(Schlüssel, `<id>\n<rev>\n<data>`). Die Uhr übernimmt sie nur mit gültiger Signatur und einer höheren Revision als der zuletzt übernommenen (kein Wiedereinspielen alter Änderungen).
3. Die Uhr prüft die Werte mit denselben Regeln wie ihre eigene Weboberfläche (`POST /api/v1/clock/config`), speichert und meldet sich nach 3 s mit `rev` und `result`. Das Portal zeigt „übernommen“ oder den Fehler.

Noch nicht abgeholte Änderungen werden zusammengeführt und lassen sich zurückziehen. Mit „Config neu anfordern“ schickt die Uhr ihre Konfiguration bei der nächsten Meldung; das passiert auch automatisch, wenn das Portal keine hat (z. B. nach dem Löschen eines Geräts).

## Last

| | pro Meldung | 5 Uhren pro Tag |
|---|---|---|
| HTTP-Anfragen | 1 | ca. 7 200 |
| Datenbank gelesen | 1 Zeile (das Gerät) | ca. 7 200 |
| Datenbank geschrieben | 1–3 Zeilen (Gerät, Fernkonfiguration, Log-Block) | ca. 15 000 |

- Die Uhren melden sich jede Minute (`CHECKIN_INTERVAL_S`, das Portal schickt den Wert in jeder Antwort mit). INFO-Zeilen und Konfigurationsänderungen warten auf diese Meldung, Warnungen und Fehler werden nach 15 s geschickt (`LOG_INTERVAL_S`). Eine Meldung dauert auf der Uhr 0,15–0,2 s.
- Der Verlauf für die Diagramme steckt als kurzes JSON in der Gerätezeile, die Warnungen der letzten 24 h als Zähler. Die Geräteliste liest so nur eine Zeile pro Gerät.
- Die Oberfläche aktualisiert sich nur, solange der Tab sichtbar ist.

## Eigene Instanz

Voraussetzungen: ein Linux-Server mit Docker (Compose) und nginx, ein DNS-Eintrag **ohne** Proxy auf den Server.

```sh
git clone https://github.com/cpfaffinger/GruClock-Web.git /etc/docker/compose/gruclock-web
cd /etc/docker/compose/gruclock-web
cp .env.example .env            # ORIGIN, RP_ID, HTTP_PORT, DBPASSWORD (openssl rand -hex 24) eintragen
docker compose up -d --build    # Migrationen laufen beim Start der App
docker compose exec app node dist/cli.js bootstrap-token   # gibt das Einrichtungs-Token einmal aus
```

nginx: `deploy/nginx/gruclock-admin.gleesh.net.conf` anpassen (Domain, Port), Zertifikat mit
`certbot certonly --webroot -w /var/www/letsencrypt -d <domain>` holen, Vorlage aktivieren, `nginx -t && systemctl reload nginx`.
Auf dem Ziel-Host startet die systemd-Unit `docker-compose@gruclock-web.service` das Projekt beim Booten.

Dann das Portal öffnen, **„Passkey mit Code einrichten“** wählen und das Token eingeben. Das Token gilt einmal. Ein neues Token erzeugt `bootstrap-token` erneut (ältere, noch unbenutzte Tokens werden dabei ungültig). API-Schlüssel ohne Portal: `docker compose exec app node dist/cli.js api-key "Name" [--write]`.

Die Firmware meldet sich ab Werk bei `http://gruclock-admin.gleesh.net`. Eine andere Adresse auf der Uhr unter **Call-Home** eintragen oder per API:

```sh
curl -X POST http://<IP-der-Uhr>/api/v1/callhome -H 'Content-Type: application/json' -d '{"url":"http://mein-portal.example"}'
```

### Update

```sh
cd /etc/docker/compose/gruclock-web
docker exec gruclock-web_db pg_dump -U gruclock -Fc gruclock > /root/change-backup-$(date +%Y%m%d)-gruclock.dump
git pull --ff-only
docker compose up -d --build
```

Die Images sind nur auf die Hauptversion festgelegt (`node:26-alpine`, `postgres:19-alpine`). Ein Wechsel der PostgreSQL-Hauptversion braucht Dump und Restore: `pg_dump -Fc`, Ordner `data/postgres` beiseite legen, Image-Version erhöhen, `docker compose up -d db`, `pg_restore`.

### Entwicklung

```sh
npm install
npm run check               # Typecheck + Tests (gegen PostgreSQL in WebAssembly, PGlite)
npm run dev                 # http://localhost:3000 ohne Datenbankserver (PGlite im Speicher, PGLITE_DIR=./data/pglite für Dateien)
```

Für eine echte Datenbank `DATABASE_URL=postgresql://…` setzen, z. B. in `.env.local`.

## Lizenz

GPL-3.0-or-later, siehe [LICENSE](LICENSE).
