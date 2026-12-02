import json
import subprocess
import sys
import threading
import time
from pathlib import Path

import pytest

from steerwx.adapters import codex
from steerwx.config import AppConfig, ChatConfig

SID = "12345678-1234-4234-8234-123456789abc"


@pytest.fixture
def config(tmp_path):
    return AppConfig(tmp_path, Path(sys.executable), ChatConfig(), {"demo": tmp_path}, tmp_path / "config.toml", codex_isolated=True)


def fake_child(monkeypatch, tmp_path, script):
    from steerwx.adapters import codex_runner
    child = tmp_path / "child.py"
    child.write_text(script, encoding="utf-8")
    original = subprocess.Popen
    captured = {}
    def spawn(command, **kwargs):
        captured.update(command=command, **kwargs)
        return original([sys.executable, "-u", str(child)], **kwargs)
    monkeypatch.setattr(codex_runner.subprocess, "Popen", spawn)
    return captured


def test_runner_available():
    assert hasattr(codex, "run_task")


def test_isolated_invocation_ignores_user_hooks_and_rules(monkeypatch, tmp_path, config):
    from dataclasses import replace
    config = replace(config, codex_isolated=True, codex_http_only=True, codex_model='test-model')
    captured = fake_child(monkeypatch, tmp_path, 'print(\'{"type":"turn.completed"}\')')
    codex.run_task(config, 'demo', 'inspect', tmp_path/'task')
    command = captured['command']
    assert '--ignore-user-config' in command and '--ignore-rules' in command
    assert command[command.index('--model')+1] == 'test-model'
    assert 'features.memories=false' in command
    assert 'features.plugins=false' in command and 'features.hooks=false' in command
    assert 'model_providers.steerwx_http.supports_websockets=false' in command
    assert 'model_providers.steerwx_http.requires_openai_auth=true' in command


def test_task_stdin_flags_config_and_bounded_artifacts(monkeypatch, tmp_path, config):
    captured = fake_child(monkeypatch, tmp_path,
        'import sys,json\nprompt=sys.stdin.read()\n'
        f'print(json.dumps({{"type":"thread.started","thread_id":"{SID}"}}))\n'
        'print("not json")\n'
        'print(json.dumps({"type":"item.completed","item":{"type":"agent_message","text":prompt}}))\n'
        'print(json.dumps({"type":"turn.completed"}))\nprint("diagnostic",file=sys.stderr)\n')
    monkeypatch.setenv("STEERWX_ILINK_TOKEN", "secret")
    events = []
    result = codex.run_task(config, "demo", "--dangerously-bypass-approvals-and-sandbox", tmp_path / "task", on_event=events.append)
    assert result.ok and result.state == "completed" and result.session_id == SID
    assert result.result_path.read_text() == "--dangerously-bypass-approvals-and-sandbox"
    command = captured["command"]
    assert command[0] == sys.executable and command[-1] == "-"
    assert command[command.index("--sandbox") + 1] == "read-only"
    assert 'approval_policy="never"' in command and "--json" in command
    assert captured["shell"] is False and "STEERWX_ILINK_TOKEN" not in captured["env"]
    assert events[-1]["type"] == "turn.completed"
    assert (tmp_path / "task" / "stderr.log").read_text().strip() == "diagnostic"
    for line in (tmp_path / "task" / "events.jsonl").read_text().splitlines():
        assert isinstance(json.loads(line), dict)


@pytest.mark.parametrize("event", ["turn.failed", "error"])
def test_terminal_failure_overrides_zero_exit(monkeypatch, tmp_path, config, event):
    fake_child(monkeypatch, tmp_path, f'import json\nprint(json.dumps({{"type":"{event}"}}))\n')
    result = codex.run_task(config, "demo", "inspect", tmp_path / "task")
    assert not result.ok and result.state == "failed"


