"""Authenticated command handling and one durable Codex worker."""
from __future__ import annotations

import hashlib
import json
import threading
import time
from pathlib import Path
from dataclasses import replace

from steerwx.adapters.codex_runner import run_task
from steerwx.config import resolve_configured_project
from steerwx.proposals import SCHEMA, apply_proposal, atomic_json, freeze, snapshot
from steerwx.dialogue import Dialogue


class TaskService:
    def __init__(self, store, config, runner=run_task, *, desktop_catalog=None, command_runner=None):
        self.store, self.config, self.runner = store, config, runner
        self.stop_event = threading.Event()
        self.worker = None
        self.input_lock = threading.RLock()
        self.desktop = None
        if desktop_catalog is not None or config.desktop_projects:
            from steerwx.desktop_dialogue import DesktopAccess
            if desktop_catalog is None:
                from steerwx.desktop_catalog import DesktopCatalog
                desktop_catalog = DesktopCatalog(config.codex_home)
            self.desktop = DesktopAccess(self, desktop_catalog)
        self.command_runner = command_runner
        self.dialogue = Dialogue(self)

    def start(self):
        self.store.recover()
        self.worker = threading.Thread(target=self._loop, name='steerwx-tasks', daemon=True)
        self.worker.start()

    def stop(self):
        self.stop_event.set()
        if self.worker:
            self.worker.join(timeout=15)

    def _loop(self):
        while not self.stop_event.is_set():
            if not self.work_once():
                self.stop_event.wait(.25)

    def handle(self, owner, source, text):
        parts = text.strip().split(maxsplit=2)
        if not parts:
            return None
        cmd = parts[0].lower()
        known = {'/codex','/write','/resume','/tasks','/status','/result','/cancel','/approve','/reject','/file'}
        if cmd not in known and text.strip().startswith('/'):
            return None
        try:
            with self.input_lock:
                reply = self._command(owner, source, cmd, parts) if cmd in known else self.dialogue.handle(owner, source, text)
        except (ValueError, KeyError, OSError) as exc:
            reply = f'操作未执行：{exc}'
        self.store.enqueue(owner, reply, key=f'command:{owner}:{source}')
        return reply

    def _command(self, owner, source, cmd, parts):
        if cmd in {'/codex','/write'}:
            if len(parts) != 3:
                return f'用法：{cmd} <project> <task>'
            if len(parts[2]) > 16000:
                raise ValueError('任务文字过长')
            root = resolve_configured_project(self.config, parts[1])
            t = self.store.create(owner, source, parts[1], str(root), 'write' if cmd == '/write' else 'analyze', parts[2])
            return f'任务已排队：{t["id"]}\n项目：{t["project"]}\n模式：{"先生成补丁，审批后应用" if cmd == "/write" else "只读分析"}'
        if cmd == '/tasks':
            return '\n'.join(f'{t["id"]} {t["state"]} {t["project"]}' for t in self.store.list(owner)) or '暂无任务'
        if len(parts) < 2:
            return f'用法：{cmd} <ID>'
        if cmd == '/file':
            artifact = self.store.artifact(parts[1], owner)
            self.store.enqueue(owner, '', key=f'file:{owner}:{source}', artifact=artifact['id'])
            return '文件已加入发送队列'
        t = self.store.get(parts[1], owner)
        if t is None:
            return '找不到属于你的任务，请用 /tasks 查看'
        if cmd == '/resume':
            if len(parts) == 3 and len(parts[2]) > 16000:
                raise ValueError('任务文字过长')
            if len(parts) != 3 or t['kind'] != 'analyze' or t['state'] != 'completed' or not t.get('session_id'):
                return '只能续接本入口已完成的只读任务：/resume <任务ID> <后续问题>'
            root = resolve_configured_project(self.config, t['project'])
            if str(root) != t['root']:
                raise ValueError('项目目录已变化')
            new = self.store.create(owner, source, t['project'], t['root'], 'analyze', parts[2], session_id=t['session_id'])
            return f'续接任务已排队：{new["id"]}'
        if cmd == '/status':
            return f'{t["id"]}\n项目：{t["project"]}\n状态：{t["state"]}\n{t.get("summary", "")[:600]}'
        if cmd == '/result':
            aid = t.get('review_artifact') or t.get('artifact_id')
            return f'状态：{t["state"]}\n{t.get("summary", "尚无结果")[:600]}' + (f'\n完整文件：/file {aid}' if aid else '')
        if cmd in {'/cancel','/reject'}:
            changed = self.store.cancel(t['id'], owner, reject=cmd == '/reject')
            return '已请求停止／拒绝任务' if changed else '任务当前状态不可取消'
        if cmd == '/approve':
            return self._approve(t, owner)
        return '未知命令'

    def _approve(self, t, owner):
        if not self.store.begin_approval(t['id'], owner):
            return '审批不存在、已使用或已过期'
        directory = self.store.home/'tasks'/t['id']
        try:
            root = resolve_configured_project(self.config, t['project'])
            if str(root) != t['root']:
                raise ValueError('项目目录已变化')
            raw = (directory/'proposal.json').read_bytes()
            if hashlib.sha256(raw).hexdigest() != t['proposal_hash']:
                raise ValueError('审批内容已变化')
            proposal = json.loads(raw)
            apply_proposal(root, proposal, directory/'application')
            self.store.update(t['id'], state='completed', summary='批准的补丁已应用；备份与记录保存在本机任务目录。')
            return '批准的补丁已应用。请在 VS Code 查看文件变化。'
        except (ValueError, KeyError, OSError) as exc:
            journal = directory/'application'/'apply.json'
            state = 'failed'
            if journal.exists():
                state = json.loads(journal.read_text(encoding='utf8')).get('state', 'failed')
                if state not in {'partial','failed'}:
                    state = 'interrupted'
            self.store.update(t['id'], state=state, summary=f'应用停止：{exc}')
            return f'补丁未完成应用：{exc}。请检查任务记录。'

    def work_once(self):
        t = self.store.claim()
        if t is None:
            return False
        directory = self.store.home/'tasks'/t['id']
        directory.mkdir(parents=True, exist_ok=True)
        service = self
        executing = t['state'] == 'executing'
        class Cancellation:
            def is_set(self):
                row = service.store.get(t['id'])
                return service.stop_event.is_set() or row['state'] == 'cancel_requested'
        try:
            root = resolve_configured_project(self.config, t['project'])
            if str(root) != t['root']:
                raise ValueError('项目目录已变化')
            if executing:
                from steerwx.execution_service import execute_approved
                execute_approved(self, t, directory, Cancellation())
                current = self.store.get(t['id'])
                self.store.enqueue(t['owner'], self.dialogue.notification(current), key=f'executed:{t["id"]}')
                return True
            if t['kind'] == 'natural':
                routed = self.dialogue.prepare(t, directory, Cancellation())
                if routed is None:
                    current = self.store.get(t['id'])
                    self.store.enqueue(t['owner'], self.dialogue.notification(current), key=f'finished:{t["id"]}')
                    return True
                t = routed
                root = resolve_configured_project(self.config, t['project'])
            prompt, before, schema_path = t['prompt'], None, None
            if str(root) != t['root']:
                raise ValueError('项目目录已变化，请重新提交请求')
            task_config = replace(self.config, projects={t['project']: Path(t['root'])})
            if t['kind'] == 'execute':
                from steerwx.execution import COMMAND_SCHEMA
                from steerwx.execution_service import planning_prompt
                schema_path = directory/'command-schema.json'
                atomic_json(schema_path, COMMAND_SCHEMA)
                prompt = planning_prompt(prompt)
            if t['kind'] == 'write':
                before = snapshot(root)
                atomic_json(directory/'snapshot.json', before)
                schema_path = directory/'schema.json'
                atomic_json(schema_path, SCHEMA)
                prompt = ('Return a JSON object with changes: an array of {path, content}. '
                          'Each content is the COMPLETE replacement UTF-8 text. Do not execute write commands. '
                          'Use paths relative to this project. No deletes, renames, binary files or new directories. '
                          'Maximum 20 files, 256 KiB each, 1 MiB total. Changes will be reviewed by the owner.\n'
                          'Known editable files: '+json.dumps(sorted(before), ensure_ascii=False)+'\nUser request:\n'+prompt)
            result = self.runner(task_config, t['project'], prompt, directory,
                                 session_id=t.get('session_id'), cancel_event=Cancellation(), output_schema=schema_path)
            fields = {'state':result.state, 'summary':result.message[:700], 'session_id':result.session_id, 'returncode':result.returncode}
            if result.result_path and Path(result.result_path).is_file():
                fields['artifact_id'] = self.store.register_artifact(t['id'], t['owner'], result.result_path)
            if Cancellation().is_set():
                fields['state'] = 'interrupted' if self.stop_event.is_set() else 'cancelled'
            elif result.ok and t['kind'] == 'write':
                proposal = freeze(root, before, json.loads(Path(result.result_path).read_text(encoding='utf8')))
                atomic_json(directory/'proposal.json', proposal)
                review = '# 待审批文件修改\n\n任务：'+t['id']+'\n\n'
                for change in proposal['changes']:
                    review += f'## {change["path"]}\n\n原始哈希：{change["before"]}\n新哈希：{change["after"]}\n\n```diff\n{change["diff"]}\n```\n\n'
                review_path = directory/'review.md'; review_path.write_bytes(review.encode('utf8'))
                fields.update(state='awaiting_approval', expires=time.time()+900,
                              proposal_hash=hashlib.sha256((directory/'proposal.json').read_bytes()).hexdigest(),
                              review_artifact=self.store.register_artifact(t['id'], t['owner'], review_path),
                              summary='等待审批；15分钟内有效。文件：'+', '.join(c['path'] for c in proposal['changes']))
            elif result.ok and t['kind'] == 'execute':
                from steerwx.execution_service import freeze_execution
                fields.update(freeze_execution(self, t, directory, result))
            self.store.update(t['id'], **fields)
        except Exception as exc:
            (directory/'failure.txt').write_text(f'{type(exc).__name__}: {exc}', encoding='utf8')
            self.store.update(t['id'], state='failed', summary=f'任务失败：{type(exc).__name__}；详情在本机任务目录')
        current = self.store.get(t['id'])
        text = f'任务 {t["id"]}\n状态：{current["state"]}\n{current.get("summary", "")[:450]}'
        aid = current.get('review_artifact') or current.get('artifact_id')
        if aid:
            text += f'\n完整文件：/file {aid}'
        if current['state'] == 'awaiting_approval':
            text += f'\n阅读修改后：/approve {t["id"]}\n拒绝：/reject {t["id"]}'
        if current.get('natural'):
            text = self.dialogue.notification(current)
        self.store.enqueue(t['owner'], text, key=f'{"executed" if executing else "finished"}:{t["id"]}')
        if current['state'] == 'awaiting_execution_approval' and current.get('execution_preview_truncated'):
            self.store.enqueue(t['owner'], '完整待执行命令，请阅读后再确认。',
                               key=f'command-review:{t["id"]}', artifact=current['review_artifact'])
        return True
