"""Frozen text replacements: the bridge applies approved bytes, never model commands."""
from __future__ import annotations

import difflib
import hashlib
import json
import os
import re
import stat
import tempfile
from pathlib import Path, PurePosixPath

MAX_FILE = 256 * 1024
MAX_TOTAL = 1024 * 1024
EXCLUDED = {'.git', '.codex', '.venv', 'venv', 'node_modules', '__pycache__', '.devtmp', '.ssh', '.aws', '.azure', 'credentials'}
SECRET_NAMES = {'.npmrc', '.pypirc', '.netrc', 'auth.json', 'credentials.json', 'weixin-account.json'}
RESERVED = re.compile(r'^(con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)', re.I)
SCHEMA = {'type':'object','properties':{'changes':{'type':'array','items':{'type':'object','properties':{'path':{'type':'string'},'content':{'type':'string'}},'required':['path','content'],'additionalProperties':False}}},'required':['changes'],'additionalProperties':False}


def linked(path):
    try:
        info = path.lstat()
    except FileNotFoundError:
        return False
    return stat.S_ISLNK(info.st_mode) or bool(getattr(info, 'st_file_attributes', 0) & 0x400)


def checked_path(root: Path, relative: str) -> Path:
    if not isinstance(relative, str) or not relative or '\\' in relative or ':' in relative:
        raise ValueError('Invalid relative path')
    pure = PurePosixPath(relative)
    if pure.is_absolute() or any(p in ('', '.', '..') for p in relative.split('/')):
        raise ValueError('Invalid relative path')
    for part in pure.parts:
        if (part.lower() in EXCLUDED or part.lower() in SECRET_NAMES or part.lower().endswith(('.pem','.key','.pfx','.p12')) or part.lower().startswith('.env') or
            RESERVED.match(part) or part.endswith(('.', ' ')) or
            any(ord(c) < 32 or c in '<>"|?*' for c in part)):
            raise ValueError('Protected or invalid path')
    root = root.resolve(strict=True)
    current = root
    for part in pure.parts:
        current = current / part
        if linked(current):
            raise ValueError('Links are not permitted')
    if not current.resolve().is_relative_to(root) or not current.parent.is_dir():
        raise ValueError('Path outside project or parent missing')
    if current.exists():
        info = current.stat()
        if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or info.st_size > MAX_FILE:
            raise ValueError('Only small ordinary files can be changed')
    return current


def digest(path):
    if not path.exists():
        return None
    data = path.read_bytes()
    if len(data) > MAX_FILE:
        raise ValueError('File too large')
    return hashlib.sha256(data).hexdigest()


def snapshot(root: Path) -> dict:
    root = root.resolve(strict=True)
    result = {}
    for directory, dirs, files in os.walk(root, followlinks=False):
        dirs[:] = sorted(d for d in dirs if d.lower() not in EXCLUDED and not linked(Path(directory)/d))
        for name in sorted(files):
            p = Path(directory) / name
            rel = p.relative_to(root).as_posix()
            try:
                checked_path(root, rel)
                raw = p.read_bytes()
                raw.decode('utf8')
                if b'\x00' in raw:
                    continue
                result[rel] = hashlib.sha256(raw).hexdigest()
            except (ValueError, OSError, UnicodeError):
                continue
            if len(result) > 5000:
                raise ValueError('Project too large for phase-one proposal snapshot')
    return result


def freeze(root: Path, before: dict, response: dict) -> dict:
    changes = response.get('changes') if isinstance(response, dict) else None
    if not isinstance(changes, list) or not 1 <= len(changes) <= 20:
        raise ValueError('Proposal must contain 1 to 20 changes')
    normalized, seen, total = [], set(), 0
    for change in changes:
        if not isinstance(change, dict) or set(change) != {'path', 'content'} or not isinstance(change['content'], str):
            raise ValueError('Invalid replacement')
        rel, content = change['path'], change['content']
        p = checked_path(root, rel)
        if rel.casefold() in seen:
            raise ValueError('Duplicate path')
        seen.add(rel.casefold())
        data = content.encode('utf8')
        total += len(data)
        if b'\x00' in data or len(data) > MAX_FILE or total > MAX_TOTAL:
            raise ValueError('Replacement too large or binary')
        expected = before.get(rel)
        if digest(p) != expected:
            raise ValueError('File changed since task started or not snapshotted')
        old = p.read_text(encoding='utf8') if expected else ''
        normalized.append({'path':rel, 'content':content, 'before':expected,
                           'after':hashlib.sha256(data).hexdigest(),
                           'diff':''.join(difflib.unified_diff(old.splitlines(True), content.splitlines(True), fromfile=rel, tofile=rel))})
    return {'root':str(root.resolve()), 'changes':normalized}


def atomic_json(path, value):
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = path.with_suffix('.tmp')
    temporary.write_text(json.dumps(value, ensure_ascii=False, indent=2), encoding='utf8')
    os.replace(temporary, path)


def apply_proposal(root: Path, proposal: dict, audit: Path):
    root = root.resolve(strict=True)
    if str(root) != proposal['root']:
        raise ValueError('Project root changed')
    for change in proposal['changes']:
        p = checked_path(root, change['path'])
        if digest(p) != change['before']:
            raise ValueError('File changed since approval was prepared')
        if hashlib.sha256(change['content'].encode('utf8')).hexdigest() != change['after']:
            raise ValueError('Proposal content changed')
    audit.mkdir(parents=True, exist_ok=True)
    journal = {'state':'applying', 'applied':[], 'pending':None}
    atomic_json(audit/'apply.json', journal)
    try:
        for index, change in enumerate(proposal['changes']):
            p = checked_path(root, change['path'])
            if digest(p) != change['before']:
                raise ValueError('File changed during application')
            old_mode = p.stat().st_mode if p.exists() else None
            if p.exists():
                (audit/f'backup-{index}.bin').write_bytes(p.read_bytes())
            journal['pending'] = change['path']
            atomic_json(audit/'apply.json', journal)
            fd, name = tempfile.mkstemp(prefix='.steerwx-', dir=p.parent)
            try:
                with os.fdopen(fd, 'wb') as stream:
                    stream.write(change['content'].encode('utf8'))
                    stream.flush()
                    os.fsync(stream.fileno())
                checked_path(root, change['path'])
                if digest(p) != change['before']:
                    raise ValueError('File changed during application')
                if old_mode is not None:
                    os.chmod(name, old_mode)
                os.replace(name, p)
            finally:
                Path(name).unlink(missing_ok=True)
            journal['applied'].append(change['path'])
            journal['pending'] = None
            atomic_json(audit/'apply.json', journal)
        journal['state'] = 'completed'
    except BaseException:
        journal['state'] = 'partial' if journal['applied'] else 'failed'
        raise
    finally:
        atomic_json(audit/'apply.json', journal)
