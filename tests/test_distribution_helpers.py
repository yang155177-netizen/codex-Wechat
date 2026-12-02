import os
from pathlib import Path
import sys
import subprocess
import tomllib
from unittest.mock import patch
import xml.etree.ElementTree as ET

import pytest

SCRIPTS = Path(__file__).resolve().parents[1] / 'scripts'
sys.path.insert(0, str(SCRIPTS))


@pytest.fixture(autouse=True)
def isolate_process_environment():
    with patch.dict(os.environ):
        yield


def helper():
    assert (SCRIPTS / 'manage.py').exists(), 'Portable distribution helper is missing'
    import manage
    return manage


def test_setup_private_valid_toml_preserves_existing(tmp_path, monkeypatch):
    m = helper()
    home = tmp_path / 'private'
    monkeypatch.setenv('CODEX_WECHAT_HOME', str(home))
    project = tmp_path / 'project'; project.mkdir()
    exe = tmp_path / 'codex.exe'; exe.write_bytes(b'MZ')
    path = m.setup(project, 'demo', exe, None)
    data = tomllib.loads(path.read_text('utf-8'))
    assert path.parent == home
    assert data['codex']['isolated_config'] is True
    assert data['codex']['http_only'] is True
    assert 'model' not in data['codex']
    assert data['projects']['demo']['root'] == str(project)
    before = path.read_bytes()
    with pytest.raises(FileExistsError, match='already exists'):
        m.setup(project, 'different', exe, 'other')
    assert path.read_bytes() == before
    assert list(home.iterdir()) == [path]


def test_setup_invalid_project_no_state(tmp_path, monkeypatch):
    m = helper(); monkeypatch.setenv('CODEX_WECHAT_HOME', str(tmp_path/'private'))
    with pytest.raises(ValueError, match='directory'):
        m.setup(tmp_path/'missing', 'demo', None, None)
    assert not (tmp_path/'private').exists()


def test_native_discovery_and_batch_rejection(tmp_path):
    m = helper()
    base = tmp_path / 'npm'
    native = base/'node_modules/@openai/codex/vendor/x86_64-pc-windows-msvc/codex/codex.exe'
    native.parent.mkdir(parents=True); native.write_bytes(b'MZ')
    wrapper = base/'codex.cmd'; wrapper.write_text('@echo off')
    assert m.find_codex(environ={'PATH': str(base)}, user_home=tmp_path) == native.resolve()
    with pytest.raises(ValueError, match='native'):
        m.find_codex(wrapper)


def test_task_xml_escapes_paths_and_safe_ownership(tmp_path):
    m = helper()
    script = tmp_path / "odd & ' $(oops) 中文" / 'background.py'
    python = tmp_path / 'my python' / 'pythonw.exe'
    home = tmp_path / 'private & data'
    xml = m.task_xml(python, script, home, 'S-1-5-21-123')
    root = ET.fromstring(xml); ns = {'t': 'http://schemas.microsoft.com/windows/2004/02/mit/task'}
    assert root.find('.//t:Command', ns).text == str(python)
    args = root.find('.//t:Arguments', ns).text
    assert str(script) in args and str(home) in args
    assert root.find('.//t:RunLevel', ns).text == 'LeastPrivilege'
    assert root.find('.//t:MultipleInstancesPolicy', ns).text == 'IgnoreNew'
    assert root.find('.//t:ExecutionTimeLimit', ns).text == 'PT0S'
    assert root.find('.//t:Interval', ns).text == 'PT1M'
    assert 'CW_XML' in m.TASK_SCRIPT and 'CW_ARGUMENTS' in m.TASK_SCRIPT
    assert 'Actions.Count -ne 1' in m.TASK_SCRIPT
    assert 'Refusing' in m.TASK_SCRIPT
    assert 'Stop-ScheduledTask' not in m.TASK_SCRIPT
    assert str(script) not in m.TASK_SCRIPT


