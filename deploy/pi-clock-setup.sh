#!/bin/sh
# Run only during the approved maintenance window on the Pi, as root.
set -eu
if ! command -v chronyc >/dev/null 2>&1; then
  printf '%s\n' 'Install and configure chrony before enabling the Pi clock-evidence service.' >&2
  exit 1
fi
timedatectl set-timezone Asia/Kolkata
timedatectl set-ntp true
timedatectl show --property=NTPSynchronized --value
