# REP_IoT fleet installation and onboarding

Use one Pi, one durable local database and one wired ESP32 per CNC. Central owns the schedule and reports. Each edge owns its serial link, local journal and watchdog. Record the machine ID exactly as registered. Use unique IDs even under case-insensitive Windows filenames and MySQL collations.

## Installation sequence and handover

Use this sequence for the pilot and each subsequent station. The detailed configuration and file names follow below. Record the release digest, station identity, result, evidence location and responsible person on the site's existing change ticket.

| Step | Work and acceptance evidence |
|---|---|
| 1. Identify and stage | Match the asset plate to the central machine ID. Record the Pi, ESP32, serial adapter, board and wiring revision. Stage the common release, TLS identities, approved firmware distribution and rollback files. Verify backups are readable before disturbing the existing installation. |
| 2. Install hardware under isolation | The site's authorized technician isolates the CNC under its approved procedure, mounts the Pi and ESP32, and connects power, LAN, USB, the isolated cycle-complete signal and the approved interlock interface according to that machine's reviewed drawing. Confirm signal compatibility, contact polarity, isolation, grounding and de-energized relay state against the drawing. Retain the independent CNC safety circuit. Record drawing revision and as-installed identities. |
| 3. Provision or verify firmware | Identify the installed application under isolation. If its digest, build ID and partition layout match the approved distribution, retain it. Otherwise preserve flash and journal, use the board's release-specific flasher manifest, read back the application region and compare its SHA-256 with the approved image. Check the negotiated build ID as a separate observation. |
| 4. Register and configure | Create the real machine row on central and its dedicated edge database. Prepare the station files as described below. Install the matching edge environment, central profile and TLS trust. Verify the local operator terminal identifies the wired machine and central lists it once. |
| 5. Assign production | PPC selects the actual machine, production date, shift, part, target, ideal cycle time and operator. Confirm the active schedule ID and operator on both the edge terminal and central dashboard before the witnessed run. |
| 6. Qualify and authorize | Reuse accepted evidence for the identified hardware and software scope. Complete the remaining checks below in one isolated session. The designated authority signs the machine-specific change-controlled record after reviewing the results. Preserve the previous watchdog until its replacement passes. |
| 7. Commission and release | Witness STOP and authorized resume, confirm the physical state and device acknowledgment, then reconcile the HMI delta with verified counts for the scheduled part. Check cycle time, downtime and OEE over the same interval and shift. Record unresolved events separately. The site owner records the release or rollback decision and hands over the backup location and recovery procedure. |

## Install the common software

1. Use the common fleet archive for the new edge. Retain the already deployed compatible central service when adding a machine; replacing central source would require reviewing its existing acceptance scopes. Check the archive's externally recorded SHA-256 before extraction. Stage in a new directory. Install backend dependencies from the lockfile with `npm ci --omit=dev` using the target host's Node runtime. Serve the packaged frontend. Keep host secrets, databases, queues, signed records and certificates outside the software release.
2. Follow `V2_RELEASE_ROLLBACK.md` for snapshots, migrations, cutover and rollback. Use a dedicated empty station database for a new Pi. Register the station in both databases through the existing Admin machine registration with its actual department, target and cycle time. Keep the initial state disconnected until wired. Never reset or seed an existing production database to enroll a station. Create the actual shift plan, part schedule and operator assignment centrally through PPC.
3. On central set `IS_EDGE_GATEWAY=false`, `NODE_ENV=production` and `FLEET_PROFILE_DIR` to the absolute directory of installed station profiles. Give only deployment administrators write access and the backend service read access. Central serves HTTPS to each Pi. Each Pi exposes the existing gateway command TLS proxy only to central. Issue a distinct key and certificate for each TLS endpoint with the hostname or IP used in its URL in its SAN. Install the trusted CA through the service environment (for Node, `NODE_EXTRA_CA_CERTS` at startup). Keep private TLS keys on their host. Use the supplied nginx command proxy template and its existing network restrictions. Enroll every existing sender before switching central to fleet authentication.

## Prepare each station

Use its hardware inventory, approved application image and recorded build manifest. The same qualified image can serve units with the same approved hardware and wiring. Station identity comes from the Pi service configuration and physical serial binding. A build ID identifies software and does not identify a particular ESP32. Record the board serial/MAC, Pi identity, serial adapter, firmware build ID, binary SHA-256 and wiring revision together. Use the stable serial-by-id path where available.

Create a JSON inventory file using these field names. Replace all example values, including both hash strings, with the site's values.

```json
{
  "machineId": "CNC_002",
  "serialPort": "/dev/serial/by-id/actual-station-adapter",
  "centralUrl": "https://central.example.invalid",
  "controlUrl": "https://cnc-002.example.invalid",
  "firmwareBuildId": "64 lowercase hex digits from the firmware build manifest",
  "firmwareSha256": "64 lowercase hex digits from the approved application binary"
}
```

