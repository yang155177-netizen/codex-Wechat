"""Durable local work ledger. Connections are short-lived and transactions serialized."""
from __future__ import annotations

import hashlib
import json
import sqlite3
import time
import uuid
from contextlib import contextmanager
from pathlib import Path

from steerwx.proposals import linked

TERMINAL = {'completed', 'failed', 'cancelled', 'timed_out', 'interrupted', 'rejected', 'expired', 'partial'}


class TaskStore:
    def __init__(self, home: Path):
        self.home = Path(home)
        self.home.mkdir(parents=True, exist_ok=True)
        self.path = self.home / 'tasks.sqlite3'
        with self.connect() as db:
            db.executescript('''
                CREATE TABLE IF NOT EXISTS tasks (
                  id TEXT PRIMARY KEY, owner TEXT NOT NULL, source TEXT NOT NULL,
                  project TEXT NOT NULL, root TEXT NOT NULL, kind TEXT NOT NULL,
                  prompt TEXT NOT NULL, state TEXT NOT NULL, created REAL NOT NULL,
                  updated REAL NOT NULL, payload TEXT NOT NULL DEFAULT '{}',
                  UNIQUE(owner, source));
                CREATE TABLE IF NOT EXISTS cursors (bot TEXT PRIMARY KEY, value TEXT NOT NULL);
                CREATE TABLE IF NOT EXISTS inbox (
                  id TEXT PRIMARY KEY, message TEXT NOT NULL, handled INTEGER DEFAULT 0);
                CREATE TABLE IF NOT EXISTS outbox (
                  id TEXT PRIMARY KEY, owner TEXT NOT NULL, text TEXT NOT NULL,
                  artifact TEXT, state TEXT DEFAULT 'pending', attempts INTEGER DEFAULT 0,
                  next_attempt REAL DEFAULT 0);
                CREATE TABLE IF NOT EXISTS artifacts (
                  id TEXT PRIMARY KEY, task_id TEXT NOT NULL, owner TEXT NOT NULL,
                  path TEXT NOT NULL, digest TEXT NOT NULL, name TEXT NOT NULL);
                CREATE TABLE IF NOT EXISTS dialogues (
                  owner TEXT PRIMARY KEY, project TEXT NOT NULL, generation INTEGER NOT NULL);
                CREATE TABLE IF NOT EXISTS controls (
                  owner TEXT NOT NULL, source TEXT NOT NULL, action TEXT NOT NULL,
                  target TEXT NOT NULL, reply TEXT, PRIMARY KEY(owner,source));
                CREATE TABLE IF NOT EXISTS desktop_state (
                  owner TEXT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL,
                  PRIMARY KEY(owner,key));
            ''')

    @contextmanager
    def connect(self):
        db = sqlite3.connect(self.path, timeout=15)
        db.row_factory = sqlite3.Row
        try:
            db.execute('PRAGMA busy_timeout=15000')
            db.execute('BEGIN IMMEDIATE')
            yield db
            db.commit()
        except BaseException:
            db.rollback()
            raise
        finally:
            db.close()

    @staticmethod
    def decode(row):
        if row is None:
            return None
        value = dict(row)
        value.update(json.loads(value.pop('payload')))
        return value

    def create(self, owner, source, project, root, kind, prompt, *, initial_state='queued', **payload):
        now = time.time()
        with self.connect() as db:
            db.execute('INSERT OR IGNORE INTO tasks VALUES (?,?,?,?,?,?,?,?,?,?,?)',
                       (uuid.uuid4().hex, owner, source, project, root, kind, prompt,
                        initial_state, now, now, json.dumps(payload)))
            return self.decode(db.execute('SELECT * FROM tasks WHERE owner=? AND source=?', (owner, source)).fetchone())

    def get(self, task_id, owner=None):
        with self.connect() as db:
            row = db.execute('SELECT * FROM tasks WHERE id=?', (task_id,)).fetchone()
            return self.decode(row) if row and (owner is None or row['owner'] == owner) else None

    def list(self, owner, limit=10):
        with self.connect() as db:
            return [self.decode(r) for r in db.execute('SELECT * FROM tasks WHERE owner=? ORDER BY created DESC LIMIT ?', (owner, limit))]

    def dialogue(self, owner):
        with self.connect() as db:
            row = db.execute('SELECT project,generation FROM dialogues WHERE owner=?', (owner,)).fetchone()
            return dict(row) if row else {'project': '', 'generation': 0}

    def prior_tasks(self, task_id, owner, limit=100):
        with self.connect() as db:
            return [self.decode(row) for row in db.execute(
                'SELECT * FROM tasks WHERE owner=? AND rowid < '
                '(SELECT rowid FROM tasks WHERE id=? AND owner=?) ORDER BY rowid DESC LIMIT ?',
                (owner, task_id, owner, limit))]

    def select_project(self, owner, project, *, reset=False):
        with self.connect() as db:
            row = db.execute('SELECT project,generation FROM dialogues WHERE owner=?', (owner,)).fetchone()
            generation = row['generation'] if row else 0
            if reset or row is None or row['project'] != project:
                generation += 1
                db.execute('DELETE FROM desktop_state WHERE owner=?', (owner,))
            db.execute('INSERT OR REPLACE INTO dialogues VALUES (?,?,?)', (owner, project, generation))
            return {'project': project, 'generation': generation}

    def get_desktop(self, owner, key):
        with self.connect() as db:
            row = db.execute('SELECT value FROM desktop_state WHERE owner=? AND key=?', (owner, key)).fetchone()
            return json.loads(row['value']) if row else None

    def set_desktop(self, owner, key, value):
        with self.connect() as db:
            db.execute('INSERT OR REPLACE INTO desktop_state VALUES (?,?,?)',
                       (owner, key, json.dumps(value, ensure_ascii=False)))

    def control(self, owner, source):
        with self.connect() as db:
            row = db.execute('SELECT * FROM controls WHERE owner=? AND source=?', (owner, source)).fetchone()
            return dict(row) if row else None

    def reserve_control(self, owner, source, action, target):
        # Persist the target BEFORE applying anything. Replays never select a newer proposal.
        with self.connect() as db:
            db.execute('INSERT OR IGNORE INTO controls VALUES (?,?,?,?,NULL)', (owner, source, action, target))
            return dict(db.execute('SELECT * FROM controls WHERE owner=? AND source=?', (owner, source)).fetchone())

    def finish_control(self, owner, source, reply):
        with self.connect() as db:
            db.execute('UPDATE controls SET reply=? WHERE owner=? AND source=?', (reply, owner, source))

    def preview_sent(self, task_id, owner):
        with self.connect() as db:
            return db.execute("SELECT 1 FROM outbox WHERE id=? AND owner=? AND state='accepted_unconfirmed'",
                              ('finished:'+task_id, owner)).fetchone() is not None

    @staticmethod
    def _execution_preview_ready(db, row, owner):
        sent = db.execute("SELECT 1 FROM outbox WHERE id=? AND owner=? AND state='accepted_unconfirmed'",
                          ('finished:'+row['id'], owner)).fetchone()
        if not sent:
            return False
        payload = json.loads(row['payload'])
        if payload.get('execution_preview_truncated'):
            return db.execute("SELECT 1 FROM outbox WHERE owner=? AND artifact=? AND state='accepted_unconfirmed'",
                              (owner, payload.get('review_artifact'))).fetchone() is not None
        return True

    def execution_preview_ready(self, task_id, owner):
        with self.connect() as db:
            row = db.execute('SELECT * FROM tasks WHERE id=? AND owner=?', (task_id, owner)).fetchone()
            return bool(row and self._execution_preview_ready(db, row, owner))

    def pending_proposals(self, owner, project):
        return self._pending(owner, project, 'awaiting_approval')

    def pending_executions(self, owner, project):
        return self._pending(owner, project, 'awaiting_execution_approval')

    def _pending(self, owner, project, state):
        with self.connect() as db:
            rows = [self.decode(row) for row in db.execute(
                "SELECT * FROM tasks WHERE owner=? AND project=? AND state=? ORDER BY created",
                (owner, project, state))]
            now = time.time()
            for row in rows:
                if row.get('expires', 0) <= now:
                    db.execute("UPDATE tasks SET state='expired',updated=? WHERE id=?", (now, row['id']))
            return [row for row in rows if row.get('expires', 0) > now]

    def retarget(self, task_id, owner, project, root, kind, **fields):
        with self.connect() as db:
            row = db.execute("SELECT * FROM tasks WHERE id=? AND owner=? AND state='running'", (task_id, owner)).fetchone()
            if row is None:
                raise ValueError('任务已停止')
            payload = json.loads(row['payload']); payload.update(fields)
            db.execute('UPDATE tasks SET project=?,root=?,kind=?,payload=? WHERE id=?',
                       (project, root, kind, json.dumps(payload, ensure_ascii=False), task_id))

    def update(self, task_id, **fields):
        with self.connect() as db:
            row = db.execute('SELECT * FROM tasks WHERE id=?', (task_id,)).fetchone()
            if row is None:
                raise KeyError(task_id)
            payload = json.loads(row['payload'])
            state = fields.pop('state', row['state'])
            if row['state'] in TERMINAL and state != row['state']:
                return  # Late workers must never resurrect terminal tasks.
            if row['state'] == 'cancel_requested' and state not in {'cancel_requested','interrupted'}:
                state = 'cancelled'
                fields['summary'] = '任务已取消；结果仅保留在本机供检查。'
            payload.update(fields)
            db.execute('UPDATE tasks SET state=?,updated=?,payload=? WHERE id=?',
                       (state, time.time(), json.dumps(payload, ensure_ascii=False), task_id))

    def claim(self):
        with self.connect() as db:
            row = db.execute("SELECT * FROM tasks WHERE state IN ('queued','execution_queued') ORDER BY created LIMIT 1").fetchone()
            if row is None:
                return None
            state = 'executing' if row['state'] == 'execution_queued' else 'running'
            db.execute("UPDATE tasks SET state=?,updated=? WHERE id=?", (state, time.time(), row['id']))
            task = self.decode(row)
            task['state'] = state
            return task

    def recover(self):
        with self.connect() as db:
            db.execute("UPDATE tasks SET state='interrupted',updated=? WHERE state IN ('running','applying','cancel_requested','receiving','execution_queued','executing')", (time.time(),))

    def begin_execution_approval(self, task_id, owner, now=None):
        now = time.time() if now is None else now
        with self.connect() as db:
            row = db.execute('SELECT * FROM tasks WHERE id=? AND owner=?', (task_id, owner)).fetchone()
            if row is None or row['kind'] != 'execute' or row['state'] != 'awaiting_execution_approval':
                return False
            if json.loads(row['payload']).get('expires', 0) <= now:
                db.execute("UPDATE tasks SET state='expired' WHERE id=?", (task_id,))
                return False
            if not self._execution_preview_ready(db, row, owner):
                return False
            db.execute("UPDATE tasks SET state='execution_queued',updated=? WHERE id=?", (now, task_id))
            return True

    def begin_approval(self, task_id, owner, now=None):
        now = time.time() if now is None else now
        with self.connect() as db:
            row = db.execute('SELECT * FROM tasks WHERE id=? AND owner=?', (task_id, owner)).fetchone()
            if row is None or row['state'] != 'awaiting_approval':
                return False
            if json.loads(row['payload']).get('expires', 0) <= now:
                db.execute("UPDATE tasks SET state='expired' WHERE id=?", (task_id,))
                return False
            db.execute("UPDATE tasks SET state='applying',updated=? WHERE id=?", (now, task_id))
            return True

    def cancel(self, task_id, owner, reject=False):
        with self.connect() as db:
            row = db.execute('SELECT state FROM tasks WHERE id=? AND owner=?', (task_id, owner)).fetchone()
            if row is None or row['state'] in TERMINAL or row['state'] == 'applying':
                return False
            state = 'cancel_requested' if row['state'] in {'running','executing','cancel_requested'} else ('rejected' if reject else 'cancelled')
            db.execute('UPDATE tasks SET state=?,updated=? WHERE id=?', (state, time.time(), task_id))
            return True

    def ingest(self, bot, cursor, messages):
        with self.connect() as db:
            for m in messages:
                identity = next((str(m[k]) for k in ('message_id','msg_id','event_id','client_id') if m.get(k)), None)
                if identity is None:
                    continue  # No durable identity: do not execute ambiguous remote requests.
                key = hashlib.sha256(f'{bot}:{m.get("from_user_id", "")}:{identity}'.encode()).hexdigest()
                clean = {k:v for k,v in m.items() if k != 'context_token'}
                db.execute('INSERT OR IGNORE INTO inbox(id,message) VALUES (?,?)', (key, json.dumps(clean, ensure_ascii=False)))
            db.execute('INSERT OR REPLACE INTO cursors VALUES (?,?)', (bot, cursor))

    def cursor(self, bot):
        with self.connect() as db:
            row = db.execute('SELECT value FROM cursors WHERE bot=?', (bot,)).fetchone()
            return row['value'] if row else ''

    def inbound(self):
        with self.connect() as db:
            return [dict(r) for r in db.execute('SELECT * FROM inbox WHERE handled=0 ORDER BY rowid LIMIT 100')]

    def handled(self, identity):
        with self.connect() as db:
            db.execute('UPDATE inbox SET handled=1 WHERE id=?', (identity,))

    def enqueue(self, owner, text, *, key=None, artifact=None):
        with self.connect() as db:
            db.execute('INSERT OR IGNORE INTO outbox(id,owner,text,artifact) VALUES (?,?,?,?)',
                       (key or uuid.uuid4().hex, owner, text, artifact))

    def outbound(self, owner=None):
        with self.connect() as db:
            return [dict(r) for r in db.execute("SELECT * FROM outbox WHERE state='pending' AND attempts<3 AND next_attempt<=? AND (? IS NULL OR owner=?) ORDER BY rowid LIMIT 10", (time.time(), owner, owner))]

    def reactivate(self, owner):
        with self.connect() as db:
            db.execute("UPDATE outbox SET attempts=0,next_attempt=0 WHERE owner=? AND state='pending'", (owner,))

    def sent(self, identity):
        with self.connect() as db:
            db.execute("UPDATE outbox SET state='accepted_unconfirmed' WHERE id=?", (identity,))

    def defer(self, identity):
        with self.connect() as db:
            db.execute('UPDATE outbox SET attempts=attempts+1,next_attempt=? WHERE id=?', (time.time()+60, identity))

    def _artifact_path(self, task_id, path):
        path = Path(path).absolute()
        allowed = (self.home / 'tasks' / task_id).absolute()
        try:
            relative = path.relative_to(allowed)
        except ValueError:
            raise ValueError('Artifact outside task directory') from None
        current = self.home.absolute()
        for part in ('tasks', task_id, *relative.parts):
            if part in {'.', '..'} or ':' in part or '\\' in part:
                raise ValueError('Invalid artifact path')
            current = current / part
            if linked(current):
                raise ValueError('Artifact link refused')
        if not path.is_file() or path.stat().st_nlink != 1 or path.stat().st_size > 20 * 1024 * 1024:
            raise ValueError('Artifact invalid or too large')
        return path

    def register_artifact(self, task_id, owner, path):
        if self.get(task_id, owner) is None:
            raise ValueError('Unknown artifact owner')
        path = self._artifact_path(task_id, path)
        digest = hashlib.sha256(path.read_bytes()).hexdigest()
        identity = uuid.uuid4().hex
        with self.connect() as db:
            db.execute('INSERT INTO artifacts VALUES (?,?,?,?,?,?)', (identity, task_id, owner, str(path), digest, path.name))
        return identity

    def artifact(self, identity, owner):
        with self.connect() as db:
            row = db.execute('SELECT * FROM artifacts WHERE id=? AND owner=?', (identity, owner)).fetchone()
        if row is None:
            raise ValueError('Unknown artifact')
        value = dict(row)
        path = self._artifact_path(value['task_id'], value['path'])
        if hashlib.sha256(path.read_bytes()).hexdigest() != value['digest']:
            raise ValueError('Artifact changed or too large')
        return value
