import contextlib
import io
import json
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock, patch
from backend.app import LEGACY_TITLE, SNAPSHOT_ID, LogSync, build_dashboard, export_snapshot, find_dashboard_builder, main, remove_finder_settings
from backend.engine import Engine
from backend.providers import antigravity
from backend.registry import ProviderRegistry, RefreshFailed
from test_engine import context, usage


class SnapshotIdentityTest(unittest.TestCase):
    """The snapshot is written anew on every refresh, so the page's identity lives in the code, not in the file."""

    def setUp(self):
        self.temp=tempfile.TemporaryDirectory();self.addCleanup(self.temp.cleanup);self.root=Path(self.temp.name)
        (self.root/'web/src').mkdir(parents=True)
        own=patch('backend.app.PROJECT',self.root);own.start();self.addCleanup(own.stop)
        (self.root/'sessions').mkdir()
        (self.root/'sessions/one.jsonl').write_text(json.dumps(context())+'\n'+json.dumps(usage())+'\n')
        self.engine=Engine(self.root,self.root/'index.sqlite');self.engine.refresh()

    def test_the_id_and_the_old_title_do_not_follow_the_file(self):
        # The snapshot on disk still carries the id the page had under its old name.
        path=self.root/'web/src/data.json'
        path.write_text(json.dumps({'id':'dashboard:72d42cec-a4a7-4aad-85d3-fa638bbd532c','title':'Codex usage','legacyPresentationTitle':'Something else'}))
        data=export_snapshot(self.engine,write=True)
        self.assertEqual((data['id'],data['title'],data['legacyPresentationTitle']),(SNAPSHOT_ID,'Agent Usage','Codex usage'))
        saved=json.loads(path.read_text())
        # What is written is what a build reads.
        self.assertEqual((saved['id'],saved['legacyPresentationTitle']),(SNAPSHOT_ID,LEGACY_TITLE))
        # Without a file at all, the same identity.
        path.unlink();data=export_snapshot(self.engine)
        self.assertEqual((data['id'],data['legacyPresentationTitle']),(SNAPSHOT_ID,LEGACY_TITLE))
        # The id is a safe one, as the page's framework requires of it.
        self.assertRegex(SNAPSHOT_ID,r'^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$')

    def test_the_declared_title_is_not_the_present_one(self):
        # The declaration is for a record saved under another name; the present title has no record to leave behind.
        self.assertNotEqual(SNAPSHOT_ID,'dashboard:72d42cec-a4a7-4aad-85d3-fa638bbd532c')
        self.assertNotEqual(LEGACY_TITLE,'Agent Usage')
        # The page's framework honours the declared title only for a safe id, and so only does the id tell records apart.
        self.assertNotRegex('dashboard:72d42cec-a4a7-4aad-85d3-fa638bbd532c',r'^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$')

