"""Bounded, cancellable read-only Codex execution. No transport dependencies."""
from __future__ import annotations

import json
import os
import queue
import signal
import subprocess
import threading
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Callable
from uuid import UUID

from steerwx.config import AppConfig, resolve_configured_project

MAX_LOG_BYTES = 4 * 1024 * 1024
MAX_RESULT_BYTES = 1024 * 1024
MAX_LINE_BYTES = 2 * MAX_RESULT_BYTES

# Codex 0.137's Windows read-only command parser rejects ArrayLiteralAst,
# including harmless-looking Select-Object Mode,Name. Guide syntax only;
# the CLI's policy remains the authority for every command.
WINDOWS_READONLY_INSTRUCTIONS = (
    "This bridge runs read-only on Windows. Use simple literal PowerShell read commands, "
    "one per tool call, with login=false. Examples: Get-ChildItem -Force; "
    "Get-Content -LiteralPath 'README.md'; rg --files. "
    "Do not use comma-separated property lists such as Select-Object Mode,Name, "
    "array expressions, variables, script blocks, subexpressions, or command chains: "
    "the read-only safety parser may reject these forms. Return the ordinary listing "
    "instead of formatting it in the shell. Respect all policy denials; never bypass "
    "restrictions, request elevation, change policies, or modify files. If a command "
    "is denied, report that the task could not be completed."
)


@dataclass(slots=True)
class TaskResult:
    ok: bool
    message: str
    returncode: int
    session_id: str | None
    state: str
    result_path: Path


def child_environment() -> dict[str, str]:
    """Keep CLI authentication/proxy settings, exclude bridge/transport secrets."""
    return {key: value for key, value in os.environ.items()
            if not any(part in key.upper() for part in
                       ("STEERWX", "CLAWBRIDGE", "WECHAT", "WEIXIN", "ILINK", "TENCENT"))}


def _session(value: str) -> str:
    try:
        if str(UUID(value)) != value.lower():
            raise ValueError
    except (ValueError, TypeError, AttributeError):
        raise ValueError("INVALID_CODEX_SESSION") from None
    return value


class _WindowsJob:
    """A kill-on-close job also cleans descendants after their parent exits."""
    def __init__(self, process):
        import ctypes
        from ctypes import wintypes
        class Basic(ctypes.Structure):
            _fields_ = [("process_time", ctypes.c_int64), ("job_time", ctypes.c_int64),
                        ("flags", wintypes.DWORD), ("minimum", ctypes.c_size_t),
                        ("maximum", ctypes.c_size_t), ("active", wintypes.DWORD),
                        ("affinity", ctypes.c_size_t), ("priority", wintypes.DWORD),
                        ("scheduling", wintypes.DWORD)]
        class IO(ctypes.Structure):
            _fields_ = [(name, ctypes.c_uint64) for name in
                        ("read_ops", "write_ops", "other_ops", "read_bytes", "write_bytes", "other_bytes")]
        class Extended(ctypes.Structure):
            _fields_ = [("basic", Basic), ("io", IO), ("process_memory", ctypes.c_size_t),
                        ("job_memory", ctypes.c_size_t), ("peak_process", ctypes.c_size_t),
                        ("peak_job", ctypes.c_size_t)]
        self.api = ctypes.WinDLL("kernel32", use_last_error=True)
        self.api.CreateJobObjectW.argtypes = [ctypes.c_void_p, wintypes.LPCWSTR]
        self.api.CreateJobObjectW.restype = wintypes.HANDLE
        self.api.SetInformationJobObject.argtypes = [wintypes.HANDLE, ctypes.c_int, ctypes.c_void_p, wintypes.DWORD]
        self.api.AssignProcessToJobObject.argtypes = [wintypes.HANDLE, wintypes.HANDLE]
        self.api.CloseHandle.argtypes = [wintypes.HANDLE]
        self.handle = self.api.CreateJobObjectW(None, None)
        limits = Extended()
        limits.basic.flags = 0x2000  # JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
        if not self.handle or not self.api.SetInformationJobObject(self.handle, 9, ctypes.byref(limits), ctypes.sizeof(limits)) or not self.api.AssignProcessToJobObject(self.handle, int(process._handle)):
            self.close()
            raise OSError("Cannot establish Codex child-process containment")

    def close(self):
        if self.handle:
            self.api.CloseHandle(self.handle)
            self.handle = None


