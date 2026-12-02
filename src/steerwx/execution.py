"""Run a separately approved, frozen argv with normal OS permissions.

This module never decides consent. Callers must authenticate and atomically
consume approval for this exact persisted plan before calling run_command.
File hashes detect changes before launch, not concurrent hostile local writers.
"""
from __future__ import annotations

import hashlib
import json
import os
from pathlib import Path
import shutil
import signal
import subprocess
import threading
import time

from steerwx.adapters.codex_runner import (
    TaskResult, child_environment, _WindowsJob, _resume_windows_process,
)

MAX_LOG_BYTES = 4 * 1024 * 1024
MAX_RESULT_BYTES = 1024 * 1024
MAX_HASH_BYTES = 256 * 1024 * 1024
COMMAND_SCHEMA = {
    'type': 'object', 'additionalProperties': False,
    'required': ['program', 'args', 'description', 'timeout_seconds'],
    'properties': {
        'program': {'type': 'string'},
        'args': {'type': 'array', 'items': {'type': 'string'}},
        'description': {'type': 'string'},
        'timeout_seconds': {'type': 'integer'},
    },
}
_RAW_KEYS = set(COMMAND_SCHEMA['required'])
_PLAN_KEYS = _RAW_KEYS | {'root', 'root_identity', 'executable_sha256', 'files'}


def _check_request(raw):
    if not isinstance(raw, dict) or set(raw) != _RAW_KEYS:
        raise ValueError('INVALID_COMMAND_SCHEMA')
    for key in ('program', 'description'):
        if not isinstance(raw[key], str) or not raw[key].strip() or '\0' in raw[key] or len(raw[key]) > 4096:
            raise ValueError('INVALID_COMMAND_TEXT')
    if not isinstance(raw['args'], list) or len(raw['args']) > 256:
        raise ValueError('INVALID_COMMAND_ARGUMENTS')
    if any(not isinstance(arg, str) or '\0' in arg for arg in raw['args']):
        raise ValueError('INVALID_COMMAND_ARGUMENTS')
    if sum(len(arg.encode('utf-8')) for arg in [raw['program'], *raw['args']]) > 24000:
        raise ValueError('COMMAND_TOO_LARGE')
    if type(raw['timeout_seconds']) is not int or not 1 <= raw['timeout_seconds'] <= 900:
        raise ValueError('INVALID_COMMAND_TIMEOUT')


def _hash(path):
    if not path.is_file() or path.stat().st_size > MAX_HASH_BYTES:
        raise ValueError('INVALID_COMMAND_FILE')
    digest = hashlib.sha256()
    size = 0
    with path.open('rb') as handle:
        while chunk := handle.read(1024 * 1024):
            size += len(chunk)
            if size > MAX_HASH_BYTES:
                raise ValueError('COMMAND_FILE_TOO_LARGE')
            digest.update(chunk)
    return digest.hexdigest()


def _resolve_program(root, program):
    path = Path(program)
    if path.is_absolute() or '/' in program or '\\' in program:
        # Drive-relative Windows paths depend on hidden per-drive state.
        if path.drive and not path.is_absolute():
            raise ValueError('AMBIGUOUS_COMMAND_PATH')
        executable = (path if path.is_absolute() else root / path).resolve(strict=True)
    else:
        candidates = set()
        for entry in os.environ.get('PATH', '').split(os.pathsep):
            if not entry or not Path(entry).is_absolute():
                continue
            # Explicit per-directory search avoids implicit current-directory lookup.
            extensions = ['']
            if os.name == 'nt' and not Path(program).suffix:
                extensions += os.environ.get('PATHEXT', '.COM;.EXE;.BAT;.CMD').split(';')
            for ext in extensions:
                candidate = Path(entry) / (program + ext)
                if candidate.is_file() and shutil.which(str(candidate)):
                    candidates.add(candidate.resolve(strict=True))
        if len(candidates) != 1:
            raise ValueError('COMMAND_NOT_FOUND_OR_AMBIGUOUS_USE_ABSOLUTE_PATH')
        executable = candidates.pop()
    if executable.suffix.lower() in {'.cmd', '.bat', '.ps1'}:
        raise ValueError('COMMAND_WRAPPER_REQUIRES_EXPLICIT_INTERPRETER')
    if not executable.is_file() or (os.name != 'nt' and not os.access(executable, os.X_OK)):
        raise ValueError('INVALID_COMMAND_EXECUTABLE')
    return executable


def _files(root, args):
    """Snapshot existing literal file operands, including --option=file forms.

    Inline interpreter code, imports, module lookup and transitive dependencies
    are intentionally not parsed; their mutable nature is explicit in preview.
    """
    files = {}
    for arg in args:
        value = arg.split('=', 1)[1] if arg.startswith('-') and '=' in arg else arg
        if not value or len(value) > 4096:
            continue
        try:
            path = Path(value)
            path = path if path.is_absolute() else root / path
            if path.is_file():
                resolved = path.resolve(strict=True)
                files[str(path)] = {'path': str(resolved), 'sha256': _hash(resolved)}
        except (OSError, ValueError) as exc:
            if isinstance(exc, ValueError) and str(exc).startswith(('INVALID_COMMAND_FILE', 'COMMAND_FILE_TOO_LARGE')):
                raise
            # Most arguments (including inline code) are not filesystem paths.
            continue
    return files


