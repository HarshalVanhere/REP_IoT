 # Pulse hardening and serial safety recovery

## Current status — software implementation complete; hardware validation pending

The two closure items are implemented: authorized, audited correction of an
identified counted event, and persistent clock-incident fallback during database
outages. Migration 011 and the coordinated runbook are prepared but have not been
applied to production. Production activation remains disabled by default. The
correction API excludes or restores an existing identified event; it does not
invent missing pulses or move an event to an unverified schedule. Incomplete or
ambiguous incidents remain for review. See the final section for current checks
and limitations. Sections below record earlier work and their historical status;
their statements about features being unfinished are superseded by later sections.

## Latest simulated reconciliation work

An explicitly non-production worker can now evaluate synthetic trusted evidence
against local status/schedule intervals and promote a current-segment event in one
transaction. It runs only with `PULSE_V2_ARCHIVE_TEST=true`,
`PULSE_V2_SIMULATED_TRUST=true`, `IS_EDGE_GATEWAY=true` and a non-production
`NODE_ENV`. A missing, ambiguous, old-segment or excessively uncertain event remains
uncertain; stopped events remain outside production counts. The configured uncertainty
limit is test-only. A counted event broadcasts the existing dashboard update format.
The worker does not prove that actual Pi clock or local schedule history is complete,
does not reconcile closed production snapshots, and cannot enable production v2.

Fifty-three backend tests pass using simulated database and clock dependencies,
including synthetic Pi-to-central selection/retry. The native journal decision test
executes, but does not simulate LittleFS interruption. Both firmware configurations
compile on ESP32 Core 3.1.1; 200 ppm is an unvalidated build-test value. A draft
maintenance and rollback checklist is in `V2_MAINTENANCE_RUNBOOK.md`. No firmware,
database migration, configuration or backend has been deployed.

## Latest per-event evidence work

Archival test records now contain a random boot ID, a random per-exchange sync ID,
64-bit monotonic capture time, and a candidate uncertainty in addition to event ID
and UTC candidate. The new record layout uses a new LittleFS filename; previous
legacy/test journals remain separate and are not replayed automatically. A drift
bound is disabled by default (`PULSE_CLOCK_DRIFT_PPM=0`); an example 200 ppm is
used only for compilation tests and is not a validated hardware value. Pi migration
005 stores the evidence; archive sync transports it. None of the migrations has
been applied. Evidence bounds, RNG uniqueness, LittleFS recovery and the 100 ms
software allowance have not been validated and cannot enable production readiness.
The Pi still stores events as uncertain; automatic attribution, production
promotion, historical central correction and end-to-end tests remain unimplemented.

## Latest confirmed clock exchange

The Pi sends `clock_confirm` only after the matching ACK, a bounded round trip,
and a wall/monotonic elapsed-time comparison. The ESP32 adopts the candidate
anchor only after the matching confirmation. Pi nonce sequences start from a
random value on each serial connection; this reduces stale-reply collisions but
is not a restart-safe synchronization identity. Forty-five backend tests pass;
both firmware modes compile. Per-event boot/sync IDs and uncertainty bounds,
production reconciliation, central historical correction and real end-to-end
tests remain unfinished. This is not approved for deployment.

## Latest confirmed-clock candidate work

After a matching clock ACK, the Pi now confirms the exchange only if the measured
round trip is bounded and its wall-clock elapsed time did not step relative to its
monotonic clock. The ESP32 adopts the candidate anchor only after that confirmation.
This is not per-event clock evidence: the bound, boot ID and synchronization ID
are not persisted with each pulse, and oscillator drift and historical attribution
remain unverified. Existing event timestamps remain uncertain and production v2 is
disabled. Both firmware configurations compiled; targeted backend tests passed
with mocked clock/serial behavior. No physical clock, serial, MySQL or CNC test ran.

## Latest clock checks

The Pi now rejects a serial round-trip measurement if its wall clock steps during
the exchange. Chrony candidate uncertainty includes root dispersion, half root
delay, reported system correction, reference age times reported skew, and text
timestamp quantization. Missing, stale or malformed evidence fails closed. These
are still diagnostic estimates, not persisted per-event end-to-end bounds; the
firmware's `utcCandidateMs` must not be treated as verified. Production promotion,
historical reconciliation and end-to-end production integration remain disabled.
Forty-five backend tests passed using simulated database and clock dependencies.

## Latest clock-evidence work

