import hashlib
import json
import sqlite3
import tempfile
import threading
import time
import unittest
from datetime import datetime, timezone
from pathlib import Path
from unittest.mock import patch
from zoneinfo import ZoneInfo

from backend.app import LogSync, export_snapshot
from backend.engine import Engine, QueryError
from backend.providers import antigravity, claude
from backend.providers.local import LocalProvider, count
from backend.registry import PROVIDER_LABELS, ProviderRegistry, RefreshFailed
from test_engine import context, usage

RANGE={'start':'2026-11-18T18:33','end':'2026-11-25T18:33','timezone':'Asia/Shanghai','granularity':'6h'}


def response(identifier,minute,**fields):
    """A Codex-schema row recorded at ``minute`` (UTC), with overrides."""
    instant=datetime.fromisoformat(minute.replace('Z','+00:00')).astimezone(timezone.utc)
    row={'response_id':identifier,'timestamp':instant.isoformat(),'timestamp_ms':int(instant.timestamp()*1000),
         'thread_id':'s1','turn_id':None,'model':'m1','effort':'high','compaction':False,'cache_known':True,
         'input_tokens':80,'cached_input_tokens':50,'output_tokens':20,'reasoning_output_tokens':5,'total_tokens':100,'title':'会话 s1','kind':'会话'}
    row.update(fields)
    return row


class FixedSource(LocalProvider):
    """A local source holding ready-made rows, as if they had just been read."""
    key='fixed'

    def __init__(self,rows):
        super().__init__();self.rows_given=rows

    def scan(self):
        return list(self.rows_given),1,{'unreadable_files':0}


def queried(rows,**changes):
    source=FixedSource(rows);source.refresh()
    return source.query({**RANGE,**changes})


class SharedQueryTest(unittest.TestCase):
    """Every platform resolves through one query path; these rules hold for all of them."""

    def test_each_row_is_counted_in_its_own_time_bin(self):
        # The range starts mid-bin, so bins differ in width and an even stride would misplace rows.
        local=['00:30','05:59','06:00','11:59','12:00','13:59','14:00','17:59','18:00','23:59']
        zone=ZoneInfo('Asia/Shanghai')
        rows=[response(f'r{i}',datetime(2026,11,23,int(h[:2]),int(h[3:]),tzinfo=zone).isoformat(),total_tokens=10*(i+1)) for i,h in enumerate(local)]
        result=queried(rows)
        # Bins carry the labels; the totals sit beside them in the same order.
        counted={bin_['label']:bucket['tokens'] for bin_,bucket in zip(result['bins'],result['total_buckets']) if bucket['tokens']}
        self.assertEqual(counted,{'11/23 00:00':30,'11/23 06:00':70,'11/23 12:00':260,'11/23 18:00':190})
        self.assertEqual(result['response_count'],len(rows))
        self.assertEqual((result['totals']['recorded_tokens'],result['totals']['estimated_tokens']),(550,0))

    def test_totals_name_the_recorded_and_estimated_parts(self):
        rows=[response('r1','2026-11-20T04:00:00Z'),response('r2','2026-11-20T05:00:00Z',cached_input_tokens=0,cache_known=False)]
        totals=queried(rows)['totals']
        self.assertEqual((totals['recorded_tokens'],totals['estimated_tokens'],totals['total_tokens']),(200,0,200))
        self.assertEqual((totals['input_tokens'],totals['cached_input_tokens'],totals['output_tokens'],totals['reasoning_output_tokens']),(160,50,40,10))
        for bucket in queried(rows)['models'][0]['buckets']:
            self.assertEqual(bucket['tokens'],bucket['cached']+bucket['uncached']+bucket['cache_unknown']+bucket['output'])

    def test_session_options_keep_recorded_titles_kinds_and_time_spans(self):
        rows=[response('r1','2026-11-20T04:00:00Z',thread_id='a',title='Fix login',kind='会话',project='app'),
              response('r2','2026-11-21T04:00:00Z',thread_id='a',title='Fix login',kind='会话',project='app',total_tokens=150),
              response('r3','2026-11-20T04:00:00Z',thread_id='b',title='任务 1c9e2f7a',kind='任务'),
              response('none','2026-11-20T04:00:00Z',thread_id='z',total_tokens=0)]
        options={o['id']:o for o in queried(rows)['options']}
        self.assertEqual(set(options),{'a','b'})
        self.assertEqual((options['a']['title'],options['a']['kind'],options['a']['project']),('Fix login','会话','app'))
        self.assertEqual((options['a']['tokens'],options['a']['responses']),(250,2))
        self.assertEqual((options['a']['first'],options['a']['latest']),('2026-11-20T04:00:00+00:00','2026-11-21T04:00:00+00:00'))
        self.assertEqual(options['b']['kind'],'任务')

    def test_zero_responses_are_excluded_even_in_a_selected_session(self):
        rows=[response('used','2026-11-20T04:00:00Z'),
              response('zero','2026-11-20T05:00:00Z',model='empty-model',total_tokens=0)]
        result=queried(rows,sessions={'mode':'explicit','ids':['s1']})
        self.assertEqual(result['options'][0]['responses'],1)
        self.assertEqual(result['response_count'],1)
        self.assertEqual(sum(bucket['responses'] for bucket in result['total_buckets']),1)
        self.assertEqual([model['name'] for model in result['models']],['m1'])

    def test_session_endpoints_use_time_order_even_with_different_iso_offsets(self):
        earlier='2026-11-20T09:00:00+08:00'
        later='2026-11-20T02:00:00+00:00'
        rows=[response('earlier',earlier,timestamp=earlier),response('later',later,timestamp=later)]
        item=queried(rows)['options'][0]
        self.assertEqual((item['first'],item['latest']),(earlier,later))

    def test_compaction_switch_removes_identified_calls(self):
        rows=[response('plain','2026-11-20T04:00:00Z',thread_id='a'),response('pack','2026-11-20T04:10:00Z',thread_id='a',compaction=True),
              response('only','2026-11-20T04:20:00Z',thread_id='b',compaction=True)]
        self.assertEqual((queried(rows)['response_count'],len(queried(rows)['options'])),(3,2))
        without=queried(rows,include_compaction=False)
        self.assertEqual((without['response_count'],[o['id'] for o in without['options']]),(1,['a']))

    def test_stale_index_and_invalid_requests_are_rejected(self):
        source=FixedSource([response('r1','2026-11-20T04:00:00Z')]);source.refresh()
        for changes,message in [({'generation':'old'},'重新载入'),({'granularity':'2h'},'分组粒度'),({'end':RANGE['start']},'结束时间'),({'sessions':{'mode':'nope'}},'会话选择')]:
            with self.subTest(changes=changes),self.assertRaisesRegex(QueryError,message):source.query({**RANGE,**changes})

    def test_future_range_is_reported(self):
        result=queried([response('r1','2026-11-20T04:00:00Z')],end='2027-01-01T00:00',granularity='day')
        self.assertIn('区间包含未来时间，只统计已写入的记录。',result['warnings'])
        self.assertEqual(result['quota']['windows'],[])


