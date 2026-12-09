#!/usr/bin/env bash
# Read-only collection of the Pi's missing configuration. Does not restart,
# reconfigure, flash, stop or resume any service or machine. Contains secrets:
# transfer the resulting archive only to the protected recovery directory.
set -euo pipefail
umask 077
if [[ ${EUID} -ne 0 ]]; then
  echo 'Run with sudo so the actual TLS private key can be backed up.' >&2
  exit 1
fi
service=${1:-cnc-backend.service}
if [[ ! $service =~ ^[A-Za-z0-9_.@-]+\.service$ ]]; then exit 1; fi
owner=$(systemctl show "$service" --property=User --value)
app=$(systemctl show "$service" --property=WorkingDirectory --value)
if [[ ! $owner =~ ^[a-z_][a-z0-9_-]*$ || $owner == root || ! -d $app || ! -f $app/.env ]]; then
  echo 'Unexpected service user or application directory; no backup attempted.' >&2
  exit 1
fi
owner_home=$(getent passwd "$owner" | cut -d: -f6)
if [[ ! -d $owner_home || $owner_home == / ]]; then exit 1; fi
destination="$owner_home/rep-iot-stage"
mkdir -p -- "$destination"
destination=$(readlink -f -- "$destination")
work=$(mktemp -d "$destination/pi-configuration.XXXXXXXX")
archive="$work.tgz"
systemctl cat "$service" > "$work/effective-service.txt"
systemctl show "$service" --property=User,WorkingDirectory,ExecStart,EnvironmentFiles,DropInPaths,Restart,RestartUSec,ActiveState > "$work/service-properties.txt"
date -u +%FT%TZ > "$work/collected-at.txt"
hostname > "$work/hostname.txt"
cp -- "$app/.env" "$work/backend.env"
items=(etc/rep-iot/tls etc/chrony)
for item in "etc/systemd/system/$service" "etc/systemd/system/$service.d" etc/nginx/sites-available/rep-iot-control etc/nginx/sites-enabled/rep-iot-control; do
  if [[ -e /$item || -L /$item ]]; then items+=("$item"); fi
done
# These two prerequisites are required for this pilot's actual configuration.
for item in etc/rep-iot/tls etc/chrony/chrony.conf; do
  if [[ ! -e /$item ]]; then echo "Required configuration missing: /$item" >&2; exit 1; fi
done
if [[ -L /etc/rep-iot/tls || ! -f /etc/rep-iot/tls/gateway.key || -L /etc/rep-iot/tls/gateway.key || ! -f /etc/rep-iot/tls/gateway.crt || -L /etc/rep-iot/tls/gateway.crt ]]; then
  echo 'TLS files are absent or linked outside the collected layout; review before exporting.' >&2
  exit 1
fi
tar -czf "$work/host-configuration.tgz" -C / -- "${items[@]}"
tar -czf "$archive" -C "$work" .
tar -tzf "$archive" > /dev/null
chmod 600 -- "$archive"
chown "$owner:$(id -gn "$owner")" -- "$archive"
sha256sum -- "$archive" > "$archive.sha256"
chmod 600 -- "$archive.sha256"
chown "$owner:$(id -gn "$owner")" -- "$archive.sha256"
# Only discard this invocation's scratch directory after archive readability
# was verified. The archive itself remains available to the service owner.
resolved=$(readlink -f -- "$work")
case "$resolved" in "$destination"/pi-configuration.*) rm -rf -- "$resolved" ;; *) exit 1 ;; esac
echo "PASS configuration exported; no service or control changes: $archive"
cat "$archive.sha256"