The Pi now requires both `timedatectl` synchronization and a fresh, normal
`chronyc tracking` result before sending a clock candidate. It includes the
reported NTP distance estimate and a nonce; the ESP32 returns the nonce, and the
Pi measures a monotonic serial round trip. These measurements are diagnostic:
they are not yet tied durably to events, do not bound one-way transit or drift,
and do not validate a timestamp for production attribution. A configured chrony
installation is now required; the Pi setup script has not been run. Both firmware
variants compile and mocked clock tests pass. No real chrony, USB, serial or
end-to-end timing tests were performed. Production v2 remains disabled.

## Latest identified-pulse synchronization

The Pi sync selector includes `event_id` and `event_timestamp_ms` when migration
004 is present, and falls back to the legacy query only when `event_id` is absent.
The central v2 branch uses the event ID and original millisecond timestamp in its
existing transaction and rejects historical events outside the current segment.
It does not correct historical snapshots. Pi-side v2 promotion, authoritative time
validation, and automatic reconciliation are not implemented, so this is not a
complete production data flow. Migration 004 has not been applied. Forty-one backend
tests passed with simulated dependencies; real MySQL concurrency and full serial
integration are untested. No firmware, backend, or migration was deployed.

## Latest central verified-event path

Migration 004 adds a unique nullable event ID to `pulses`. The existing central
sync transaction now handles an identified v2 pulse by event ID, rejects ID
collisions, and updates the current segment counter atomically with insertion.
It rejects events outside the current segment or schedule instead of assigning
historical production to the current counter. Legacy events keep their previous
path. The Pi does not yet promote uncertain events into identified production
pulses or send this field; migration 004 is unapplied. Historical snapshot
correction, trusted clock bounds and automatic reconciliation remain unfinished.
Thirty-seven backend tests pass against simulated dependencies; no real MySQL
concurrent transaction or complete Pi-to-central v2 integration test was run.

## Latest recovery work

Status checklist (not a deployment approval):

- [x] Default and archival-test builds compile with ESP32 Core 3.1.1.
- [x] Native GPIO state-machine, journal-decision and ACK-frame tests execute.
- [x] Backend regression suite passes; its HTTP timeout test uses a real localhost server.
- [ ] Bound NTP and USB clock uncertainty sufficiently for verified event timestamps.
- [ ] Connect authoritative historical attribution to transactional production counting and reconciliation.
- [ ] Implement production v2 and central production event-ID idempotency.
- [ ] Execute journal filesystem interruption, serial, database restart and full end-to-end tests.
- [ ] Validate watchdog and physical interlock with a qualified controls engineer, then perform the approved 24-hour test.

The pulse-capture task now registers with the ESP32 task watchdog and feeds it
when the task makes progress; a sustained GPIO level is not used as a failure
condition. Initialization/reset errors are included in the storage-health serial
message. Existing platform watchdog configuration is not overridden. Watchdog
reset behavior and physical interlock consequences have not been tested.

The firmware now validates complete canonical v2 ACK frames, rather than matching
substrings. Native tests for the actual GPIO state-machine, journal recovery
decision function, and ACK parser pass. Both default and archival firmware builds
compile under Core 3.1.1. Backend suite: 33 passing tests, including a localhost
HTTP timeout test; database and clock tests use fakes. This does not prove journal
power-failure recovery, physical interrupt capture, serial integrity or real MySQL
durability. Historical production reconciliation, authoritative time uncertainty,
and production-ready v2 remain unfinished and deployment remains blocked.

## Latest software tests

`firmware/tests/pulse_state_machine_freestanding.cpp` executes the actual pure
state-machine header as a native Windows executable without the missing Windows
SDK. Its startup-high, sustained-high, bounce, lockout, delayed processing,
debounce boundary and 32-bit rollover checks passed; a deliberately failing build
returned a nonzero status. It does not exercise GPIO, ISR queues, serial, flash,
or the ESP32 scheduler. The backend suite has 33 passing tests, including an actual
localhost HTTP timeout/retry test; most database and clock checks use fakes.
The actual journal-recovery decision policy was extracted into
`firmware/journal_recovery.h` and its native freestanding test passed for clean,
restore, verified replacement, and ambiguous file combinations. This is not a
LittleFS power-loss simulation. Both firmware configurations compiled on ESP32
Core 3.1.1 after the extraction; neither was uploaded.

## Latest synchronization timeout test