def assistant(identifier,timestamp,**fields):
    """A transcript line as Claude Code writes it; the body must never reach the index."""
    message={'id':identifier,'model':'claude-test','role':'assistant','content':[{'type':'text','text':'SECRET BODY'}],
             'usage':{'input_tokens':10,'cache_read_input_tokens':200,'cache_creation_input_tokens':30,'output_tokens':40,'output_tokens_details':{'thinking_tokens':12}}}
    line={'type':'assistant','timestamp':timestamp,'sessionId':'session-a','cwd':'/Users/tester/work/app','isSidechain':False,'effort':'high','message':message}
    for key,value in fields.items():
        if key in ('model','usage') and value is not None:message[key]=value
        else:line[key]=value
    return line


class ClaudeCodeTest(unittest.TestCase):
    def setUp(self):
        self.temp=tempfile.TemporaryDirectory();self.addCleanup(self.temp.cleanup);self.root=Path(self.temp.name)
        self.project=self.root/'-Users-tester-work-app'

    def write(self,relative,events):
        path=self.project/relative;path.parent.mkdir(parents=True,exist_ok=True)
        path.write_text(''.join(json.dumps(event)+'\n' for event in events));return path

    def build(self):
        self.write('session-a.jsonl',[
            {'type':'ai-title','sessionId':'session-a','aiTitle':'Old auto title'},
            {'type':'last-prompt','sessionId':'session-a','lastPrompt':'SECRET PROMPT'},
            {'type':'ai-title','sessionId':'session-a','aiTitle':'Newer auto title'},
            {'type':'custom-title','sessionId':'session-a','customTitle':'  Renamed by user  '},
            {'type':'user','sessionId':'session-a','message':{'role':'user','content':'SECRET BODY'}},
            assistant('msg_1','2026-11-20T01:00:00Z'),assistant('msg_1','2026-11-20T01:00:05Z'),assistant('msg_1','2026-11-20T01:00:09Z'),
            assistant('msg_2','2026-11-20T02:00:00Z',effort='xhigh',usage={'input_tokens':5,'cache_creation_input_tokens':100,'output_tokens':7}),
            assistant('msg_notice','2026-11-20T02:30:00Z',model='<synthetic>',effort=None,usage={'input_tokens':0,'output_tokens':0})])
        self.write('session-a/subagents/agent-1.jsonl',[assistant('sub_1','2026-11-20T03:00:00Z',isSidechain=True,agentId='agent-1')])
        self.write('session-b.jsonl',[assistant('msg_b1','2026-11-21T03:00:00Z',effort='',sessionId='session-b')])
        self.provider=claude.Provider(self.root);self.provider.refresh()

    def rows(self):
        return {row['response_id']:row for row in self.provider.rows}

    def test_one_row_per_message_with_cache_read_as_the_cached_part(self):
        self.build();rows=self.rows()
        self.assertEqual(set(rows),{'msg_1','msg_2','sub_1','msg_b1'})
        first=rows['msg_1']
        # Three content blocks share one message: one row, kept at the moment the response began.
        self.assertEqual((first['timestamp'],first['thread_id'],first['model'],first['effort']),('2026-11-20T01:00:00+00:00','session-a','claude-test','high'))
        self.assertEqual((first['input_tokens'],first['cached_input_tokens'],first['output_tokens'],first['reasoning_output_tokens'],first['total_tokens']),(240,200,40,12,280))
        # Writing to the cache is not a cache hit.
        self.assertEqual((rows['msg_2']['input_tokens'],rows['msg_2']['cached_input_tokens'],rows['msg_2']['effort']),(105,0,'xhigh'))

    def test_new_parent_title_does_not_mutate_cached_rows_or_old_snapshot(self):
        self.project.mkdir(parents=True)
        parent=self.project/'session-a.jsonl'
        sub=self.project/'session-a/subagents/agent-a.jsonl'
        sub.parent.mkdir(parents=True)
        sub.write_text(json.dumps(assistant('child','2026-11-20T04:00:00Z'))+'\n')
        parent.write_text(json.dumps({'type':'custom-title','customTitle':'Old name'})+'\n')
        provider=claude.Provider(self.root)
        provider.refresh()
        before=provider.snapshot()
        parent.write_text(json.dumps({'type':'custom-title','customTitle':'New name longer'})+'\n')
        provider.refresh()
        self.assertEqual(before['rows'][0]['title'],'Old name · 子代理')
        self.assertEqual(provider.rows[0]['title'],'New name longer · 子代理')
        sub.unlink()
        provider.refresh()
        self.assertNotIn(str(sub),provider.files.entries)
        self.assertEqual(provider.rows,[])

    def test_titles_come_from_title_records_and_subagents_follow_their_session(self):
        self.build();rows=self.rows()
        self.assertEqual((rows['msg_1']['title'],rows['msg_1']['kind'],rows['msg_1']['project']),('Renamed by user','会话','app'))
        self.assertEqual((rows['sub_1']['thread_id'],rows['sub_1']['kind'],rows['sub_1']['title']),('agent-1','子代理','Renamed by user · 子代理'))
        # Without a title record a session is named by its id, and never by its prompt.
        self.assertEqual((rows['msg_b1']['title'],rows['msg_b1']['effort']),('会话 ession-b','unknown'))

    def test_conversation_text_never_enters_the_index_or_status(self):
        self.build()
        self.assertNotIn('SECRET',json.dumps(self.provider.snapshot(),ensure_ascii=False))
        self.assertNotIn('SECRET',json.dumps(export_snapshot(self.provider),ensure_ascii=False))

    def test_status_describes_the_source(self):
        self.build();status=self.provider.status
        self.assertEqual((status['provider'],status['record_count'],status['file_count'],status['session_kind'],status['capabilities']),('claude',4,3,'会话',[]))
        self.assertEqual((status['unknown_effort'],status['quota_record_count'],status['quota_latest'],status['scan']['untitled_sessions']),(1,0,None,1))
        self.assertEqual(status['generation'],self.provider.generation)

    def test_refresh_is_stable_until_a_transcript_changes(self):
        self.build();before=self.provider.generation
        self.provider.refresh();self.assertEqual(self.provider.generation,before)
        # A sub-agent's title follows its session when the session is renamed.
        with (self.project/'session-a.jsonl').open('a') as stream:
            stream.write(json.dumps({'type':'custom-title','sessionId':'session-a','customTitle':'Renamed again'})+'\n')
            stream.write(json.dumps(assistant('msg_3','2026-11-20T04:00:00Z'))+'\n')
        self.provider.refresh()
        self.assertNotEqual(self.provider.generation,before)
        rows=self.rows()
        self.assertEqual((len(rows),rows['sub_1']['title'],rows['msg_1']['title']),(5,'Renamed again · 子代理','Renamed again'))

    def test_unreadable_file_keeps_its_last_rows(self):
        self.build();before=list(self.provider.rows)
        (self.project/'session-b.jsonl').unlink();(self.project/'session-b.jsonl').mkdir()
        self.provider.refresh()
        self.assertEqual(self.provider.rows,before)
        self.assertEqual(self.provider.status['scan']['unreadable_files'],1)


