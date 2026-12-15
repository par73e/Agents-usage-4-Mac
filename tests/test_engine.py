import unittest,tempfile,json,hashlib,sqlite3
from contextlib import closing
from unittest.mock import patch
from collections import Counter
from pathlib import Path
from backend.engine import Engine,make_bins
from backend.legacy_reader import parse_minute,parse_zone

def context(turn='t1',model='gpt-test',effort='high'):
    return {'type':'turn_context','payload':{'turn_id':turn,'model':model,'effort':effort}}
def usage(rid='r1',ts='2026-10-22T17:30:00Z',turn='t1',thread='chat1',tokens=100,cache=70,output=10):
    return {'type':'token_usage_record','timestamp':ts,'payload':{'response_id':rid,'thread_id':thread,'session_id':'parent','turn_id':turn,'usage':{'input_tokens':tokens,'cached_input_tokens':cache,'output_tokens':output,'reasoning_output_tokens':2,'total_tokens':tokens+output}}}

class EngineTest(unittest.TestCase):
    def setUp(self):
        self.temp=tempfile.TemporaryDirectory();self.addCleanup(self.temp.cleanup);self.root=Path(self.temp.name)
        (self.root/'sessions').mkdir();(self.root/'archived_sessions').mkdir()
        self.engine=Engine(self.root,self.root/'index.sqlite')
    def write(self,events,name='one.jsonl',folder='sessions'):
        p=self.root/folder/name;p.write_text(''.join(json.dumps(x)+'\n' for x in events));return p
    def request(self,**kwargs):
        return {'start':'2026-10-23T01:30','end':'2026-10-26T12:00','timezone':'Asia/Shanghai','granularity':'6h','sessions':{'mode':'all','ids':[]},**kwargs}
    def query(self,**kwargs):return self.engine.query(self.request(**kwargs))
    def test_malformed_title_rows_do_not_hide_valid_local_names(self):
        self.write([context(),usage()])
        with closing(sqlite3.connect(self.root/'state_5.sqlite')) as db, db:
            db.execute('CREATE TABLE threads (id, title, source, rollout_path, tokens_used)')
            db.executemany('INSERT INTO threads VALUES (?,?,?,?,?)',[
                (None,None,None,None,None),('chat1',12,None,'absent',None),(56,'ignored',None,b'path',8)])
        names=self.root/'session_index.jsonl'
        names.write_bytes(b'null\n[1]\n\xff\n{"id":[],"thread_name":"ignored"}\n{"id":"chat1","thread_name":"Recovered name"}\n')
        self.engine.refresh()
        self.assertEqual(self.engine.rows[0]['title'],'Recovered name')
        self.assertEqual(self.engine.status['index_coverage']['missing_log_files'],1)
        self.assertEqual(self.engine.status['index_coverage']['missing_logs_with_nonzero_counter'],0)

    def test_waiting_state_migrates_null_key_without_reparsing(self):
        self.write([usage(turn=None),usage('known-turn-later',turn='waiting')])
        self.engine.refresh()
        def state_of(db):return json.loads(db.execute('SELECT state FROM files').fetchone()[0])
        with closing(self.engine.connect()) as db, db:
            current=state_of(db)
            self.assertEqual(current['waiting'],{'waiting':['known-turn-later']})
            current['parser_version']=8
            current['waiting']['null']=['r1']
            db.execute('UPDATE files SET state=?',(json.dumps(current),))
        status=self.engine.refresh()
        self.assertEqual(status['scan']['unchanged_files'],1)
        with closing(self.engine.connect()) as db:
            self.assertEqual(state_of(db)['waiting'],{'waiting':['known-turn-later']})

    def test_midnight_dst_gap_keeps_separate_calendar_days(self):
        zone=parse_zone('America/Havana')
        bins=make_bins(parse_minute('2026-03-07 00:00',zone),parse_minute('2026-03-10 00:00',zone),zone,'day')
        self.assertEqual([b['label'] for b in bins],['03/07','03/08','03/09'])
        self.assertEqual([(b['end_ms']-b['start_ms'])//3600000 for b in bins],[24,23,24])
        self.assertEqual(bins[1]['start'],'2026-03-08T01:00:00-04:00')
        apia=parse_zone('Pacific/Apia')
        dates=make_bins(parse_minute('2011-12-29 00:00',apia),parse_minute('2011-12-31 23:00',apia),apia,'day')
        self.assertEqual([b['label'] for b in dates],['12/29','12/31'])

    def test_status_keeps_previous_publication_until_new_summary_is_complete(self):
        self.write([context(),usage()])
        self.engine.refresh()
        previous=self.engine.status
        self.write([context(),usage(),usage('r2',tokens=200)])
        def check_status():
            self.assertIs(self.engine.status,previous)
            self.assertEqual(self.engine.generation,previous['generation'])
        with patch('backend.engine.zstd_executable',side_effect=check_status):
            refreshed=self.engine.refresh()
        self.assertEqual(refreshed['record_count'],2)
        self.assertNotEqual(previous['generation'],refreshed['generation'])

    def test_boundaries_and_token_partition(self):
        self.write([context(),usage('before','2026-10-22T17:29:59.999Z'),usage(),usage('last','2026-10-26T03:59:59.999Z',tokens=200),usage('end','2026-10-26T04:00:00Z')]);self.engine.refresh();r=self.query()
        self.assertEqual(r['response_count'],2);self.assertEqual(r['totals']['total_tokens'],320)
        self.assertEqual(r['bins'][0]['start'],'2026-10-23T01:30:00+08:00');self.assertTrue(r['bins'][0]['partial'])
        for b in r['models'][0]['buckets']:self.assertEqual(b['tokens'],sum(b['efforts'].values()));self.assertEqual(b['tokens'],b['cached']+b['uncached']+b['cache_unknown']+b['output'])
    def test_session_eligibility_all_explicit_and_empty(self):
        self.write([context(),usage(thread='a'),usage('r2',thread='b'),usage('old','2026-10-20T00:00:00Z',thread='old')]);self.engine.refresh()
        self.assertEqual({x['id'] for x in self.query()['options']},{'a','b'})
        r=self.query(sessions={'mode':'explicit','ids':['a','old']});self.assertEqual(r['selected_ids'],['a']);self.assertEqual(r['removed_ids'],['old']);self.assertEqual(len(r['options']),2)
        self.assertEqual(self.query(sessions={'mode':'explicit','ids':[]})['models'],[])
    def test_sessions_are_listed_by_latest_response_then_tokens(self):
        # The picker lists the session used most recently first. Tokens break a tie. A session
        # known only from cumulative counts has no response time and follows those that have.
        legacy=[{'type':'session_meta','timestamp':'2026-07-10T00:00:00Z','payload':{'id':'legacy','timestamp':'2026-07-10T00:00:00Z'}},
                {'type':'event_msg','timestamp':'2026-07-10T01:00:00Z','payload':{'type':'token_count','info':{'total_token_usage':{'input_tokens':90,'output_tokens':10,'total_tokens':100}}}}]
        self.write([context(),usage('a1',thread='a'),usage('b1','2026-10-24T17:30:00Z',thread='b',tokens=50,cache=40),usage('a2','2026-10-25T17:30:00Z',thread='a',tokens=10,cache=0),
                    usage('c1','2026-10-25T17:30:00Z',thread='c',tokens=99)]);self.write(legacy,'old.jsonl');self.engine.refresh()
        options=self.query(start='2026-07-01T00:00')['options']
        self.assertEqual([option['id'] for option in options],['a','c','b','legacy'])
        self.assertEqual({option['id']:option['tokens'] for option in options},{'a':130,'c':109,'b':60,'legacy':100})
        self.assertEqual(set(options[0]),{'id','title','kind','tokens','responses','first','latest'})
    def test_models_and_effort_switching(self):
        self.write([context(),usage(),{'type':'response_item','payload':{'type':'configuration_update','reasoning':{'effort':'low'}}},usage('r2'),context('t2','other','medium'),usage('r3',turn='t2')]);self.engine.refresh();r=self.query();models={m['name']:m for m in r['models']}
        self.assertEqual(models['gpt-test']['efforts'],{'high':110,'low':110});self.assertEqual(models['other']['tokens'],110)
    def test_unknown_is_preserved_not_assigned_latest_context(self):
        self.write([usage(),context('t2','new-model','low')]);self.engine.refresh();r=self.query();self.assertEqual(r['models'][0]['name'],'unknown');self.assertEqual(r['models'][0]['efforts'],{'unknown':110})
    def test_first_response_written_before_its_turn_context_gets_its_own_turns_model(self):
        # Some versions of Codex write the first response of a turn a few lines before the turn's own context.
        self.write([usage(),context(),usage('r2'),usage('r3',turn='t9'),context('t2','other','medium'),usage('r4',turn='t2')]);self.engine.refresh()
        models={m['name']:m for m in self.query()['models']}
        self.assertEqual((models['gpt-test']['tokens'],models['gpt-test']['efforts']),(220,{'high':220}))
        # A response whose turn never says its model stays unknown, even though other turns do.
        self.assertEqual((models['unknown']['tokens'],models['other']['tokens']),(110,110))
        self.assertEqual(self.engine.status['scan']['attributed_after_their_context'],1)
    def test_context_appended_in_a_later_scan_completes_the_response_stored_before_it(self):
        with (self.root/'sessions'/'two.jsonl').open('w') as stream:stream.write(json.dumps(usage('s1',turn='t5'))+'\n')
        self.engine.refresh()
        self.assertEqual({m['name']:m['tokens'] for m in self.query()['models']},{'unknown':110})
        with (self.root/'sessions'/'two.jsonl').open('a') as stream:stream.write(json.dumps(context('t5','late-model','low'))+'\n'+json.dumps(usage('s2',turn='t5'))+'\n')
        self.engine.refresh()
        self.assertEqual({m['name']:(m['tokens'],m['efforts']) for m in self.query()['models']},{'late-model':(220,{'low':220})})
        # Reading the whole file again comes to the same figures.
        (self.root/'sessions'/'two.jsonl').write_text(json.dumps(usage('s1',turn='t5'))+'\n'+json.dumps(context('t5','late-model','low'))+'\n'+json.dumps(usage('s2',turn='t5'))+'\n')
        self.engine.refresh()
        self.assertEqual({m['name']:(m['tokens'],m['efforts']) for m in self.query()['models']},{'late-model':(220,{'low':220})})
    def test_duplicate_across_files_and_same_file(self):
        events=[context(),usage(),usage()];self.write(events);self.write(events,'copy.jsonl','archived_sessions');self.engine.refresh();self.assertEqual(self.query()['response_count'],1)
    def test_conflicting_duplicate_same_file_excluded(self):
        self.write([context(),usage(),usage(tokens=150)]);self.engine.refresh();self.assertEqual(self.query()['response_count'],0);self.assertEqual(self.engine.status['conflicting_responses'],1)
    def test_conflicting_duplicate_across_files_excluded(self):
        self.write([context(),usage()]);self.write([context(),usage(tokens=150)],'copy.jsonl');self.engine.refresh();self.assertEqual(self.query()['response_count'],0)
    def test_compaction_controls_eligibility_and_total(self):
        self.write([context(),usage(thread='compact-only'),{'type':'compacted','payload':{}},usage('normal',thread='normal')]);self.engine.refresh();r=self.query(include_compaction=False)
        self.assertEqual(r['totals']['total_tokens'],110);self.assertEqual([s['id'] for s in r['options']],['normal'])
    def test_compaction_marker_in_next_incremental_scan(self):
        p=self.write([context(),usage()]);self.engine.refresh()
        with p.open('a') as f:f.write(json.dumps({'type':'compacted','payload':{}})+'\n')
        self.engine.refresh();self.assertEqual(self.query(include_compaction=False)['response_count'],0)
    def test_incremental_and_partial_line(self):
        p=self.write([context(),usage()]);self.engine.refresh()
        with p.open('a') as f:f.write(json.dumps(usage('next'))[:-1])
        self.engine.refresh();self.assertEqual(self.query()['response_count'],1)
        with p.open('a') as f:f.write('}\n')
        self.engine.refresh();self.assertEqual(self.query()['response_count'],2);self.engine.refresh();self.assertEqual(self.query()['response_count'],2)
    def test_truncate_replace_and_remove(self):
        p=self.write([context(),usage(),usage('next')]);self.engine.refresh();p.write_text(json.dumps(context())+'\n'+json.dumps(usage('replacement'))+'\n');self.engine.refresh();self.assertEqual(self.query()['response_count'],1)
        p.unlink();self.write([context(),usage('new')],'new.jsonl');self.engine.refresh();self.assertEqual([r['response_id'] for r in self.engine.rows],['new'])
    def test_read_only_source_and_missing_cache_breakdown(self):
        row=usage();row['payload']['usage'].pop('cached_input_tokens');p=self.write([context(),row]);before=hashlib.sha256(p.read_bytes()).hexdigest();self.engine.refresh();r=self.query()
        self.assertEqual(before,hashlib.sha256(p.read_bytes()).hexdigest());self.assertEqual(sum(b['cache_unknown'] for b in r['models'][0]['buckets']),100)
    def test_granularities_and_scales_conserve_totals(self):
        self.write([context(),usage(),usage('next','2026-10-25T18:00:00Z')]);self.engine.refresh()
        for gran in ['1h','6h','12h','day']:
            r=self.query(granularity=gran);self.assertEqual(r['totals']['total_tokens'],220);self.assertEqual(sum(b['tokens'] for b in r['models'][0]['buckets']),220)
    def test_bucket_allocation_scales_with_models_not_responses(self):
        events=[context(),context('t2','other','medium')]
        events += [usage('r'+str(i),turn='t1' if i%2 else 't2') for i in range(200)]
        self.write(events);self.engine.refresh()
        with patch('backend.engine.Counter',wraps=Counter) as counter:
            result=self.query(granularity='1h')
        self.assertEqual(result['response_count'],200)
        self.assertEqual(result['totals']['total_tokens'],22000)
        self.assertLessEqual(counter.call_count,len(result['models'])*(len(result['bins'])+2)+2)
    def test_dst_25_hour_day_and_duplicate_hour(self):
        zone=parse_zone('America/New_York');start=parse_minute('2026-11-01 00:00',zone);end=parse_minute('2026-11-02 00:00',zone)
        bins=make_bins(start,end,zone,'1h');self.assertEqual(len(bins),25);one=[b for b in bins if b['label']=='11/01 01:00'];self.assertEqual(len(one),2);self.assertNotEqual(one[0]['id'],one[1]['id'])
        self.assertEqual((make_bins(start,end,zone,'day')[0]['end_ms']-make_bins(start,end,zone,'day')[0]['start_ms'])/3600000,25)
    def test_invalid_ranges_and_generation(self):
        self.write([context(),usage()]);self.engine.refresh()
        for changes in [{'end':'2026-10-23T01:00'},{'timezone':'bad/zone'},{'granularity':'2h'},{'generation':'old'}]:
            with self.assertRaises(ValueError):self.query(**changes)
    def test_none_not_unknown(self):
        self.write([context(effort='none'),usage(),usage('missing',turn='no-context')]);self.engine.refresh();efforts={k for m in self.query()['models'] for k in m['efforts']};self.assertEqual(efforts,{'none','unknown'})

    def test_thread_cwd_extracts_project_and_handles_edge_cases(self):
        import sqlite3
        from contextlib import closing
        db=self.engine.root/'state_5.sqlite'
        with closing(sqlite3.connect(db)) as c, c:
            c.execute('CREATE TABLE threads (id TEXT, title TEXT, source TEXT, cwd TEXT)')
            c.executemany('INSERT INTO threads VALUES (?,?,?,?)',[
                ('t-ws','Original','cli','/Users/louis/Project/Codex-usage  '),
                ('t-legacy','Legacy','cli','/Users/louis/Project/LegacyWS'),
                ('t-empty','Empty','cli','   '),
                ('t-root','Root','cli','/'),
            ])
        (self.engine.root/'session_index.jsonl').write_text(json.dumps({'id':'t-ws','thread_name':'Friendly Name'})+'\n')
        self.write([context(),usage('r1',thread='t-ws'),usage('r2',thread='t-empty'),usage('r3',thread='t-root')])
        self.write([
            {'type':'session_meta','timestamp':'2026-10-25T10:00:00Z','payload':{'id':'t-legacy','timestamp':'2026-10-25T10:00:00Z'}},
            {'type':'event_msg','timestamp':'2026-10-25T11:00:00Z','payload':{'type':'token_count','info':{'total_token_usage':{'input_tokens':50,'cached_input_tokens':0,'output_tokens':50,'reasoning_output_tokens':0,'total_tokens':100}}}},
        ],'legacy.jsonl')
        self.engine.refresh()
        opts={o['id']:o for o in self.query()['options']}
        self.assertEqual((opts['t-ws']['title'],opts['t-ws'].get('project')),('Friendly Name','Codex-usage'))
        self.assertEqual(opts['t-legacy'].get('project'),'LegacyWS')
        self.assertNotIn('project',opts['t-empty'])
        self.assertNotIn('project',opts['t-root'])
        # Old threads table without cwd column stays compatible.
        db.unlink()
        with closing(sqlite3.connect(db)) as c, c:
            c.execute('CREATE TABLE threads (id TEXT, title TEXT, source TEXT)')
            c.execute("INSERT INTO threads VALUES ('t-ws','Old','cli')")
        self.engine.refresh()
        self.assertNotIn('project',{o['id']:o for o in self.query()['options']}['t-ws'])

if __name__=='__main__':unittest.main()
