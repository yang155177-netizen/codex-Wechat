"""Bounded, read-only desktop discovery and visible history snapshots.

This module never resumes a desktop thread or reads Codex configuration/auth.
Unknown storage formats raise a generic ValueError. The caller supplies owner authorization.
"""
from __future__ import annotations

import json
import os
import re
import sqlite3
from contextlib import contextmanager
from pathlib import Path


MAX_PROJECTS = 200
MAX_CHATS = 200
MAX_MESSAGES = 200
MAX_TRANSCRIPT_CHARS = 16_000
MAX_TRANSCRIPT_BYTES = 48_000
MAX_INPUT_BYTES = 8 * 1024 * 1024
MAX_ITEM_BYTES = 256 * 1024
MAX_ROWS = 10_000


def _path(value) -> Path:
    """Unify Windows extended drive/UNC spellings without resolving links."""
    text = str(value)
    if os.name == 'nt':
        if text[:8].lower() == '\\\\?\\unc\\':
            text = '\\\\' + text[8:]
        elif text.startswith('\\\\?\\') and re.fullmatch(r'[A-Za-z]:', text[4:6]) and text[6:7] == '\\':
            text = text[4:]
    return Path(text)


class DesktopCatalog:
    def __init__(self, home: Path | None = None):
        self.home = _path(home or os.environ.get('CODEX_HOME') or Path.home() / '.codex').resolve()

    def _safe_file(self, path: Path) -> Path | None:
        """Reject symlinks/junctions, including directory components below home."""
        try:
            path = _path(path).absolute()
            relative = path.relative_to(self.home)
            current = self.home
            for part in relative.parts:
                if part in ('.', '..') or ':' in part:
                    return None
                current = current / part
                if current.is_symlink() or getattr(current, 'is_junction', lambda: False)():
                    return None
                # Python 3.11 on Windows has no Path.is_junction.
                if getattr(current.lstat(), 'st_file_attributes', 0) & 0x400:
                    return None
            if path.resolve() != path or not path.is_file():
                return None
            return path
        except (OSError, ValueError, RuntimeError):
            return None

    def _state(self) -> Path:
        candidates = []
        for p in self.home.glob('state_*.sqlite'):
            match = re.fullmatch(r'state_(\d+)\.sqlite', p.name)
            if match:
                candidates.append((int(match[1]), p))
        if not candidates:
            raise FileNotFoundError('No supported desktop catalog')
        return max(candidates)[1]

    @contextmanager
    def _connect(self, path: Path):
        safe = self._safe_file(path)
        if safe is None:
            raise ValueError('Unsafe catalog location')
        connection = sqlite3.connect(safe.as_uri() + '?mode=ro', uri=True, timeout=0.2)
        try:
            connection.setlimit(sqlite3.SQLITE_LIMIT_LENGTH, MAX_INPUT_BYTES)
            connection.row_factory = sqlite3.Row
            connection.execute('PRAGMA query_only=ON')
            connection.execute('PRAGMA trusted_schema=OFF')
            ticks = 0

            def progress():
                nonlocal ticks
                ticks += 1
                return int(ticks > 2000)

            connection.set_progress_handler(progress, 1000)
            yield connection
        finally:
            connection.close()

    def projects(self) -> list[dict]:
        result = []
        try:
            with self._connect(self._state()) as c:
                rows = c.execute('''SELECT p.id, p.name, r.path FROM projects p
                    JOIN project_roots r ON r.project_id=p.id
                    ORDER BY p.name, p.id, r.position LIMIT ?''', (MAX_PROJECTS,)).fetchall()
            for row in rows:
                path = _path(row['path'])
                if path.is_absolute() and path.is_dir():
                    result.append(dict(id=str(row['id']), name=str(row['name'])[:200], root=str(path.resolve())))
        except FileNotFoundError:
            return []
        except (sqlite3.Error, OSError, ValueError, TypeError, RuntimeError):
            raise ValueError('桌面目录格式暂不支持或不可读取') from None
        return result

    def _threads(self, root: Path) -> list[dict]:
        root = _path(root).resolve(strict=True)
        if not root.is_dir():
            return []
        with self._connect(self._state()) as c:
            columns = {r['name'] for r in c.execute('PRAGMA table_info(threads)')}
            required = {'id', 'cwd', 'title', 'archived', 'rollout_path', 'source', 'updated_at'}
            if not required <= columns:
                raise ValueError('Unsupported schema')
            fields = sorted(required | (columns & {'project_id', 'agent_path', 'history_mode', 'attached_thread_parent_id'}))
            # Query only metadata: no preview, first message, settings or credentials.
            rows = c.execute('SELECT ' + ','.join(fields) + ' FROM threads WHERE archived=0 ORDER BY updated_at DESC,id LIMIT ?', (MAX_ROWS,)).fetchall()
        project_ids = {p['id'] for p in self.projects() if Path(p['root']) == root}
        result = []
        for row in rows:
            item = dict(row)
            if item.get('agent_path') not in (None, '', '/root') or item.get('attached_thread_parent_id'):
                continue
            source = item.get('source')
            if not isinstance(source, str) or source not in ('cli', 'vscode', 'exec', 'appServer', 'desktop'):
                continue
            cwd = _path(item['cwd'])
            if not cwd.is_absolute() or cwd.resolve() != root:
                continue
            if item.get('project_id') and item['project_id'] not in project_ids:
                continue
            result.append(item)
            if len(result) >= MAX_CHATS:
                break
        return result

    def chats(self, root: Path) -> list[dict]:
        try:
            return [dict(id=r['id'], title=r['title'][:300], updated=r['updated_at']) for r in self._threads(Path(root))]
        except FileNotFoundError:
            return []
        except (sqlite3.Error, OSError, ValueError, TypeError, RuntimeError):
            raise ValueError('桌面目录格式暂不支持或不可读取') from None

    @staticmethod
    def _message(item: dict, paginated: bool = False) -> tuple[str, str] | None:
        if not isinstance(item, dict):
            return None
        if paginated:
            kind = item.get('type')
            if kind == 'agentMessage':
                if item.get('phase') not in (None, 'final_answer', 'commentary'):
                    return None
                text = item.get('text')
                return ('assistant', text) if isinstance(text, str) else None
            if kind != 'userMessage':
                return None
            role, types = 'user', {'text'}
        else:
            if item.get('type') != 'message' or item.get('role') not in ('user', 'assistant'):
                return None
            if item.get('channel') not in (None, 'final', 'commentary') or item.get('recipient') not in (None, 'all'):
                return None
            role, types = item['role'], {'input_text', 'output_text'}
        content = item.get('content')
        if not isinstance(content, list):
            return None
        text = '\n'.join(p['text'] for p in content if isinstance(p, dict) and p.get('type') in types and isinstance(p.get('text'), str))
        return (role, text) if text else None

    def _legacy(self, row: dict) -> list[tuple[str, str]]:
        raw = row['rollout_path']
        path = Path(raw)
        if not path.is_absolute():
            path = self.home / path
        safe = self._safe_file(path)
        if safe is None or not any(safe.is_relative_to(self.home / folder) for folder in ('sessions', 'archived_sessions')):
            raise ValueError('Unreadable history')
        if safe.suffix != '.jsonl' or safe.stat().st_size > MAX_INPUT_BYTES:
            raise ValueError('Unreadable history')
        messages = []
        total = 0
        with safe.open('rb') as stream:
            for index in range(MAX_ROWS + 1):
                line = stream.readline(MAX_ITEM_BYTES + 1)
                if not line:
                    break
                total += len(line)
                if index == MAX_ROWS or len(line) > MAX_ITEM_BYTES or total > MAX_INPUT_BYTES:
                    raise ValueError('Unreadable history')
                event = json.loads(line)
                if not isinstance(event, dict):
                    raise ValueError('Unreadable history')
                if event.get('type') == 'response_item':
                    message = self._message(event.get('payload'))
                    if message:
                        messages.append(message)
                        messages = messages[-MAX_MESSAGES:]
        return messages

    def _paginated(self, row: dict) -> list[tuple[str, str]]:
        messages = []
        total = 0
        with self._connect(self.home / 'thread_history_1.sqlite') as c:
            rows = c.execute('''SELECT CASE WHEN length(CAST(item_json AS BLOB)) <= 262144 THEN item_json ELSE NULL END AS item_json FROM thread_items
                WHERE thread_id=? AND item_type IN ('userMessage','agentMessage')
                ORDER BY created_at_ms DESC,rollout_ordinal DESC LIMIT ?''', (row['id'], MAX_MESSAGES))
            for item in rows:
                raw = item['item_json']
                if not isinstance(raw, str):
                    raise ValueError('Oversized history item')
                total += len(raw.encode('utf-8'))
                if len(raw) > MAX_ITEM_BYTES or total > MAX_INPUT_BYTES:
                    raise ValueError('Unreadable history')
                message = self._message(json.loads(raw), paginated=True)
                if message:
                    messages.append(message)
        return list(reversed(messages))

    def read_chat(self, root: Path, chat_id: str) -> str:
        try:
            if not isinstance(chat_id, str) or not 0 < len(chat_id) <= 200:
                raise ValueError('聊天存储格式暂不支持或不可读取') from None
            row = next((r for r in self._threads(Path(root)) if r['id'] == chat_id), None)
            if row is None:
                raise ValueError('聊天存储格式暂不支持或不可读取') from None
            mode = row.get('history_mode', 'legacy')
            if mode == 'legacy':
                messages = self._legacy(row)
            elif mode == 'paginated':
                messages = self._paginated(row)
            else:
                raise ValueError('聊天存储格式暂不支持或不可读取') from None
            parts = []
            remaining = MAX_TRANSCRIPT_CHARS
            for role, text in reversed(messages):
                part = f'{role}: {text}'
                if len(part) > remaining:
                    if not parts:
                        parts.append(part[:remaining])
                    break
                parts.append(part)
                remaining -= len(part) + 2
            return '\n\n'.join(reversed(parts)).encode('utf-8')[:MAX_TRANSCRIPT_BYTES].decode('utf-8', errors='ignore')
        except (sqlite3.Error, OSError, ValueError, TypeError, RuntimeError, RecursionError):
            raise ValueError('聊天存储格式暂不支持或不可读取') from None
