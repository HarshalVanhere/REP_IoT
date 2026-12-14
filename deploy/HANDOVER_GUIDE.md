# REP_IoT V2 handover and new-machine installation

## Read this first

One CNC uses one ESP32, one Pi and one local MariaDB database. Central Windows owns PPC, users, fleet registration and reports. Each Pi captures and stores events independently and retries central synchronization after an outage. Adding a machine uses configuration, credentials and dashboard registration; do not edit core source or copy another machine's secrets.

**Status, 14 December 2026:** permanent data-only authorization is installed on pilot 1313 and central. The current common data firmware build is `73d2816a4618a453944f7fa6efebb6e0ca98e169aea652a05b751708653ce251`, application SHA-256 `5412ce5fd4f3fb9532487e9040ba6a5ef347add366e6e4ce487446ccaab1e0c0`, using the owner-selected provisional 100 ppm budget. Observed pilot clock qualification passed; physical control remains disabled. Machine 1313 is under PM and need not participate in onboarding the next CNC. Use [the current new-machine guide](NEW_MACHINE_GUIDE.md), the package checksums and `firmware/release/FLASHING.md`. New stations need their own identity, credentials and acceptance; do not copy pilot authorization or reinstall central.

Owner approval is recorded in the project conversation. No separate approval document is required. That approval does not manufacture missing measurement values. Retain the real technical results alongside the final configuration.

## 1. Prepare a new Raspberry Pi

Use the supported Raspberry Pi OS image, reliable power, storage appropriate for continuous writes, wired Ethernet, a DHCP reservation and a unique hostname. Keep the CNC connection isolated during installation. Set the plant timezone to `Asia/Kolkata` and configure Chrony against reachable trusted time sources.

Install Node.js compatible with the validated Node 20 runtime, MariaDB, Chrony, nginx and Python 3. The pilot uses Node `20.19.2`. Install the backend from the released package and lockfile, not an unreviewed branch or floating dependency update.

```sh
sudo apt-get update
sudo apt-get install mariadb-server chrony nginx python3 python3-venv
sudo timedatectl set-timezone Asia/Kolkata
# After installing the approved Node runtime and extracting the release:
cd /home/rep/REP_IoT/backend
npm ci --omit=dev
```

Create a dedicated database and a local application account through MariaDB administration. Grant privileges only on that station database, including the schema/migration privileges required during installation. Choose a unique strong password. Put credentials in `backend/.env`, owned by the service account, mode `0600`. Never put passwords into Git, shell history, screenshots or the command line.

Use `backend/.env.example` for the full setting list. Set `NODE_ENV=production`, actual local DB settings, unique JWT/MQTT secrets, `IS_EDGE_GATEWAY=true`, and the machine ID. Complete provisioning before starting the service. Never run `db:reset` on a production host.

For a **new, empty station database only**:

```sh
cd /home/rep/REP_IoT/backend
node src/config/db-setup.js --schema-only
```

This creates schema without demo accounts, machines or made-up history. Apply migrations `001` through `012`, in order, using the database administration client; record each applied migration and do not blindly rerun ALTER statements on an existing database. The production tables must use InnoDB. Existing machines use their current migration record and backups.

Before the first backend startup, create the real initial admin with a password passed over stdin. This command prompts without echoing or putting the password in process arguments:

```sh
cd /home/rep/REP_IoT
python3 - <<'PY'
import getpass, subprocess
password = getpass.getpass('New station admin password (16+ characters, max 72 UTF-8 bytes): ')
subprocess.run(['node','deploy/provision-initial-admin.mjs',
 '/home/rep/REP_IoT/backend/.env','SITE_ADMIN','Site administrator'],
 input=password, text=True, check=True)
PY
```

This tool refuses to change any account if users already exist. Use the existing Admin UI for existing accounts. Register actual machines and users through that UI; do not seed sample plant data. Edge login accounts must be provisioned on the edge as well as central; a PPC operator assignment does not automatically copy authentication credentials between hosts.

## 2. Firmware and Pi-to-ESP32 connection

Use the approved board-specific firmware distribution, binary hash and flash layout. ESP32 Arduino core `3.1.1` built the installed pilot image. A software build ID is not a station ID. The Pi's `GATEWAY_MACHINE_ID` and dedicated serial connection establish station identity; the unused legacy `machine_id` string in the sketch is not transmitted in V2 and must not be edited for each CNC.

Connect the ESP32 by a reliable USB data cable. Prefer `/dev/serial/by-id/...` for `SERIAL_PORT`; obtain the actual path with `ls -l /dev/serial/by-id/`. Set `SERIAL_BAUD=115200`. Give the backend service user serial-device access (normally membership in `dialout`). Do not open a second serial terminal while the backend owns the port.

Before flashing an existing board, arrange a pulse-safe interval, stop the gateway cleanly, retain flash and journal backups, and record the board MAC and partition table. **Never erase flash to resolve a journal error.** The pilot application offset is `0x10000`; that is not a universal offset for other ESP32 variants. A new blank board also requires its matching bootloader and partition table. Use the approved distribution's flashing manifest rather than guessing offsets or substituting a merged image.