The central HTTP helper was extracted into `syncHttpRequest.js`. A software test
uses a real localhost HTTP server to verify that a stalled request times out and
a subsequent request succeeds. The full backend suite now has 33 passing tests;
most database and clock tests still use fakes. This does not validate the ESP32,
LittleFS, MySQL transaction durability, production v2 counting or hardware.

## Latest archival synchronization and attribution work

Migration 003 adds a pending/synced marker on the Pi archive. In explicitly enabled
non-production archive-test mode only, uncertain v2 events can be retried to the
central archive; the central event-ID primary key rejects duplicates and the Pi
marks rows synced only after a full confirmed response. Migrations are not applied.
The attribution helper conservatively classifies only explicitly complete,
unambiguous historical intervals; it is not wired to production counting or
automatic reconciliation. The USB-derived UTC value remains an untrusted candidate.
Thirty-two backend tests pass using fake databases and mocked clocks; they are not
real MySQL, real NTP, USB, power-loss or end-to-end firmware tests. Production-ready
v2, automatic reconciliation, clock uncertainty bounds, journal fault testing,
watchdog recovery and production deployment remain incomplete.

## Latest clock work (supersedes older clock-status notes below)

The Pi serial service checks `timedatectl` on connection and every 60 seconds and
sends UTC only when `NTPSynchronized=yes`. `deploy/pi-clock-setup.sh` is an
unexecuted maintenance-window setup script; it enables NTP and Asia/Kolkata display
time. The ESP32 uses its 64-bit monotonic timer to store a UTC **candidate** in
new journal records; events before synchronization or after an anchor older than
24 hours have no candidate. USB latency and synchronization uncertainty are not
measured, so these candidates are not trusted timestamps and never trigger
production attribution. Migration `002_uncertain_clock_candidate.sql` preserves
them on the Pi; it has not been applied. Historical attribution, automatic
reconciliation, central event idempotency and production-ready v2 remain absent.
Both sketches compiled on Core 3.1.1; clock tests and delivery tests use mocks and
do not establish actual NTP, USB latency, LittleFS or CNC timing accuracy.

The fault-tolerant pulse-delivery project is incomplete. Do not deploy this change to
production as a complete pulse-reliability solution.

On every successful Pi serial open, the backend requests the existing ESP32 stop
command rather than resuming from the saved database status. Resume requests are
rejected until the stop is acknowledged; an authorized operator must then use the
existing manual resume control. An acknowledgement reports a firmware command, not
independent proof of the physical CNC state. A qualified controls engineer must
validate the physical interlock and safe recovery before production use. A serial
reconnection can therefore interrupt production.

The previous startup behavior can be restored from the source backup, but rolling
it back reintroduces automatic resume from saved database state. Do not perform
that rollback on a connected machine without a qualified controls engineer.

The legacy counted-pulse insert and counter increment now share a database
transaction, without changing the existing stopped-state policy. The serial
reconnect timer is scheduled even when recording disconnected status fails.
Changed files: `backend/src/services/serialService.js`,
`backend/src/services/mqttService.js`, `backend/src/services/pulseTransaction.js`,
and `backend/test/pulseTransaction.test.js`. Seven Node tests pass using a fake
transactional database; they do not validate MySQL crash recovery or ambiguous
commit outcomes. JavaScript syntax checks pass. The in-memory mock database does
not implement real rollback semantics.

Still required: proven power-fail-safe persistence, event ACK and replay,
trusted clock synchronization, uncertain event handling and reconciliation,
database atomicity, central idempotency, overflow reporting, and fault-injection
tests. Existing firmware and serial pulse protocol have no such guarantees.

The signal qualifier is in
`firmware/pulse_state_machine.h`, with C++ test cases in
`firmware/tests/pulse_state_machine_test.cpp`. It requires a stable low on startup,
qualifies both levels with a 50 ms interval, accepts only rising transitions, and
preserves the 1.5-second lockout. The sketch now uses a GPIO CHANGE interrupt,
bounded edge and pulse queues, and a separate capture task. Overflow is reported
over serial but events can be lost when queues fill.
The C++ test source passed a syntax-only
check using the installed Xtensa compiler; the tests have not been executed.
Arduino IDE, its bundled CLI, and ESP32 Arduino Core 3.1.1 were located on Windows.
The full sketch compiled with `esp32:esp32:esp32` on Core 3.1.1; this confirms
compilation only, not physical board compatibility or runtime correctness. No
firmware was uploaded. The test executable has not been run on a host or ESP32.
The sketch must not be deployed until fault injection and hardware validation.