Create an empty protected staging parent writable only by the deployment administrator. On Windows restrict the parent ACL before generating credentials. On Linux use mode 0700.

```powershell
node .\deploy\prepare-station.mjs .\station.json .\approved-application.bin C:\Restricted\NewStations
```

The command verifies the application digest and embedded build ID and reserves a new station directory. Use only its completed `prepared` child. Install its `<machineId>.json` under the configured central profile directory by same-volume atomic rename. Merge `edge.env.fragment` into the new Pi service environment along with its host-specific DB, user authentication, clock, TLS and acceptance settings. Keep a protected backup of these credentials. The profile contains a secret control key. The edge sync credential and control key serve separate purposes.

For the existing pilot preserve its staged control key, endpoint, records and database. Build its central JSON with fields `machineId`, `controlUrl`, `controlKey` and `syncSha256`. Compute the last field over the UTF-8 bytes of the **effective** edge sync key without a trailing newline. Fleet mode requires at least 32 characters. Rotate a shorter or previously shared key during the coordinated cutover. Install a profile only after verifying who controls its endpoint. Additional profile files are read on demand. Registering another machine leaves previously signed machines' profile digests intact.

Use the approved board-specific flashing procedure with the correct partition layout and application offset. Keep the original flash backup, journal and serial identity. The preparation tool only stages application bytes. In particular, writing an application binary at the bootloader offset or performing a full erase can destroy recoverable state. New boards need the matching bootloader and partition table from their approved firmware distribution.

## Commission and recover

Use a single isolated commissioning session for each physical installation, or one coordinated window covering multiple isolated machines. Reuse platform software evidence. For each unit reconcile the installed application identity, verify wiring and interlock fail-safe behavior, and confirm the physical pulse/HMI count against a real scheduled part. Reuse clock and journal qualification where the site's change authority accepts the same hardware and firmware scope. Record deviations. Qualify any revised watchdog against the actual timing bound, freshness threshold and interrupted journal behavior before enabling it.

Check station `/operator` against the machine ID returned by the local edge backend. The central dashboard uses the machine registry. Confirm the actual PPC entry and operator, the first evidence-backed count, cycle time, downtime transition and central OEE for that machine. Uncertain events stay visible separately until resolved through the existing evidence rules.

For permanent authorization follow `CHANGE_CONTROLLED_AUTHORIZATION.md` and the supplied installer. On the fleet release compute `authorizationScopeDigest(undefined, process.env, machineId)` in each exact service environment. Set intended final configuration under isolation before measuring its scope. Review and sign each machine's version 2 payload with `expiresAt: null` and `reviewPolicy: "change-controlled"`. After verification on both hosts, witness STOP and authorized resume under the site's isolation procedure. Archive the signature, installed hashes, commissioning evidence and rollback reference.

Configure the existing host service managers for startup and failure recovery. Restore checkpoints include DB access, TLS validity, free disk space, unsynced backlog, last heartbeat, clock evidence and unknown command receipts. A missed acknowledgment requires checking actual machine state before a new operator command. Verify one disconnected gateway can accumulate and drain its own queue while another remains online. Use realistic burst rates and outages during the rollout to establish central capacity and disk retention. For rollback restore the previous software/configuration pair under isolation and reconcile any records committed since backup before considering a database restore.

## One pilot cutover session

Before the shift window, stage the release and central TLS configuration, confirm backups, and bring the board-specific flash manifest, approved wiring drawing, clock/environment evidence, real PPC entry, and the site's authorized witness and signer. Reserve an isolated representative board with the same flash layout for the power-interruption checks. Preserve the pilot's live journal.

1. Under site isolation, record the HMI baseline, current interlock state, installed application readback and board identity. Resolve the installed build against its actual binary hash and the approved release manifest.
2. Close the remaining journal and timing evidence. Check interrupted append and compaction on the representative board. Review the maximum fast clock rate, the uncertainty interval and the two-second watchdog freshness ambiguity with the responsible engineer. Use the completed pilot evidence wherever its firmware, wiring and operating scope match.
3. Account for the Pi's restart-induced STOP. During the approved switch, verify both host scopes, migrations, TLS trust, one gateway's own PPC assignment and acknowledgment, and the recovery point for a rollback. Verify the LAN cannot bypass the central production-sync entry point.
4. Witness the interlock response to valid traffic, genuine signal loss, and recovery. Install permanent authorization only on the approved machine and configuration. Reconcile a witnessed run to the HMI delta, verified count, schedule, cycle time, downtime and central display. Record the site owner's release or rollback decision before returning the machine to production.