class StartupTest(unittest.TestCase):
    def setUp(self):
        self.temp=tempfile.TemporaryDirectory();self.addCleanup(self.temp.cleanup);self.cache=Path(self.temp.name)
    def builder(self,version):
        path=self.cache/version/'scripts/data-app.mjs';path.parent.mkdir(parents=True);path.write_text('// installed builder fixture');return path
    def test_plugin_update_replaces_removed_version(self):
        old=self.builder('1.0.11');new=self.builder('1.1.0-exp-baseline');old.unlink()
        self.assertEqual(find_dashboard_builder(self.cache),new)
    def test_version_selection_is_numeric_and_requires_a_builder(self):
        self.builder('1.9.0');new=self.builder('1.10.0');(self.cache/'2.0.0/scripts').mkdir(parents=True)
        self.assertEqual(find_dashboard_builder(self.cache),new)
    def test_missing_builder_does_not_overwrite_snapshot(self):
        with patch('backend.app.find_dashboard_builder',side_effect=RuntimeError('missing builder')),patch('backend.app.export_snapshot') as export:
            with self.assertRaisesRegex(RuntimeError,'missing builder'):build_dashboard(None)
            export.assert_not_called()
        with self.assertRaisesRegex(RuntimeError,'--skip-build'):find_dashboard_builder(self.cache/'missing')
    def test_finder_settings_are_removed_only_where_the_builder_looks(self):
        # Finder wrote its settings beside the page's files. The builder holds src, outside
        # the page's own content, and docs/components against its list; elsewhere they are left alone.
        web=self.cache/'web'
        kept=['src/content/.DS_Store','src/content/dashboard/.DS_Store','.DS_Store','docs/.DS_Store']
        for rel in ['src/.DS_Store','src/components/icons/.DS_Store','docs/components/.DS_Store',*kept]:
            path=web/rel;path.parent.mkdir(parents=True,exist_ok=True);path.write_bytes(b'\x00\x00\x00\x01Bud1')
        # A folder of that name is not the settings file.
        (web/'src/charting/.DS_Store').mkdir(parents=True)
        self.assertEqual([path.relative_to(web).as_posix() for path in remove_finder_settings(web)],
                         ['src/.DS_Store','src/components/icons/.DS_Store','docs/components/.DS_Store'])
        self.assertEqual(sorted(path.relative_to(web).as_posix() for path in web.rglob('.DS_Store')),sorted([*kept,'src/charting/.DS_Store']))
        # Nothing left to remove, and a page folder without the documentation is fine.
        self.assertEqual(remove_finder_settings(web),[])
        (self.cache/'bare/web/src').mkdir(parents=True);self.assertEqual(remove_finder_settings(self.cache/'bare/web'),[])
    def test_the_builder_runs_after_the_finder_settings_are_removed(self):
        root=self.cache/'project';web=root/'web';(web/'src').mkdir(parents=True);(web/'src/.DS_Store').write_bytes(b'Bud1')
        seen={}
        def run(*args,**kwargs):
            seen['left']=[path.relative_to(root).as_posix() for path in web.rglob('.DS_Store')];return SimpleNamespace(returncode=0,stdout='',stderr='')
        with patch('backend.app.PROJECT',root),patch('backend.app.find_dashboard_builder',return_value=self.builder('1.0.0')),patch('backend.app.export_snapshot'), \
                patch('backend.app.subprocess.run',side_effect=run),contextlib.redirect_stdout(io.StringIO()) as said:
            build_dashboard(None)
        self.assertEqual(seen,{'left':[]});self.assertIn('web/src/.DS_Store',said.getvalue())

    def test_partial_cold_start_serves_healthy_sources_and_exposes_failures(self):
        root=self.cache
        with patch.object(antigravity,'DEFAULT_TITLES',root/'no-titles'),patch.object(antigravity,'DEFAULT_QUOTA_FETCHER',None):
            registry=ProviderRegistry(root/'codex',root/'index.sqlite',root/'claude',root/'pulse',root/'cli')
            sync=LogSync(registry)
            server=Mock(sync=sync)
            def inspect_startup(engine):
                snapshot=export_snapshot(engine)
                index=json.loads(snapshot['queries']['index_state']['rows'][0]['status_json'])
                self.assertEqual(index['providers']['codex']['record_count'],0)
                self.assertIsNone(index['providers']['codex']['updated_at'])
                self.assertTrue(index['providers']['claude']['generation'])
                self.assertEqual(sync.status()['refresh_failures'],{'codex':'index unavailable'})
            with patch.object(registry.engine('codex'),'refresh',side_effect=OSError('index unavailable')):
                with patch('backend.app.ProviderRegistry',return_value=registry),patch('backend.app.Server',return_value=server), \
                        patch('backend.app.build_dashboard',side_effect=inspect_startup) as build, \
                        patch('sys.argv',['app']),contextlib.redirect_stdout(io.StringIO()):
                    main()
                build.assert_called_once_with(registry)
                server.serve_forever.assert_called_once()
                server.server_close.assert_called_once()
                with patch('backend.app.ProviderRegistry',return_value=registry),patch('backend.app.Server') as bind, \
                        patch('sys.argv',['app','--prepare-only']):
                    with self.assertRaises(RefreshFailed):main()
                bind.assert_not_called()

    def test_startup_closes_bound_server_when_build_raises(self):
        registry=Mock()
        registry.refresh.return_value={'codex':{'record_count':0}}
        server=Mock()
        with patch('backend.app.ProviderRegistry',return_value=registry),patch('backend.app.Server',return_value=server), \
                patch('backend.app.build_dashboard',side_effect=OSError('build interrupted')), \
                patch('sys.argv',['app']),contextlib.redirect_stdout(io.StringIO()):
            with self.assertRaisesRegex(OSError,'build interrupted'):main()
        server.serve_forever.assert_not_called()
        server.sync.stop.assert_called_once()
        server.server_close.assert_called_once()