def test_process_environment_and_fake_login(tmp_path, monkeypatch):
    m = helper(); monkeypatch.setenv('CODEX_WECHAT_HOME', str(tmp_path/'private'))
    monkeypatch.setenv('STEERWX_HOME', 'unrelated')
    monkeypatch.setenv('STEERWX_CONFIG', 'unrelated')
    m.prepare_environment()
    assert os.environ['STEERWX_HOME'] == str(tmp_path/'private')
    assert os.environ['STEERWX_CONFIG'] == str(tmp_path/'private/config.toml')
    import steerwx.cli as cli
    old = cli._print_qr
    calls = []
    def fake_login():
        cli._print_qr('https://example.invalid/qr')
        return 0
    monkeypatch.setattr(cli, '_login', fake_login)
    monkeypatch.setattr(m, 'open_image', lambda p: calls.append((p, p.read_bytes())))
    assert m.login() == 0
    assert calls[0][1].startswith(b'\x89PNG')
    assert not calls[0][0].exists()
    assert cli._print_qr is old


@pytest.mark.skipif(os.name != 'nt', reason='PowerShell task tests require Windows')
@pytest.mark.parametrize('operation', ['install-startup', 'disable-startup', 'remove-startup'])
def test_unrelated_task_cannot_be_mutated(operation):
    m = helper()
    # Functions shadow the Windows commands: no scheduler access or mutations.
    stub = r'''
function Get-ScheduledTask { return [pscustomobject]@{Actions=@([pscustomobject]@{Execute='unrelated.exe';Arguments='unrelated.py'})} }
function Register-ScheduledTask { throw 'MUTATION WAS REACHED' }
function Disable-ScheduledTask { throw 'MUTATION WAS REACHED' }
function Unregister-ScheduledTask { throw 'MUTATION WAS REACHED' }
'''
    with pytest.raises(subprocess.CalledProcessError) as error:
        m.powershell(stub + m.TASK_SCRIPT, dict(os.environ, CW_OPERATION=operation,
                                             CW_PYTHON='owned.exe', CW_ARGUMENTS='owned.py'))
    assert 'Refusing' in error.value.stderr
    assert 'MUTATION WAS REACHED' not in error.value.stderr


@pytest.mark.skipif(os.name != 'nt', reason='PowerShell task tests require Windows')
def test_owned_task_install_paths_are_data(tmp_path):
    m = helper()
    stub = r'''
function Get-ScheduledTask { return [pscustomobject]@{Actions=@([pscustomobject]@{Execute=$env:CW_PYTHON;Arguments=$env:CW_ARGUMENTS})} }
function Register-ScheduledTask { param($TaskPath,$TaskName,$Xml,[switch]$Force) $parsed=[xml]$Xml; if ($parsed.Task.Actions.Exec.Command -cne $env:CW_PYTHON) { throw 'Command changed' } }
function Start-ScheduledTask { Write-Output 'FAKE_START_OK' }
'''
    python = tmp_path/'quote & $(throw 1)'/'pythonw.exe'
    script = tmp_path/"space ' & 中文"/'background.py'
    home = tmp_path/'private data'
    env = dict(os.environ, CW_OPERATION='install-startup', CW_PYTHON=str(python),
               CW_ARGUMENTS=m.task_arguments(script, home), CW_XML=m.task_xml(python, script, home, 'S-1-5-21-123'))
    assert 'FAKE_START_OK' in m.powershell(stub + m.TASK_SCRIPT, env).stdout


def test_background_duplicate_is_success_and_logs_rotate(tmp_path, monkeypatch):
    helper()
    import background
    import steerwx.task_bridge as bridge
    monkeypatch.setenv('CODEX_WECHAT_HOME', str(tmp_path))
    monkeypatch.setenv('STEERWX_HOME', str(tmp_path))
    monkeypatch.setenv('STEERWX_CONFIG', str(tmp_path/'config.toml'))
    (tmp_path/'config.toml').write_text('[codex]')
    def duplicate():
        raise RuntimeError('SteerWX bridge is already running')
    monkeypatch.setattr(bridge, 'run_bridge', duplicate)
    assert background.main(['--home', str(tmp_path)]) == 0
    assert 'duplicate launch skipped' in (tmp_path/'logs/launcher.log').read_text('utf-8')
    handler = background.RotatingFileHandler(tmp_path/'logs/test.log', maxBytes=100, backupCount=3)
    logger = background.logging.getLogger('distribution-test')
    logger.setLevel(background.logging.INFO); logger.addHandler(handler)
    try:
        stream = background.LogStream(logger)
        for _ in range(10):
            stream.write('x'*80)
        stream.flush()
    finally:
        logger.removeHandler(handler); handler.close()
    assert (tmp_path/'logs/test.log.1').is_file()
    assert len(list((tmp_path/'logs').glob('test.log*'))) <= 4
