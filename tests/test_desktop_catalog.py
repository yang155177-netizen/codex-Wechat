import json
import os
import sqlite3
import tempfile
import unittest
from contextlib import contextmanager


@contextmanager
def database(path):
    c = sqlite3.connect(path)
    try:
        with c:
            yield c
    finally:
        c.close()

from pathlib import Path

from steerwx.desktop_catalog import DesktopCatalog


class DesktopCatalogTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.home = Path(self.tmp.name)
        self.root = self.home / 'project'
        self.root.mkdir()
        self.db = self.home / 'state_5.sqlite'
        with database(self.db) as c:
            c.executescript('''
                create table projects(id text, name text);
                create table project_roots(project_id text, position integer, path text);
                create table threads(id text, cwd text, title text, archived integer,
                  rollout_path text, history_mode text, project_id text, agent_path text,
                  source text, updated_at integer);
            ''')
            c.execute('insert into projects values (?,?)', ('p', 'Demo'))
            c.execute('insert into project_roots values (?,?,?)', ('p', 0, str(self.root)))
        self.catalog = DesktopCatalog(self.home)

    def thread(self, id='chat', **kw):
        row = dict(id=id, cwd=str(self.root), title=id, archived=0,
                   rollout_path='', history_mode='legacy', project_id='p',
                   agent_path=None, source='vscode', updated_at=100)
        row.update(kw)
        with database(self.db) as c:
            c.execute('insert into threads values (?,?,?,?,?,?,?,?,?,?)', tuple(row.values()))

    def test_projects_prefer_current_catalog_and_existing_roots(self):
        (self.home / '.codex-global-state.json').write_text(json.dumps({'local-projects': [{'id': 'old', 'name': 'Old', 'rootPaths': [str(self.root)]}]}))
        self.assertEqual(self.catalog.projects(), [{'id': 'p', 'name': 'Demo', 'root': str(self.root)}])
        self.root.rmdir()
        self.assertEqual(self.catalog.projects(), [])

    def test_chat_scope_and_sorting(self):
        self.thread('older')
        self.thread('newer', updated_at=200)
        self.thread('archived', archived=1)
        self.thread('child', agent_path='/root/child')
        self.thread('child2', source='{"subagent":{}}')
        self.thread('other', cwd=str(self.home), project_id='other')
        self.assertEqual([r['id'] for r in self.catalog.chats(self.root)], ['newer', 'older'])
        with self.assertRaises(ValueError):
            self.catalog.read_chat(self.root, 'other')

    @unittest.skipUnless(os.name == 'nt', 'Windows path spelling')
    def test_extended_windows_paths_match_and_read_history(self):
        folder = self.home / 'sessions'
        folder.mkdir()
        path = folder / 'chat.jsonl'
        path.write_text(json.dumps({'type': 'response_item', 'payload': {
            'type': 'message', 'role': 'user', 'content': [
                {'type': 'input_text', 'text': 'visible history'}]}}), encoding='utf8')
        self.thread(cwd='\\\\?\\' + str(self.root), rollout_path='\\\\?\\' + str(path))
        self.assertEqual(len(self.catalog.chats(self.root)), 1)
        self.assertIn('visible history', self.catalog.read_chat(self.root, 'chat'))

    def test_legacy_only_visible_messages(self):
        folder = self.home / 'sessions'
        folder.mkdir()
        path = folder / 'chat.jsonl'
        rows = [dict(type='response_item', payload=dict(type='message', role=r, channel=ch, content=[dict(type='input_text' if r == 'user' else 'output_text', text=t)])) for r, ch, t in [('user',None,'hello'),('system',None,'SECRET'),('assistant','analysis','SECRET'),('assistant','final','answer')]]
        path.write_text('\n'.join(json.dumps(r) for r in rows), encoding='utf-8')
        self.thread(rollout_path=str(path))
        text = self.catalog.read_chat(self.root, 'chat')
        self.assertIn('hello', text)
        self.assertIn('answer', text)
        self.assertNotIn('SECRET', text)
        with database(self.db) as c:
            c.execute('update threads set archived=1')
        with self.assertRaises(ValueError):
            self.catalog.read_chat(self.root, 'chat')

    def test_outside_rollout_rejected(self):
        path = self.home / 'auth.json'
        path.write_text('sensitive')
        self.thread(rollout_path=str(path))
        with self.assertRaises(ValueError):
            self.catalog.read_chat(self.root, 'chat')

    def test_paginated_visible_messages_in_order(self):
        self.thread(history_mode='paginated')
        with database(self.home / 'thread_history_1.sqlite') as c:
            c.execute('create table thread_items(thread_id text, rollout_ordinal integer, created_at_ms integer, item_type text, item_json text)')
            for id, ordinal, kind, body in [('chat', 2, 'agentMessage', {'text':'answer','phase':'final_answer'}),('chat',1,'userMessage',{'content':[{'type':'text','text':'hello'}]}),('chat',3,'reasoning',{'text':'SECRET'}),('other',1,'agentMessage',{'text':'PRIVATE'})]:
                c.execute('insert into thread_items values(?,?,?,?,?)', (id,ordinal,ordinal,kind,json.dumps(dict(type=kind,**body))))
        text = self.catalog.read_chat(self.root, 'chat')
        self.assertLess(text.index('hello'), text.index('answer'))
        self.assertNotIn('SECRET', text)
        self.assertNotIn('PRIVATE', text)

    def test_corrupt_highest_version_fails_closed(self):
        (self.home / 'state_20.sqlite').write_text('invalid')
        with self.assertRaises(ValueError):
            self.catalog.projects()
        with self.assertRaises(ValueError):
            self.catalog.chats(self.root)

    def test_missing_catalog_is_empty(self):
        self.db.unlink()
        self.assertEqual(self.catalog.projects(), [])
        self.assertEqual(self.catalog.chats(self.root), [])

    def test_unknown_history_mode_is_rejected(self):
        self.thread(history_mode='future')
        with self.assertRaises(ValueError):
            self.catalog.read_chat(self.root, 'chat')

    def test_malformed_rollout_does_not_return_partial_history(self):
        folder = self.home / 'sessions'
        folder.mkdir()
        path = folder / 'chat.jsonl'
        path.write_text(json.dumps({'type':'response_item','payload':{'type':'message','role':'user','content':[{'type':'input_text','text':'hello'}]}}) + '\ninvalid')
        self.thread(rollout_path=str(path))
        with self.assertRaises(ValueError):
            self.catalog.read_chat(self.root, 'chat')

    def test_highest_numeric_state_and_no_write_side_effect(self):
        newer = self.home / 'state_10.sqlite'
        newer.write_bytes(self.db.read_bytes())
        with database(newer) as c:
            c.execute("update projects set name='Current'")
        before = newer.read_bytes()
        self.assertEqual(self.catalog.projects()[0]['name'], 'Current')
        self.assertEqual(newer.read_bytes(), before)

    def test_paginated_output_is_bounded_in_bytes(self):
        self.thread(history_mode='paginated')
        with database(self.home / 'thread_history_1.sqlite') as c:
            c.execute('create table thread_items(thread_id text, rollout_ordinal integer, created_at_ms integer, item_type text, item_json text)')
            c.execute('insert into thread_items values(?,?,?,?,?)', ('chat',1,1,'agentMessage',json.dumps({'type':'agentMessage','text':'\U0001f600' * 20_000})))
        text = self.catalog.read_chat(self.root, 'chat')
        self.assertLessEqual(len(text.encode('utf-8')), 48_000)

    def test_oversized_paginated_item_rejected(self):
        self.thread(history_mode='paginated')
        with database(self.home / 'thread_history_1.sqlite') as c:
            c.execute('create table thread_items(thread_id text, rollout_ordinal integer, created_at_ms integer, item_type text, item_json text)')
            c.execute('insert into thread_items values(?,?,?,?,?)', ('chat',1,1,'agentMessage','x' * 300_000))
        with self.assertRaises(ValueError):
            self.catalog.read_chat(self.root, 'chat')

    def test_link_escape_rejected(self):
        folder = self.home / 'sessions'
        folder.mkdir()
        outside = self.home / 'private.jsonl'
        outside.write_text('{}')
        link = folder / 'chat.jsonl'
        try:
            link.symlink_to(outside)
        except OSError:
            self.skipTest('Symlink privilege unavailable')
        self.thread(rollout_path=str(link))
        with self.assertRaises(ValueError):
            self.catalog.read_chat(self.root, 'chat')