def _resume_windows_process(process):
    """Resume the primary thread only after the suspended child joins its job.

    Popen closes CreateProcess's thread handle. Recover it with the documented
    Tool Help thread snapshot and OpenThread APIs instead of using NT internals.
    The suspended child has not executed user code or spawned descendants yet.
    """
    import ctypes
    from ctypes import wintypes

    class ThreadEntry(ctypes.Structure):
        _fields_ = [("size", wintypes.DWORD), ("usage", wintypes.DWORD),
                    ("thread_id", wintypes.DWORD), ("process_id", wintypes.DWORD),
                    ("base_priority", wintypes.LONG), ("delta_priority", wintypes.LONG),
                    ("flags", wintypes.DWORD)]

    api = ctypes.WinDLL("kernel32", use_last_error=True)
    api.CreateToolhelp32Snapshot.argtypes = [wintypes.DWORD, wintypes.DWORD]
    api.CreateToolhelp32Snapshot.restype = wintypes.HANDLE
    api.Thread32First.argtypes = [wintypes.HANDLE, ctypes.POINTER(ThreadEntry)]
    api.Thread32Next.argtypes = [wintypes.HANDLE, ctypes.POINTER(ThreadEntry)]
    api.OpenThread.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
    api.OpenThread.restype = wintypes.HANDLE
    api.ResumeThread.argtypes = [wintypes.HANDLE]
    api.ResumeThread.restype = wintypes.DWORD
    api.CloseHandle.argtypes = [wintypes.HANDLE]
    snapshot = api.CreateToolhelp32Snapshot(0x00000004, 0)  # TH32CS_SNAPTHREAD
    if snapshot == ctypes.c_void_p(-1).value:
        raise ctypes.WinError(ctypes.get_last_error())
    resumed = False
    try:
        entry = ThreadEntry()
        entry.size = ctypes.sizeof(entry)
        available = api.Thread32First(snapshot, ctypes.byref(entry))
        while available:
            if entry.process_id == process.pid:
                thread = api.OpenThread(0x0002, False, entry.thread_id)  # THREAD_SUSPEND_RESUME
                if not thread:
                    raise ctypes.WinError(ctypes.get_last_error())
                try:
                    previous = api.ResumeThread(thread)
                    if previous == 0xFFFFFFFF:
                        raise ctypes.WinError(ctypes.get_last_error())
                    resumed = resumed or previous > 0
                finally:
                    api.CloseHandle(thread)
            entry.size = ctypes.sizeof(entry)
            available = api.Thread32Next(snapshot, ctypes.byref(entry))
    finally:
        api.CloseHandle(snapshot)
    if not resumed:
        raise OSError("Cannot resume contained Codex child")


