#!/usr/bin/env python3
"""Compare two existing backup files without modifying either copy."""
import argparse
import hashlib
import json
from pathlib import Path


def fingerprint(path):
    h = hashlib.sha256()
    size = 0
    with path.open('rb') as stream:
        while True:
            chunk = stream.read(1024 * 1024)
            if not chunk:
                break
            size += len(chunk)
            h.update(chunk)
    return size, h.hexdigest()


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('source', type=Path)
    parser.add_argument('copy', type=Path)
    args = parser.parse_args()
    if args.source.resolve(strict=True) == args.copy.resolve(strict=True):
        raise SystemExit('STOP: source and copy are the same file')
    a = fingerprint(args.source)
    b = fingerprint(args.copy)
    if a[0] == 0 or a != b:
        raise SystemExit('STOP: backup copies differ or are empty')
    print(json.dumps({'bytes': a[0], 'sha256': a[1], 'matchingCopies': True,
                      'restoreTested': False, 'independentStorageNotVerified': True}))


if __name__ == '__main__':
    main()
