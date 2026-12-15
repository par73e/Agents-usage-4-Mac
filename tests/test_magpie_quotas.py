import json
import os
import tempfile
import threading
import unittest
import urllib.request
from pathlib import Path

from backend.app import Server, export_snapshot
from backend.engine import Engine
from backend.magpie_quotas import MagpieQuotas, instant, mask, parse
from test_engine import context, usage

READ_AT = '2026-12-15T11:27:50.184593+08:00'
RESET = {'5 hours': '2026-12-15T15:41:19+08:00', '7 days': '2026-12-21T18:54:05+08:00', '30 days': '2027-01-14T11:26:44+08:00'}
MS = 1797305270184  # 2026-12-15T03:27:50.184593Z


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


class ReadTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.path = Path(self.temp.name) / 'quotas.json'
        self.path.write_text(json.dumps({'codex/alpha.one@example.com': reading()}))
        os.utime(self.path, (1_000_000, 1_000_000))
        self.quotas = MagpieQuotas(self.path)

    def rewrite(self, data, moment):
        self.path.write_text(data)
        os.utime(self.path, (moment, moment))

    def test_the_file_is_read_again_only_once_it_has_changed(self):
        first = self.quotas.read()
        self.assertEqual([group['label'] for group in first], ['a•••ne@example.com'])
        self.assertIs(self.quotas.read(), first)
        self.rewrite(json.dumps({'codex/bravo@example.com': reading()}), 2_000_000)
        self.assertEqual([group['label'] for group in self.quotas.read()], ['b•••o@example.com'])

    def test_a_file_caught_half_written_keeps_the_last_complete_reading(self):
        first = self.quotas.read()
        self.rewrite('{"codex/alpha.one@exam', 2_000_000)
        self.assertIs(self.quotas.read(), first)
        self.rewrite(json.dumps({'codex/bravo@example.com': reading()}), 3_000_000)
        self.assertEqual(len(self.quotas.read()), 1)

    def test_a_missing_file_leaves_nothing_to_show_until_it_is_back(self):
        self.assertEqual(len(self.quotas.read()), 1)
        self.path.unlink()
        self.assertEqual(self.quotas.read(), [])
        self.assertEqual(self.quotas.read(), [])
        self.rewrite(json.dumps({'codex/bravo@example.com': reading()}), 4_000_000)
        self.assertEqual(len(self.quotas.read()), 1)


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
        server.magpie = MagpieQuotas(path)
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
        self.assertEqual(query['source']['files'], [{'label': '~/.config/magpie/quotas.json'}])
        self.assertIn('不从 Token 用量换算额度', ''.join(query['source']['caveats']))


if __name__ == '__main__':
    unittest.main()