The sketch now uses a separate worker to append fixed-size checksummed event
records to LittleFS before legacy delivery. Each record has a random 128-bit ID,
monotonic time, an explicitly unknown UTC time, and cycle time. Existing records
are scanned on startup and never automatically formatted or deleted. Capacity is
1024 records. LittleFS distributes writes but lifetime has not been measured.
The unacknowledged journal eventually fills: recovered events are retained but
are deliberately not replayed through the legacy protocol, which lacks deduplication.
The updated Pi logs `storage_health` and device `error` messages; older Pi code does not.
The RAM queue may overflow during prolonged storage failure; power loss before a
record is flushed can lose an event. Serial health reports are not durable. A partial
record or checksum error blocks appends and requires recovery. Random IDs have a
collision/entropy risk and do not constitute a deterministic uniqueness guarantee.
Flash operations may affect ISR availability on ESP32 and require target-specific
IRAM and power-failure testing. No reclamation, ACK or reconciliation is implemented.
The updated sketch compiled for generic ESP32 with Arduino Core 3.1.1; no hardware,
power-loss, flash wear, recovery, or automated journal tests were performed.

Partial protocol v2 groundwork: `backend/migrations/001_uncertain_pulse_events.sql`
defines a unique event ID table, and the Pi serial handler calls
`uncertainPulseEvents.js` and sends an ACK only after an uncertain event commits.
The migration has not been applied. The current ESP32 does not transmit v2 events,
consume their ACKs, replay, or reclaim journal records. Legacy/v2 migration safety,
historical reconciliation and central delivery are not implemented. Do not deploy.
Five new fake-database tests exercise validation, duplicates and failure rollback;
the combined twelve backend tests pass. They do not exercise serial ACKs, actual
MySQL durability or any firmware/journal failure. The unchanged firmware compiled
again for generic ESP32 with Core 3.1.1; it was not uploaded.

The Pi now responds to `protocol_hello` version 2 after checking for an InnoDB
uncertain-events table with an event-ID primary key. Its response explicitly sets
`productionReady: false`: successful negotiation only permits uncertain archival,
not production counting. Legacy pulse messages are rejected after v2 negotiation
on that serial connection. Six capability tests and the twelve prior backend tests
pass with simulated databases; serial negotiation and actual MySQL were not tested.
The ESP32 does not yet initiate the handshake. Time synchronization, event replay,
reclamation, historical attribution and reconciliation remain unimplemented.

Archive-only v2 negotiation is now disabled by default and is permitted only with
`PULSE_V2_ARCHIVE_TEST=true` and `NODE_ENV` other than `production`. This is not
an end-to-end test mode: firmware delivery, retries, recovery and reclamation are
still missing. Nineteen backend unit tests pass against simulated databases; no
end-to-end delivery, journal interruption, serial or device tests have been run.

Latest firmware work serializes journal append/recovery and test-mode reads with
a mutex; test-mode reads do not wait for the mutex. Both default and archival-test
sketches compile on Core 3.1.1. This does not implement journal reclamation or
prove LittleFS power-failure behavior. The test-mode sender advances in RAM on
ACK and retries from the beginning after restart; flash usage never decreases.
Time synchronization, production reconciliation and central idempotency remain
unfinished. Do not deploy; validate the physical interlock with a qualified controls
engineer before the eventual controlled 24-hour test.

Latest archival-test work adds batched ACK-prefix compaction using a temporary
file, a backup and a checksummed metadata record. Recovery restores the backup if
the active journal is absent; if both exist, it checks the saved boundaries and
compares the entire replacement against the expected backup suffix before removing
the backup. Mismatches preserve data and stop recovery. No compaction simulation,
power-cut or journal-failure tests were run, so crash safety and LittleFS
rename/flush assumptions are unverified. This applies only to the separate
archival-test journal, not the legacy journal.

Central HTTP sync now times out stalled requests after 15 seconds. Both firmware
configurations compiled on ESP32 Core 3.1.1 and 19 existing backend unit tests
passed against fake databases. No firmware journal simulation, real MySQL, time,
serial, or end-to-end production-count validation was performed. NTP, time
transfer, historical attribution, reconciliation and central v2 idempotency are
still unimplemented. No software was deployed.

