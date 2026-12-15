"""Account balances as Magpie read them. Never infer quota from token counts.

Magpie polls each Codex account it is signed into and writes what it read to one
JSON file, and what it has read of each account to another, its history. Only
those two files are read, only their Codex accounts are kept, and an address is
masked before it leaves this module. Magpie's own login store holds credentials
and is never opened.
"""
from datetime import datetime, timezone
from pathlib import Path
import hashlib
import json
import re
import threading

from .quota import window_history

QUOTAS_FILE = '~/.config/magpie/quotas.json'
HISTORY_FILE = '~/.config/magpie/quota-history.json'
# Magpie keys one reading per account as ``<provider>/<address>``, and that
# account's history as ``<provider>|<address>``.
CODEX_KEY = re.compile(r'^codex/(.+)$')
# A window's length as Magpie names it: "5 hours", "7 days", "30 days".
WINDOW = re.compile(r'^(\d+(?:\.\d+)?)\s+(minute|hour|day|week)s?$', re.IGNORECASE)
MINUTES = {'minute': 1, 'hour': 60, 'day': 1440, 'week': 10080}
FRACTION = re.compile(r'\.(\d+)')
# The plan a reading states, as a log states it: a short lower-case name.
PLAN_TYPE = re.compile(r'^[a-z][a-z0-9_]{0,23}$')
# Paid plans first, Free last; a plan not named here closes the list.
PLAN_ORDER = ('pro', 'plus', 'team', 'business', 'enterprise', 'edu', 'go', 'free')


def length(name):
    """A window's length in minutes as Magpie names it, or ``None``."""
    window = WINDOW.match(name.strip()) if isinstance(name, str) else None
    if not window:
        return None
    minutes = round(float(window.group(1)) * MINUTES[window.group(2).lower()])
    return minutes if minutes > 0 else None


def mask(address):
    """The first character of an address, dots, then at most its last two: enough
    to tell two accounts apart, too little to write to one."""
    # An address without ``@`` is a name all the way through.
    name, _, domain = address.partition('@')
    if len(name) >= 6:
        name = name[0] + '•••' + name[-2:]
    elif len(name) >= 4:
        name = name[0] + '•••' + name[-1:]
    elif name:
        name = name[0] + '•••'
    return name + '@' + domain if domain else name


def instant(value):
    """A time Magpie writes, in UTC; ``None`` when missing or unreadable."""
    if not isinstance(value, str):
        return None
    # Python 3.9 reads a fraction of exactly three or six digits; Magpie writes others.
    text = FRACTION.sub(lambda match: '.' + (match.group(1) + '000000')[:6], value.strip().replace('Z', '+00:00'))
    try:
        moment = datetime.fromisoformat(text)
        # A time at the edge of the calendar cannot be moved to UTC.
        return moment.astimezone(timezone.utc) if moment.tzinfo else None
    except (ValueError, OverflowError):
        return None


def readings(data):
    """Magpie's latest reading of each Codex account, paid plans first and then
    by address, each as its plan, address and what is left by a window's length
    in minutes. A reading without a time, and a window whose length or usage
    cannot be read, is left out rather than guessed; one without a readable reset
    time shows none."""
    accounts = []
    for key, record in data.items() if isinstance(data, dict) else []:
        quota = record.get('quota') if isinstance(record, dict) else None
        key = CODEX_KEY.match(key) if isinstance(key, str) else None
        if not key or not isinstance(quota, dict) or quota.get('provider') != 'codex':
            continue
        read = instant(quota.get('readAt')) or instant(record.get('at'))
        if read is None:
            continue
        plan = quota.get('plan')
        plan = plan.lower() if isinstance(plan, str) and PLAN_TYPE.match(plan.lower()) else ''
        windows = quota.get('windows')
        latest = {}
        for window in windows if isinstance(windows, list) else []:
            if not isinstance(window, dict):
                continue
            minutes = length(window.get('name'))
            used = window.get('used')
            # Out of range, or no number at all: NaN included, as no comparison with it holds.
            if not minutes or isinstance(used, bool) or not isinstance(used, (int, float)) or not 0 <= used <= 100:
                continue
            reset = instant(window.get('resetsAt'))
            # Two windows of one length keep the later entry.
            latest[minutes] = {'timestamp': read.isoformat(), 'timestamp_ms': int(read.timestamp() * 1000),
                               'window_minutes': minutes, 'plan_type': plan, 'used_percent': used,
                               'remaining_percent': max(0, min(100, round(100 - used))),
                               'resets_at': reset.isoformat() if reset else None}
        if latest:
            accounts.append((PLAN_ORDER.index(plan) if plan in PLAN_ORDER else len(PLAN_ORDER), plan, key.group(1), latest))
    accounts.sort(key=lambda account: account[:3])
    return accounts


def named(data):
    """The accounts of ``readings``, each under the label the page shows it by.
    Two accounts masked alike are told apart by their order."""
    seen = {}
    for _, plan, address, latest in readings(data):
        label = mask(address)
        seen[label] = seen.get(label, 0) + 1
        yield (label + f' · {seen[label]}' if seen[label] > 1 else label), plan, address, latest


