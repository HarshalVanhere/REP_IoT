# V2 staged cutover and rollback

Stage the backend, dashboard and firmware source outside both active installations.
Verify SHA256SUMS.txt after transfer. Record each host's active executable,
service configuration, environment, operator assignment and PPC schedule. Preserve
its current source and dashboard as a matched previous release. Protect the
environment and signing material separately.

Use the existing verified backup procedure on both databases before cutover.
Compare installed migrations 001 through 011 with the target schema. Apply 012
only to the gateway after checking for an existing command receipt table.
Retain all rows and verify InnoDB and the command_id primary key. Keep remote
control disabled while staging. Build firmware for the qualified board and
approved limits, record source and binary digests and preserve journals. Keep
the current watchdog until its replacement is qualified.

For fleet deployments use the per-machine credentials and TLS endpoints in FLEET_ONBOARDING.md.
In the legacy single-station configuration the central task uses GATEWAY_CONTROL_URL_1313 (an HTTPS origin) and
GATEWAY_CONTROL_KEY_1313. Provision the corresponding GATEWAY_CONTROL_KEY
on Pi 1313 through protected site configuration. Install a certificate valid
for the configured gateway name and provision its CA on central, for example
through NODE_EXTRA_CA_CERTS before starting Node. Require certificate
verification. Set GATEWAY_CONTROL_MAX_CLOCK_SKEW_MS to the validated
relative host clock error and GATEWAY_CONTROL_ENABLE=true only on the
approved host scopes. The serial protocol requires the updated firmware
for remote commands. An unknown command outcome requires checking machine
state before another operator request.

Verify the service identities, approved TLS origin, machine-specific keys and
signed scopes before enabling a new release. During the approved cutover,
start central before the gateway and verify service health, effective acceptance,
active schedule, event IDs and both ledgers. The gateway restart requests STOP.
Resume requires the responsible operator's explicit action.

If a check fails, suspend further command issuance and follow the site's
machine isolation procedure. Preserve new receipts, pulses, clock incidents,
corrections and journals. Roll back application files and their matched
dashboard only after verifying that the previous version understands the
current database and journal formats. Retain additive tables. Use the
previous acceptance only when still valid for that exact source/configuration.
If compatibility or authorization is uncertain, keep control disabled and
retain the recovery evidence. Restoring a stale database or flashing a prior
full image over pending events can lose production data.

For an offline application switch, place verified source in backend/src.v2-staged
and static assets in frontend/dist.v2-staged. With the corresponding service
stopped, run `python swap-v2-directory.py <absolute-backend-directory> src`
and `python swap-v2-directory.py <absolute-frontend-directory> dist`.
After a partial switch, roll back only the directories already switched using
the same command with `--rollback`. A process interruption between renames
can leave the live name absent. In that case restore the retained
`.v2-previous` directory to the vacant live name after verifying its digest.
Keep the service stopped until the matched source and assets are in place.