The Pi v2 receiver now uses `pulseV2Delivery.js`, which waits for a database
commit before attempting its ACK and propagates serial write errors. Three new
software tests cover a lost ACK followed by a duplicate retry, a failed commit,
and a message received before negotiation. All 22 backend tests passed using
simulated database connections. These are not ESP32-to-Pi integration or real
MySQL durability tests. A native GPIO test build was attempted using the installed
MSVC compiler, but the Windows SDK C headers are absent (`assert.h` not found),
so the C++ executable could not be built or run.

Deployment is intentionally blocked: complete and test the remaining protocol,
take separate database and configuration backups, test on an isolated Pi and ESP32,
and obtain a controls engineer's approval before connecting the CNC interlock.
For rollback, stop the backend and restore the affected source files from
`REP_IoT-before-pulse-hardening-5e61e8e.zip`; preserve newer unrelated changes and
back up data first. This also restores the former automatic-resume behavior, so it
must not be done on a connected machine without engineering review.
# Latest software status (supersedes earlier progress notes)

Production v2 remains **disabled**. This work does not establish production
readiness. No firmware was uploaded and no migration or deployment was performed.

- Draft migrations 006 and 007 add machine-observation history and persistent
  clock exchange evidence. Migrations 001–007 were applied only to a disposable
  MySQL 8.0.35 test schema; they were not applied to production.
  History begins at its baseline and describes application/interlock status, not
  independently measured machine state. Historical coverage and clock corrections
  still require validation.
- In isolated simulated mode, clock confirmation requires persistence of the
  matching exchange evidence. Reconciliation checks the evidence and the entire
  uncertainty interval, and atomically promotes eligible events; missing or
  conflicting proof stays uncertain. The simulated 200 ppm value is not a
  validated production bound. Production reconciliation remains disabled.
- The simulated historical path uses a matching closed snapshot and history,
  appends a zero-target correction without updating the unrelated live segment,
  and carries event identity to the central transaction. Part/operator conflicts,
  missing snapshots (including zero-count closed segments), ambiguous history or
  absent clock evidence remain unresolved. The central identified-pulse route is
  explicitly blocked outside the simulated archival mode and in production.
- The snapshot and reset now use one transaction and a machine-row lock.
  Reconciliation retries deadlocks and lock timeouts only before commit; a
  failed or interrupted commit is not blindly retried. Central identified-pulse
  processing locks the machine row before checking the unique event ID. This
  protects the tested paths; it does not establish cross-process safety for every
  existing schedule, status, legacy pulse or interlock operation.
- ESP32 default and archival-test firmware compile with Arduino ESP32 Core 3.1.1.
  The backend suite passed 67 tests, including an isolated MySQL 8.0.35 test.
  Six independent Node processes concurrently reconciled the same event; six
  concurrent deliveries, eight concurrent central transactions, concurrent
  resets, rollback, and an actual induced InnoDB deadlock were tested. The test
  also checked delayed corrections on both databases and ran the existing OEE
  calculation against committed pulse rows. Midnight and shift-boundary tests
  cover Asia/Kolkata, including uncertainty intervals crossing boundaries. The
  database used a minimal test schema, not a copy of the live installation.
  A native
  recovery-policy test exercised 128 flag combinations and ten modelled
  compaction interruption points; it does not emulate LittleFS writes, flush,
  rename durability or real power failures. Full hardware-to-database end-to-end
  behavior and production-schema migrations remain untested. MySQL TIMESTAMP has second precision, so v2 writes explicitly
  truncate the legacy field and retain milliseconds in event_timestamp_ms.
  Session/driver timezone alignment across real installations remains unresolved;
  the isolated integration test explicitly used UTC sessions. These results are
  not claims of exactly-once operation in production.
- Complete full-schema and HTTP/dashboard integration tests, verify OEE and central
  correction semantics for missing or conflicting history, establish a validated end-to-end timing bound and safe
  state/shift history, and independently validate storage recovery before enabling
  a production path. See V2_MAINTENANCE_RUNBOOK.md for backups, rollback and the
  qualified-controls-engineer and 24-hour validation requirements.

# Latest full-schema and uncertainty-bound work

The v2 production path is **not yet production-ready and remains disabled**.
The source does not establish validated hardware clock drift or complete history,
and the archival reconciliation and central route remain test-only.

