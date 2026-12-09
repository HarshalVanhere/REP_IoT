"""Package allowlisted software from this checkout and a clean Vite build."""
from pathlib import Path
from hashlib import sha256
import zipfile

ROOT = Path(__file__).resolve().parents[1]
files = {}


def include(path, name):
    if path.is_symlink() or not path.is_file() or name in files:
        raise ValueError(name)
    files[name] = path


for pattern in ('backend/src/**/*.js', 'backend/migrations/*.sql',
                'backend/package*.json', 'firmware/*.ino', 'firmware/pulse*.h',
                'firmware/journal_recovery.h', 'deploy/backupDatabase.mjs',
                'deploy/backup-database-cli.mjs', 'deploy/installAcceptance.mjs',
                'deploy/install-acceptance-cli.mjs', 'deploy/nginx-gateway-control.conf.template',
                'deploy/prepare-station.mjs', 'deploy/FLEET_ONBOARDING.md',
                'deploy/provision-initial-admin.mjs', 'deploy/HANDOVER_GUIDE.md',
                'deploy/CHANGE_CONTROLLED_AUTHORIZATION.md', 'deploy/swap-v2-directory.py', 'deploy/V2_RELEASE_ROLLBACK.md'):
    for path in ROOT.glob(pattern):
        include(path, path.relative_to(ROOT).as_posix())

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
