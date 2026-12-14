"""Package allowlisted software from this checkout and a clean Vite build."""
from pathlib import Path
from hashlib import sha256
import json
import zipfile

ROOT = Path(__file__).resolve().parents[1]
files = {}


def include(path, name):
    if path.is_symlink() or not path.is_file() or name in files:
        raise ValueError(name)
    files[name] = path


for pattern in ('backend/src/**/*.js', 'backend/migrations/*.sql',
                'backend/package*.json', 'backend/.env.example', 'firmware/*.ino', 'firmware/pulse*.h',
                'firmware/journal_recovery.h', 'deploy/backupDatabase.mjs',
                'deploy/backup-database-cli.mjs', 'deploy/installAcceptance.mjs',
                'deploy/install-acceptance-cli.mjs', 'deploy/nginx-gateway-control.conf.template',
                'deploy/prepare-station.mjs', 'deploy/FLEET_ONBOARDING.md',
                'deploy/provision-initial-admin.mjs', 'deploy/HANDOVER_GUIDE.md', 'deploy/NEW_MACHINE_GUIDE.md',
                'deploy/export-pi-recovery.sh', 'deploy/observe-clock-qualification.cjs', 'deploy/validate-clock-evidence.py',
                'deploy/CHANGE_CONTROLLED_AUTHORIZATION.md', 'deploy/swap-v2-directory.py', 'deploy/V2_RELEASE_ROLLBACK.md'):
    for path in ROOT.glob(pattern):
        include(path, path.relative_to(ROOT).as_posix())

# Ship the existing verified binary, not an unreviewed rebuild or pilot credentials.
firmware_root = ROOT / 'build-check/data100-20261213'
artifact_hashes = json.loads((firmware_root / 'artifact-hashes.json').read_text())
for name, expected in artifact_hashes.items():
    path = firmware_root / 'out' / name
    if path.name != name or sha256(path.read_bytes()).hexdigest() != expected['sha256']:
        raise ValueError('Firmware artifact mismatch: ' + name)
    include(path, 'firmware/release/' + name)
app = (firmware_root / 'out/esp32_cnc_monitor.ino.bin').read_bytes()
if sha256(app).hexdigest() != '5412ce5fd4f3fb9532487e9040ba6a5ef347add366e6e4ce487446ccaab1e0c0':
    raise ValueError('Unexpected data firmware')
merged = (firmware_root / 'out/esp32_cnc_monitor.ino.merged.bin').read_bytes()
if len(merged) != 4194304:
    raise ValueError('Unexpected merged flash size')
for offset, suffix in [(0x1000, 'bootloader.bin'), (0x8000, 'partitions.bin'), (0x10000, 'bin')]:
    component = (firmware_root / 'out' / ('esp32_cnc_monitor.ino.' + suffix)).read_bytes()
    if merged[offset:offset + len(component)] != component:
        raise ValueError('Merged image component mismatch')
include(firmware_root / 'artifact-hashes.json', 'firmware/release/artifact-hashes.json')
include(firmware_root / 'build-manifest.json', 'firmware/release/build-manifest.json')
include(ROOT / 'deploy/ESP32_DATA_RELEASE.md', 'firmware/release/FLASHING.md')

dist = ROOT / 'build-check/v2-fleet-dashboard'
if not (dist / 'index.html').is_file():
    raise SystemExit('Build the dashboard with envDir:false before packaging')
for path in dist.rglob('*'):
    if path.is_file():
        if path.suffix not in {'.html', '.js', '.css', '.svg', '.png'}:
            raise ValueError(path)
        include(path, 'frontend/dist/' + path.relative_to(dist).as_posix())

sums = ''.join(f'{sha256(p.read_bytes()).hexdigest()}  {n}\n' for n, p in sorted(files.items()))
output = ROOT / 'build-check' / ('REP-IoT-V2-' + sha256(sums.encode()).hexdigest()[:16] + '.zip')
with zipfile.ZipFile(output, 'x', zipfile.ZIP_DEFLATED) as archive:
    for name, path in sorted(files.items()):
        archive.write(path, name)
    archive.writestr('SHA256SUMS.txt', sums)
with zipfile.ZipFile(output) as archive:
    for line in sums.splitlines():
        digest, name = line.split('  ', 1)
        if sha256(archive.read(name)).hexdigest() != digest:
            raise ValueError(name)
print(output, sha256(output.read_bytes()).hexdigest(), len(files), 'verified files')
