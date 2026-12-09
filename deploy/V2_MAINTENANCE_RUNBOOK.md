# Draft v2 maintenance and 24-hour validation runbook

**Do not deploy the current implementation.** Hardware acceptance and complete
end-to-end validation are still pending. The production path is disabled by default. The
`PULSE_V2_SIMULATED_TRUST` setting is for synthetic, isolated test data only and is
never enabled in production. The 200 ppm firmware compilation setting is a test
value, not an approved oscillator bound.

## Preparation for a future maintenance window

1. Obtain written controls-engineer approval of interlock wiring, stop-on-reconnect,
   manual restart procedure and the planned test. Confirm a safe machine state and
   authorized personnel before disconnecting or reconnecting anything.
2. Record exact source commit, uncommitted changes, firmware build flags, board
   model, partition layout, running service versions and all gateway assignments.
3. Back up and verify restoration of the Pi and central MySQL databases, both
   `.env` configurations, existing device firmware, LittleFS images and journal
   files. Store backups outside each device. Record existing counts and pending
   events. Do not run `db:reset`.
4. Validate migrations 001–011, exact MySQL versions, indexes, triggers and rollback on
   disposable database copies. Coordinate compatibility and rollout ordering only
   after v2 is production-ready. Never replay the quarantined legacy journals without
   reconciling their prior delivery status.
5. Rehearse the full ESP32 → Pi → central data flow and power/network failure cases
   on isolated equipment; verify migration and firmware artifacts match reviewed
   sources. Keep the current production deployment available for rollback.

Migrations 006 and 007 add state-observation history and clock-exchange evidence.
Their presence does not enable v2 production counting. The history baseline covers
only observations after installation, records application state rather than an
independent CNC state, and does not establish safe historical coverage on its own.
Do not enable simulated reconciliation, archival test mode, or its 200 ppm drift
assumption for production. Validate triggers, timestamp zones, timeline gaps,
historical corrections, unique indexes and transaction races on disposable copies.
Production reconciliation and central v2 synchronization remain disabled by
default; use the gate below only after the acceptance and deployment review.
Migration 008 adds a nullable pulse uncertainty bound. Apply it on both the Pi
and central test databases before exercising identified-pulse synchronization;
old identified pulses without a bound must remain pending for review, never be
given an invented bound. No production migration has been performed.
Migration 009 adds firmware build and clock-drift evidence to synchronization
and pulse records. It is required on both Pi and central before activation.
Migration 010 adds durable clock sessions, incidents and non-correcting event
audits. Unclean sessions are conservatively treated as incidents. Review pending
and `review_required` incidents on both databases before considering any count
correction. The current re-audit flags records; it does not automatically change
counts or move events to another schedule. Migration 011 adds the authorized
identified-event correction ledger and inclusion flag. Never change counts directly.
Only a confirmed, previously counted identified event can be excluded or restored;
the workflow does not invent a missing pulse, move events to another schedule, or
resolve missing history. Those cases remain for supervised investigation.
Verify that every application connection uses a UTC MySQL session and that the
mysql2 driver uses UTC, then compare known historical timestamps on a restored
database copy. Do not bulk-shift historical timestamps: earlier records may have
been written under different configurations. Confirm Asia/Kolkata midnight and
all three shift boundaries using known examples on both servers.

## Production readiness gate

Keep `PULSE_V2_PRODUCTION_ENABLE=false` until the accepted maintenance window.
The Pi and central each require `NODE_ENV=production`, a nonempty sync key,
`PULSE_V2_ARCHIVE_TEST=false`, `PULSE_V2_SIMULATED_TRUST=false`, and
`PULSE_V2_TEST_DRIFT_PPM=0`. Test mode requires an explicit `NODE_ENV=test` or
`NODE_ENV=development`; an unset or mis-capitalized mode cannot enable simulation.
Configure `PULSE_V2_ACCEPTANCE_DIR` and
`PULSE_V2_ACCEPTANCE_PUBLIC_KEY` to protected files. Never copy the signing
private key to a Pi or central server. A production certificate is not provided.

