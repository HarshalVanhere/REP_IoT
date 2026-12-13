"""Remove a stale preferred source's precedence; never step time or restart services."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile

parser = argparse.ArgumentParser()
parser.add_argument('--apply', action='store_true')
args = parser.parse_args()
config = Path('/etc/chrony/chrony.conf')
before = config.read_bytes()
old = b'server time.cloudflare.com iburst minpoll 6 maxpoll 6 prefer'
new = b'server time.cloudflare.com iburst minpoll 4 maxpoll 5'
if before.splitlines().count(old) != 1:
    raise SystemExit('Expected source configuration not found; no changes made')

def chrony(*command):
    return subprocess.check_output(['chronyc', '-n', *command], text=True, timeout=10).strip()

addresses = []
for line in chrony('sources').splitlines():
    fields = line.split()
    if fields and fields[0].startswith('^'):
        address = fields[1]
        if chrony('sourcename', address) == 'time.cloudflare.com':
            addresses.append(address)
if len(addresses) != 1:
    raise SystemExit('Expected one explicit Cloudflare source; no changes made')
if not args.apply:
    print(json.dumps({'ready': True, 'source': addresses[0], 'configurationSha256': hashlib.sha256(before).hexdigest(),
                      'changes': 'remove prefer; poll every 16-32 seconds; no restart or clock step'}))
    raise SystemExit(0)
if os.geteuid() != 0:
    raise SystemExit('Run with sudo for configuration and chrony control access')
backup_root = Path('/var/backups/rep-iot')
backup_root.mkdir(mode=0o700, parents=True, exist_ok=True)
backup = Path(tempfile.mkdtemp(prefix='chrony-', dir=backup_root))
shutil.copy2(config, backup / 'chrony.conf')
updated = b'\n'.join(new if line == old else line for line in before.splitlines()) + b'\n'
temporary = config.with_name('chrony.conf.rep-iot.tmp')
with temporary.open('xb') as output:
    output.write(updated)
    output.flush()
    os.fsync(output.fileno())
shutil.copymode(config, temporary)
os.replace(temporary, config)
# Apply the same changes to the running daemon; do not restart it or use makestep.
# If a command fails, retain the saved original and report the partial operation.
try:
    for address in addresses:
        chrony('minpoll', address, '4')
        chrony('maxpoll', address, '5')
        chrony('selectopts', address, '-prefer')
    chrony('reselect')
    chrony('burst', '4/4')
except Exception:
    raise SystemExit(f'Runtime update incomplete; configuration backup: {backup}. No service restart or clock step requested.')
print(json.dumps({'applied': True, 'backup': str(backup), 'clockStepped': False, 'servicesRestarted': False}))