For the pilot's already verified layout, application-only replacement uses the isolated Python environment's esptool:

```sh
python -m esptool --chip esp32 --port /dev/ttyUSB0 --baud 115200 write-flash 0x10000 application.bin
python -m esptool --chip esp32 --port /dev/ttyUSB0 --baud 115200 verify-flash 0x10000 application.bin
```

Run these only during the authorized interruption, with the gateway stopped and the correct board/image confirmed. Restart the gateway afterward and observe the firmware hello, fresh heartbeat and storage health. Startup/reconnect requests STOP; it must not automatically Resume. Reuse the same qualified image on equivalent approved hardware; do not rebuild per machine.

## 3. CNC signal and pin connections

The approved machine-specific electrical drawing governs actual connectors and contact polarity. A qualified controls technician must install the interface under the CNC's safe isolation procedure.

| ESP32 interface | Existing V2 behavior | Installation requirement |
|---|---|---|
| GPIO 4 | Rising-edge pulse counting; 50 ms debounce; 1,500 ms lockout; stable LOW required after startup. HIGH throughout machining is normal and counts once. | Isolated, conditioned 3.3 V logic only. Never connect 24 V CNC signals directly. Match the signal's meaning to the site's established counting rule. |
| GPIO 27 | Run-enable output. LOW is the firmware's inhibited/de-energized state; HIGH permits the external interlock interface. | Use an appropriately rated isolated driver/interface. Never drive a relay coil directly from GPIO. Verify actual contact polarity against the drawing. |
| USB | 115200 baud serial plus board power where applicable. | Reliable data cable, strain relief and correct power arrangement. |

Retain all CNC-native safety/interlocks. IoT activation does not command automatic machining, but its permit output can affect whether the operator can run the CNC. Verify it accordingly. Do not join isolated grounds or choose field connector pins from this generic guide.

## 4. Machine configuration and secure enrollment

Register a unique machine ID on central and the edge, with the real asset name, department and cycle settings. IDs must remain unique ignoring case. Create an inventory JSON using the schema in `FLEET_ONBOARDING.md`, then run:

```sh
node deploy/prepare-station.mjs station.json approved-application.bin /home/rep/restricted-stations
```

Use a restricted directory owned by the deployment account. The command verifies the image/build identity and generates distinct sync and command credentials. It refuses to overwrite an existing station. Merge `prepared/edge.env.fragment` into the station's `.env`; preserve the pilot's existing credentials instead of regenerating them.

Install `prepared/<machineId>.json` in central's `FLEET_PROFILE_DIR`. This file contains a secret control key: restrict it to the service/deployment accounts and never commit it. Central loads profiles on demand. Keep each Pi's database and incident spool on its own durable local disk.

Install HTTPS certificates with the configured hostname/IP in their SAN. Central must trust the gateway issuer, and the Pi must trust the central issuer. For Node, `NODE_EXTRA_CA_CERTS` must be present **before Node starts**, not merely set by dotenv afterward. Do not disable TLS verification. Use `nginx-gateway-control.conf.template`; allow only central to reach each Pi's command endpoints. Add each enrolled Pi to central's existing TLS firewall rule; the pilot-only firewall rule does not automatically admit another 39 machines.

## 5. Service installation and automatic startup

Create a systemd unit for the configured service user and installation directory, using the pilot's unit as the baseline. These are installation configuration values, not application source changes. The pilot is `cnc-backend.service`, user `rep`, working directory `/home/rep/REP_IoT/backend`, executable `/usr/bin/node src/server.js`, `Restart=always`, `RestartSec=10`.

```ini
[Unit]
Description=REP IoT edge backend
After=network-online.target mariadb.service
Wants=network-online.target
[Service]
User=rep
WorkingDirectory=/home/rep/REP_IoT/backend
EnvironmentFile=/home/rep/REP_IoT/backend/.env
ExecStart=/usr/bin/node src/server.js
Restart=always
RestartSec=10
[Install]
WantedBy=multi-user.target
```

Protect the environment file and ensure the user can write its incident spool and access serial. Put the central CA path in the service environment/drop-in before startup. Then:

```sh
sudo systemctl daemon-reload
sudo systemctl enable --now mariadb chrony nginx cnc-backend
```

Central uses Windows task `CNC Dashboard Backend`: Node executable, arguments `src/server.js`, working directory `C:\REP_IoT\backend`. Retain its service identity, startup trigger, unlimited execution time and restart policy. Do not replace it with an interactive terminal session. Back up the task XML and environment before a controlled change.

## 6. Verify the installation and assign production

1. `/api/health` must report the expected edge role and station ID, with database connected. Check `systemctl is-active cnc-backend mariadb chrony nginx` and `journalctl -u cnc-backend -n 30`.
2. Observe a fresh ESP32 heartbeat independently of pulses. Check firmware identity and storage error/overflow counters; do not count heartbeats as parts.
3. Witness a known physical pulse/cycle interval and reconcile unique captured events with the CNC indication. Replays must retain event IDs; duplicate retries must not add counts. Raw/provisional events remain distinct from verified production.
4. Confirm the Pi uploads to central HTTPS and the pending outbox drains after a real outage. Reuse existing platform load/replay tests; each station still needs its wiring and identity checked.
5. PPC creates the actual production date, shift, part/operation, target inputs and operator assignment centrally. Confirm the same active schedule/operator reaches the Pi. No assignment means **waiting for production**, not a failed IoT installation. Capture/archive continue, but do not attribute events to an invented job.
6. Verify cycle time, counts, OEE and downtime for the same witnessed production interval. A healthy HTTP endpoint alone is not proof of production accuracy.