An authorized controls and clock-validation process must sign a separate
`<machineId>.json` record for each machine. It contains `payload` and a base64
Ed25519 `signature`. The signed bytes are UTF-8 JSON without whitespace, with
payload fields in this exact order: `version` (1), `machineId`,
`firmwareBuildId` (64 lowercase hexadecimal characters), `driftPpm` (positive
integer measured and approved for the hardware), `maxUncertaintyMs` (100–60000),
`clockValidated`, `journalValidated`, `interlockValidated` (all true),
`acceptanceId` (letters, numbers, dot, underscore or hyphen), and `expiresAt`
(future ISO timestamp). This signature attests to the contents; it does not
independently verify the operator's physical acceptance. Restrict the trusted
public-key file and certificate directory to authorized administrators.

Configure `PULSE_CLOCK_INCIDENT_SPOOL_DIR` on **both** Pi and central as an
absolute path on persistent local storage with service-account-only access. Use
a different directory for every backend instance, ensure sufficient free space,
and back it up along with both databases. Do not use a temporary filesystem or
shared network drive. The backend writes and flushes one file per incident before
its database transaction and retries pending files at startup and every five
seconds. Alert on `Clock incident local storage/recovery failure`, spool growth,
unreadable `.pending` files and filesystem exhaustion. Preserve all files when
investigating; do not remove an unreadable file to force readiness. Fsync and
rename durability depend on the OS, filesystem and storage hardware; Windows
does not provide directory fsync through this implementation.

Compile production firmware with `PULSE_V2_PRODUCTION=1`, a reviewed 64-character
`PULSE_FIRMWARE_BUILD_ID` identifying the approved build manifest, and the same
measured `PULSE_VALIDATED_CLOCK_DRIFT_PPM` as the signed record. Record and verify
the resulting binary hash separately. A build with no approved ID or with drift
zero cannot negotiate production v2; a production build using the test-only
`PULSE_CLOCK_DRIFT_PPM` fails compilation. The ID is self-reported by the ESP32,
not hardware cryptographic attestation; verify the actual image during acceptance.
Production uses a separate LittleFS journal. Retain all old journal files and
reconcile legacy records before any cutover; never replay unknown legacy status.
After restart, serial errors or detected clock jumps, the production worker
requires a fresh trusted clock exchange and a later machine-state observation;
events without this evidence remain uncertain and are not counted.
Coverage expires after 120 seconds without a confirmed, durably recorded clock
exchange. Forward or backward wall-clock deviations beyond the continuity
threshold stop promotion and log that recent attribution requires review. This
monitor samples application time; it does not prove that every possible clock
correction, database-host clock change or interruption will be observed.

## Coordinated deployment order — only after acceptance

1. Review the remaining software limitations and obtain qualified controls
   approval. Establish a safe stopped machine state and record operator authority.
2. Back up and verify restoration of both databases, source/configuration,
   existing firmware, and every ESP32 journal. Record counters and event IDs.
3. On restored copies, rehearse migrations 001–011 and rollback against the
   exact deployed MySQL versions. Resolve duplicate IDs and incomplete legacy
   journals before proceeding; do not fabricate evidence or replay them blindly.
4. Prepare the reviewed firmware artifact and signed acceptance records from
   independently measured hardware results. Record the manifest ID, binary hash,
   validated drift and signing public key on both servers. Keep the private key
   offline. Leave `PULSE_V2_PRODUCTION_ENABLE=false`.
5. During the approved window, stop event writers, migrate central and Pi
   databases in that order, then install the coordinated backend versions with
   v2 disabled. Restart backends after migration 011 to refresh schema detection.
   Verify database health, UTC sessions, spool permissions and retained pending events.
