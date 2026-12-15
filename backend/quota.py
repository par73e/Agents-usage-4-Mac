"""Observed account quota snapshots. Never infer quota from token counts."""
from datetime import datetime, timezone
import hashlib
import json
import math
import re

GAP_MS = 15 * 60 * 1000
# The subscription plan a record states, as a short lower-case name such as
# ``plus``. It names a plan, never an account. Nothing else is kept from it.
PLAN_TYPE = re.compile(r'^[a-z][a-z0-9_]{0,23}$')


def parse_quota(event):
    payload = event.get('payload')
    if event.get('type') != 'event_msg' or not isinstance(payload, dict) or payload.get('type') != 'token_count':
        return []
    limits = payload.get('rate_limits')
    if not isinstance(limits, dict):
        return []
    try:
        timestamp = datetime.fromisoformat(event['timestamp'].replace('Z', '+00:00'))
        if timestamp.tzinfo is None:
            return []
        timestamp = timestamp.astimezone(timezone.utc)
    except (KeyError, TypeError, ValueError, AttributeError):
        return []
    result = []
    limit_id = limits.get('limit_id') or 'legacy'
    if not isinstance(limit_id, str):
        return []
    plan = limits.get('plan_type')
    plan = plan if isinstance(plan, str) and PLAN_TYPE.match(plan) else None
    for slot in ('primary', 'secondary'):
        window = limits.get(slot)
        if not isinstance(window, dict):
            continue
        used, minutes, reset = (window.get(k) for k in ('used_percent', 'window_minutes', 'resets_at'))
        if (isinstance(used, bool) or not isinstance(used, (int, float)) or not math.isfinite(used)
                or not 0 <= used <= 100 or isinstance(minutes, bool) or not isinstance(minutes, int) or minutes <= 0):
            continue
        # Some records omit the reset deadline. Missing is not epoch zero.
        if reset is not None and (isinstance(reset, bool) or not isinstance(reset, (int, float)) or not math.isfinite(reset)):
            continue
        try:
            reset_at = datetime.fromtimestamp(reset, timezone.utc).isoformat() if reset is not None else None
        except (ValueError, OverflowError, OSError):
            continue
        row = {'timestamp': timestamp.isoformat(), 'timestamp_ms': int(timestamp.timestamp() * 1000),
               'limit_id': limit_id, 'slot': slot, 'window_minutes': minutes,
               'window_key': f'{limit_id}:{slot}:{minutes}', 'used_percent': used,
               'remaining_percent': 100 - used, 'resets_at': reset_at}
        row['snapshot_id'] = hashlib.sha256(json.dumps(row, sort_keys=True).encode()).hexdigest()[:24]
        # Stated after the identity: one observation counts once whether or not it names a plan.
        row['plan_type'] = plan
        result.append(row)
    return result


def deduplicate_quota(rows):
    unique = {}
    for row in rows:
        seen = unique.get(row['snapshot_id'])
        # One observation read from two files counts once; the copy that names its plan is kept.
        if seen is None or seen.get('plan_type') is None:
            unique[row['snapshot_id']] = row
    groups = {}
    for row in unique.values():
        groups.setdefault((row['window_key'], row['timestamp_ms']), []).append(row)
    conflicts = {key for key, values in groups.items() if len({r['used_percent'] for r in values}) > 1}
    # Equal timestamps with conflicting percentages cannot establish an order.
    clean = [r for r in unique.values() if (r['window_key'], r['timestamp_ms']) not in conflicts]
    return sorted(clean, key=lambda r: (r['timestamp_ms'], r['window_key'], r['snapshot_id'])), len(conflicts)


def window_history(history, start_ms, end_ms):
    """One window's records, oldest first, through a range of time: those inside
    it, the last one before it and the recoveries seen in it."""
    points = [r for r in history if start_ms <= r['timestamp_ms'] < end_ms]
    before = next((r for r in reversed(history) if r['timestamp_ms'] < start_ms), None)
    events = []
    previous = before
    for point in points:
        gain = previous['used_percent'] - point['used_percent'] if previous else 0
        if previous and (gain >= 10 or gain >= 5 and point['used_percent'] == 0):
            events.append({'id': previous['snapshot_id'] + '-' + point['snapshot_id'],
                           'kind': 'full_recovery' if point['used_percent'] == 0 else 'recovery',
                           'lower_timestamp': previous['timestamp'], 'upper_timestamp': point['timestamp'],
                           'lower_ms': previous['timestamp_ms'], 'upper_ms': point['timestamp_ms'],
                           'remaining_before': previous['remaining_percent'], 'remaining_after': point['remaining_percent'],
                           'scheduled_reset_changed': previous['resets_at'] != point['resets_at']})
        previous = point
    return points, before, events


def query_quota(rows, start_ms, end_ms):
    groups = {}
    for row in rows:
        groups.setdefault(row['window_key'], []).append(row)
    windows = []
    for key, history in groups.items():
        points, before, events = window_history(history, start_ms, end_ms)
        if not points and before is None:
            continue
        example = points[-1] if points else before
        # The plan is whatever the log states. The latest record that states it
        # names the window; a window whose records never did stays unnamed.
        plan = next((r['plan_type'] for r in reversed(history) if r.get('plan_type')), None)
        windows.append({'key': key, 'limit_id': example['limit_id'], 'slot': example['slot'],
                        'window_minutes': example['window_minutes'], 'plan_type': plan,
                        'points': points, 'context_before': before, 'events': events})
    return {'windows': sorted(windows, key=lambda w: w['key']), 'gap_threshold_ms': GAP_MS,
            'scope': 'account', 'sampling': 'log_snapshots'}
