import json
import os
import sys
import threading
import time
from pathlib import Path

import pytest

from steerwx import execution


def raw(args=None, **changes):
    return dict(program=sys.executable, args=args or [], description='Run reviewed test', timeout_seconds=10, **changes)


def test_freeze_literal_arguments_and_preview(tmp_path):
    args = ['-c', 'print(1)', 'a & b', '$HOME', '']
    plan = execution.freeze_command(tmp_path, raw(args))
    assert plan['args'] == args
    assert Path(plan['program']).is_absolute()
    assert plan['root'] == str(tmp_path.resolve())
    execution.validate_command(tmp_path, json.loads(json.dumps(plan)))
    preview = execution.command_preview(plan)
    assert json.dumps([plan['program'], *args], ensure_ascii=False) in preview
    assert '网络' in preview and '权限' in preview


@pytest.mark.parametrize('change', [
    {'program': ''}, {'program': 'missing-no-such-program-98342'},
    {'args': ['bad\0arg']}, {'args': 'not-a-list'}, {'args': [1]},
    {'timeout_seconds': 0}, {'timeout_seconds': 901}, {'timeout_seconds': True},
    {'description': ''}, {'unexpected': 1}, {'args': ['x' * 40000]},
])
def test_invalid_requests(tmp_path, change):
    request = raw()
    request.update(change)
    with pytest.raises(ValueError):
        execution.freeze_command(tmp_path, request)


@pytest.mark.parametrize('extension', ['.cmd', '.bat', '.ps1'])
def test_reject_implicit_shell_wrappers(tmp_path, extension):
    wrapper = tmp_path / ('tool' + extension)
    wrapper.write_text('echo test')
    request = raw()
    request['program'] = str(wrapper)
    with pytest.raises(ValueError):
        execution.freeze_command(tmp_path, request)


def test_script_change_and_root_change_rejected(tmp_path):
    child = tmp_path / 'child.py'
    child.write_text('print(1)')
    plan = execution.freeze_command(tmp_path, raw(['child.py']))
    child.write_text('print(2)')
    with pytest.raises(ValueError):
        execution.validate_command(tmp_path, plan)
    other = tmp_path / 'other'
    other.mkdir()
    with pytest.raises(ValueError):
        execution.validate_command(other, plan)


def test_tampered_executable_hash(tmp_path):
    plan = execution.freeze_command(tmp_path, raw())
    plan['executable_sha256'] = '0' * 64
    with pytest.raises(ValueError):
        execution.validate_command(tmp_path, plan)


def child_plan(tmp_path, body, timeout=10):
    child = tmp_path / 'child.py'
    child.write_text(body, encoding='utf-8')
    request = raw(['-u', str(child)])
    request['timeout_seconds'] = timeout
    return execution.freeze_command(tmp_path, request)


def test_run_child_cwd_stdin_and_outputs(tmp_path):
    plan = child_plan(tmp_path, "import os,sys\nprint(os.getcwd())\nprint(repr(sys.stdin.read()))\nprint('error text',file=sys.stderr)")
    result = execution.run_command(plan, tmp_path / 'task')
    assert result.ok and result.state == 'completed' and result.returncode == 0
    assert result.session_id is None
    output = result.result_path.read_text(encoding='utf-8')
    assert str(tmp_path) in output and "''" in output and 'error text' in output


def test_nonzero_exit(tmp_path):
    result = execution.run_command(child_plan(tmp_path, 'raise SystemExit(3)'), tmp_path / 'task')
    assert not result.ok and result.state == 'failed' and result.returncode == 3


def test_timeout_and_cancel(tmp_path):
    plan = child_plan(tmp_path, 'import time\ntime.sleep(20)', timeout=1)
    result = execution.run_command(plan, tmp_path / 'timeout')
    assert result.state == 'timed_out'
    event = threading.Event()
    timer = threading.Timer(0.3, event.set)
    timer.start()
    try:
        result = execution.run_command(plan, tmp_path / 'cancel', event)
    finally:
        timer.join()
    assert result.state == 'cancelled'


def test_output_bounded(tmp_path):
    plan = child_plan(tmp_path, "import sys\nsys.stdout.write('x'*6000000)\nsys.stderr.write('y'*6000000)")
    result = execution.run_command(plan, tmp_path / 'task')
    assert result.ok
    assert result.result_path.stat().st_size <= execution.MAX_RESULT_BYTES
    assert (tmp_path / 'task' / 'stdout.log').stat().st_size <= execution.MAX_LOG_BYTES
    assert (tmp_path / 'task' / 'stderr.log').stat().st_size <= execution.MAX_LOG_BYTES


def test_replaced_executable_rejected(tmp_path):
    executable = tmp_path / 'fake.exe'
    executable.write_bytes(b'original')
    executable.chmod(0o700)
    request = raw()
    request['program'] = str(executable)
    plan = execution.freeze_command(tmp_path, request)
    executable.write_bytes(b'replacement')
    with pytest.raises(ValueError):
        execution.validate_command(tmp_path, plan)


def test_path_lookup_is_unambiguous(monkeypatch, tmp_path):
    paths = [tmp_path / 'first', tmp_path / 'second']
    for path in paths:
        path.mkdir()
        child = path / 'fake.exe'
        child.write_bytes(b'fake')
        child.chmod(0o700)
    request = raw()
    request['program'] = 'fake.exe'
    monkeypatch.setenv('PATH', os.pathsep.join(map(str, paths)))
    with pytest.raises(ValueError, match='AMBIGUOUS'):
        execution.freeze_command(tmp_path, request)
    monkeypatch.setenv('PATH', str(paths[0]))
    assert execution.freeze_command(tmp_path, request)['program'] == str((paths[0] / 'fake.exe').resolve())


def test_pre_cancel_does_not_start_child(tmp_path):
    marker = tmp_path / 'marker'
    plan = child_plan(tmp_path, f'from pathlib import Path\nPath({str(marker)!r}).touch()')
    event = threading.Event()
    event.set()
    result = execution.run_command(plan, tmp_path / 'task', event)
    assert result.state == 'cancelled' and not marker.exists()


def test_descendant_killed_after_parent_exits(tmp_path):
    marker = tmp_path / 'descendant-survived'
    descendant = tmp_path / 'descendant.py'
    descendant.write_text(f'import time\nfrom pathlib import Path\ntime.sleep(1)\nPath({str(marker)!r}).touch()')
    plan = child_plan(tmp_path, f'import subprocess,sys,time\nsubprocess.Popen([sys.executable,{str(descendant)!r}])\ntime.sleep(0.1)')
    result = execution.run_command(plan, tmp_path / 'task')
    time.sleep(1.1)
    assert result.ok and not marker.exists()