def entry(identifier,at,model='Gemini 4 Hydrogen (High)',**fields):
    return {'id':identifier,'at':at,'model':model,'uncached':10,'cacheRead':100,'cacheWrite':20,'output':5,'partial':False,'timeBasis':'planner-created',**fields}


def reply(step,at='2026-11-30T02:03:04Z',model='gemini-4-hydrogen-high',**fields):
    """A model response as the CLI's transcript writes it. Its words must never reach the index."""
    line={'source':'MODEL','type':'PLANNER_RESPONSE','created_at':at,'model':model,'status':'DONE','step_index':step,
          'input_tokens':11,'cache_read_tokens':100,'output_tokens':7,'content':'SECRET ANSWER','thinking':'SECRET THOUGHT'}
    line.update(fields)
    return json.dumps(line)


class AntigravityTest(unittest.TestCase):
    def setUp(self):
        self.temp=tempfile.TemporaryDirectory();self.addCleanup(self.temp.cleanup);self.root=Path(self.temp.name)
        # No test reads the conversations or invokes the live CLI of the person running it.
        for name,folder in (('DEFAULT_TITLES','titles'),('DEFAULT_CLI','no-cli')):
            own=patch.object(antigravity,name,self.root/folder/'none');own.start();self.addCleanup(own.stop)
        no_quota=patch.object(antigravity,'DEFAULT_QUOTA_FETCHER',None);no_quota.start();self.addCleanup(no_quota.stop)

    def write(self,relative,data):
        path=self.root/relative;path.parent.mkdir(parents=True,exist_ok=True);path.write_text(json.dumps(data));return path

    def test_bad_ledger_timestamps_leave_good_records_readable(self):
        records=[entry(str(i),at) for i,at in enumerate((float('nan'),float('inf'),1e30,10**400,1795000000000))]
        self.write('ledger/account/task.json',{'account':'account','records':records})
        provider=antigravity.Provider(self.root/'ledger')
        provider.refresh()
        self.assertEqual([row['response_id'] for row in provider.rows],['4'])

    def test_relative_title_path_recovers_when_the_store_appears(self):
        import os
        database=self.root/'titles.db'
        titles=antigravity.Titles(os.path.relpath(database))
        self.assertEqual(titles.read(),{})
        from contextlib import closing
        with closing(sqlite3.connect(database)) as store, store:
            store.execute('CREATE TABLE conversation_summaries (conversation_id, title, parent_conversation_id)')
            store.execute("INSERT INTO conversation_summaries VALUES ('a','A title',NULL)")
        key=hashlib.sha256(b'a').hexdigest()
        self.assertEqual(titles.read(),{key:('A title',None)})
        database.unlink()
        self.assertEqual(titles.read(),{key:('A title',None)})

    def test_cli_formats_offset_responses_and_their_fallback_keys_in_utc(self):
        path=self.root/'transcript.jsonl'
        path.write_text(reply(None,'2026-11-20T09:00:00+08:00',model='gemini-4-hydrogen-TIERED-XHIGH')+'\n'
                        +reply(None,'2026-11-20T01:00:00Z',model='gemini-4-hydrogen-TIERED-XHIGH')+'\n')
        provider=antigravity.Provider(self.root/'ledger')
        [row]=provider._read_cli(path,'cli-test')['rows']
        self.assertEqual((row['timestamp'],row['model'],row['effort']),('2026-11-20T01:00:00+00:00','Gemini 4 Hydrogen','xhigh'))
        self.assertEqual(antigravity.model_label('gemini-4-hydrogen-TIERED-XHIGH'),'Gemini 4 Hydrogen (XHigh)')

    def test_quota_write_failure_keeps_observation_and_retries_it(self):
        sample={'command':{'data':{'groups':[{'name':'Gemini','buckets':[{'id':'gemini','window':'5h','remaining_fraction':0.5}]}]}}}
        observed=antigravity.parse_agy_usage(sample,datetime(2026,11,24,tzinfo=timezone.utc))
        database=self.root/'quota.sqlite'
        provider=antigravity.Provider(self.root/'ledger',database=database,quota_fetcher=lambda:observed)
        connect=sqlite3.connect
        with patch('backend.providers.antigravity.sqlite3.connect',side_effect=[sqlite3.OperationalError('database is locked'),connect(database)]):
            status=provider.refresh()
        self.assertEqual(provider.quota_rows,observed)
        self.assertEqual(status['scan']['quota_pending_count'],1)
        self.assertIn('locked',status['scan']['quota_store_error'])
        provider.quota_fetcher=lambda:[]
        status=provider.refresh()
        self.assertNotIn('quota_store_error',status['scan'])
        self.assertEqual(status['scan']['quota_pending_count'],0)
        reopened=antigravity.Provider(self.root/'ledger',database=database,quota_fetcher=None)
        reopened.refresh()
        self.assertEqual(reopened.quota_rows,observed)

    def test_quota_worker_clears_busy_after_an_unexpected_failure(self):
        entered=threading.Event();release=threading.Event()
        def broken_apply(*args):
            entered.set()
            if not release.wait(3):raise AssertionError('test did not release worker')
            raise OSError('storage interrupted')
        provider=antigravity.Provider(self.root/'ledger',quota_fetcher=lambda:[])
        with patch.object(provider,'_apply_quota',side_effect=broken_apply):
            self.assertTrue(provider.start_quota_refresh())
            try:
                self.assertTrue(entered.wait(3))
                worker=provider._quota_thread
                self.assertTrue(provider.start_quota_refresh())
                self.assertIs(provider._quota_thread,worker)
            finally:
                release.set()
            worker.join(3)
        self.assertIsNone(provider._quota_thread)
        self.assertFalse(provider.quota_refreshing)
        self.assertFalse(provider.status['quota_refreshing'])
        self.assertEqual(provider.status['scan']['quota_fetch_error'],'storage interrupted')

    def test_workspace_extraction_and_parent_inheritance(self):
        from contextlib import closing
        self.assertEqual(antigravity._workspace_name('["file:///Users/louis/Suep/Project/%E9%B9%88%E9%B9%95%E6%B5%8B%E8%AF%95"]'),'鹈鹕测试')
        for bad in (None,'','not-json','{}','[]','["file:///"]'):
            self.assertIsNone(antigravity._workspace_name(bad))
        # Old 3-column table without workspace_uris stays compatible.
        old_db=self.root/'old_titles.db'
        with closing(sqlite3.connect(old_db)) as store, store:
            store.execute('CREATE TABLE conversation_summaries (conversation_id, title, parent_conversation_id)')
            store.execute("INSERT INTO conversation_summaries VALUES ('old','Old title',NULL)")
        old_titles=antigravity.Titles(old_db)
        self.assertEqual(old_titles.read(),{hashlib.sha256(b'old').hexdigest():('Old title',None)})
        self.assertEqual(old_titles.workspaces,{})
        # IDE + CLI with workspace_uris, including titled & untitled sub-agents inheriting parent workspace.
        ide_db=self.root/'ide_titles.db'
        with closing(sqlite3.connect(ide_db)) as store, store:
            store.execute('CREATE TABLE conversation_summaries (conversation_id, title, parent_conversation_id, workspace_uris)')
            store.executemany('INSERT INTO conversation_summaries VALUES (?,?,?,?)',[
                ('p-titled','Parent',None,'["file:///Users/louis/Project/AERO"]'),
                ('c-titled-parent','','p-titled',None),
                ('p-untitled','',None,'["file:///Users/louis/Project/%E9%B9%88%E9%B9%95%E6%B5%8B%E8%AF%95"]'),
                ('c-untitled-parent','','p-untitled',None),
            ])
        for cid in ('p-titled','c-titled-parent','c-untitled-parent'):
            ledger=hashlib.sha256(cid.encode()).hexdigest()
            self.write(f'ledger/acct/{ledger}.json',{'account':'acct','records':[entry('r1',1795000000000)]})
        cli_root=self.root/'cli'
        cli_db=cli_root/'conversation_summaries.db'
        cli_root.mkdir(parents=True,exist_ok=True)
        with closing(sqlite3.connect(cli_db)) as store, store:
            store.execute('CREATE TABLE conversation_summaries (conversation_id, title, parent_conversation_id, workspace_uris)')
            store.execute("INSERT INTO conversation_summaries VALUES ('cli-1','CLI Task',NULL,'[\"file:///Users/louis/Project/CLI-WS\"]')")
        tpath=cli_root/'brain/cli-1/.system_generated/logs/transcript.jsonl'
        tpath.parent.mkdir(parents=True,exist_ok=True)
        tpath.write_text(reply(1,'2026-11-20T01:00:00Z')+'\n')
        provider=antigravity.Provider(self.root/'ledger',titles=ide_db,cli=cli_root,quota_fetcher=None)
        provider.refresh()
        by_thread={r['thread_id']:r for r in provider.rows}
        p_id='acct-'+hashlib.sha256(b'p-titled').hexdigest()
        ct_id='acct-'+hashlib.sha256(b'c-titled-parent').hexdigest()
        cu_id='acct-'+hashlib.sha256(b'c-untitled-parent').hexdigest()
        self.assertEqual(by_thread[p_id].get('project'),'AERO')
        self.assertEqual((by_thread[ct_id]['title'],by_thread[ct_id].get('project')),('Parent · 子代理','AERO'))
        self.assertEqual(by_thread[cu_id].get('project'),'鹈鹕测试')
        self.assertEqual((by_thread['cli-cli-1']['title'],by_thread['cli-cli-1'].get('project')),('CLI Task','CLI-WS'))

    def test_label_splits_only_into_a_known_effort(self):
        self.assertEqual(antigravity.split_label('Gemini 4 Hydrogen (XHigh)'),('Gemini 4 Hydrogen','xhigh'))
        self.assertEqual(antigravity.split_label('Orchestrator (Argon)'),('Orchestrator (Argon)','unknown'))
        self.assertEqual(antigravity.split_label('Gemini 4 Pro'),('Gemini 4 Pro','unknown'))
        self.assertEqual(antigravity.split_label(None),('unknown','unknown'))

    def test_model_id_is_written_the_way_the_ledger_names_a_model(self):
        # A transcript's model id beside the label the IDE's ledger gives the same response.
        for identifier,label in [('gemini-4-hydrogen-high','Gemini 4 Hydrogen (High)'),('gemini-4-hydrogen-tiered-high','Gemini 4 Hydrogen (High)'),
                                 ('gemini-4-neon-xhigh','Gemini 4 Neon (XHigh)'),('gemini-4-argon-medium','Gemini 4 Argon (Medium)'),
                                 ('claude-opus-5-5-medium','Claude Opus 5.5 (Medium)')]:
            with self.subTest(identifier=identifier):self.assertEqual(antigravity.model_label(identifier),label)
        self.assertEqual(antigravity.split_label(antigravity.model_label('gemini-4-neon-high')),('Gemini 4 Neon','high'))
        # Without a known effort at its end the id is the whole name, and the effort stays unknown.
        self.assertEqual(antigravity.split_label(antigravity.model_label('gemini-4-pro')),('Gemini 4 Pro','unknown'))
        self.assertIsNone(antigravity.model_label(None))

    def test_each_record_file_is_one_task_and_cache_read_is_the_cached_part(self):
        self.write('acct-1/aaaa1111.json',{'schema':1,'account':'acct-1','records':[
            entry('r1',1795000000000),entry('r2',1795000600000,'Gemini 4 Hydrogen (XHigh)',uncached=None,partial=True),
            entry('r3',1795000700000,'Orchestrator (Argon)'),entry('r1',1795000800000)]})
        self.write('acct-1/backfill-v1.json',{'schema':1,'account':'acct-1','entries':{}})
        self.write('acct-2/aaaa1111.json',{'schema':1,'account':'acct-2','records':[entry('other',1795000000000)]})
        self.provider=antigravity.Provider(self.root);self.provider.refresh()
        rows={row['response_id']:row for row in self.provider.rows}
        self.assertEqual(set(rows),{'r1','r2','r3','other'})
        self.assertEqual((rows['r1']['model'],rows['r1']['effort'],rows['r1']['timestamp_ms']),('Gemini 4 Hydrogen','high',1795000800000))
        self.assertEqual((rows['r1']['input_tokens'],rows['r1']['cached_input_tokens'],rows['r1']['total_tokens']),(130,100,135))
        self.assertEqual((rows['r2']['input_tokens'],rows['r2']['effort']),(120,'xhigh'))
        self.assertEqual((rows['r3']['model'],rows['r3']['effort']),('Orchestrator (Argon)','unknown'))
        # The same file name under another account is another task.
        self.assertEqual((rows['other']['thread_id'],rows['r1']['thread_id']),('acct-2-aaaa1111','acct-1-aaaa1111'))
        self.assertEqual({(row['kind'],row['title']) for row in self.provider.rows},{('任务','任务 aaaa1111')})
        self.assertEqual((self.provider.status['session_kind'],self.provider.status['unknown_effort'],self.provider.status['scan']['partial_records']),('任务',1,1))

    def store(self,*rows,path=None):
        path=path or self.root/'titles/conversation_summaries.db';path.parent.mkdir(parents=True,exist_ok=True)
        with sqlite3.connect(path) as db:
            db.execute('CREATE TABLE IF NOT EXISTS conversation_summaries (conversation_id text, title text NOT NULL DEFAULT "", preview text NOT NULL DEFAULT "", parent_conversation_id text NOT NULL DEFAULT "", raw_summary text)')
            db.executemany('INSERT INTO conversation_summaries(conversation_id,title,preview,parent_conversation_id,raw_summary) VALUES(?,?,?,?,?)',rows)
        return path

    def test_tasks_are_named_after_their_conversations(self):
        main,child,lonely,blank='c1111111-aaaa','c2222222-aaaa','c3333333-aaaa','c4444444-aaaa'
        ledger=lambda cid:hashlib.sha256(cid.encode()).hexdigest()
        for cid in (main,child,lonely,blank):
            self.write(f'acct-1/{ledger(cid)}.json',{'schema':1,'account':'acct-1','records':[entry('r-'+cid,1795000000000)]})
        self.write('acct-1/0123456789abcdef.json',{'schema':1,'account':'acct-1','records':[entry('r-none',1795000000000)]})
        titles=self.store((main,'  aero3  ','a preview that is not read','',None),(child,'','x',main,None),
                          (lonely,'','x','c9999999-aaaa',None),(blank,'   ','x','',None))
        self.provider=antigravity.Provider(self.root,titles);self.provider.refresh()
        rows={row['response_id']:row for row in self.provider.rows}
        self.assertEqual((rows['r-'+main]['title'],rows['r-'+main]['kind']),('aero3','任务'))
        # A sub-agent's conversation has no name of its own; it goes by its parent's.
        self.assertEqual((rows['r-'+child]['title'],rows['r-'+child]['kind']),('aero3 · 子代理','子代理'))
        # A parent that is not in the store, a name that is blank, and a conversation the store does not know.
        for cid in (lonely,blank):self.assertEqual(rows['r-'+cid]['title'],f'任务 {ledger(cid)[-8:]}')
        self.assertEqual(rows['r-none']['title'],'任务 89abcdef')
        self.assertEqual(self.provider.status['scan']['untitled_tasks'],3)
        self.assertNotIn('titles_unavailable',self.provider.status['scan'])
        # The store is read again once it changes.
        self.store((lonely,'DNS routing','x','',None))
        self.provider.refresh()
        self.assertEqual({row['title'] for row in self.provider.rows if row['response_id']=='r-'+lonely},{'DNS routing'})
        self.assertEqual(self.provider.status['scan']['untitled_tasks'],2)

    def test_without_the_store_tasks_go_by_number(self):
        self.write('acct-1/aaaa1111.json',{'schema':1,'account':'acct-1','records':[entry('r1',1795000000000)]})
        self.provider=antigravity.Provider(self.root,self.root/'titles'/'missing.db');self.provider.refresh()
        self.assertEqual({row['title'] for row in self.provider.rows},{'任务 aaaa1111'})
        self.assertEqual((self.provider.status['scan']['untitled_tasks'],self.provider.status['scan']['titles_unavailable']),(1,1))
        # A file that is not a store counts as none, and the usage is all there.
        (self.root/'titles').mkdir(exist_ok=True);(self.root/'titles'/'broken.db').write_bytes(b'not a database at all')
        self.provider=antigravity.Provider(self.root,self.root/'titles'/'broken.db');self.provider.refresh()
        self.assertEqual((len(self.provider.rows),self.provider.status['scan']['titles_unavailable']),(1,1))

    def test_half_written_ledger_is_retried_not_dropped(self):
        self.write('acct-1/aaaa1111.json',{'schema':1,'account':'acct-1','records':[entry('r1',1795000000000)]})
        broken=self.root/'acct-1/bbbb2222.json';broken.write_text('{"schema":1,"account":"acct-1","records":[')
        self.provider=antigravity.Provider(self.root);self.provider.refresh()
        self.assertEqual(len(self.provider.rows),1);self.assertEqual(self.provider.status['scan']['unreadable_files'],1)
        self.write('acct-1/bbbb2222.json',{'schema':1,'account':'acct-1','records':[entry('r2',1795000000000)]})
        self.provider.refresh()
        self.assertEqual(len(self.provider.rows),2);self.assertNotIn('unreadable_files',self.provider.status['scan'])

    def cli_logs(self,cid):
        """The transcript folder of one CLI conversation."""
        path=self.root/f'cli/brain/{cid}/.system_generated/logs';path.mkdir(parents=True,exist_ok=True);return path

    def test_cli_conversations_are_tasks_read_from_their_transcripts(self):
        main,child='d1111111-aaaa','d2222222-aaaa'
        # The transcript, a numbered copy of it, and the full copy that is not read.
        logs=self.cli_logs(main)
        (logs/'transcript.jsonl').write_text('\n'.join([
            reply(3),reply(4,'2026-11-30T02:05:04Z','gemini-4-neon-high'),reply(5,cache_read_tokens=None),
            # The system's own call, a message that only mentions the field, and a last line still being written.
            json.dumps({'source':'SYSTEM','type':'CHECKPOINT','created_at':'2026-11-30T02:06:04Z','input_tokens':900,'output_tokens':90}),
            json.dumps({'source':'USER','content':'the text "input_tokens" in a tool output'}),reply(6)[:-4]])+'\n')
        (logs/'chunks/transcript').mkdir(parents=True);(logs/'chunks/transcript/00000000.jsonl').write_text(reply(3)+'\n')
        (logs/'transcript_full.jsonl').write_text(reply(99)+'\n')
        # A conversation whose transcript is only there as numbered pieces.
        pieces=self.cli_logs(child)/'chunks/transcript';pieces.mkdir(parents=True)
        pieces.joinpath('00000000.jsonl').write_text(reply(0,model=None)+'\n'+reply(1,input_tokens=0,cache_read_tokens=0,output_tokens=0)+'\n')
        self.store((main,'  kite fix  ','a preview that is not read','',None),(child,'','x',main,None),path=self.root/'cli/conversation_summaries.db')
        self.provider=antigravity.Provider(self.root/'ledger',cli=self.root/'cli');self.provider.refresh()
        rows={row['response_id']:row for row in self.provider.rows}
        first,second='cli-'+main,'cli-'+child
        self.assertEqual(set(rows),{f'{first}:3',f'{first}:4',f'{first}:5',f'{second}:0'})
        one=rows[f'{first}:3']
        self.assertEqual((one['thread_id'],one['title'],one['kind'],one['timestamp'],one['timestamp_ms']),(first,'kite fix','任务','2026-11-30T02:03:04+00:00',1796004184000))
        self.assertEqual((one['model'],one['effort'],one['input_tokens'],one['cached_input_tokens'],one['output_tokens'],one['total_tokens']),('Gemini 4 Hydrogen','high',111,100,7,118))
        self.assertEqual((rows[f'{first}:4']['model'],rows[f'{first}:5']['total_tokens']),('Gemini 4 Neon',18))
        # A sub-agent's conversation goes by its parent's name, as in the IDE.
        self.assertEqual((rows[f'{second}:0']['title'],rows[f'{second}:0']['kind'],rows[f'{second}:0']['model']),('kite fix · 子代理','子代理','unknown'))
        self.assertNotIn('SECRET',json.dumps(self.provider.rows,ensure_ascii=False))
        scan=self.provider.status['scan']
        self.assertEqual((scan['cli_tasks'],scan['cli_records'],scan['partial_records'],scan.get('untitled_tasks',0)),(2,4,1,0))
        # A conversation counts as one file, however many pieces hold its transcript.
        self.assertEqual((self.provider.status['file_count'],self.provider.status['record_count']),(2,4))
        self.assertNotIn('unreadable_files',scan)

    def test_cli_transcript_is_read_again_as_it_grows_and_an_unreadable_copy_keeps_its_rows(self):
        logs=self.cli_logs('d1111111-aaaa');main=logs/'transcript.jsonl'
        main.write_text(reply(0)+'\n'+reply(1)[:-4])
        self.provider=antigravity.Provider(self.root/'ledger',cli=self.root/'cli');self.provider.refresh()
        self.assertEqual(len(self.provider.rows),1)
        # The line is complete now, and it holds one more response.
        main.write_text(reply(0)+'\n'+reply(1)+'\n');self.provider.refresh()
        self.assertEqual(len(self.provider.rows),2)
        # A copy of the transcript appears; its responses are not counted twice.
        (logs/'chunks/transcript').mkdir(parents=True);copy=logs/'chunks/transcript/00000000.jsonl';copy.write_text(reply(0)+'\n')
        self.provider.refresh();before=list(self.provider.rows)
        self.assertEqual((len(before),self.provider.status['file_count']),(2,1))
        copy.unlink();copy.mkdir();self.provider.refresh()
        self.assertEqual(self.provider.rows,before)
        self.assertEqual(self.provider.status['scan']['unreadable_files'],1)

    def test_missing_ledger_is_an_empty_source(self):
        self.provider=antigravity.Provider(self.root/'never-created');self.provider.refresh()
        self.assertEqual((self.provider.rows,self.provider.status['record_count'],self.provider.status['file_count']),([],0,0))
        self.assertNotIn('cli_records',self.provider.status['scan'])
        self.assertEqual(self.provider.query(RANGE)['models'],[])

    def test_agy_usage_quota_parses_persists_and_survives_fetch_errors(self):
        sample={
            'status':'SUCCESS',
            'command':{'name':'usage','data':{'groups':[
                {'name':'Gemini Models','buckets':[
                    {'id':'gemini-weekly','window':'weekly','remaining_fraction':0.1538,'reset_time':'2026-11-26T03:25:50Z'},
                    {'id':'gemini-5h','window':'5h','remaining_fraction':0.8293,'reset_time':'2026-11-24T15:51:44Z'},
                ]},
                {'name':'Claude and GPT models','buckets':[
                    {'id':'3p-5h','window':'5h','remaining_fraction':0,'reset_time':'2026-11-24T13:44:35Z'},
                    {'id':'3p-bad','window':'weird','remaining_fraction':0.5},
                ]},
            ]}},
        }
        t1=datetime(2026,11,24,10,0,0,tzinfo=timezone.utc)
        rows=antigravity.parse_agy_usage(sample,t1)
        self.assertEqual(len(rows),3)
        by_id={row['limit_id']:row for row in rows}
        self.assertEqual((by_id['gemini-weekly']['plan_type'],by_id['gemini-weekly']['window_minutes'],by_id['gemini-weekly']['remaining_percent'],by_id['gemini-weekly']['used_percent']),
                         ('Gemini Models',10080,15,85))
        self.assertEqual((by_id['gemini-5h']['slot'],by_id['gemini-5h']['window_minutes'],by_id['gemini-5h']['remaining_percent']),('primary',300,83))
        self.assertEqual((by_id['3p-5h']['plan_type'],by_id['3p-5h']['remaining_percent'],by_id['3p-5h']['used_percent']),('Claude and GPT models',0,100))

        db=self.root/'quota.sqlite'
        provider=antigravity.Provider(self.root/'ledger',database=db,quota_fetcher=lambda:antigravity.parse_agy_usage(sample,t1))
        provider.refresh()
        self.assertIn('quota_snapshots',provider.status['capabilities'])
        self.assertEqual(provider.status['quota_record_count'],3)
        self.assertEqual(provider.status['scan']['quota_live_fetched'],3)
        result=provider.query(RANGE)
        self.assertEqual(len(result['quota']['windows']),3)

        # A subsequent refresh whose live fetch fails keeps all snapshots persisted in SQLite.
        restarted=antigravity.Provider(self.root/'ledger',database=db,quota_fetcher=lambda:(_ for _ in ()).throw(RuntimeError('offline')))
        restarted.refresh()
        self.assertEqual(restarted.status['quota_record_count'],3)
        self.assertIn('offline',restarted.status['scan']['quota_fetch_error'])
        self.assertEqual(len(restarted.query(RANGE)['quota']['windows']),3)

        # Non-blocking refresh returns immediately with stored rows while live quota runs in background.
        gate=threading.Event()
        t2=datetime(2026,11,24,11,0,0,tzinfo=timezone.utc)
        def slow_fetch():
            gate.wait(5)
            return antigravity.parse_agy_usage(sample,t2)
        bg=antigravity.Provider(self.root/'ledger',database=db,quota_fetcher=slow_fetch)
        status=bg.refresh(wait_quota=False)
        self.assertTrue(status['quota_refreshing'])
        self.assertEqual(status['quota_record_count'],3)
        before_gen=bg.generation
        worker=bg._quota_thread
        gate.set()
        worker.join(timeout=5)
        self.assertFalse(bg.quota_refreshing)
        self.assertEqual(bg.status['quota_record_count'],6)
        self.assertNotEqual(bg.generation,before_gen)


