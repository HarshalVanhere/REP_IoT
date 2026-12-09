#!/usr/bin/env python3
"""Compare recorded IDs for an isolated journal recovery run.

This validates supplied observations, not whether a physical cut really occurred
at the named stage. The qualification authority must independently establish that.
"""
import json
import re
import sys
from pathlib import Path


def ids(value, name):
    if not isinstance(value, list) or any(not isinstance(x, str) or not re.fullmatch('[0-9a-f]{32}', x) for x in value):
        raise ValueError(f'{name} must contain 128-bit lowercase event IDs')
    if len(value) != len(set(value)):
        raise ValueError(f'{name} contains duplicate IDs')
    return set(value)


def verify(data):
    before = ids(data.get('pendingBefore'), 'pendingBefore')
    pending = ids(data.get('pendingAfter'), 'pendingAfter')
    rows = data.get('committedRowsAfter')
    if not isinstance(rows, list):
        raise ValueError('committedRowsAfter must be a list of actual database rows')
    committed = ids(rows, 'committedRowsAfter')
    if not before:
        raise ValueError('The pre-cut pending list must not be empty')
    missing = before - pending - committed
    if missing:
        raise ValueError('Previously pending events missing after recovery: ' + ', '.join(sorted(missing)))
    return {'preCutPending': len(before), 'recoveredPending': len(before & pending),
            'committed': len(before & committed), 'missing': 0, 'physicalCutStageVerified': False}


def main():
    if len(sys.argv) != 2:
        print('Usage: python verify_journal_recovery.py <observations.json>', file=sys.stderr)
        return 2
    try:
        result = verify(json.loads(Path(sys.argv[1]).read_text(encoding='utf-8')))
        print(json.dumps(result))
        return 0
    except (OSError, ValueError, json.JSONDecodeError) as error:
        print('STOP:', error, file=sys.stderr)
        return 1


if __name__ == '__main__':
    raise SystemExit(main())