- Migration 008 stores each promoted event's uncertainty on the pulse record.
  Central synchronization rejects missing bounds, includes the bound in
  duplicate verification, and requires the whole interval to fit within a
  current or uniquely matching closed segment. Previously, using only the
  candidate instant could count a boundary-crossing event in the wrong segment.
- Migrations 001–008 were applied only to two disposable MySQL 8.0.35 databases
  built by the actual db-setup script. Actual authenticated API routers were
  mounted on localhost and tested for event replay, central sync, machine counts,
  historical production summary, OEE report, stopped events and corrections.
  The fixture does not start MQTT, actual USB serial or the production server.
- The backend suite passed 74 tests. A host-filesystem model uses real writes,
  flushes and renames to simulate compaction interruptions and corruption. This
  model is not the firmware implementation and does not verify LittleFS or real
  power-loss behavior. The native policy model also remains limited as above.
- A deployable production reconciliation worker and central v2 readiness path
  are still not enabled or validated. Remaining software gaps include reliable
  handling of missing closed-segment evidence and comprehensive HTTP/schema
  failure and concurrency testing. Hardware acceptance includes measured clock
  bounds, ESP32/Pi serial and LittleFS power cuts, qualified interlock inspection,
  and the controlled 24-hour validation. No migration or deployment occurred.

# Latest production-path work

Production v2 source paths are now wired, but activation is off by default and
this is **not authorization to deploy**. The production firmware uses a separate
journal and refuses the test-only drift macro. Its default build reports an
unvalidated build ID and zero drift, which cannot pass the backend gate.

The Pi protocol checks a machine-specific signed acceptance against the
self-reported firmware build and drift, and stores those values with each clock
proof. The production reconciliation worker and central synchronization both
recheck that acceptance, required InnoDB tables, unique indexes, history triggers,
UTC session and baseline before counting. Test flags are rejected in production;
unknown or conflicting proof remains uncertain. Production history coverage is
invalidated on serial reconnect or error and on a detected wall-clock jump. It
is re-established only after a current trusted clock exchange and a new observed
machine-state transition. This deliberately leaves older events uncertain when
the process cannot establish continuous coverage.
Migration 009 is required on both databases and has only been applied to
disposable test schemas. Acceptance signatures attest to a human approval;
the firmware build ID is not hardware cryptographic attestation.

The 77-test backend suite passed, including the actual production worker and
central HTTP branches with temporary synthetic signed approvals, full application
schemas, retries, an injected wall-clock jump and delayed historical corrections. The actual firmware journal
compaction/recovery functions were executed on a fault-injecting in-memory host
filesystem shim. This does not establish LittleFS durability under power loss.
The default, archival-test and production-v2 configurations compiled with ESP32
Arduino Core 3.1.1. The production build used the unvalidated default ID and zero
drift, so it cannot negotiate production v2. No production migration, firmware
upload or deployment has occurred.

Remaining gaps include complete device-to-database testing, real GPIO/USB and
flash failure behavior, verified oscillator and serial timing bounds, full
cross-process schedule/status race coverage, and proof that clock continuity
monitoring and event bounds cover all clock steps and corrections. The physical interlock must be validated by a qualified controls engineer;
the accepted maintenance window and controlled 24-hour test remain required.

# Latest software validation

- Clock coverage now expires 120 seconds after the last confirmed exchange and
  compares wall time with a fixed monotonic reference, so small consecutive
  corrections cannot simply reset the comparison. Failed writes, disconnects,
  stale replies and corrections during evidence persistence cannot renew it.
  Detected expiry or discontinuity is logged and leaves subsequent events
  uncertain. This sampled monitor cannot prove that every possible clock step,
  rapid reversal, database-host clock correction or NTP error was observed.
  Detected discontinuities are logged; there is no durable incident ledger or
  automated re-audit of events already counted before detection.
- The local production protocol harness compiles the actual firmware hello,
  event serializer and ACK parser from the sketch. With mocked GPIO and storage,
  its emitted event passed through the Pi receiver, production reconciliation,
  full-schema MySQL and central HTTP route; a lost ACK and duplicate retry were
  tested. The harness does not execute the complete compiled ESP32 image or USB.
- Full-schema tests exercised forward/backward corrections, expiry, a status
  change while reconciliation waited on a row lock, and a concurrent segment
  closure with a historical correction. The backend suite passed 79 tests.
  The actual firmware journal recovery functions also passed the host
  fault-injection shim. LittleFS and physical power-cut semantics remain hardware
  acceptance work.
