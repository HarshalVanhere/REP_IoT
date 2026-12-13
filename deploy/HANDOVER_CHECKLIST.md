# Handover completion checklist

This is the working completion record for release `d1f2444956cb9927`, not a certificate that the CNC is commissioned. Owner deployment approval is already recorded in the conversation. Do not request another approval file.

## Completed

- [x] Pi dashboard/onboarding update deployed without backend restart; served-page hash matched.
- [x] Central dashboard/onboarding update deployed; operator-confirmed health and served-page check passed.
- [x] No schedule/operator displays **Waiting for production**; no fabricated operator fallback.
- [x] New-station schema-only setup and initial administrator provisioning tested on disposable MySQL.
- [x] Empty-directory acceptance installation corrected; existing qualification/signature checks retained.
- [x] Existing 40-station, synchronization, replay and affected regression evidence retained and reused.
- [x] Pi database copy checksum verified and restored unchanged on isolated MariaDB: 16 tables checked.
- [x] Central database copy checksum verified and restored unchanged on isolated MySQL: 15 tables checked.
- [x] Central application and configuration archives are readable; protected recovery copy retained.
- [x] Installed application image and previous full-flash backup retained with hashes.
- [x] Handover guide covers setup, flashing, signals, configuration, enrollment, startup, PPC and recovery.
- [x] Source pushed to Git; credentials, snapshots and generated staging files excluded.
- [x] Obsolete trial/incident scripts and seven disposable build/rehearsal directories removed; build metadata retained.
- [x] Pi service/TLS configuration exported, copied off-device and hash/readability verified on 10 December 2026.

## Next Pi visit — one coordinated session

1. LAN/SSH access restored on 10 December. Serial STOP recovery correction deployed on Pi; gateway acknowledged STOP at 04:40:05 UTC. Release 01e99033e8f69d34 includes this correction; central still runs d1f2444956cb9927.
2. Pi configuration backup is now in the protected recovery set as pi-configuration.iR9eZL36.tgz. Retain it with the database restore proofs and serial correction rollback copy.
3. Confirm current backend, database, serial heartbeat, installed firmware identity and synchronization. Reuse previous readback evidence if the device/image has not changed; do not flash solely to repeat a test.
4. Complete the actual ESP32 clock-bound and interrupted append/compaction qualification. The currently installed build declares zero qualified drift; neither zero nor a previous trial allowance is a usable measured production bound.
5. With the CNC safely isolated and the technician present, verify the actual Run Enable contact on STOP and power/communication loss, inhibit after recovery, revised watchdog behavior and deliberate manual Resume. Record actual outcomes. Do not bypass native CNC safety.
6. Set the final central process TLS trust and measured host-clock skew configuration. Complete the authenticated command/acknowledgment path with the physical connection isolated before controlled interlock commissioning.
7. Install the qualified firmware and correctly scoped, signed non-expiring acceptance on both hosts only when the preceding technical prerequisites are satisfied. Owner approval is already available; measurement fields cannot be invented.
8. Assign the real PPC job/operator and witness a bounded production interval against the CNC indication. No assignment remains a valid waiting state; unverified events stay outside verified OEE/counts.
9. Add the final receipts and Pi configuration export to the recovery manifest, verify the completed archive and only then remove predecessor recovery backups. Preserve the owner-controlled signing key separately.

Do not re-run completed fleet/load/regression tests unless a changed component or actual failure makes them relevant. No routine source-code edits are required for another equivalent CNC: use the common qualified image, a unique station configuration/profile and that machine's installation checks.

## Data-only V2 follow-up — 13 December 2026

The source now separates verified data counting from physical control. A signed
data-only acceptance can count fresh, uniquely identified events only when
timestamp evidence, migration-backed PPC history, schedule attribution and
transactional database checks pass. The isolated relay status is not treated as
proof that the independent CNC is producing. A verified recent event may update
reporting status; that update sends no command. Physical Resume remains behind
the separate physical-control policy and `GATEWAY_CONTROL_ENABLE`.

The 13 December clock dataset at `build-check/clock-evidence-20261213.json`
contains 8,981 exchanges across nine ESP32 boots. Compared with 100 ppm, the
five boots with at least one 12-hour window have all observed windows within the
comparison limit. Four boots have no 12-hour window. The rows contain no
firmware build identity, and 100 ppm is not approved by the site record. The
strict validator therefore reports the dataset as insufficient for production
authorization; it must not be used to fill the missing signed firmware limit.
The earlier `clock-assessment-100ppm-20261213.json` report is superseded because
it marked this incomplete multi-boot dataset supported. The stricter rerun is
`build-check/clock-assessment-current.json`. The installed firmware's recorded
drift remains zero.

Validation on this source: all 37 backend test files ran (108 passed, 5
disposable-MySQL integration tests skipped because the configured disposable
server was not available); all 13 firmware Python tests passed; the frontend
production build passed. These checks do not deploy code or apply database
migrations. No live Pi or central backend deployment was performed. Keep
physical control disabled and do not claim production V2 counting is live until
the measured firmware-specific limit, signed data-only acceptance, compatible
schema and coordinated host deployment are all verified.

The source commit `eea9e9841de703e08ea35642ee2991584c03540a` was pushed on
13 December 2026, triggering provider deployments. GitHub records Vercel as
succeeded, but the site is SSO-protected so application behavior could not be
verified. Render's deployment failed; its `/api/health` endpoint returned no
response during a 100-second check. Railway reported success followed by
failure. Provider deployment logs require authenticated dashboard access and
were not available, so the failure causes remain unresolved. Do not treat
these source-provider statuses as Pi/central deployment or live production
activation. Diagnose the provider failures and verify protected runtime access
before claiming the hosted deployment is ready.
