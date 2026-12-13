"""Assess recorded ESP32/NTP exchange intervals; never invent hardware results.

Compares recorded average-rate evidence to an explicitly supplied limit. This
does not establish an environmental or instantaneous-rate guarantee.
"""
import argparse
import collections
import hashlib
import json
from pathlib import Path


def assess(rows, limit_ppm):
    if isinstance(limit_ppm, bool) or not isinstance(limit_ppm, int) or not 1 <= limit_ppm <= 1000000:
        raise ValueError('Clock rate limit must be an integer from 1 to 1000000 ppm')
    if not isinstance(rows, list) or not rows:
        raise ValueError('Clock evidence must contain at least one row')
    groups = collections.defaultdict(list)
    for row in rows:
        if not isinstance(row, dict):
            raise ValueError('Invalid clock evidence row')
        values = [row.get(k) for k in ('sent_utc_ms', 'anchor_monotonic_ms',
                                      'ntp_uncertainty_ms', 'round_trip_ms')]
        if any(isinstance(v, bool) or str(v).isdigit() is False for v in values):
            raise ValueError('Invalid clock evidence')
        sent = int(row['sent_utc_ms'])
        monotonic = int(row['anchor_monotonic_ms'])
        uncertainty = int(row['ntp_uncertainty_ms'])
        round_trip = int(row['round_trip_ms'])
        if (not isinstance(row.get('boot_id'), str) or not row['boot_id'] or
                sent < 1577836800000 or sent >= 4102444800000 or
                monotonic < 0 or uncertainty > 10000 or round_trip > 5000):
            raise ValueError('Invalid clock evidence bounds')
        groups[row['boot_id']].append(row)
    results = []
    windows = []
    for boot, group in groups.items():
        group.sort(key=lambda r: int(r['sent_utc_ms']))
        first = group[0]
        for last in group[1:]:
            elapsed = int(last['sent_utc_ms']) - int(first['sent_utc_ms'])
            mono = int(last['anchor_monotonic_ms']) - int(first['anchor_monotonic_ms'])
            if elapsed < 12 * 3600000:
                continue
            if mono <= 0:
                raise ValueError('Monotonic regression inside one boot')
            endpoint_uncertainty = sum(int(row['ntp_uncertainty_ms']) + int(row['round_trip_ms'])
                                       for row in (first, last))
            low = elapsed - endpoint_uncertainty
            high = elapsed + endpoint_uncertainty
            if low <= 0:
                raise ValueError('Clock uncertainty exceeds elapsed interval')
            lower, upper = (mono / high - 1) * 1e6, (mono / low - 1) * 1e6
            result = 'outside' if lower > limit_ppm or upper < -limit_ppm else 'within' if lower >= -limit_ppm and upper <= limit_ppm else 'inconclusive'
            windows.append({'bootId': boot, 'hours': elapsed / 3600000,
                            'lowerPpm': lower, 'upperPpm': upper, 'result': result})
        own = [w for w in windows if w['bootId'] == boot]
        results.append({'bootId': boot, 'samples': len(group),
                        'longestWindow': own[-1] if own else None})
    counts = dict(collections.Counter(w['result'] for w in windows))
    supported = bool(results) and all(
        any(window['bootId'] == result['bootId'] for window in windows) and
        all(window['result'] == 'within' for window in windows if window['bootId'] == result['bootId'])
        for result in results
    )
    return {'comparisonLimitPpm': limit_ppm, 'sampleCount': len(rows),
            'minimumWindowHours': 12, 'windowCounts': counts,
            'observedAverageRateSupported': supported,
            'scope': 'Recorded boot-average clock rates with endpoint NTP/USB uncertainty; observed conditions only',
            'environmentalQualificationClaimed': False, 'boots': results}


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('input', type=Path)
    parser.add_argument('output', type=Path)
    parser.add_argument('--limit-ppm', type=int, required=True,
                        help='explicit comparison limit; this tool does not approve it')
    args = parser.parse_args()
    data = args.input.read_bytes()
    evidence = json.loads(data)
    report = assess(evidence['rows'], args.limit_ppm)
    report.update(sourceSha256=hashlib.sha256(data).hexdigest(), collectedAt=evidence['collectedAt'])
    args.output.write_text(json.dumps(report, indent=2) + '\n')
    print(json.dumps({k: report[k] for k in ['sampleCount', 'windowCounts', 'observedAverageRateSupported']}))
