"""Account balances as Magpie read them. Never infer quota from token counts.

Magpie polls each Codex account it is signed into and writes what it read to one
JSON file. Only that file is read, only its Codex accounts are kept, and an
address is masked before it leaves this module. Magpie's own login store holds
credentials and is never opened.
"""
from datetime import datetime, timezone
from pathlib import Path
import json
import re
import threading

QUOTAS_FILE = '~/.config/magpie/quotas.json'
# Magpie keys one reading per account as ``<provider>/<address>``.
CODEX_KEY = re.compile(r'^codex/(.+)$')
# A window's length as Magpie names it: "5 hours", "7 days", "30 days".
WINDOW = re.compile(r'^(\d+(?:\.\d+)?)\s+(minute|hour|day|week)s?$', re.IGNORECASE)
MINUTES = {'minute': 1, 'hour': 60, 'day': 1440, 'week': 10080}
FRACTION = re.compile(r'\.(\d+)')
# The plan a reading states, as a log states it: a short lower-case name.
PLAN_TYPE = re.compile(r'^[a-z][a-z0-9_]{0,23}$')
# Paid plans first, Free last; a plan not named here closes the list.
PLAN_ORDER = ('pro', 'plus', 'team', 'business', 'enterprise', 'edu', 'go', 'free')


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


def parse(data):
    """The Codex accounts in Magpie's readings, shaped as the page's summary: one
    group per account, its windows longest first, each holding its latest
    reading. A reading without a time, and a window whose length or usage cannot
    be read, is left out rather than guessed; one without a readable reset time
    shows none."""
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
            name = WINDOW.match(window['name'].strip()) if isinstance(window.get('name'), str) else None
            used = window.get('used')
            # Out of range, or no number at all: NaN included, as no comparison with it holds.
            if not name or isinstance(used, bool) or not isinstance(used, (int, float)) or not 0 <= used <= 100:
                continue
            minutes = round(float(name.group(1)) * MINUTES[name.group(2).lower()])
            if minutes <= 0:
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
    seen, groups = {}, []
    for _, plan, address, latest in accounts:
        label = mask(address)
        seen[label] = seen.get(label, 0) + 1
        # Two accounts masked alike are told apart by their order.
        if seen[label] > 1:
            label += f' · {seen[label]}'
        groups.append({'label': label, 'plan': plan, 'windows': [
            {'key': f'{label}:{minutes}', 'window_minutes': minutes, 'plan_type': plan, 'points': [latest[minutes]]}
            for minutes in sorted(latest, reverse=True)]})
    return groups


class MagpieQuotas:
    """Magpie's readings, read again only once its file has changed.

    The file is rewritten about once a minute. One caught half-written is not an
    error: the last complete reading is served until the next. A missing file
    leaves nothing to show.
    """

    def __init__(self, path=QUOTAS_FILE):
        self.path = Path(path).expanduser()
        self.lock = threading.Lock()
        self.stamp = None
        self.accounts = []

    def read(self):
        with self.lock:
            try:
                info = self.path.stat()
                stamp = (info.st_mtime_ns, info.st_size)
                if stamp != self.stamp:
                    self.accounts = parse(json.loads(self.path.read_text(encoding='utf-8')))
                    self.stamp = stamp
            except FileNotFoundError:
                self.accounts, self.stamp = [], None
            except (OSError, ValueError):
                pass
            return self.accounts