## 7. Final commissioning and authorization

For the pilot, the clock bound, interrupted journal append/compaction results, revised watchdog and physical interlock checks are still outstanding in the retained technical evidence. Normal journal recovery and software regression results do not substitute for those checks. Complete them in one site session; do not repeat already accepted platform tests.

Keep machine control disabled until the technician confirms the actual inhibit behavior on STOP and loss of power/communication, and confirms restoring connectivity cannot restart motion without deliberate local/manual Resume. Use an isolated representative board for interrupted-write journal qualification; preserve live journals. Establish the ESP32 clock bound from actual hardware/environment evidence rather than guessing a ppm value.

After those results are available, build/identify the final qualified firmware, set final host configurations, calculate both host scopes and sign the machine-specific version-2 change-controlled record (`expiresAt: null`). Use `install-acceptance-cli.mjs` first without `--apply`, then apply the verified record on both hosts. The corrected installer supports an empty acceptance directory and preserves rollback evidence. Authorization has no routine expiry, but covered firmware/configuration changes require reviewed replacement. See `CHANGE_CONTROLLED_AUTHORIZATION.md` for exact fields and signing format.

## 8. Basic recovery and support

| Symptom | First action |
|---|---|
| Waiting for production | Assign the actual PPC job and operator; do not change source or reset counts. |
| No heartbeat | Check ESP32 power, USB cable, stable serial path and gateway logs. Do not blindly press Resume after recovery. |
| Heartbeat but no pulses | Technician checks the isolated signal, idle LOW and transition. Long HIGH is not itself a fault. |
| Provisional events only | Inspect clock/firmware acceptance and historical attribution. Do not bulk-promote uncertain events. |
| Central unavailable/backlog | Check LAN, HTTPS trust, unique station key, central service and free disk. Keep the edge running and allow retries. |
| Database unavailable | Check MariaDB/Windows database service and disk space. Do not start a mock database or run reset/seed scripts. |
| Journal/overflow error | Preserve logs and flash, retain inhibited control state and investigate storage/power/signal rate. Never auto-format. |
| Command timeout/unknown receipt | Inspect actual machine state with the operator before another command. Do not assume failure means it was not executed. |

Keep a verified recovery set outside Git: database dumps, application package, firmware binaries/manifests, protected host environments, TLS credentials, station profiles, signed acceptance/public keys and service definitions. Keep the signing private key under the owner's separate custody. Test restores in isolated matching database engines. Do not restore an old database or full flash over new production events. Application rollback must retain new data, command receipts and incident history.

The working recovery set is `G:\REP_IoT\recovery\handover-20261209` (restricted ACL). Both database snapshots have passed isolated restores: 16 Pi tables on MariaDB and 15 central tables on MySQL 8.0.35. Central application and TLS/profile archives are readable. Pi service/TLS configuration retrieval, restored live access and the remaining physical qualification must still be completed before labelling the handover final and deleting predecessor recovery backups.

At the next Pi visit, restore LAN/SSH access first. The prepared `deploy/export-pi-recovery.sh` collects the actual service configuration, environment, Chrony configuration and TLS keys without changing services or machine state. Copy the script to the Pi, then run `sudo bash export-pi-recovery.sh`. Transfer the resulting `.tgz` and `.sha256` to the protected recovery directory; never commit or send their contents in chat. This closes the missing configuration-backup item, not the physical qualification items in section 7.

## Pilot configuration locations

| Host/item | Location |
|---|---|
| Pi backend/environment | `/home/rep/REP_IoT/backend`, `.env` inside it |
| Pi service | `/etc/systemd/system/cnc-backend.service` and `.d/` drop-ins |
| Pi command TLS | `/etc/nginx/sites-available/rep-iot-control`, `/etc/rep-iot/tls/` |
| Pi central trust | `/etc/systemd/system/cnc-backend.service.d/central-aacbc815.pem` |
| Pi acceptance staging | `/home/rep/rep-iot-stage/aacbc815846b872a/acceptance` (empty at preparation) |
| Central backend/environment | `C:\REP_IoT\backend`, `.env` inside it |
| Central stage/profiles | `C:\Users\Admin\REP_IoT_V2_Data\stage-aacbc815846b872a\profiles` |
| Central current acceptance | Read the effective `PULSE_V2_ACCEPTANCE_DIR`; the cutover created a separate empty directory. |
| Central HTTPS | Task `REP IoT Central TLS`; stage `central-tls` directory |

Check actual paths in each station's configuration. Pilot IPs are `192.1.54.92` (Pi) and `192.1.54.253` (central); do not copy those IPs onto new stations.
