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
