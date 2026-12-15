import json
import os
import tempfile
import threading
import unittest
import urllib.error
import urllib.request
from datetime import datetime
from pathlib import Path
from unittest.mock import patch

from backend.app import Server, export_snapshot
from backend.engine import Engine
from backend.magpie_quotas import MagpieQuotas, history_charts, instant, mask, parse
from test_engine import context, usage

READ_AT = '2026-12-15T11:27:50.184593+08:00'
RESET = {'5 hours': '2026-12-15T15:41:19+08:00', '7 days': '2026-12-21T18:54:05+08:00', '30 days': '2027-01-14T11:26:44+08:00'}
MS = 1797305270184  # 2026-12-15T03:27:50.184593Z
HOUR = 3600_000


def ms(text):
    return int(datetime.fromisoformat(text.replace('Z', '+00:00')).timestamp() * 1000)


def recorded(**windows):
    """Magpie's history of one account: each window's samples as ``(time, what is left)``."""
    return {name: [{'at': at, 'left': left, 'start': 'private-do-not-export', 'resetsAt': RESET.get(name, RESET['5 hours'])} for at, left in samples]
            for name, samples in windows.items()}


def reading(plan='plus', windows=(('7 days', 10), ('5 hours', 56.4)), read_at=READ_AT, **quota):
    """One account as Magpie keeps it. The address is not in it: it is the key."""
    return {'at': read_at, 'quota': {'provider': 'codex', 'plan': plan, 'user': '', 'readAt': read_at,
            'windows': [{'name': name, 'used': used, 'resetsAt': RESET.get(name, RESET['5 hours']), 'resetSecs': 1, 'credits': 'private-do-not-export'} for name, used in windows], **quota}}


def labels(data):
    return [(group['plan'], group['label']) for group in parse(data)]


class MaskTest(unittest.TestCase):
    def test_an_address_keeps_its_first_character_at_most_its_last_two_and_its_domain(self):
        self.assertEqual(mask('alpha.one@example.com'), 'a•••ne@example.com')
        self.assertEqual(mask('bravo@example.com'), 'b•••o@example.com')
        self.assertEqual(mask('abc@example.com'), 'a•••@example.com')
        self.assertEqual(mask('ab@example.com'), 'a•••@example.com')
        self.assertEqual(mask('1330004758'), '1•••58')