class RegistryTest(unittest.TestCase):
    def setUp(self):
        self.temp=tempfile.TemporaryDirectory();self.addCleanup(self.temp.cleanup);self.root=Path(self.temp.name)
        titles=patch.object(antigravity,'DEFAULT_TITLES',self.root/'no-titles.db');titles.start();self.addCleanup(titles.stop)
        no_quota=patch.object(antigravity,'DEFAULT_QUOTA_FETCHER',None);no_quota.start();self.addCleanup(no_quota.stop)
        (self.root/'codex/sessions').mkdir(parents=True)
        (self.root/'codex/sessions/one.jsonl').write_text(json.dumps(context())+'\n'+json.dumps(usage())+'\n')
        (self.root/'claude').mkdir();(self.root/'pulse/acct').mkdir(parents=True)
        self.registry=ProviderRegistry(self.root/'codex',self.root/'index.sqlite',self.root/'claude',self.root/'pulse',self.root/'pulse-cli')
        self.registry.refresh()

    def test_snapshot_keeps_the_generation_captured_with_its_provider_rows(self):
        provider=self.registry.engine('antigravity')
        before=self.registry.generation
        capture=provider.snapshot
        def changed_after_capture():
            old=capture()
            (self.root/'pulse/acct/task.json').write_text(json.dumps({'records':[entry('new',1795000000000)]}))
            provider.refresh()
            return old
        sync=LogSync(self.registry)
        with patch.object(provider,'snapshot',side_effect=changed_after_capture):
            old=sync.snapshot()
        state=old['queries']['index_state']['rows'][0]
        self.assertEqual(state['generation'],before)
        self.assertEqual(sync.cached_generation,before)
        self.assertEqual(old['queries']['antigravity_usage']['rows'],[])
        new=sync.snapshot()
        self.assertNotEqual(new['queries']['index_state']['rows'][0]['generation'],before)
        self.assertEqual(len(new['queries']['antigravity_usage']['rows']),1)

    def test_registry_status_does_not_wait_for_the_scanning_provider_lock(self):
        provider=self.registry.engine('codex')
        done=threading.Event();statuses=[]
        def status():
            statuses.append(LogSync(self.registry).status())
            done.set()
        worker=threading.Thread(target=status)
        with provider.lock:
            worker.start()
            completed_while_locked=done.wait(1)
        worker.join(2)
        self.assertTrue(completed_while_locked)
        self.assertEqual(statuses[0]['providers']['codex']['generation'],provider.generation)
        self.assertEqual(statuses[0]['generation'],self.registry.generation)

    def test_a_quota_save_during_a_log_read_waits_for_it(self):
        # SQLite answers a read that turns into a write with ``database is locked`` at
        # once while another connection waits to commit, whatever the timeout.
        codex,gravity=self.registry.engine('codex'),self.registry.engine('antigravity')
        reading,go_on=threading.Event(),threading.Event()
        class Pausing(sqlite3.Connection):
            # The log read of the new file, stopped after its first query of the index, inside its transaction.
            def execute(self,sql,parameters=()):
                cursor=super().execute(sql,parameters)
                if parameters and str(parameters[0]).endswith('two.jsonl'):reading.set();go_on.wait(5)
                return cursor
        (self.root/'codex/sessions/two.jsonl').write_text(json.dumps(context())+'\n'+json.dumps(usage('r2'))+'\n')
        codex.connect=lambda:sqlite3.connect(codex.database,timeout=10,factory=Pausing)
        failures=[]
        def attempt(work):
            try:work()
            except Exception as exc:failures.append(exc)
        reader=threading.Thread(target=attempt,args=(codex.refresh,));reader.start()
        self.assertTrue(reading.wait(5))
        sample=antigravity.parse_agy_usage({'command':{'data':{'groups':[{'name':'Gemini','buckets':[{'id':'gemini','window':'5h','remaining_fraction':0.5}]}]}}},datetime(2026,11,24,tzinfo=timezone.utc))
        saver=threading.Thread(target=attempt,args=(lambda:gravity._save_quota(sample),));saver.start()
        time.sleep(0.2);go_on.set()
        reader.join(5);saver.join(5)
        self.assertEqual(failures,[])
        self.assertIn('r2',[row['response_id'] for row in codex.rows])
        self.assertEqual(gravity._load_quota(),sample)

    def test_identity_follows_any_single_source(self):
        before=self.registry.generation
        self.registry.refresh();self.assertEqual(self.registry.generation,before)
        self.assertEqual(self.registry.status['generation'],before)
        self.assertEqual(self.registry.status['record_count'],1)  # Codex, as existing readers expect
        codex=self.registry.engine('codex').generation
        (self.root/'claude/session-a.jsonl').write_text(json.dumps(assistant('msg_1','2026-11-20T01:00:00Z'))+'\n')
        self.registry.refresh()
        self.assertNotEqual(self.registry.generation,before)
        # An untouched source keeps its own identity, so its charts need no reload.
        self.assertEqual(self.registry.engine('codex').generation,codex)
        self.assertEqual(len(self.registry.engine('claude').rows),1)

    def test_cli_usage_is_counted_under_antigravity(self):
        # The CLI keeps no ledger: its usage comes from the transcripts alone, through the same query as the ledger's.
        logs=self.root/'pulse-cli/brain/d1111111-aaaa/.system_generated/logs';logs.mkdir(parents=True)
        logs.joinpath('transcript.jsonl').write_text(reply(0,'2026-11-20T04:00:00Z')+'\n')
        self.registry.refresh()
        engine=self.registry.engine('antigravity');result=engine.query(RANGE)
        self.assertEqual((result['totals']['total_tokens'],result['response_count']),(118,1))
        self.assertEqual([(model['name'],model['efforts']) for model in result['models']],[('Gemini 4 Hydrogen',{'high':118})])
        option=result['options'][0]
        # Without a name in the CLI's list of conversations the task goes by its number.
        self.assertEqual((option['id'],option['title'],option['kind']),('cli-d1111111-aaaa','任务 111-aaaa','任务'))
        self.assertEqual((engine.status['scan']['cli_tasks'],engine.status['scan']['untitled_tasks']),(1,1))

    def test_query_resolves_through_the_selected_source(self):
        for name in ('codex','claude','antigravity'):
            self.assertEqual(self.registry.engine(name).query(RANGE)['provider'],name)
        with self.assertRaises(QueryError):self.registry.engine('cursor')

    def test_one_failing_source_does_not_stop_the_others(self):
        # Claude Code holds a row it read earlier; Anti Gravity gains one in the scan that fails.
        (self.root/'claude/session-a.jsonl').write_text(json.dumps(assistant('msg_1','2026-11-20T01:00:00Z'))+'\n')
        self.registry.refresh()
        claude=self.registry.engine('claude');before=claude.generation
        (self.root/'pulse/acct/task-1.json').write_text(json.dumps({'account':'acct','records':[entry('r1',1795000000000)]}))
        target=self.registry.engine('antigravity')
        with patch.object(claude,'refresh',side_effect=OSError('source locked')),patch.object(target,'refresh',wraps=target.refresh) as scanned:
            with self.assertRaises(RefreshFailed) as raised:self.registry.refresh()
        scanned.assert_called_once()
        # The error names the unreadable source and carries its reason.
        self.assertEqual(raised.exception.failures,{'claude':'source locked'})
        self.assertEqual(str(raised.exception),'Claude Code 的日志读取失败（source locked）')
        # A source that could not be read keeps the rows it last returned; the other keeps its new ones.
        self.assertEqual((claude.generation,len(claude.rows)),(before,1))
        self.assertEqual(len(target.rows),1)

    def test_status_names_every_source_a_scan_could_not_read(self):
        sync=LogSync(self.registry)
        self.assertEqual(sync.status()['refresh_failures'],{})
        with patch.object(self.registry.engine('codex'),'refresh',side_effect=OSError('disk busy')),patch.object(self.registry.engine('antigravity'),'refresh',side_effect=PermissionError('denied')):
            status=sync.scan()
        self.assertEqual(status['refresh_failures'],{'codex':'disk busy','antigravity':'denied'})
        self.assertEqual(status['refresh_error'],'Codex 的日志读取失败（disk busy）；Anti Gravity 的日志读取失败（denied）')
        # Both stay until a scan reads every source again.
        self.assertEqual(sync.status()['refresh_failures'],{'codex':'disk busy','antigravity':'denied'})
        self.assertIsNone(sync.scan()['refresh_error']);self.assertEqual(sync.status()['refresh_failures'],{})
        # Lightweight quota-only refresh returns status cleanly without re-scanning other providers.
        with patch.object(self.registry.engine('codex'),'refresh',side_effect=AssertionError('should not scan codex')):
            qstatus=sync.refresh_quota('antigravity')
        self.assertEqual(qstatus['generation'],self.registry.generation)

    def test_labels_come_from_one_place(self):
        # The snapshot's platform names and the error text must not drift apart.
        from backend import app
        self.assertIs(app.PROVIDER_LABELS,PROVIDER_LABELS)

    def test_snapshot_carries_one_query_and_provenance_per_source(self):
        data=export_snapshot(self.registry)
        self.assertEqual({name:len(data['queries'][name]['rows']) for name in ('usage','claude_usage','antigravity_usage')},{'usage':1,'claude_usage':0,'antigravity_usage':0})
        required={'label','files','executedAt','metricDefinitions','caveats','evidenceFlow'}
        for name in ('claude_usage','antigravity_usage'):
            self.assertLessEqual(required,set(data['queries'][name]['source']))
            self.assertIn('不从 Token 用量换算额度',''.join(data['queries'][name]['source']['caveats']))
        self.assertIn('antigravity_quota',data['queries'])
        self.assertLessEqual(required,set(data['queries']['antigravity_quota']['source']))
        self.assertEqual([(row['provider'],row['label']) for row in data['queries']['providers']['rows']],[('codex','Codex'),('claude','Claude Code'),('antigravity','Anti Gravity')])
        for row in data['queries']['providers']['rows']:
            self.assertEqual(json.loads(row['status_json'])['generation'],self.registry.engine(row['provider']).generation)
        self.assertEqual(data['queries']['index_state']['rows'][0]['generation'],self.registry.generation)

    def test_a_lone_codex_engine_keeps_its_snapshot_shape(self):
        engine=Engine(self.root/'codex',self.root/'lone.sqlite');engine.refresh()
        data=export_snapshot(engine)
        self.assertEqual(set(data['queries']),{'usage','legacy_usage','quota','quota_accounts','providers','index_state'})
        self.assertEqual(data['queries']['index_state']['rows'][0]['generation'],engine.generation)
        self.assertEqual(engine.status['capabilities'],['legacy_history','quota_snapshots','compaction_filter'])

    def test_malformed_token_fields_count_as_zero(self):
        self.assertEqual([count(value) for value in (7,None,True,-5,2.5,'9')],[7,0,0,0,0,0])


if __name__=='__main__':
    unittest.main()
