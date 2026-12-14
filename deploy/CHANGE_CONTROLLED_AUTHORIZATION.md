# Change-controlled V2 production authorization

This describes an implementation for review; it is not an issued acceptance,
site approval or proof of physical qualification. The current trial is not
automatically upgraded. Both backends continue to reject absent or invalid
signatures, incompatible firmware, incomplete migrations and clock evidence.

A version 2 signed payload uses the existing canonical fields, in the existing
order through `expiresAt`, followed by `issuedAt`, `reviewPolicy`,
`edgeScopeSha256`, `centralScopeSha256`, in that order. `expiresAt` must be
JSON null and `reviewPolicy` must be `change-controlled`. `issuedAt` is an
ISO UTC timestamp, not in the future. Each scope hash is the output of
`authorizationScopeDigest` from the exact deployed backend source and service
environment on its respective host. The authorized signer must validate the
scope, firmware build ID, drift and uncertainty limits, qualification and site
approval before signing. Sign the exact canonical JSON using the site's existing
Ed25519 key; do not put that private key on an untrusted host.

The version 2 signature binds both host scopes to one machine-specific record.
Source and selected configuration changes require an explicitly reviewed and
signed replacement; replacing the signed file is picked up without restarting
an already running compatible backend. A first deployment of this code itself
requires coordinated service deployment and may interrupt monitoring. Stage and
verify the new record and code together and follow the site's control-safety
procedure. A mismatched scope fails the existing production gate, potentially
causing a watchdog STOP; do not alter covered files in place during production.

Firmware identity is checked during protocol negotiation. Software hashes do
not detect all physical hardware, wiring, power, CNC, operating-system or site
policy changes. Record those in site change control and revoke/reissue the
authorization when required. The scope digest does not authenticate a running
process against hostile modification. Safety protection, clock validation and
qualified machine control checks remain independent requirements.

The separate watchdog change is disabled by default. It needs an approved
maximum clock-rate bound and controls-engineer authorization. Events without a
current clock anchor, events arriving too late, duplicate inserts and events
from an earlier boot fail closed. A delay inside the two-second freshness window
cannot be distinguished from immediate delivery. Verify this residual limit and
the expected STOP behavior in an isolated test before deployment.

## Data-only site acceptance

The owner confirmation dated 13 December 2026 is the site acceptance source; no separate approval file, photo or video is required. See `SITE_ACCEPTANCE_STATUS.json`. Owner-attested onsite results must not be described as automated measurements.

A signed data-only record may use `interlockValidated: false`. Counting retains clock, journal, schema and timestamp-evidence checks. Physical Resume additionally requires the physical-control policy and explicit control enablement; the firmware capability remains `productionReady: false` while control is isolated. A missing numerical drift limit must not be filled from an assumed or guessed value. The installed data firmware and pilot record now use the owner's provisional 100 ppm limit; each new station needs a matching, machine-specific record.

`validate-clock-evidence.py` compares actual clock-exchange records against an explicitly supplied ppm limit (`--limit-ppm`). It requires at least one conclusive 12-hour window per recorded ESP32 boot and reports inconclusive windows as unsupported. The limit is supplied by the responsible engineering review; the tool neither chooses nor approves it. It reports observed average rate only and does not qualify temperature, voltage, aging or instantaneous drift. On 14 December, the identified pilot firmware passed with 547 samples and two qualifying windows at 100 ppm. The measurements are retained in protected recovery storage and the result is recorded in `SITE_ACCEPTANCE_STATUS.json`; they are not a blanket acceptance for different boards.

In this mode, the gateway's permit-relay status is not treated as production activity. A newly verified, recent cycle event with unambiguous active schedule attribution can update reporting status and counts; stale or replayed events cannot create a new Running interval. This database/reporting update does not issue Resume. The existing watchdog and schedule-sync safety paths may still request STOP; those commands cannot authorize motion and remain subject to the site's machine-control procedures.
