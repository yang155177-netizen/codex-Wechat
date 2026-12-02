"""Portable Windows entry point. All state belongs to the current user."""
from __future__ import annotations

import argparse
import base64
from datetime import datetime, timedelta
import json
import os
from pathlib import Path
import subprocess
import struct
import sys
import xml.etree.ElementTree as ET
import zlib

TASK_NAME = 'codex-Wechat-Bridge'


def private_home():
    override = os.environ.get('CODEX_WECHAT_HOME')
    if override:
        return Path(override).expanduser().resolve()
    base = os.environ.get('LOCALAPPDATA')
    if not base:
        raise ValueError('LOCALAPPDATA is unavailable; set CODEX_WECHAT_HOME to a private directory.')
    return (Path(base) / 'codex-Wechat').resolve()


def prepare_environment():
    home = private_home()
    os.environ['STEERWX_HOME'] = str(home)
    os.environ['STEERWX_CONFIG'] = str(home / 'config.toml')
    # Ignore inherited legacy overrides; these changes affect only this process.
    for name in ('STEERWX_CODEX', 'CLAWBRIDGE_CODEX', 'STEERWX_CODE_ROOT',
                 'CLAWBRIDGE_CODE_ROOT', 'STEERWX_CHAT_PROFILE', 'CLAWBRIDGE_CHAT_PROFILE'):
        os.environ.pop(name, None)
    return home


def find_codex(explicit=None, *, environ=None, user_home=None):
    env = os.environ if environ is None else environ
    user = Path.home() if user_home is None else Path(user_home)
    if explicit:
        candidate = Path(explicit).expanduser().resolve()
        if candidate.suffix.lower() != '.exe' or not candidate.is_file():
            raise ValueError('--codex must point to an existing native codex.exe, not a .cmd/.bat wrapper.')
        return candidate
    roots = [Path(p.strip('"')) for p in env.get('PATH', '').split(os.pathsep) if p]
    roots += [user/'.codex', user/'.codex/bin', user/'.codex/.sandbox-bin', user/'.sandbox-bin']
    if env.get('APPDATA'):
        roots.append(Path(env['APPDATA'])/'npm')
    for root in roots:
        direct = root/'codex.exe'
        if direct.is_file():
            return direct.resolve()
        for pattern in ('node_modules/@openai/codex/vendor/*/codex/codex.exe',
                        'node_modules/@openai/codex/node_modules/@openai/codex-*/vendor/*/codex/codex.exe',
                        'node_modules/@openai/codex-*/vendor/*/codex/codex.exe'):
            for native in sorted(root.glob(pattern)):
                if native.is_file():
                    return native.resolve()
    raise ValueError('Native codex.exe was not found. Install Codex CLI or supply --codex "C:\\path\\codex.exe".')


def setup(project, name='demo', codex=None, model=None):
    project = Path(project).expanduser().resolve()
    if not project.is_dir():
        raise ValueError(f'Project must be an existing directory: {project}')
    if not name.strip():
        raise ValueError('Project name cannot be empty.')
    home = private_home(); config = home/'config.toml'
    if config.exists():
        raise FileExistsError(f'Config already exists; preserved without changes. Edit it directly: {config}')
    executable = find_codex(codex)
    q = lambda value: json.dumps(str(value), ensure_ascii=False)
    content = ('[paths]\ncode_root = ' + q(project.parent) + '\n\n[codex]\nexecutable = ' + q(executable)
               + '\nisolated_config = true\nhttp_only = true\ndesktop_projects = true\n')
    if model:
        content += 'model = ' + q(model) + '\n'
    content += '\n[projects.' + q(name) + ']\nroot = ' + q(project) + '\n'
    home.mkdir(parents=True, exist_ok=True)
    with config.open('x', encoding='utf-8') as stream:
        stream.write(content)
    return config


def open_image(path):
    if os.name == 'nt':
        os.startfile(str(path))