def parse(data):
    """The Codex accounts in Magpie's readings, shaped as the page's summary: one
    group per account, its windows longest first, each holding its latest
    reading."""
    return [{'label': label, 'plan': plan, 'windows': [
        {'key': f'{label}:{minutes}', 'window_minutes': minutes, 'plan_type': plan, 'points': [latest[minutes]]}
        for minutes in sorted(latest, reverse=True)]} for label, plan, _, latest in named(data)]


def snapshot(sample, minutes, plan, label):
    """One sample of Magpie's history as a quota snapshot of whole percents, or
    ``None`` when its time or remainder cannot be read. Nothing else of the
    sample is kept. ``label`` is the account's name on the page, in the snapshot's
    identity only: two accounts read alike at one moment are still two snapshots."""
    if not isinstance(sample, dict):
        return None
    at, left = instant(sample.get('at')), sample.get('left')
    if at is None or isinstance(left, bool) or not isinstance(left, (int, float)) or not 0 <= left <= 100:
        return None
    reset = instant(sample.get('resetsAt'))
    row = {'timestamp': at.isoformat(), 'timestamp_ms': int(at.timestamp() * 1000), 'window_minutes': minutes,
           'plan_type': plan, 'used_percent': 100 - round(left), 'remaining_percent': round(left),
           'resets_at': reset.isoformat() if reset else None}
    row['snapshot_id'] = hashlib.sha256(json.dumps([label, row], sort_keys=True).encode()).hexdigest()[:24]
    return row


def history_charts(data, history, start_ms, end_ms):
    """One chart per line of the summary, in its order: an account's window
    through [start_ms, end_ms), as Magpie's history recorded it and ending with
    the latest reading. Shaped as a chart of the logs, so the page draws both
    alike, and named by the account's label. A window with no sample in the range
    and none before it has no chart."""
    history = history if isinstance(history, dict) else {}
    windows = []
    for label, plan, address, latest in named(data):
        recorded = history.get('codex|' + address)
        samples = {}
        for name, rows in recorded.items() if isinstance(recorded, dict) else []:
            minutes = length(name)
            if minutes in latest and isinstance(rows, list):
                samples[minutes] = rows
        for minutes in sorted(latest, reverse=True):
            reading = latest[minutes]
            # A sample the history wrote twice is one reading.
            rows, seen = [], set()
            for sample in samples.get(minutes, []):
                row = snapshot(sample, minutes, plan, label)
                if row and row['snapshot_id'] not in seen:
                    seen.add(row['snapshot_id']); rows.append(row)
            # The latest reading closes the chart in place of the history's sample of the same
            # moment. The history writes that moment to the second, the reading to the microsecond.
            rows = [row for row in rows if row['timestamp_ms'] // 1000 != reading['timestamp_ms'] // 1000]
            rows.append(snapshot({'at': reading['timestamp'], 'left': reading['remaining_percent'], 'resetsAt': reading['resets_at']}, minutes, plan, label))
            rows.sort(key=lambda row: row['timestamp_ms'])
            points, before, events = window_history(rows, start_ms, end_ms)
            if not points and before is None:
                continue
            windows.append({'key': f'{label}:{minutes}', 'label': label, 'window_minutes': minutes, 'plan_type': plan,
                            'points': points, 'context_before': before, 'events': events})
    return windows


class MagpieQuotas:
    """Magpie's readings and its history, read again only once their files have
    changed.

    Both files are rewritten about once a minute. One caught half-written is not
    an error: the last complete content is served until the next. A missing file
    leaves nothing to show.
    """

    def __init__(self, path=QUOTAS_FILE, history=HISTORY_FILE):
        self.path = Path(path).expanduser()
        self.history_path = Path(history).expanduser()
        self.lock = threading.Lock()
        self.stamps = {}
        self.content = {'readings': {}, 'history': {}}

    def _content_of(self, path, name):
        """One file as last read completely: read again once it has changed."""
        try:
            info = path.stat()
            stamp = (info.st_mtime_ns, info.st_size)
            if stamp != self.stamps.get(name):
                self.content[name] = json.loads(path.read_text(encoding='utf-8'))
                self.stamps[name] = stamp
        except FileNotFoundError:
            self.content[name], self.stamps[name] = {}, None
        # Caught half-written or unreadable: the last complete content stands,
        # and the file is read again next time.
        except (OSError, ValueError):
            pass
        return self.content[name]

    def read(self):
        """The latest reading of each account, shaped as the page's summary."""
        with self.lock:
            return parse(self._content_of(self.path, 'readings'))

    def charts(self, start_ms, end_ms):
        """A chart per line of the summary through [start_ms, end_ms), from Magpie's history."""
        with self.lock:
            data = self._content_of(self.path, 'readings')
            history = self._content_of(self.history_path, 'history')
            return history_charts(data, history, start_ms, end_ms)
