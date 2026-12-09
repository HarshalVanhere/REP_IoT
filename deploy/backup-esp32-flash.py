#!/usr/bin/env python3
"""Controlled full-flash backup. Never stops services or erases/writes flash.

No hardware access occurs without --execute. Execute only during the site's
authorized isolated session; the read resets the ESP32 into bootloader mode.
"""
import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import tempfile
from datetime import datetime, timezone

EXPECTED_MAC = '8c:94:df:90:0a:88'
FLASH_SIZE = 0x400000


def command(args, **kw):
    return subprocess.run(args, check=True, text=True, capture_output=True, timeout=900, **kw)


def sync_directory(root):
    d = os.open(root, os.O_RDONLY | getattr(os, 'O_DIRECTORY', 0))
    try:
        os.fsync(d)
    finally:
        os.close(d)


def execute(output_dir, python, port, service):
    if os.geteuid() != 0:
        raise RuntimeError('Run as root so serial-port ownership can be checked reliably')
    state = subprocess.run(['systemctl', 'is-active', service], text=True, capture_output=True, timeout=10)
    if state.stdout.strip() != 'inactive':
        raise RuntimeError('Expected an explicitly inactive backend; no hardware access attempted')
    if not shutil.which('fuser'):
        raise RuntimeError('fuser unavailable; cannot confirm serial port is free')
    busy = subprocess.run(['fuser', port], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=10)
    if busy.returncode != 1:
        raise RuntimeError('Serial port busy or its state could not be determined')
    if not Path(port).is_char_device():
        raise RuntimeError('Serial device is unavailable')
    root = Path(output_dir).resolve(strict=True)
    if not root.is_dir():
        raise RuntimeError('Backup destination is not a directory')
    identity = command([python, '-m', 'esptool', '--chip', 'esp32', '--port', port, '--after', 'no-reset', 'flash-id']).stdout
    if EXPECTED_MAC not in identity.lower() or not re.search(r'detected flash size:\s*4\s*mb', identity, re.I):
        raise RuntimeError('Unexpected ESP32 identity or flash size; no flash read attempted')
    stamp = datetime.now(timezone.utc).strftime('%Y%m%dT%H%M%SZ')
    fd, partial = tempfile.mkstemp(prefix=f'esp32-full-{stamp}-', suffix='.partial', dir=root)
    try:
        os.fchmod(fd, 0o600)
    finally:
        os.close(fd)
    partial = Path(partial)
    final = partial.with_suffix('.bin')
    # A partial file is retained on error for investigation. No previous backup
    # is overwritten. esptool reads flash but still resets the connected device.
    command([python, '-m', 'esptool', '--chip', 'esp32', '--port', port, '--after', 'no-reset',
             'read-flash', '0x0', hex(FLASH_SIZE), str(partial)])
    if partial.stat().st_size != FLASH_SIZE:
        raise RuntimeError(f'Incomplete flash read; partial preserved: {partial}')
    with partial.open('rb+') as f:
        data = f.read()
        os.fsync(f.fileno())
    digest = hashlib.sha256(data).hexdigest()
    os.rename(partial, final)
    # Rename durability on the Pi's local filesystem.
    sync_directory(root)
    return {'file': str(final), 'bytes': len(data), 'sha256': digest,
            'esp32Mac': EXPECTED_MAC, 'deviceState': 'bootloader',
            'offDeviceCopyVerified': False, 'restoreTested': False}


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--execute', action='store_true')
    parser.add_argument('--output-dir', required=True)
    parser.add_argument('--python', default='/home/rep/rep-esp32-tools/bin/python')
    parser.add_argument('--port', default='/dev/ttyUSB0')
    parser.add_argument('--service', default='cnc-backend.service')
    args = parser.parse_args()
    if not args.execute:
        print(json.dumps({'wouldRead': '4 MB ESP32 flash', 'hardwareAccessed': False,
                          'note': 'Requires authorized isolation and inactive backend'}))
        return
    try:
        print(json.dumps(execute(args.output_dir, args.python, args.port, args.service)))
    except (OSError, RuntimeError, subprocess.SubprocessError) as error:
        raise SystemExit('STOP: ' + str(error))


if __name__ == '__main__':
    main()