def login():
    from steerwx import cli
    import qrcode
    directory = private_home()/'runtime'; directory.mkdir(parents=True, exist_ok=True)
    target = directory/'login-qr.png'
    original = cli._print_qr
    def show(value):
        qr = qrcode.QRCode(border=4)
        qr.add_data(value); qr.make(fit=True)
        # Standard-library PNG encoder: no optional Pillow/PyPNG dependency.
        matrix = qr.get_matrix(); scale = 8; size = len(matrix)*scale
        rows = b''.join((b'\x00' + bytes(0 if cell else 255 for cell in row for _ in range(scale)))*scale
                        for row in matrix)
        def chunk(kind, data):
            return struct.pack('!I', len(data)) + kind + data + struct.pack('!I', zlib.crc32(kind+data))
        target.write_bytes(b'\x89PNG\r\n\x1a\n' + chunk(b'IHDR', struct.pack('!2I5B', size, size, 8, 0, 0, 0, 0))
                           + chunk(b'IDAT', zlib.compress(rows)) + chunk(b'IEND', b''))
        print(f'Scan the QR image with WeChat: {target}')
        try:
            open_image(target)
        except OSError:
            print('Open the PNG above manually to scan it.')
    cli._print_qr = show
    try:
        return cli._login()
    finally:
        cli._print_qr = original
        target.unlink(missing_ok=True)


def task_arguments(script, home):
    return subprocess.list2cmdline([str(script), '--home', str(home)])


def task_xml(python, script, home, sid):
    ns = 'http://schemas.microsoft.com/windows/2004/02/mit/task'
    ET.register_namespace('', ns)
    def add(parent, tag, value=None, **attrs):
        child = ET.SubElement(parent, '{'+ns+'}'+tag, attrs)
        if value is not None:
            child.text = str(value)
        return child
    root = ET.Element('{'+ns+'}Task', version='1.2')
    triggers = add(root, 'Triggers')
    logon = add(triggers, 'LogonTrigger'); add(logon, 'Enabled', 'true'); add(logon, 'UserId', sid)
    timer = add(triggers, 'TimeTrigger')
    repeat = add(timer, 'Repetition'); add(repeat, 'Interval', 'PT1M'); add(repeat, 'StopAtDurationEnd', 'false')
    add(timer, 'StartBoundary', (datetime.now()+timedelta(minutes=1)).isoformat(timespec='seconds'))
    add(timer, 'Enabled', 'true')
    principals = add(root, 'Principals'); principal = add(principals, 'Principal', id='Author')
    add(principal, 'UserId', sid); add(principal, 'LogonType', 'InteractiveToken'); add(principal, 'RunLevel', 'LeastPrivilege')
    settings = add(root, 'Settings')
    for key, value in {'MultipleInstancesPolicy':'IgnoreNew', 'DisallowStartIfOnBatteries':'false',
                       'StopIfGoingOnBatteries':'false', 'StartWhenAvailable':'true',
                       'Enabled':'true', 'ExecutionTimeLimit':'PT0S'}.items():
        add(settings, key, value)
    actions = add(root, 'Actions', Context='Author'); action = add(actions, 'Exec')
    add(action, 'Command', python); add(action, 'Arguments', task_arguments(script, home))
    add(action, 'WorkingDirectory', Path(script).parent.parent)
    return ET.tostring(root, encoding='unicode')