@pytest.mark.parametrize("status,exit_code,output", [
    ("declined", -1, "command rejected: blocked by policy"),
    ("failed", -1, "command rejected: blocked by policy"),
])
def test_policy_denial_is_not_success_even_with_final_answer(
    monkeypatch, tmp_path, config, status, exit_code, output,
):
    events = [
        {"type": "item.completed", "item": {"type": "command_execution",
            "status": status, "exit_code": exit_code, "aggregated_output": output}},
        {"type": "item.completed", "item": {"type": "agent_message", "text": "Unable to read files."}},
        {"type": "turn.completed"},
    ]
    fake_child(monkeypatch, tmp_path, 'import json\n' + ''.join(
        f'print(json.dumps({event!r}))\n' for event in events))
    result = codex.run_task(config, "demo", "inspect", tmp_path / "task")
    assert not result.ok and result.state == "failed"
    assert "策略" in result.message and "未完成" in result.message
    assert result.result_path.read_text() == "Unable to read files."


def test_ordinary_command_failure_can_recover(monkeypatch, tmp_path, config):
    fake_child(monkeypatch, tmp_path,
        'print(\'{"type":"item.completed","item":{"type":"command_execution","status":"failed","exit_code":1}}\')\n'
        'print(\'{"type":"item.completed","item":{"type":"agent_message","text":"No matching files."}}\')\n'
        'print(\'{"type":"turn.completed"}\')\n')
    result = codex.run_task(config, "demo", "inspect", tmp_path / "task")
    assert result.ok and result.message == "No matching files."


@pytest.mark.skipif(sys.platform != "win32", reason="Windows compatibility configuration")
@pytest.mark.parametrize("resume", [None, SID])
def test_windows_readonly_uses_compatible_shell_guidance(monkeypatch, tmp_path, config, resume):
    captured = fake_child(monkeypatch, tmp_path, 'print(\'{"type":"turn.completed"}\')')
    codex.run_task(config, "demo", "inspect", tmp_path / "task", session_id=resume)
    command = captured["command"]
    assert 'allow_login_shell=false' in command
    guidance = next(value.split('=', 1)[1] for value in command
                    if value.startswith('developer_instructions='))
    instructions = json.loads(guidance)
    assert 'Get-ChildItem -Force' in instructions
    assert 'Mode,Name' in instructions and 'Do not' in instructions
    assert 'never bypass' in instructions
    assert command[command.index('--sandbox') + 1] == 'read-only'
    assert 'approval_policy="never"' in command
    assert '--skip-git-repo-check' in command


@pytest.mark.skipif(sys.platform != "win32", reason="Windows compatibility configuration")
def test_nonisolated_preserves_user_developer_instructions(monkeypatch, tmp_path, config):
    from dataclasses import replace
    config = replace(config, codex_isolated=False)
    captured = fake_child(monkeypatch, tmp_path,
        'import sys,json\nprompt=sys.stdin.read()\n'
        'print(json.dumps({"type":"item.completed","item":{"type":"agent_message","text":prompt}}))\n'
        'print(json.dumps({"type":"turn.completed"}))\n')
    result = codex.run_task(config, "demo", "Inspect my project.", tmp_path / "task")
    assert not any(arg.startswith('developer_instructions=') for arg in captured['command'])
    assert '--ignore-user-config' not in captured['command']
    assert 'Get-ChildItem -Force' in result.message
    assert result.message.endswith('Inspect my project.')


@pytest.mark.parametrize("cancel", [False, True])
def test_stalled_child_timeout_and_cancellation(monkeypatch, tmp_path, config, cancel):
    fake_child(monkeypatch, tmp_path, 'import time\ntime.sleep(30)\n')
    event = threading.Event()
    timer = threading.Timer(0.2, event.set)
    if cancel:
        timer.start()
    try:
        result = codex.run_task(config, "demo", "inspect", tmp_path / "task", timeout=0.4, cancel_event=event)
    finally:
        timer.cancel()
    assert result.state == ("cancelled" if cancel else "timed_out")
    assert not result.ok