def run_task(
    config: AppConfig, project_name: str, prompt: str, task_dir: Path, *,
    session_id: str | None = None, cancel_event: threading.Event | None = None,
    on_event: Callable[[dict], None] | None = None, timeout: float = 900,
    output_schema: Path | None = None,
) -> TaskResult:
    from steerwx.adapters.codex import find_codex
    project = resolve_configured_project(config, project_name)
    if session_id is not None:
        _session(session_id)
    if os.name == "nt" and not config.codex_isolated:
        # Preserve user developer_instructions when explicitly sharing their config.
        prompt = "Windows read-only command compatibility:\n" + WINDOWS_READONLY_INSTRUCTIONS + "\n\nTask:\n" + prompt
    if timeout <= 0 or len(prompt.encode("utf-8")) > MAX_RESULT_BYTES:
        raise ValueError("INVALID_CODEX_REQUEST")
    executable = find_codex(config.codex_executable) if config.codex_executable else find_codex()
    command = [str(executable), "exec", "--json", "--sandbox", "read-only",
               "-c", 'approval_policy="never"', "--skip-git-repo-check", "--color", "never", "-C", str(project)]
    if os.name == "nt":
        command += ["-c", "allow_login_shell=false"]
        if config.codex_isolated:
            command += ["-c", "developer_instructions=" + json.dumps(WINDOWS_READONLY_INSTRUCTIONS)]
    if config.codex_isolated:
        command += ['--ignore-user-config', '--ignore-rules',
                    '-c', 'features.memories=false', '-c', 'features.apps=false',
                    '-c', 'features.plugins=false', '-c', 'features.hooks=false']
        if os.name == 'nt':
            command += ['-c', 'windows.sandbox="elevated"']
    if config.codex_model:
        command += ['--model', config.codex_model]
    if config.codex_http_only:
        command += ['-c', 'model_provider="steerwx_http"',
                    '-c', 'model_providers.steerwx_http.name="SteerWX HTTP"',
                    '-c', 'model_providers.steerwx_http.requires_openai_auth=true',
                    '-c', 'model_providers.steerwx_http.supports_websockets=false']
    if output_schema is not None:
        schema = Path(output_schema).resolve(strict=True)
        command += ["--output-schema", str(schema)]
    if session_id is not None:
        command += ["resume", session_id]
    command += ["-"]
    task_dir = Path(task_dir).resolve()
    task_dir.mkdir(parents=True, exist_ok=True)
    result_path = task_dir / "result.md"
    result_path.write_text("", encoding="utf-8")
    messages: queue.Queue = queue.Queue(maxsize=64)
    stopped = threading.Event()
    process = None
    job = None
    workers = []
    state, final, failed, completed = "failed", "", False, False
    policy_denied = False
    returncode = -1
    deadline = time.monotonic() + timeout

    def enqueue(item):
        while not stopped.is_set():
            try:
                messages.put(item, timeout=0.05)
                return
            except queue.Full:
                pass

    def read(pipe, channel):
        try:
            while True:
                line = pipe.readline(MAX_LINE_BYTES + 1)
                if not line:
                    break
                enqueue((channel, line))
        except (OSError, ValueError):
            pass
        finally:
            enqueue((channel, None))

    def write_prompt():
        try:
            process.stdin.write(prompt.encode("utf-8"))
            process.stdin.close()
        except (OSError, ValueError):
            pass

    with (task_dir / "events.jsonl").open("wb") as events, (task_dir / "stderr.log").open("wb") as errors:
        def log(handle, value):
            if handle.tell() + len(value) <= MAX_LOG_BYTES:
                handle.write(value)
                handle.flush()
        try:
            if cancel_event is not None and cancel_event.is_set():
                state = "cancelled"
            else:
                process = subprocess.Popen(command, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                    stderr=subprocess.PIPE, shell=False, cwd=project, env=child_environment(),
                    start_new_session=os.name != "nt",
                    creationflags=(subprocess.CREATE_NO_WINDOW | 0x00000004) if os.name == "nt" else 0)  # CREATE_SUSPENDED
                if os.name == "nt":
                    job = _WindowsJob(process)
                    _resume_windows_process(process)
                workers = [threading.Thread(target=read, args=(process.stdout, "out"), daemon=True),
                           threading.Thread(target=read, args=(process.stderr, "err"), daemon=True),
                           threading.Thread(target=write_prompt, daemon=True)]
                for worker in workers:
                    worker.start()
                ended = set()
                while True:
                    if cancel_event is not None and cancel_event.is_set():
                        state = "cancelled"
                        break
                    if time.monotonic() >= deadline:
                        state = "timed_out"
                        break
                    if process.poll() is not None and len(ended) == 2:
                        returncode = process.returncode
                        state = "completed" if returncode == 0 and completed and not failed and final else "failed"
                        break
                    try:
                        channel, line = messages.get(timeout=0.05)
                    except queue.Empty:
                        # A dead parent can leave descendant pipe handles open.
                        if process.poll() is not None and job is not None:
                            job.close()
                        continue
                    if line is None:
                        ended.add(channel)
                        continue
                    if channel == "err":
                        log(errors, line)
                        continue
                    try:
                        event = json.loads(line)
                        if not isinstance(event, dict):
                            raise ValueError
                    except (ValueError, UnicodeDecodeError):
                        log(events, b'{"type":"steerwx.invalid_event"}\n')
                        continue
                    log(events, json.dumps(event, ensure_ascii=False).encode("utf-8") + b"\n")
                    kind = event.get("type")
                    if kind == "thread.started":
                        try:
                            session_id = _session(event.get("thread_id"))
                        except ValueError:
                            failed = True
                    elif kind in {"turn.failed", "error"}:
                        failed = True
                    elif kind == "turn.completed":
                        completed = True
                    elif kind == "item.completed":
                        item = event.get("item")
                        if isinstance(item, dict) and item.get("type") == "command_execution":
                            output = item.get("aggregated_output")
                            if item.get("status") == "declined" or (
                                item.get("exit_code") == -1 and isinstance(output, str)
                                and "rejected: blocked by policy" in output
                            ):
                                policy_denied = True
                                failed = True
                        if isinstance(item, dict) and item.get("type") == "agent_message" and isinstance(item.get("text"), str):
                            raw = item["text"].encode("utf-8")
                            if len(raw) > MAX_RESULT_BYTES:
                                failed = True
                            else:
                                final = item["text"]
                    if on_event is not None:
                        on_event(event)
        except Exception as exc:
            log(errors, (type(exc).__name__ + ": " + str(exc)[:2000] + "\n").encode("utf-8"))
            state = "failed"
        finally:
            stopped.set()
            if job is not None:
                job.close()
            if process is not None:
                if os.name != "nt":
                    try:
                        os.killpg(process.pid, signal.SIGKILL)
                    except ProcessLookupError:
                        pass
                if process.poll() is None:
                    process.kill()
                process.wait(timeout=5)
                returncode = process.returncode
                for worker in workers:
                    worker.join(timeout=1)
                for pipe in (process.stdin, process.stdout, process.stderr):
                    pipe.close()
    result_path.write_bytes(final.encode("utf-8"))
    message = final if state == "completed" else {"failed": "Codex 执行失败，请在电脑查看日志。", "cancelled": "Codex 任务已取消。", "timed_out": "Codex 执行超时。"}[state]
    if state == "failed" and policy_denied:
        message = "读取或执行命令被 Codex 安全策略拒绝，本次任务未完成。未放宽权限或应用修改；请在电脑检查执行日志。"
    return TaskResult(state == "completed", message, returncode, session_id, state, result_path)
