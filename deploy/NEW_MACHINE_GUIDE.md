# Adding a new CNC to REP_IoT V2

For the installation technician and platform administrator. Updated 14 December 2026.

Use **one Raspberry Pi, one ESP32 and one local database per CNC**. Reuse the common software and qualified firmware; station identity and credentials are configuration, not source-code changes. Central remains the existing shared server. Do not reinstall central or copy machine 1313's database or secrets to a new station.

**Current data release:** use the new-machine package and its `SHA256SUMS.txt`, not the older `current-installed-unqualified` image. The ESP32 application build is `73d2816a4618a453944f7fa6efebb6e0ca98e169aea652a05b751708653ce251`; application SHA-256 is `5412ce5fd4f3fb9532487e9040ba6a5ef347add366e6e4ce487446ccaab1e0c0`. It uses the owner-selected provisional 100 ppm clock budget. Pilot observation passed with 547 identified samples and two qualifying 12-hour windows; this is not an environmental guarantee or qualification of every new board. Permanent data-only acceptance is installed on the pilot and central. Physical IoT control remains disabled.

**Machine 1313 is under PM and is not required for the next installation.** Leave its configuration and data untouched. Onboard the next CNC with its own identity, credentials and acceptance. Do not copy the pilot database, signed acceptance or TLS private key. Keep the existing central service; adding a machine profile does not require reinstalling central or changing core source code.

## 1. Collect the installation details

Complete this sheet before installation. Keep credentials separately in the protected station directory.

| Item | New station value |
|---|---|
| Unique machine ID, matching central and Pi | __________ |
| Asset name / department / location | __________ |
| Pi hostname / reserved LAN IP | __________ |
| Pi installation account | __________ |
| ESP32 board model / MAC / serial adapter | __________ |
| Stable serial device path | __________ |
| Central HTTPS origin, including port | __________ |
| Pi command HTTPS origin, including port | __________ |
| Firmware build ID / application SHA-256 / flash manifest | __________ |
| Electrical drawing and interface revision | __________ |
| Database name / backup location | __________ |
| Commissioning technician / date | __________ |

IDs must be unique even ignoring case. Use letters, numbers, `_` or `-`, maximum 50 characters; avoid Windows reserved names such as `CON`. Reserve a different LAN IP for every Pi. HTTPS origins have no path or trailing slash, for example `https://cnc-002.example.invalid:5443` (replace this example).

## 2. Install the hardware safely

Have a qualified technician isolate the CNC according to the site's procedure. Mount the Pi, ESP32, industrial power supply and isolated interface securely. Connect wired Ethernet and a reliable USB **data** cable between Pi and ESP32. Keep the IoT control connection isolated until step 9 passes.

| Connection | Current common ESP32 firmware | What the technician must establish |
|---|---|---|
| Production signal | GPIO 4; rising edge; 50 ms debounce; 1,500 ms lockout; stable LOW required after startup | Isolated, conditioned 3.3 V signal. Confirm the selected CNC signal represents the intended counted event and fits these timing limits. A sustained HIGH counts once. |
| Run-enable interface | GPIO 27; LOW inhibits, HIGH permits the external interface | Correct isolated driver, contact polarity and safe de-energized state according to the machine drawing. |
| Pi to ESP32 | USB serial, 115200 baud | Correct board power, cable retention and stable device identity. |

Never connect CNC 24 V directly to an ESP32 pin or drive a relay coil directly. The CNC-side terminal numbers and grounding come from the reviewed machine drawing, not this guide. Keep native CNC safety/interlocks intact. A different board, signal behavior or electrical interface requires compatibility review, not a guessed pin substitution.

## 3. Prepare the new Pi

Use the approved Raspberry Pi OS image, reliable storage, unique hostname and reserved IP. Use the validated Node 20 runtime and the release lockfile; the pilot runtime is Node `20.19.2`.

```sh
sudo apt-get update
sudo apt-get install mariadb-server chrony nginx python3 python3-venv
sudo timedatectl set-timezone Asia/Kolkata
```

Configure Chrony with the site's trusted, reachable time sources. The gateway rejects a reference older than 120 seconds; configure normal polling within that interval (the current site setting is `minpoll 4 maxpoll 5`). Do not force preference for an unreachable source or step a running production clock as a recovery shortcut. Extract the verified release into `/home/rep/REP_IoT` for the standard `rep` account; adapt installation paths consistently if another account is used. Verify the archive against its recorded SHA-256 before extraction.

```sh
cd /home/rep/REP_IoT/backend
npm ci --omit=dev
sudo usermod -aG dialout rep
ls -l /dev/serial/by-id/
```

Create a **new empty local database** and a dedicated application user through MariaDB administration. Grant the required privileges on this database only. Create `backend/.env` from `.env.example`; set the actual DB connection, unique authentication secrets, `NODE_ENV=production` and station settings. Protect it with owner-only access:

```sh
chmod 600 /home/rep/REP_IoT/backend/.env
cd /home/rep/REP_IoT/backend
node src/config/db-setup.js --schema-only
```

Apply migrations `001` through `012` in order with the database administration client, recording each applied migration. Do not blindly repeat ALTER statements or run reset/demo-seeding commands. Use InnoDB tables. For exact first-admin password provisioning, follow [Handover guide, section 1](HANDOVER_GUIDE.md#1-prepare-a-new-raspberry-pi); the provided tool prompts through stdin and refuses to overwrite existing users.

## 4. Generate this station's configuration

Use `firmware/release/esp32_cnc_monitor.ino.bin` and the supplied manifest values. Create `station.json`:

```json
{
  "machineId": "CNC_002",
  "serialPort": "/dev/serial/by-id/REPLACE_WITH_ACTUAL_DEVICE",
  "centralUrl": "https://central.example.invalid:5443",
  "controlUrl": "https://cnc-002.example.invalid:5443",
  "firmwareBuildId": "REPLACE_WITH_64_LOWERCASE_HEX_BUILD_ID",
  "firmwareSha256": "REPLACE_WITH_64_LOWERCASE_HEX_APPLICATION_SHA256"
}
```

Replace **every example value**. On the provisioning Linux host, from the repository/release root:

```sh
install -d -m 700 /home/rep/restricted-stations
node deploy/prepare-station.mjs station.json approved-application.bin /home/rep/restricted-stations
```

On a Windows provisioning workstation, run the same Node tool with Windows input/output paths and restrict the output parent ACL first. The tool checks the binary digest and embedded build identity, generates distinct sync/control credentials and refuses to overwrite a station directory.

Use only `<output>/<machineId>/prepared/`:

| Generated file | Destination / purpose |
|---|---|
| `edge.env.fragment` | Merge into this Pi's `backend/.env`, replacing duplicate settings rather than appending conflicting copies. |
| `<machineId>.json` | Central's effective `FLEET_PROFILE_DIR`; contains a secret control key. |
| `application.bin` | Matching application image for the approved flashing procedure. |
| `installation.json` | Protected station inventory/recovery record. |

The fragment enables event ingestion and initially disables verified-production, revised-watchdog and control activation. This is installation staging; step 9 completes activation when qualified. Configure `SERIAL_BAUD=115200`, local DB, spool, TLS trust and acceptance locations as well. Do not copy another station's keys or invent clock-bound/skew values.

## 5. Flash or retain the ESP32 firmware

If the installed image and board already match the approved manifest, retain them. Otherwise use the release's **board-specific flashing manifest**, bootloader, partition table and application. A blank board needs all required components; application-only flashing is insufficient.

The package includes the matched 4 MB classic-ESP32 merged image and original build manifest. Read `firmware/release/FLASHING.md` before flashing. It is not an ESP32-S3/C3 image, and the merged image must not overwrite an existing production board's journal.

For an existing board, arrange a pulse-safe interval, stop its gateway, and preserve flash/journal before writing. Verify the written application against the release image and record the negotiated build ID after reconnect. Never erase the journal to hide an error. The pilot's application offset `0x10000` is not a universal flashing instruction for all ESP32 boards.

The build ID identifies software. Station identity comes from `GATEWAY_MACHINE_ID` plus the dedicated serial connection; do not edit the sketch's legacy machine string per CNC. See [firmware procedure](HANDOVER_GUIDE.md#2-firmware-and-pi-to-esp32-connection) for the verified pilot layout example.

## 6. Register centrally and configure HTTPS

1. In the existing Admin machine registration UI, create the real machine on central and its local edge database, with the **same ID**, real department and cycle settings. Confirm central lists it once.
2. Install its generated profile in central's configured `FLEET_PROFILE_DIR` using a same-volume atomic rename. Allow the backend read access and deployment administrators write access. Additional profiles load on demand; adding a profile does not require replacing central software.
3. Issue a unique Pi HTTPS certificate with its configured hostname/IP in the SAN. Configure the existing `nginx-gateway-control.conf.template` for that endpoint and permit command traffic only from central.
4. Configure Pi trust of central and central trust of the gateway issuer. Node's `NODE_EXTRA_CA_CERTS` must be set **before Node starts**. Never disable certificate verification. If existing trust does not cover the new issuer, arrange the required controlled service configuration/restart.
5. Add this Pi to central's HTTPS firewall allowlist. A rule admitting only machine 1313's Pi does not admit the fleet. Preserve all existing station profiles and credentials.

Use the effective configured paths on central, not a guessed pilot staging path. Do not share private keys or commit profiles/environments to Git.

## 7. Install automatic startup

Use the systemd unit in [Handover guide, section 5](HANDOVER_GUIDE.md#5-service-installation-and-automatic-startup), with the correct user, directory and Node path. The standard unit is `cnc-backend.service`, user `rep`, working directory `/home/rep/REP_IoT/backend`, `Restart=always`, `RestartSec=10`. Set the central CA path in the service environment before startup. Ensure the service user can access serial and write the local spool.

```sh
sudo systemctl daemon-reload
sudo systemctl enable --now mariadb chrony nginx cnc-backend
systemctl is-active cnc-backend mariadb chrony nginx
curl --fail http://127.0.0.1:5000/api/health
journalctl -u cnc-backend -n 30 --no-pager
```

Confirm database connected, expected edge role, correct station identity, fresh ESP32 heartbeat and healthy storage. Automatic service recovery must retain inhibit/STOP after a fault; it must not automatically resume hazardous motion.

## 8. Configure PPC and the operator

Create the real production date/shift, part or operation, target, ideal cycle time and operator assignment through central PPC. Confirm the same active schedule and operator on the station's `/operator` screen. Provision required login accounts on the edge too; assigning an operator is not account synchronization.

**No schedule or operator means “Waiting for production.”** Capture and archival can continue independently, but events must not be attributed to a fabricated job or operator. Keep uncertain events separate from verified counts/OEE.

## 9. Commission and authorize once

Data and physical control are separate approvals. A data-only record uses `interlockValidated: false`, `expiresAt: null`, and `reviewPolicy: "change-controlled"`; it can enable verified data processing while control remains isolated. Do not wait for the pilot's PM completion to commission a different station. Use the existing acceptance installer with this station's actual Pi/central scopes and the site public key; the signing private key stays with the owner.

For the new board, the supplied `observe-clock-qualification.cjs` records actual firmware-identified clock evidence without enabling production or modifying the database. Run it with this station's backend path, protected output directory, build ID and approved limit. Reuse applicable journal/software evidence; record any new board-specific checks honestly. Missing PPC/operator assignment remains a waiting state, not failed installation.

Reuse accepted platform, load, replay and firmware qualification evidence within its approved hardware/software scope. Do not repeat fleet regression testing for each installation. Complete this station's checks in one coordinated session:

- [ ] Asset, configured machine ID, physical board and serial connection match.
- [ ] Firmware digest/build, clock bound and journal qualification are valid for this installation.
- [ ] A known physical pulse interval matches captured unique events; replay does not duplicate counts.
- [ ] Central receives this station's data; a bounded network interruption recovers and its backlog drains while other machines continue independently.
- [ ] Authenticated central commands receive genuine ESP32 acknowledgment; timeout/unknown results remain visible and are not treated as success.
- [ ] Technician witnesses actual inhibit on STOP and power/communication loss, recovery remaining inhibited, revised watchdog behavior and deliberate manual Resume under the CNC's safe procedure.
- [ ] Final configuration scopes on Pi and central are covered by signed, machine-specific permanent acceptance, installed with the existing acceptance installer. See [change-controlled authorization](CHANGE_CONTROLLED_AUTHORIZATION.md).
- [ ] With actual job/operator assigned, a witnessed production interval matches CNC counts and the expected cycle time, downtime and OEE on edge and central.

Owner approval and measured results are different: retain actual observations without inventing measurements. Set final production/watchdog/control configuration under isolation as required for scope calculation; enable affected functionality only after its prerequisites pass. Permanent records use `expiresAt: null` and `reviewPolicy: "change-controlled"`; covered changes require review, not routine renewal. Reconnect physical control only through the approved commissioning procedure. A successful health endpoint is not production acceptance.

## 10. Save the station recovery set and hand over

Retain the software/firmware manifests, database backup, protected `.env`, TLS keys/certificates, central station profile, service definition, signed acceptance/public key, electrical drawing and commissioning results. Keep the signing private key separately with its owner. Verify a matching-engine isolated database restore; never test restore over live records.

Record the final versions, backup location and responsible support person on the installation sheet. For the standard Pi layout, `deploy/export-pi-recovery.sh` exports service/TLS configuration without changing service or control state; it contains secrets and belongs only in protected storage. Database backup is separate.

| Symptom | First action |
|---|---|
| Waiting for production | Correct the PPC schedule/operator assignment. Do not reset counts. |
| No heartbeat | Check board power, USB, serial path and service logs. |
| Heartbeat but no counts | Check signal/idle LOW with the technician, then event qualification and schedule attribution. |
| Central backlog | Check LAN, HTTPS trust, firewall, station credentials and disk space; keep local capture running. |
| Unverified events | Inspect firmware/clock/acceptance evidence; do not force-promote records. |
| Journal or storage fault | Preserve logs/flash and repair the cause; never auto-format. |
| STOP or unknown command result | Check actual machine state with the operator; do not repeatedly send Resume. |

For another equivalent CNC, repeat this guide with a new station identity and credentials. No core source changes or central reinstallation are required.