def test_explicit_resume_and_schema(monkeypatch, tmp_path, config):
    captured = fake_child(monkeypatch, tmp_path, 'print(\'{"type":"turn.completed"}\')')
    schema = tmp_path / "schema.json"
    schema.write_text('{"type":"object"}')
    codex.run_task(config, "demo", "next", tmp_path / "task", session_id=SID, output_schema=schema)
    command = captured["command"]
    assert command[-3:] == ["resume", SID, "-"]
    assert "--last" not in command and command.index("--sandbox") < command.index("resume")
    assert command[command.index("--output-schema") + 1] == str(schema.resolve())
    with pytest.raises(ValueError, match="SESSION"):
        codex.run_task(config, "demo", "next", tmp_path / "bad", session_id="--last")


def test_batch_executable_rejected(tmp_path):
    batch = tmp_path / "codex.cmd"
    batch.write_text("echo unsafe")
    with pytest.raises(RuntimeError, match="native"):
        codex.find_codex(batch)


def test_artifacts_have_size_limits(monkeypatch, tmp_path, config):
    from steerwx.adapters import codex_runner
    fake_child(monkeypatch, tmp_path,
        'import json,sys\n'
        'print(json.dumps({"type":"item.completed","item":{"type":"agent_message","text":"x"*1100000}}))\n'
        'print(json.dumps({"type":"turn.completed"}))\n'
        'sys.stderr.write("x"*6000000)\n')
    result = codex.run_task(config, "demo", "inspect", tmp_path / "task")
    assert not result.ok
    assert result.result_path.stat().st_size <= codex_runner.MAX_RESULT_BYTES
    assert (tmp_path / "task" / "stderr.log").stat().st_size <= codex_runner.MAX_LOG_BYTES
    assert (tmp_path / "task" / "events.jsonl").stat().st_size <= codex_runner.MAX_LOG_BYTES


def test_no_terminal_event_is_failure(monkeypatch, tmp_path, config):
    fake_child(monkeypatch, tmp_path,
        'print(\'{"type":"item.completed","item":{"type":"agent_message","text":"partial"}}\')\n')
    result = codex.run_task(config, "demo", "inspect", tmp_path / "task")
    assert result.state == "failed"
    assert result.result_path.read_text() == "partial"


def test_dead_parent_descendant_is_stopped(monkeypatch, tmp_path, config):
    from steerwx.adapters import codex_runner
    if sys.platform == "win32":
        original_job = codex_runner._WindowsJob
        def delayed_job(process):
            time.sleep(0.3)
            return original_job(process)
        monkeypatch.setattr(codex_runner, "_WindowsJob", delayed_job)
    marker = tmp_path / "escaped.txt"
    grandchild = "import time,pathlib; time.sleep(1); pathlib.Path(" + repr(str(marker)) + ").write_text('escaped')"
    fake_child(monkeypatch, tmp_path,
        'import subprocess,sys,time\n'
        f'subprocess.Popen([sys.executable,"-c",{grandchild!r}])\n'
        'print(\'{"type":"turn.failed"}\')\n')
    started = time.monotonic()
    result = codex.run_task(config, "demo", "inspect", tmp_path / "task", timeout=3)
    assert result.state == "failed" and time.monotonic() - started < 2
    time.sleep(1.1)
    assert not marker.exists()


def test_result_newlines_do_not_expand_beyond_byte_limit(monkeypatch, tmp_path, config):
    from steerwx.adapters import codex_runner
    fake_child(monkeypatch, tmp_path,
        'import json\n'
        'print(json.dumps({"type":"item.completed","item":{"type":"agent_message","text":"\\n"*600000}}))\n'
        'print(json.dumps({"type":"turn.completed"}))\n')
    result = codex.run_task(config, "demo", "inspect", tmp_path / "task")
    assert result.ok
    assert result.result_path.stat().st_size <= codex_runner.MAX_RESULT_BYTES
    assert result.result_path.read_bytes() == result.message.encode("utf-8")