class ParseTest(unittest.TestCase):
    def test_each_codex_account_is_one_group_its_longest_window_first_with_its_latest_reading(self):
        groups = parse({'codex/alpha.one@example.com': reading(), 'zhipu/someone': reading(),
                        'codex/charlie@example.com': reading(provider='other'),
                        'codex/bravo@example.com': reading(plan='Free', windows=(('30 days', 0.5),))})
        self.assertEqual([(group['plan'], group['label']) for group in groups], [('plus', 'a•••ne@example.com'), ('free', 'b•••o@example.com')])
        windows = groups[0]['windows']
        self.assertEqual([window['window_minutes'] for window in windows], [10080, 300])
        self.assertEqual([window['key'] for window in windows], ['a•••ne@example.com:10080', 'a•••ne@example.com:300'])
        point, = windows[1]['points']
        # What is left is rounded to a whole percent, and the time is the reading's in UTC.
        self.assertEqual((point['remaining_percent'], point['used_percent']), (44, 56.4))
        self.assertEqual((point['timestamp'], point['resets_at'], point['plan_type']), ('2026-12-15T03:27:50.184593+00:00', '2026-12-15T07:41:19+00:00', 'plus'))
        self.assertEqual(point['timestamp_ms'], MS)
        # Nothing else of the account or the window is kept.
        self.assertEqual(set(point), {'timestamp', 'timestamp_ms', 'window_minutes', 'plan_type', 'used_percent', 'remaining_percent', 'resets_at'})
        self.assertNotIn('alpha.one', json.dumps(groups))
        self.assertNotIn('private-do-not-export', json.dumps(groups))

    def test_what_cannot_be_read_is_left_out_rather_than_guessed(self):
        broken = reading(windows=(('Credits', 10), ('0 hours', 10), ('7 days', 130), ('5 hours', True), ('5 hours', float('nan')), ('5 hours', float('inf')),
                                     ('7 days', 20), ('7 days', 30)))
        broken['quota']['windows'].insert(3, {'name': '7 days', 'used': 10 ** 400})
        windows, = parse({'codex/alpha.one@example.com': broken})[0]['windows']
        # A window of a length named twice keeps the later entry.
        self.assertEqual((windows['window_minutes'], windows['points'][0]['remaining_percent']), (10080, 70))
        unreadable = reading(windows=(('7 days', 10),))
        for resets_at in ('soon', '0001-01-01T00:00:00+14:00'):
            unreadable['quota']['windows'][0]['resetsAt'] = resets_at
            self.assertIsNone(parse({'codex/a@example.com': unreadable})[0]['windows'][0]['points'][0]['resets_at'])
        for record in (reading(windows=()), reading(read_at='yesterday'), reading(windows=(('Credits', 10),))):
            self.assertEqual(parse({'codex/alpha.one@example.com': record}), [])
        for data in ([], None, 'text', {'codex': reading()}, {'codex/x': None}, {'codex/x': []}):
            self.assertEqual(parse(data), [])

    def test_the_time_of_the_record_stands_in_when_the_reading_has_none(self):
        record = reading()
        del record['quota']['readAt']
        point = parse({'codex/alpha.one@example.com': record})[0]['windows'][0]['points'][0]
        self.assertEqual(point['timestamp'], '2026-12-15T03:27:50.184593+00:00')

    def test_times_magpie_writes_in_other_shapes_are_read(self):
        self.assertEqual(instant('2026-12-15T03:27:50.1845931Z'), instant('2026-12-15T11:27:50.184593+08:00'))
        self.assertIsNone(instant('2026-12-15 11:27:50'))
        for value in (None, 7, '', '2026-13-45T00:00:00Z', '0001-01-01T00:00:00+14:00', '9999-12-31T23:59:59-14:00'):
            self.assertIsNone(instant(value))

    def test_paid_plans_come_first_free_last_then_whatever_plan_by_address(self):
        self.assertEqual(labels({'codex/c@example.com': reading(plan='free'), 'codex/b@example.com': reading(plan='Plus'),
                                 'codex/a@example.com': reading(plan='pro'), 'codex/e@example.com': reading(plan=None),
                                 'codex/d@example.com': reading(plan='not a plan')}),
                         [('pro', 'a•••@example.com'), ('plus', 'b•••@example.com'), ('free', 'c•••@example.com'),
                          ('', 'd•••@example.com'), ('', 'e•••@example.com')])

    def test_two_accounts_masked_alike_are_told_apart(self):
        self.assertEqual([label for _, label in labels({'codex/zzzb@example.com': reading(), 'codex/zzab@example.com': reading()})],
                         ['z•••b@example.com', 'z•••b@example.com · 2'])