def freeze_command(root: Path, raw: dict) -> dict:
    _check_request(raw)
    try:
        root = Path(root).resolve(strict=True)
        if not root.is_dir():
            raise ValueError('INVALID_COMMAND_ROOT')
        executable = _resolve_program(root, raw['program'])
        stat = root.stat()
        return {**raw, 'args': list(raw['args']), 'program': str(executable),
                'root': str(root), 'root_identity': [stat.st_dev, stat.st_ino],
                'executable_sha256': _hash(executable), 'files': _files(root, raw['args'])}
    except OSError as exc:
        raise ValueError('COMMAND_PATH_UNAVAILABLE') from exc


def validate_command(root: Path, plan: dict) -> None:
    if not isinstance(plan, dict) or set(plan) != _PLAN_KEYS:
        raise ValueError('INVALID_FROZEN_COMMAND')
    try:
        if str(Path(root).resolve(strict=True)) != plan['root']:
            raise ValueError('COMMAND_ROOT_CHANGED')
        if not isinstance(plan['program'], str) or not Path(plan['program']).is_absolute():
            raise ValueError('INVALID_FROZEN_EXECUTABLE')
        current = freeze_command(root, {key: plan[key] for key in _RAW_KEYS})
        if current != plan:
            raise ValueError('COMMAND_FILES_OR_ROOT_CHANGED')
    except (OSError, TypeError) as exc:
        raise ValueError('INVALID_FROZEN_COMMAND') from exc


def command_preview(plan: dict) -> str:
    return ('待审批命令（此预览本身不构成授权）\n'
            + '说明：' + json.dumps(plan['description'], ensure_ascii=False) + '\n'
            + '工作目录：' + json.dumps(plan['root'], ensure_ascii=False) + '\n'
            + 'argv（JSON 数组，逐项原样传递）：' + json.dumps([plan['program'], *plan['args']], ensure_ascii=False) + '\n'
            + f"最长运行：{plan['timeout_seconds']} 秒\n"
            + '可执行文件 SHA256：' + plan['executable_sha256'] + '\n'
            + '已校验文件：' + json.dumps(plan['files'], ensure_ascii=False) + '\n'
            + '使用当前用户的系统权限运行，可能修改或删除文件、通过网络发送数据、部署或产生其他副作用；这不是只读沙箱。\n'
            + '仅固定可执行文件、参数及可识别的现有文件参数哈希；脚本导入、依赖、内嵌命令引用、配置、环境与远端内容未冻结。'
            + '运行前重新校验不能阻止本机其他程序在校验后同时更改内容。')


def run_command(plan: dict, task_dir: Path, cancel_event=None) -> TaskResult:
    validate_command(Path(plan['root']), plan)
    task_dir = Path(task_dir).resolve()
    task_dir.mkdir(parents=True, exist_ok=True)
    result_path = task_dir / 'result.md'
    process = job = None
    workers = []
    state, returncode = 'failed', -1
    diagnostic = ''
    deadline = time.monotonic() + plan['timeout_seconds']

    def drain(pipe, destination):
        with destination.open('wb') as handle:
            try:
                while chunk := pipe.read(8192):
                    remaining = MAX_LOG_BYTES - handle.tell()
                    if remaining > 0:
                        handle.write(chunk[:remaining])
            except (OSError, ValueError):
                pass

    try:
        if cancel_event is not None and cancel_event.is_set():
            state = 'cancelled'
        else:
            process = subprocess.Popen(
                [plan['program'], *plan['args']], cwd=plan['root'],
                stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                shell=False, env=child_environment(), start_new_session=os.name != 'nt',
                creationflags=(subprocess.CREATE_NO_WINDOW | 0x00000004) if os.name == 'nt' else 0,
            )
            if os.name == 'nt':
                job = _WindowsJob(process)
                _resume_windows_process(process)
            for pipe, filename in ((process.stdout, 'stdout.log'), (process.stderr, 'stderr.log')):
                worker = threading.Thread(target=drain, args=(pipe, task_dir / filename), daemon=True)
                worker.start()
                workers.append(worker)
            while True:
                if cancel_event is not None and cancel_event.is_set():
                    state = 'cancelled'
                    break
                if time.monotonic() >= deadline:
                    state = 'timed_out'
                    break
                if process.poll() is not None:
                    state = 'completed' if process.returncode == 0 else 'failed'
                    break
                time.sleep(0.05)
    except Exception as exc:
        diagnostic = type(exc).__name__ + ': ' + str(exc)[:2000]
        state = 'failed'
    finally:
        if job is not None:
            job.close()
        if process is not None:
            if os.name != 'nt':
                try:
                    os.killpg(process.pid, signal.SIGKILL)
                except ProcessLookupError:
                    pass
            if process.poll() is None:
                process.kill()
            process.wait(timeout=5)
            returncode = process.returncode
            for worker in workers:
                worker.join(timeout=5)
            for pipe in (process.stdout, process.stderr):
                pipe.close()
    sections = [f'命令执行状态：{state}\n退出码：{returncode}\n{diagnostic}\n']
    for filename in ('stdout.log', 'stderr.log'):
        path = task_dir / filename
        data = path.read_bytes()[:MAX_RESULT_BYTES // 3] if path.exists() else b''
        sections.append(f'\n{filename}（输出可能截断）\n' + data.decode('utf-8', errors='replace'))
    output = '\n'.join(sections).encode('utf-8')[:MAX_RESULT_BYTES]
    result_path.write_text(output.decode('utf-8', errors='ignore'), encoding='utf-8', newline='')
    messages = {'completed': '已批准的命令执行完成。', 'failed': '命令执行失败，请查看结果文件。',
                'cancelled': '命令已取消，已发生的副作用不会撤销。',
                'timed_out': '命令执行超时，已发生的副作用不会撤销。'}
    return TaskResult(state == 'completed', messages[state], returncode, None, state, result_path)
