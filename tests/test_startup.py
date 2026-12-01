import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch
from backend.app import LEGACY_TITLE, SNAPSHOT_ID, export_snapshot, find_dashboard_builder, build_dashboard
from backend.engine import Engine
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