class ChartsTest(unittest.TestCase):
    def charts(self, data, history, start=0, end=MS + HOUR):
        return history_charts(data, history, start, end)

    def test_each_line_of_the_summary_gets_the_chart_of_its_own_account_from_its_history(self):
        data = {'codex/alpha.one@example.com': reading(), 'codex/bravo@example.com': reading(plan='Free', windows=(('7 days', 60),))}
        history = {'codex|alpha.one@example.com': recorded(**{'5 hours': [('2026-12-15T02:00:00Z', 40), ('2026-12-15T03:00:00Z', 30.4), ('2026-12-15T03:27:50Z', 44)],
                                                               '7 days': [('2026-12-14T00:00:00Z', 90)], '30 days': [('2026-12-01T00:00:00Z', 70)]}),
                   'codex|bravo@example.com': recorded(**{'7 days': [('2026-12-15T01:00:00Z', 35)]}),
                   # Another provider's account of the same address is not this account's history.
                   'zhipu|alpha.one@example.com': recorded(**{'5 hours': [('2026-12-15T02:30:00Z', 1)]})}
        found = self.charts(data, history)
        self.assertEqual([(chart['key'], chart['label'], chart['plan_type'], chart['window_minutes']) for chart in found],
                         [('a•••ne@example.com:10080', 'a•••ne@example.com', 'plus', 10080), ('a•••ne@example.com:300', 'a•••ne@example.com', 'plus', 300),
                          ('b•••o@example.com:10080', 'b•••o@example.com', 'free', 10080)])
        # The history has a window the reading no longer names: it is not a line of the summary, so it has no chart.
        self.assertFalse(any('43200' in chart['key'] for chart in found))
        week, five_hours, free = found
        # A sample taken at the reading's second is the reading itself: it is not counted twice.
        self.assertEqual([(point['remaining_percent'], point['used_percent'], point['timestamp']) for point in five_hours['points']],
                         [(40, 60, '2026-12-15T02:00:00+00:00'), (30, 70, '2026-12-15T03:00:00+00:00'), (44, 56, '2026-12-15T03:27:50.184593+00:00')])
        self.assertEqual(five_hours['context_before'], None)
        self.assertEqual([(point['remaining_percent'], point['timestamp_ms']) for point in week['points']], [(90, ms('2026-12-14T00:00:00Z')), (90, MS)])
        self.assertEqual(free['points'][-1]['remaining_percent'], 40)
        first = five_hours['points'][0]
        self.assertEqual(set(first), {'timestamp', 'timestamp_ms', 'window_minutes', 'plan_type', 'used_percent', 'remaining_percent', 'resets_at', 'snapshot_id'})
        self.assertEqual((first['resets_at'], first['plan_type'], first['window_minutes']), ('2026-12-15T07:41:19+00:00', 'plus', 300))
        self.assertRegex(first['snapshot_id'], '^[0-9a-f]{24}$')
        self.assertEqual(len({point['snapshot_id'] for chart in found for point in chart['points']}), 3 + 2 + 2)
        # A reading keeps its identity from one read to the next.
        self.assertEqual([point['snapshot_id'] for point in self.charts(data, history)[1]['points']], [point['snapshot_id'] for point in five_hours['points']])
        self.assertNotIn('alpha.one', json.dumps(found))
        self.assertNotIn('private-do-not-export', json.dumps(found))

    def test_the_latest_reading_is_the_last_point_once_however_the_history_wrote_its_moment(self):
        # Magpie writes the reading with its fraction of a second and the history's sample of it without.
        for at in ('2026-12-15T03:27:50Z', '2026-12-15T11:27:50+08:00', '2026-12-15T03:27:50.9Z', READ_AT):
            history = {'codex|alpha.one@example.com': recorded(**{'5 hours': [('2026-12-15T03:00:00Z', 30), (at, 44)]})}
            _, five_hours = self.charts({'codex/alpha.one@example.com': reading()}, history)
            self.assertEqual([(point['remaining_percent'], point['timestamp_ms']) for point in five_hours['points']],
                             [(30, ms('2026-12-15T03:00:00Z')), (44, MS)], at)
        # A sample of another second is a reading of its own, before or after it.
        for at, after in (('2026-12-15T03:27:49Z', False), ('2026-12-15T03:27:52Z', True)):
            history = {'codex|alpha.one@example.com': recorded(**{'5 hours': [('2026-12-15T03:00:00Z', 30), (at, 44)]})}
            _, five_hours = self.charts({'codex/alpha.one@example.com': reading()}, history)
            self.assertEqual([(point['remaining_percent'], point['timestamp_ms']) for point in five_hours['points']],
                             [(30, ms('2026-12-15T03:00:00Z'))] + ([(44, MS), (44, ms(at))] if after else [(44, ms(at)), (44, MS)]), at)

    def test_a_sample_the_history_wrote_twice_is_one_reading_and_no_two_accounts_share_a_snapshot(self):
        # Two accounts read alike at every moment, masked alike too.
        data = {'codex/alpha.one@example.com': reading(), 'codex/alphb.one@example.com': reading()}
        at = '2026-12-15T03:00:00Z'
        samples = [(at, 30), (at, 30), ('2026-12-15T02:00:00Z', 40), ('2026-12-15T02:00:00Z', 40), ('2026-12-15T02:00:00Z', 41)]
        history = {address: recorded(**{'5 hours': samples}) for address in ('codex|alpha.one@example.com', 'codex|alphb.one@example.com')}
        found = self.charts(data, history)
        self.assertEqual([(chart['key'], chart['label']) for chart in found],
                         [('a•••ne@example.com:10080', 'a•••ne@example.com'), ('a•••ne@example.com:300', 'a•••ne@example.com'),
                          ('a•••ne@example.com · 2:10080', 'a•••ne@example.com · 2'), ('a•••ne@example.com · 2:300', 'a•••ne@example.com · 2')])
        for five_hours in (found[1], found[3]):
            self.assertEqual([(point['remaining_percent'], point['timestamp_ms']) for point in five_hours['points']],
                             [(40, ms('2026-12-15T02:00:00Z')), (41, ms('2026-12-15T02:00:00Z')), (30, ms(at)), (44, MS)])
            self.assertEqual(len({point['snapshot_id'] for point in five_hours['points']}), 4)
        # The readings that close the four charts are alike too, and still each their own.
        self.assertEqual(len({point['snapshot_id'] for chart in found for point in chart['points']}), 10)
        self.assertNotIn('alpha.one', json.dumps(found))

    def test_a_range_shows_what_was_read_in_it_the_reading_before_it_and_the_recoveries_between(self):
        data = {'codex/alpha.one@example.com': reading()}
        history = {'codex|alpha.one@example.com': recorded(**{'5 hours': [('2026-12-15T02:00:00Z', 40), ('2026-12-15T02:30:00Z', 5), ('2026-12-15T03:10:00Z', 100),
                                                                       ('2026-12-15T03:20:00Z', 99)]})}
        five_hours, = self.charts(data, history, ms('2026-12-15T02:15:00Z'), ms('2026-12-15T03:20:00Z'))
        self.assertEqual([point['remaining_percent'] for point in five_hours['points']], [5, 100])
        # The end of the range is not inside it, and the reading before the range is the last one earlier.
        self.assertEqual((five_hours['context_before']['remaining_percent'], five_hours['context_before']['timestamp_ms']), (40, ms('2026-12-15T02:00:00Z')))
        event, = five_hours['events']
        self.assertEqual((event['kind'], event['remaining_before'], event['remaining_after'], event['lower_ms'], event['upper_ms']),
                         ('full_recovery', 5, 100, ms('2026-12-15T02:30:00Z'), ms('2026-12-15T03:10:00Z')))
        # A recovery is read from the reading before the range to the first one in it, as between two inside it.
        later, = self.charts(data, history, ms('2026-12-15T02:45:00Z'), ms('2026-12-15T03:20:00Z'))
        self.assertEqual([point['remaining_percent'] for point in later['points']], [100])
        self.assertEqual((later['events'][0]['lower_ms'], later['events'][0]['upper_ms'], later['events'][0]['id']),
                         (ms('2026-12-15T02:30:00Z'), ms('2026-12-15T03:10:00Z'), later['context_before']['snapshot_id'] + '-' + later['points'][0]['snapshot_id']))
        # A range before the account was ever read has no chart. One that holds no reading
        # names the last one before it, and nothing in it.
        self.assertEqual(self.charts(data, history, ms('2026-12-13T00:00:00Z'), ms('2026-12-13T12:00:00Z')), [])
        after, = self.charts(data, history, ms('2026-12-15T03:21:00Z'), ms('2026-12-15T03:25:00Z'))
        self.assertEqual(([point['remaining_percent'] for point in after['points']], after['context_before']['remaining_percent'], after['events']), ([], 99, []))
        # After the latest reading, it is what came before.
        after_all = self.charts(data, history, ms('2026-12-15T03:28:00Z'), ms('2026-12-15T03:30:00Z'))
        self.assertEqual([(chart['window_minutes'], chart['points'], chart['context_before']['remaining_percent']) for chart in after_all],
                         [(10080, [], 90), (300, [], 44)])

    def test_what_cannot_be_read_is_left_out_and_a_history_that_is_missing_leaves_the_reading(self):
        data = {'codex/alpha.one@example.com': reading()}
        at = '2026-12-15T03:00:00Z'
        unreadable = [None, 'text', {'at': None, 'left': 50}, {'at': 'soon', 'left': 50}, {'at': at}, {'at': at, 'left': None}, {'at': at, 'left': True},
                      {'at': at, 'left': float('nan')}, {'at': at, 'left': float('inf')}, {'at': at, 'left': -1}, {'at': at, 'left': 100.5}, {'at': at, 'left': 10 ** 400}]
        history = {'codex|alpha.one@example.com': {'5 hours': unreadable + [{'at': at, 'left': 50, 'resetsAt': RESET['5 hours']}, {'at': at, 'left': 60, 'resetsAt': 'soon'}]}}
        week, five_hours = self.charts(data, history)
        self.assertEqual([(point['remaining_percent'], point['resets_at']) for point in five_hours['points']], [(50, '2026-12-15T07:41:19+00:00'), (60, None), (44, '2026-12-15T07:41:19+00:00')])
        self.assertEqual([point['remaining_percent'] for point in week['points']], [90])
        for without in (None, [], 'text', {'codex|alpha.one@example.com': None}, {'codex|alpha.one@example.com': 'text'}, {'codex|alpha.one@example.com': []},
                        {'codex|alpha.one@example.com': {'5 hours': None, '7 days': 'text'}}, {'codex|alpha.one@example.com': {'Credits': [{'at': at, 'left': 50}]}}):
            self.assertEqual([point['remaining_percent'] for chart in self.charts(data, without) for point in chart['points']], [90, 44])
        self.assertEqual(self.charts(data, None, 0, 0), [])
        for empty in (None, [], 'text'):
            self.assertEqual(self.charts(empty, history), [])


class ReadTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.path = Path(self.temp.name) / 'quotas.json'
        self.path.write_text(json.dumps({'codex/alpha.one@example.com': reading()}))
        os.utime(self.path, (1_000_000, 1_000_000))
        self.quotas = MagpieQuotas(self.path)
        self.reads = 0
        original = Path.read_text
        # Count the reads of the two files, without changing what they return.
        def counted(subject, *args, **kwargs):
            if subject.parent == Path(self.temp.name): self.reads += 1
            return original(subject, *args, **kwargs)
        reading_files = patch.object(Path, 'read_text', counted); reading_files.start(); self.addCleanup(reading_files.stop)
        self.history_path = Path(self.temp.name) / 'quota-history.json'
        self.history_path.write_text(json.dumps({'codex|alpha.one@example.com': recorded(**{'5 hours': [('2026-12-15T03:00:00Z', 30)]})}))
        os.utime(self.history_path, (1_000_000, 1_000_000))
        self.both = MagpieQuotas(self.path, self.history_path)

    def rewrite(self, data, moment):
        self.path.write_text(data)
        os.utime(self.path, (moment, moment))

    def test_the_file_is_read_again_only_once_it_has_changed(self):
        first = self.quotas.read()
        self.assertEqual([group['label'] for group in first], ['a•••ne@example.com'])
        self.assertEqual(self.quotas.read(), first)
        self.assertEqual(self.reads, 1)
        self.rewrite(json.dumps({'codex/bravo@example.com': reading()}), 2_000_000)
        self.assertEqual([group['label'] for group in self.quotas.read()], ['b•••o@example.com'])
        self.assertEqual(self.reads, 2)

    def test_a_file_caught_half_written_keeps_the_last_complete_reading(self):
        first = self.quotas.read()
        self.rewrite('{"codex/alpha.one@exam', 2_000_000)
        self.assertEqual(self.quotas.read(), first)
        # It is not taken as read: the next request reads it again.
        self.assertEqual(self.quotas.read(), first)
        self.assertEqual(self.reads, 3)
        self.rewrite(json.dumps({'codex/bravo@example.com': reading()}), 3_000_000)
        self.assertEqual(len(self.quotas.read()), 1)

    def test_a_missing_file_leaves_nothing_to_show_until_it_is_back(self):
        self.assertEqual(len(self.quotas.read()), 1)
        self.path.unlink()
        self.assertEqual(self.quotas.read(), [])
        self.assertEqual(self.quotas.read(), [])
        self.rewrite(json.dumps({'codex/bravo@example.com': reading()}), 4_000_000)
        self.assertEqual(len(self.quotas.read()), 1)

    def test_the_history_is_read_again_only_once_it_has_changed(self):
        self.both.read(); self.assertEqual(self.reads, 1)
        self.both.charts(0, MS + HOUR); self.assertEqual(self.reads, 2)
        self.both.read(); self.both.charts(0, MS + HOUR); self.assertEqual(self.reads, 2)
        self.history_path.write_text(json.dumps({'codex|alpha.one@example.com': recorded(**{'5 hours': [('2026-12-15T02:00:00Z', 30), ('2026-12-15T03:00:00Z', 30)]})}))
        os.utime(self.history_path, (2_000_000, 2_000_000))
        self.assertEqual([len(chart['points']) for chart in self.both.charts(0, MS + HOUR)], [1, 3])
        # A file caught half-written keeps the last complete history.
        self.history_path.write_text('{"codex|alpha.one@exam')
        os.utime(self.history_path, (3_000_000, 3_000_000))
        self.assertEqual([len(chart['points']) for chart in self.both.charts(0, MS + HOUR)], [1, 3])
        self.history_path.unlink()
        # Without a history each chart holds the latest reading alone, and the summary does not change.
        self.assertEqual([len(chart['points']) for chart in self.both.charts(0, MS + HOUR)], [1, 1])
        self.assertEqual([group['label'] for group in self.both.read()], ['a•••ne@example.com'])
        self.assertEqual(self.reads, 4)
        self.history_path.write_text(json.dumps({'codex|alpha.one@example.com': recorded(**{'5 hours': [('2026-12-15T03:00:00Z', 30)]})}))
        os.utime(self.history_path, (4_000_000, 4_000_000))
        self.assertEqual([len(chart['points']) for chart in self.both.charts(0, MS + HOUR)], [1, 2])
        self.assertEqual(self.reads, 5)


class ServiceTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        (self.root / 'sessions').mkdir()
        (self.root / 'sessions/one.jsonl').write_text(json.dumps(context()) + '\n' + json.dumps(usage()) + '\n')
        self.engine = Engine(self.root, self.root / 'index.sqlite')
        self.engine.refresh()

    def test_the_page_reads_the_accounts_from_the_service_and_the_snapshot_names_their_source(self):
        path = self.root / 'quotas.json'
        path.write_text(json.dumps({'codex/alpha.one@example.com': reading()}))
        server = Server(('127.0.0.1', 0), self.engine)
        history = self.root / 'quota-history.json'
        history.write_text(json.dumps({'codex|alpha.one@example.com': recorded(**{'5 hours': [('2026-12-15T03:00:00Z', 30)]})}))
        server.magpie = MagpieQuotas(path, history)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        self.addCleanup(thread.join, 2)
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        url = f'http://127.0.0.1:{server.server_address[1]}/api/v1/quota/accounts'
        with urllib.request.urlopen(url, timeout=2) as response:
            accounts = json.load(response)['accounts']
        self.assertEqual([(group['plan'], group['label'], [window['window_minutes'] for window in group['windows']]) for group in accounts],
                         [('plus', 'a•••ne@example.com', [10080, 300])])
        self.assertNotIn('alpha.one', json.dumps(accounts))
        # The readings are served, not stored: the snapshot only says where they come from.
        query = export_snapshot(self.engine)['queries']['quota_accounts']
        self.assertEqual(query['rows'], [])
        self.assertLessEqual({'label', 'files', 'executedAt', 'metricDefinitions', 'caveats', 'evidenceFlow'}, set(query['source']))
        self.assertEqual(query['source']['files'], [{'label': '~/.config/magpie/quotas.json'}, {'label': '~/.config/magpie/quota-history.json'}])
        self.assertIn('不从 Token 用量换算额度', ''.join(query['source']['caveats']))

    def test_the_page_reads_the_history_of_each_account_for_a_range_from_the_service(self):
        path = self.root / 'quotas.json'
        path.write_text(json.dumps({'codex/alpha.one@example.com': reading()}))
        history = self.root / 'quota-history.json'
        history.write_text(json.dumps({'codex|alpha.one@example.com': recorded(**{'5 hours': [('2026-12-15T03:00:00Z', 30)]})}))
        server = Server(('127.0.0.1', 0), self.engine)
        server.magpie = MagpieQuotas(path, history)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        self.addCleanup(thread.join, 2)
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        url = f'http://127.0.0.1:{server.server_address[1]}/api/v1/quota/accounts/history'
        with urllib.request.urlopen(f'{url}?start_ms={MS - HOUR}&end_ms={MS + 60_000}', timeout=2) as response:
            found = json.load(response)['charts']
        self.assertEqual([(chart['key'], [point['remaining_percent'] for point in chart['points']]) for chart in found],
                         [('a•••ne@example.com:10080', [90]), ('a•••ne@example.com:300', [30, 44])])
        self.assertNotIn('alpha.one', json.dumps(found))
        for query in ('', '?start_ms=1', '?start_ms=1&end_ms=', '?start_ms=a&end_ms=2', '?start_ms=1.5&end_ms=2', '?start_ms=5&end_ms=5', '?start_ms=9&end_ms=2'):
            with self.assertRaises(urllib.error.HTTPError) as raised:
                urllib.request.urlopen(url + query, timeout=2)
            self.assertEqual((raised.exception.code, json.load(raised.exception)), (400, {'error': '时间范围无效'}))


if __name__ == '__main__':
    unittest.main()
