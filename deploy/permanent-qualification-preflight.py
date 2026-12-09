#!/usr/bin/env python3
"""Read-only package preflight. Does not qualify, sign, flash or deploy."""
import hashlib
import json
import pathlib
import sys
import zipfile

PACKAGE_SHA256 = 'b0959b1a4ae79a48c955759832dc767928a1df1d852e0b7c05ca804fdda5d2e4'
REQUIRED = {
    'backend/src/services/acceptanceRecord.js',
    'backend/src/services/livePulseEvidence.js',
    'backend/src/services/watchdogService.js',
    'backend/src/services/productionPulsePolicy.js',
    'backend/src/services/serialService.js',
    'backend/src/services/piClockSync.js',
    'backend/src/services/uncertainPulseEvents.js',
    'backend/src/services/pulseV2Delivery.js',
    'backend/src/routes/api.js',
    'frontend/dist/index.html',
}


def inspect(package):
    data = package.read_bytes()
    archive_digest = hashlib.sha256(data).hexdigest()
    if archive_digest != PACKAGE_SHA256:
        raise ValueError('Candidate archive SHA-256 mismatch')
    with zipfile.ZipFile(package) as archive:
        if archive.testzip() is not None:
            raise ValueError('Archive corruption')
        names = archive.namelist()
        if len(names) != len(set(names)):
            raise ValueError('Duplicate archive entry')
        manifests = [name for name in names if name.endswith('/SHA256SUMS.txt')]
        if len(manifests) != 1:
            raise ValueError('Expected exactly one manifest')
        prefix = manifests[0][:-len('SHA256SUMS.txt')]
        seen = set()
        for line in archive.read(manifests[0]).decode('ascii').splitlines():
            digest, rel = line.split('  ', 1)
            path = pathlib.PurePosixPath(rel)
            if path.is_absolute() or '..' in path.parts or '\\' in rel or rel in seen:
                raise ValueError('Unsafe or duplicate manifest path')
            seen.add(rel)
            if hashlib.sha256(archive.read(prefix + rel)).hexdigest() != digest:
                raise ValueError('Manifest hash mismatch: ' + rel)
        if not REQUIRED <= seen:
            raise ValueError('Missing required files: ' + ', '.join(sorted(REQUIRED - seen)))
        files = {name[len(prefix):] for name in names if name.startswith(prefix) and not name.endswith('/')}
        if files != seen | {'SHA256SUMS.txt'}:
            raise ValueError('Archive contains files not accounted for in manifest')
        if any(n.lower().endswith(('.env', '.pem', '.sql')) or '/node_modules/' in n.lower() for n in files):
            raise ValueError('Candidate archive contains prohibited secrets or data')
    return {'archiveSha256': archive_digest, 'verifiedFiles': len(seen)}


def main():
    if len(sys.argv) != 2:
        print('Usage: python permanent-qualification-preflight.py <candidate.zip>', file=sys.stderr)
        return 2
    try:
        print(json.dumps({'package': inspect(pathlib.Path(sys.argv[1])),
            'deploymentReady': False,
            'remaining': ['Controlled LittleFS interruption instrumentation and physical evidence',
                          'Approved watchdog clock-rate bound and interlock validation',
                          'Signed change-controlled record and validated two-host cutover/rollback']}))
        return 0
    except (OSError, ValueError, KeyError, zipfile.BadZipFile) as error:
        print('STOP:', error, file=sys.stderr)
        return 1


if __name__ == '__main__':
    raise SystemExit(main())