- Production remains off by default. Do not deploy: independent proof of clock
  continuity and central database-history timing, complete cross-process race
  coverage, and the qualified physical acceptance remain outstanding. The
  signed acceptance files used by tests were temporary synthetic credentials.

# Latest clock-incident implementation

- Draft migration 010 adds durable clock sessions, incidents and event audits.
  A previously open session is recorded as an unclean-restart incident when a
  new trusted session begins. Detected discontinuities, expiry, firmware restart,
  communication and clock-validity failures close the session as incidents;
  database-write failures keep promotion blocked and leave the open session for
  recovery. Unknown affected intervals deliberately cover all identified events.
- The production worker rechecks timestamp proof, firmware/drift, machine state,
  schedule, shift and segment evidence and records `needs_review` per potentially
  affected counted event. It never deletes or moves an event or changes a count.
  Audits are idempotent, survive restart, and incidents/flags are synchronized to
  central using commit-confirmed retries. Authenticated read endpoints expose them.
- Application and database clock samples are compared with a bounded request
  interval; Chrony/timedatectl and monotonic references are used on the Pi.
  Sampling cannot guarantee detection of a fast correction and reversal between
  samples, correlated clock errors, or all database-host clock faults. Detection
  time and all-zero boot/sync identifiers on central-only failures are explicitly
  uncertain, not reconstructed evidence.
- The full backend regression suite passed 81 tests using disposable MySQL 8.0.35
  schemas. It exercised unclean-session recovery, both clock-step directions,
  expiry, database mismatch, delayed storage failure, automatic re-audit, altered
  proof, duplicate/lost-response incident synchronization and central audit flags.
  All three firmware configurations compiled on ESP32 Arduino Core 3.1.1.
- The ledger flags events for review. The migration 011 authorized correction
  workflow described below can exclude or restore an already counted identified
  pulse; it does not invent or reattribute an uncertain event. Production remains
  disabled by default and no production migration, upload or deployment occurred.
- A central v2 event already flagged `needs_review` is not newly counted; an
  identical event already counted remains idempotently acknowledged. The
  current incident interval is deliberately unbounded when the correction size
  is unknown. A local persistent spool now retains incidents across a database
  outage, including before a durable session exists, subject to storage availability.

## Authorized corrections and local incident fallback

- Migration 011 adds a unique correction ID, immutable authorization/reason
  history and a pulse inclusion flag on both databases. A Supervisor or Admin
  explicitly confirms an `exclude` or `restore` on the owning Pi. The original
  pulse remains; the flag, correction ledger and live counter or uniquely
  established closed-segment adjustment commit in one transaction. SQL row locks,
  correction identity and current-state checks prevent duplicate changes.
  Corrections synchronize to central in order with idempotent commit-confirmed
  retries. Reports, shift counts and OEE input queries exclude corrected pulses;
  OEE formulas are unchanged. No arbitrary unproven pulse or historical assignment
  is created. The workflow is an authenticated API, not a dashboard form.
- The incident spool writes a flushed file before attempting its database
  transaction, recovers completed pending files after restart, and retries at
  startup and every five seconds. DB replay uses the same incident ID and deletes
  a spool file only after commit. A corrupt partial file or local storage error is
  reported and blocks trusted attribution instead of being discarded. This
  depends on a writable persistent local filesystem and normal OS/storage fsync
  semantics; sudden power loss, storage hardware faults, and fast clock steps
  between observations cannot be ruled out. Separate directories are required
  per backend instance. The central sync key and production readiness gates are
  unchanged.
- Disposable MySQL full-schema HTTP tests exercise concurrent authorized
  requests, audit-write rollback, exclusion/restore, closed-segment corrections,
  original pulse preservation, OEE input, lost central response and replay,
  database outage and incident recovery. No genuine acceptance record was
  generated. Hardware validation, actual LittleFS power-cut behavior, interlock
  review and the controlled 24-hour test remain pending.
- Final software checks: 83 backend tests passed against disposable MySQL 8.0.35,
  including the real application schema and HTTP routes; the host-compiled actual
  firmware journal and production protocol tests passed. Default, archival-test,
  and production-v2 sketches compiled with ESP32 Arduino Core 3.1.1. These are
  software checks, not evidence of physical machine, power-cut or interlock safety.
  The production compilation uses unvalidated defaults and cannot negotiate
  production until a separately approved firmware ID and measured drift are supplied.

