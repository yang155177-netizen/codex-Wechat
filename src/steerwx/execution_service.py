"""Specific-operation approval orchestration, separate from file-patch approval."""
from pathlib import Path
import hashlib
import json
import time
import shutil
import sys

from steerwx.config import resolve_configured_project
from steerwx.proposals import atomic_json


def planning_prompt(prompt):
    programs = {'bridge_python': sys.executable}
    for name in ('git', 'node', 'pwsh', 'powershell'):
        candidate = shutil.which(name)
        if candidate and Path(candidate).suffix.lower() not in {'.cmd', '.bat', '.ps1'}:
            programs[name] = str(Path(candidate).resolve())
    return ('用户请求运行程序。现在只能只读检查项目并生成一个待审批命令，绝不能执行该命令或修改文件。'
            '返回符合 schema 的 JSON：program 是可执行程序，args 是字面参数数组，description 说明用途和副作用，'
            'timeout_seconds 是最长运行秒数（1 到 900）。一次只提出一个命令；不要使用提权。'
            '程序路径必须可解析；Windows 下优先原生 .exe，可用明确解释器运行脚本；不要把 .cmd/.bat/.ps1 当 program。'
            '不能将单纯代码修改请求扩大为执行命令。以下程序路径仅供参考；项目有自己的虚拟环境时优先采用它，'
            '不要假设桥接器 Python 已安装项目依赖。优先输出明确的可执行文件绝对路径。\nAVAILABLE_PROGRAMS_JSON:\n'
            +json.dumps(programs, ensure_ascii=False)+'\n用户原话：\n'+prompt)


def freeze_execution(service, task, directory, result):
    from steerwx.execution import freeze_command, command_preview
    root = resolve_configured_project(service.config, task['project'])
    if str(root) != task['root']:
        raise ValueError('项目目录已变化，请重新提出执行请求')
    plan = freeze_command(root, json.loads(Path(result.result_path).read_text(encoding='utf8')))
    path = directory/'command.json'
    atomic_json(path, plan)
    preview = directory/'command-review.md'
    preview_text = command_preview(plan)
    preview.write_text(preview_text, encoding='utf8')
    return dict(state='awaiting_execution_approval', expires=time.time()+900,
                execution_hash=hashlib.sha256(path.read_bytes()).hexdigest(),
                execution_preview_truncated=len(preview_text) > 1600,
                review_artifact=service.store.register_artifact(task['id'], task['owner'], preview),
                summary='等待执行审批；15 分钟内有效。请核对程序、全部参数和工作目录。执行可能修改文件或访问网络。')


def load_frozen_command(service, task):
    from steerwx.execution import validate_command
    root = resolve_configured_project(service.config, task['project'])
    if str(root) != task['root']:
        raise ValueError('项目目录已变化，请重新提出执行请求')
    path = service.store.home/'tasks'/task['id']/'command.json'
    raw = path.read_bytes()
    if len(raw) > 1024*1024 or hashlib.sha256(raw).hexdigest() != task.get('execution_hash'):
        raise ValueError('待执行命令已变化，请重新提出请求')
    plan = json.loads(raw)
    validate_command(root, plan)
    return plan


def approve_execution(service, task, owner):
    if task['kind'] != 'execute' or task['state'] != 'awaiting_execution_approval':
        return '没有可批准的执行请求；“确认执行”只批准命令，不批准文件补丁。'
    if not service.store.execution_preview_ready(task['id'], owner):
        return '完整命令预览尚未成功发出，暂不执行。请收到并阅读完整命令后再回复“确认执行”。'
    service.store.artifact(task['review_artifact'], owner)
    load_frozen_command(service, task)
    if not service.store.begin_execution_approval(task['id'], owner):
        return '执行审批不存在、已使用或已过期。'
    return '已批准这条具体命令，加入执行队列。可以说“取消当前任务”，完成后会回复结果。'


def execute_approved(service, task, directory, cancellation):
    from steerwx.execution import run_command
    plan = load_frozen_command(service, task)
    result = (service.command_runner or run_command)(plan, directory, cancel_event=cancellation)
    fields = dict(state=result.state, summary=result.message[:1400], returncode=result.returncode,
                  session_id=None, review_artifact=None)
    if result.result_path and Path(result.result_path).is_file():
        fields['artifact_id'] = service.store.register_artifact(task['id'], task['owner'], result.result_path)
    if cancellation.is_set():
        fields['state'] = 'interrupted' if service.stop_event.is_set() else 'cancelled'
    service.store.update(task['id'], **fields)