# All variable values travel as environment data, never PowerShell source.
TASK_SCRIPT = r'''
$ErrorActionPreference = 'Stop'
$name = 'codex-Wechat-Bridge'
$existing = Get-ScheduledTask -TaskPath '\' -TaskName $name -ErrorAction SilentlyContinue
if ($existing) {
    if ($existing.Actions.Count -ne 1 -or
        $existing.Actions[0].Execute -ine $env:CW_PYTHON -or
        $existing.Actions[0].Arguments -cne $env:CW_ARGUMENTS) {
        throw 'Refusing to modify an unrelated scheduled task with this name.'
    }
}
switch ($env:CW_OPERATION) {
    'install-startup' {
        Register-ScheduledTask -TaskPath '\' -TaskName $name -Xml $env:CW_XML -Force | Out-Null
        Start-ScheduledTask -TaskPath '\' -TaskName $name
        Write-Output 'Startup enabled; background bridge started.'
    }
    'disable-startup' {
        if ($existing) { Disable-ScheduledTask -TaskPath '\' -TaskName $name | Out-Null }
        Write-Output 'Future launches disabled. Any running bridge and active tasks remain running.'
    }
    'remove-startup' {
        if ($existing) {
            Disable-ScheduledTask -TaskPath '\' -TaskName $name | Out-Null
            Unregister-ScheduledTask -TaskPath '\' -TaskName $name -Confirm:$false
        }
        Write-Output 'Startup removed. Any running bridge and active tasks remain running.'
    }
    'status' {
        if ($existing) { $existing | Select-Object TaskName,State | Format-Table -AutoSize }
        else { Write-Output 'Startup is not installed.' }
    }
}
'''


def powershell(source, env=None):
    encoded = base64.b64encode(source.encode('utf-16le')).decode('ascii')
    return subprocess.run(['powershell.exe', '-NoProfile', '-NonInteractive', '-EncodedCommand', encoded],
                          env=env, check=True, capture_output=True, text=True,
                          creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0))


def startup(operation):
    if os.name != 'nt':
        raise ValueError('Scheduled startup requires Windows.')
    home = private_home()
    script = Path(__file__).with_name('background.py').resolve()
    python = Path(sys.executable).with_name('pythonw.exe')
    if not python.is_file():
        raise ValueError('pythonw.exe is missing; use the project Windows virtual environment.')
    env = dict(os.environ, CW_OPERATION=operation, CW_PYTHON=str(python),
               CW_ARGUMENTS=task_arguments(script, home))
    if operation == 'install-startup':
        if not (home/'config.toml').is_file():
            raise ValueError('Run setup and login before installing startup.')
        sid = powershell('[Security.Principal.WindowsIdentity]::GetCurrent().User.Value').stdout.strip()
        env['CW_XML'] = task_xml(python, script, home, sid)
    print(powershell(TASK_SCRIPT, env).stdout.strip())


def main(argv=None):
    parser = argparse.ArgumentParser(description='codex-Wechat private Windows setup and launcher')
    sub = parser.add_subparsers(dest='command', required=True)
    install = sub.add_parser('setup')
    install.add_argument('--project', required=True); install.add_argument('--name', default='demo')
    install.add_argument('--codex'); install.add_argument('--model')
    for command in ('login', 'run', 'status', 'install-startup', 'disable-startup', 'remove-startup'):
        description = ('Disable future automatic launches; leave the current bridge and active work running.'
                       if command in ('disable-startup', 'remove-startup') else None)
        sub.add_parser(command, description=description, help=description)
    args = parser.parse_args(argv)
    try:
        home = prepare_environment()
        if args.command == 'setup':
            print(f'Created private configuration: {setup(args.project, args.name, args.codex, args.model)}')
        elif args.command == 'login':
            return login()
        elif args.command == 'run':
            if not (home/'config.toml').is_file():
                raise ValueError('Run setup first.')
            from steerwx.task_bridge import run_bridge
            return run_bridge() or 0
        elif args.command == 'status':
            print(f'Private data: {home}\nConfiguration: {"present" if (home/"config.toml").is_file() else "missing"}\nLogs: {home/"logs"}')
            startup('status')
        else:
            startup(args.command)
        return 0
    except (ValueError, OSError, RuntimeError, subprocess.CalledProcessError) as exc:
        detail = exc.stderr if isinstance(exc, subprocess.CalledProcessError) else str(exc)
        print(f'Cannot complete: {detail}', file=sys.stderr)
        return 2


if __name__ == '__main__':
    raise SystemExit(main())