6. With the machine stopped and interlock isolated under the approved controls
   procedure, install the approved firmware. Verify the separate production
   journal, stop-on-reconnect and manual resume behavior. Do not resume from a
   previously saved status.
7. Only after certificate, firmware, database, clock and interlock checks pass,
   explicitly enable v2 on central and the Pi. Verify capability negotiation,
   uncertain-event handling and one controlled cycle. An authorized operator
   must explicitly resume production when the controls engineer permits it.
8. Conduct the controlled 24-hour test below. On a stop criterion, stop event
   writers, preserve all journals and databases, and follow the rollback plan;
   reconcile identifiers before restarting an older version.

## Rollback principles

Stop event writers and retain all journal files and Pi/central database backups
before any rollback. Record event IDs and counts at the cutover. Reverting software
does not undo migrated data or make v2 events safe for legacy replay: reconcile
pending and already-counted IDs before restarting an earlier version. Restore
database backups only with a documented plan for changes made after the backup.
An older backend may automatically resume based on a saved status; a qualified
controls engineer must authorize and verify any interlock-related rollback.
Before reverting to code that cannot interpret migration 011, preserve and export
the correction ledger, both databases, and both incident spool directories. An
older backend will not honor excluded pulses in its reports. Do not run it against
the corrected dataset without an independently verified reconciliation and rollback
plan; do not simply drop the flag, ledger or pending outbox.

## Authorized correction workflow

Corrections are issued against the owning Pi backend, only after v2 has been
accepted and enabled. An authenticated **Supervisor or Admin** must inspect the
original identified event and incident audit, explicitly decide `exclude` or
`restore`, and supply a meaningful reason (8–500 characters). This is an API
workflow; a dedicated dashboard form is not included. Never put a real token in
the repository or logs. Obtain a random 32-character lowercase hexadecimal ID
for each decision, e.g. `node -e "console.log(require('crypto').randomBytes(16).toString('hex'))"`.
Send `POST /api/machines/{machineId}/production-corrections` with the Bearer
token, `Content-Type: application/json`, and a body like:

```json
{"correctionId":"0123456789abcdef0123456789abcdef","eventId":"abcdef0123456789abcdef0123456789","action":"exclude","reason":"Confirmed duplicate cycle signal","confirm":true}
```

The IDs above are examples only; use the actual event ID and a freshly generated
correction ID. Retry the identical request with the same ID after a timeout; an
altered request with the same ID is rejected. View history through authenticated
`GET /api/machines/{machineId}/production-corrections`. The operation records
the author, reason and action with the pulse flag and live counter or closed-segment
adjustment in one transaction. A `restore` is a separate authorized correction
with a new ID and reason. The Pi retries the ordered outbox to central; check
`central_synced` and compare both ledgers before closing the review. Central
may temporarily lag while the network or original event is unavailable. A missing
or ambiguous closed segment is rejected instead of modifying a live segment.
If a review flag blocked the original central insertion, an authorized exclusion
can carry that same original event and atomically retain it as excluded on central;
the original firmware evidence and segment must still pass the central checks.

## Controlled 24-hour validation after approval

- Compare independently observed physical cycle completions against ESP32 events,
  Pi raw/production rows, dashboard counts and central rows for every shift.
- Inspect event IDs, candidate timestamps, uncertainty, schedule attribution,
  stopped/uncertain records and reconciliation across shift and part changes.
- Monitor task watchdog, ESP32/Pi CPU and memory, flash and disk space, journal
  capacity, incident spool and correction outboxes, sync backlog, logs, connection
  health and clock synchronization. Exercise an authorized correction and restore
  on controlled test data, comparing the audit ledger, dashboard and OEE reports.
- Under an approved procedure, test power/USB/network/database interruption,
  restarts, lost ACKs and recovery; verify no automatic production resume.
- Define escalation and stop criteria before testing. Record discrepancies and
  retain logs and backups. Only authorize production use after review.
