"""Natural conversation orchestration; model output never grants write approval."""
from __future__ import annotations

import re
from pathlib import Path

from steerwx.config import resolve_configured_project
from steerwx.natural_language import INTENT_SCHEMA, local_control, parse_intent, route_prompt
from steerwx.proposals import atomic_json
from steerwx.desktop_dialogue import with_desktop_context

HELP = ('直接告诉我需求，例如“看看项目结构”“帮我修改 README”。\n'
        '也可以说“进度怎么样”“取消当前任务”“把结果发给我”。\n'
        '修改会先生成差异，阅读后回复“确认修改”或“拒绝修改”。\n'
        '“有哪些项目”“切换到 项目名称”可选择桌面项目；“有哪些聊天”“读取聊天 1”可载入历史参考。\n'
        '运行测试或脚本会先展示具体命令，阅读后单独回复“确认执行”或“拒绝执行”。\n'
        '“开始新对话”可清除当前衔接和历史参考。')


class Dialogue:
    def __init__(self, service):
        self.service = service
        self.store = service.store

    @property
    def config(self):
        return self.service.config

    def context(self, owner):
        context = self.store.dialogue(owner)
        if not context['project'] and len(self.config.projects) == 1:
            context = self.store.select_project(owner, next(iter(self.config.projects)))
        return context

    def candidates(self, owner, project='', *, before=''):
        rows = self.store.prior_tasks(before, owner) if before else self.store.list(owner, 100)
        return [t for t in rows
                if t['kind'] not in {'attachment', 'control'}
                and (not project or t['project'] == project)]

    def handle(self, owner, source, text):
        text = text.strip()
        if len(text) > 16000:
            raise ValueError('任务文字过长')
        receipt = self.store.control(owner, source)
        if receipt:
            return self.control(owner, source, receipt['action'], receipt['target'])
        if self.service.desktop:
            self.service.desktop.refresh()
        context = self.context(owner)
        control = local_control(text)
        if control:
            return self.control(owner, source, *control)
        chat = re.fullmatch(r'(?:读取聊天|选择聊天|参考聊天|接着聊天)\s*[:：]?\s+(.+?)\s*[。！!]?$', text)
        if chat:
            return self.control(owner, source, 'chat', chat.group(1).strip())
        choice = re.fullmatch(r'(?:切换到|切换项目|选择项目)\s*[:：]?\s*(.+?)\s*[。！!]?$', text)
        project = (self.service.desktop.project_choice(text) if self.service.desktop else None) or (choice.group(1).strip() if choice else text)
        if project in self.config.projects:
            return self.control(owner, source, 'project', project)
        if text.lower().strip('。.!！') in {'好', '好的', 'ok', '同意', '继续', '可以'}:
            if self.store.pending_executions(owner, context['project']):
                return '尚未执行命令。请先阅读完整命令，再明确回复“确认执行”或“拒绝执行”。'
            if self.store.pending_proposals(owner, context['project']):
                return '尚未应用修改。请先阅读差异，再明确回复“确认修改”或“拒绝修改”。'
        project = context['project']
        if not project:
            names = '、'.join(self.config.projects)
            return ('请先选择项目：'+names+'。回复项目别名后，直接告诉我需求。') if names else '尚未配置项目，请先在电脑运行 setup。'
        root = resolve_configured_project(self.config, project)
        task = self.store.create(owner, source, project, str(root), 'natural', text,
                                 natural=True, generation=context['generation'],
                                 desktop_context=self.service.desktop.context_snapshot(owner, project, root, context['generation']) if self.service.desktop else None)
        return f'收到，正在处理【{task["project"]}】。完成后会回复；可以随时问“进度怎么样”。'

    def control(self, owner, source, action, target='', *, candidates=None, project=None):
        receipt = self.store.control(owner, source)
        if receipt and receipt['reply'] is not None:
            return receipt['reply']
        if receipt:
            action, target = receipt['action'], receipt['target']
        else:
            context = self.context(owner)
            project = context['project'] if project is None else project
            if action in {'approve', 'approve_execution', 'reject_execution', 'reject', 'cancel', 'status', 'result', 'file'}:
                if target:
                    task = self.store.get(target, owner)
                    if task is None or (candidates is not None and target not in {t['id'] for t in candidates}):
                        raise ValueError('找不到属于你的目标任务')
                else:
                    choices = self.candidates(owner, project) if candidates is None else candidates
                    if action in {'approve', 'reject'}:
                        choices = self.store.pending_proposals(owner, project) if candidates is None else [t for t in choices if t['state'] == 'awaiting_approval']
                        if action == 'approve':
                            eligible = [t for t in choices if self.store.preview_sent(t['id'], owner)]
                            if choices and not eligible:
                                reply = '修改预览尚未成功发出，暂不应用。请收到并阅读差异后，再发送“确认修改”。'
                                self.store.reserve_control(owner, source, action, '')
                                self.store.finish_control(owner, source, reply)
                                return reply
                            choices = eligible
                    elif action in {'approve_execution', 'reject_execution'}:
                        choices = self.store.pending_executions(owner, project) if candidates is None else [t for t in choices if t['state'] == 'awaiting_execution_approval']
                        if action == 'approve_execution':
                            eligible = [t for t in choices if self.store.execution_preview_ready(t['id'], owner)]
                            if choices and not eligible:
                                reply = '完整命令预览尚未成功发出，暂不执行。长命令的完整文件会自动发送；收到并阅读后再发送“确认执行”。'
                                self.store.reserve_control(owner, source, action, '')
                                self.store.finish_control(owner, source, reply)
                                return reply
                            choices = eligible
                    elif action == 'cancel':
                        choices = [t for t in choices if t['state'] in {'queued', 'running', 'cancel_requested', 'awaiting_approval', 'awaiting_execution_approval', 'execution_queued', 'executing'}]
                    if action in {'approve', 'approve_execution', 'reject_execution', 'reject', 'cancel'} and len(choices) > 1:
                        reply = '有多个可操作任务，请在这句话后加上要操作的任务编号：\n'+'\n'.join(t['id']+' '+t['project'] for t in choices)
                        self.store.reserve_control(owner, source, action, '')
                        self.store.finish_control(owner, source, reply)
                        return reply
                    target = choices[0]['id'] if choices else ''
            receipt = self.store.reserve_control(owner, source, action, target)
            action, target = receipt['action'], receipt['target']
        # target is now immutable, including an empty target. Never select again on replay.
        reply = self.perform(owner, source, action, target)
        self.store.finish_control(owner, source, reply)
        return reply

    def perform(self, owner, source, action, target):
        if action == 'help':
            return HELP
        if action in {'projects', 'chats', 'chat'}:
            desktop = self.service.desktop
            if not desktop:
                return '桌面项目接入尚未开启；请在本机配置 desktop_projects=true 后重启。'
            if action == 'projects':
                return desktop.list_projects()
            if action == 'chats':
                return desktop.list_chats(owner)
            return desktop.read_chat(owner, target)
        if action == 'tasks':
            tasks = self.candidates(owner)[:10]
            return '\n'.join(f'{t["project"]} {t["state"]} {t["id"]}' for t in tasks) or '暂无任务，直接告诉我你想做什么。'
        if action == 'project':
            resolve_configured_project(self.config, target)
            self.store.select_project(owner, target)
            return f'已选择项目【{target}】。现在可以直接告诉我需求。'
        if action == 'new_chat':
            self.store.select_project(owner, self.context(owner)['project'], reset=True)
            return '已开始新对话，后续消息不再续接之前的分析。已有任务和待审批修改仍保留。'
        task = self.store.get(target, owner) if target else None
        if task is None:
            return '没有可操作的目标任务；直接告诉我新的需求，或说“查看任务”。'
        if action == 'approve':
            if not self.store.preview_sent(task['id'], owner):
                return '修改预览尚未成功发出，暂不应用。请收到并阅读差异后，再发送“确认修改”。'
            if task.get('review_artifact'):
                self.store.artifact(task['review_artifact'], owner)
            return self.service._approve(task, owner)
        if action == 'approve_execution':
            from steerwx.execution_service import approve_execution
            return approve_execution(self.service, task, owner)
        if action == 'reject_execution':
            if task['kind'] != 'execute' or task['state'] != 'awaiting_execution_approval':
                return '没有可拒绝的待审批执行请求。'
            changed = self.store.cancel(task['id'], owner, reject=True)
            return '已拒绝执行。' if changed else '执行请求当前状态不可拒绝。'
        if action in {'cancel', 'reject'}:
            changed = self.store.cancel(task['id'], owner, reject=action == 'reject')
            return '已请求停止／拒绝任务。' if changed else '任务当前状态不可取消。'
        if action in {'status', 'result'}:
            return f'项目：{task["project"]}\n状态：{task["state"]}\n{task.get("summary", "正在处理")[:1400]}'
        if action == 'file':
            aid = task.get('review_artifact') or task.get('artifact_id')
            if not aid:
                return '这个任务的结果文件尚未就绪，完成后再说“把结果发给我”。'
            artifact = self.store.artifact(aid, owner)
            self.store.enqueue(owner, '', key=f'natural-file:{owner}:{source}', artifact=artifact['id'])
            return '结果文件已加入发送队列。'
        raise ValueError('不支持的对话操作')

    def prepare(self, task, directory, cancellation):
        """Route once in the durable worker, then reuse the established execution path."""
        context = self.store.dialogue(task['owner'])
        if context['generation'] != task['generation'] or context['project'] != task['project']:
            self.store.update(task['id'], state='failed', summary='排队期间项目或对话已切换，这条请求未执行。请在当前项目重新发送需求。')
            return None
        candidates = self.candidates(task['owner'], before=task['id'])
        # Bounded, owner-scoped metadata only; no credentials, paths or other users' history.
        visible = [{key: t.get(key) for key in ('id', 'project', 'kind', 'state')} |
                   ({'request': t['prompt'][:800], 'summary': t.get('summary', '')[:800]}
                    if t.get('generation') == task['generation'] and t['project'] == task['project']
                    and t['root'] == task['root'] else {})
                   for t in candidates[:20]]
        intent_dir = directory/'intent'; intent_dir.mkdir(parents=True, exist_ok=True)
        schema = intent_dir/'schema.json'; atomic_json(schema, INTENT_SCHEMA)
        result = self.service.runner(self.config, task['project'],
            route_prompt(task['prompt'], task['project'], list(self.config.projects), visible,
                         self.service.desktop.chat_choices(task['owner'], task['project']) if self.service.desktop else []), intent_dir,
            session_id=None, cancel_event=cancellation, output_schema=schema, timeout=120)
        if cancellation.is_set() or not result.ok:
            self.store.update(task['id'], state=('interrupted' if self.service.stop_event.is_set() else 'cancelled')
                              if cancellation.is_set() else result.state, summary=result.message[:700])
            return None
        intent = parse_intent(Path(result.result_path).read_text(encoding='utf8'))
        action, project, target = intent['action'], intent['project'] or task['project'], intent['target']
        root = resolve_configured_project(self.config, project)
        if project == task['project'] and str(root) != task['root']:
            raise ValueError('项目目录在处理中发生变化，请重新提交请求')
        if target and action != 'chat' and target not in {t['id'] for t in candidates[:20]}:
            raise ValueError('模型返回了未提供的任务编号')
        if action == 'chat' and (not self.service.desktop or target not in {t['id'] for t in self.service.desktop.chat_choices(task['owner'], project)}):
            raise ValueError('模型返回了未提供的聊天编号，请先说“有哪些聊天”')
        if action in {'analyze', 'write', 'execute'}:
            generation = task['generation']
            with self.service.input_lock:
                if self.store.dialogue(task['owner']) != context or context['generation'] != task['generation']:
                    raise ValueError('当前对话已变化，请重新提交请求')
            if project != task['project']:
                with self.service.input_lock:
                    if self.store.dialogue(task['owner']) != context or context['generation'] != task['generation']:
                        raise ValueError('当前项目已变化，请重新提交请求')
                    generation = self.store.select_project(task['owner'], project)['generation']
            self.store.retarget(task['id'], task['owner'], project, str(root), action, generation=generation)
            task = self.store.get(task['id'])
            if project != context['project']:
                task['desktop_context'] = None
                self.store.update(task['id'], desktop_context=None)
            if action == 'execute':
                task['prompt'] = with_desktop_context(task['prompt'], task.get('desktop_context'))
                task['session_id'] = None
                return task
            prior = next((t for t in self.candidates(task['owner'], project, before=task['id'])
                          if t['kind'] in {'analyze', 'write'} and t['state'] in {'completed', 'awaiting_approval'}
                          and t.get('natural') and (t['id'] == target if target else t.get('generation') == generation)
                          and t['root'] == str(root) and t.get('session_id')), None)
            if target and prior is None:
                raise ValueError('指定任务没有可续接的本入口只读会话')
            if prior:
                task['session_id'] = prior['session_id']
                task['prompt'] = ('入口状态：上轮任务状态为 '+prior['state']+'。awaiting_approval 表示仅生成提案，尚未写入。'
                                  '仅以当前磁盘内容为准；任何新修改仍需先生成待审批提案。\n用户原话：\n'+task['prompt'])
            task['prompt'] = with_desktop_context(task['prompt'], task.get('desktop_context'))
            return task
        with self.service.input_lock:
            if cancellation.is_set():
                self.store.update(task['id'], state='cancelled', summary='任务已取消。')
                return None
            if action in {'project', 'new_chat', 'chats', 'chat'} and (self.store.dialogue(task['owner']) != context or context['generation'] != task['generation']):
                raise ValueError('当前对话已变化，请重新提交请求')
            reply = intent['reply'] if action == 'clarify' else self.control(
                task['owner'], 'route:'+task['source'], action, project if action == 'project' else target,
                candidates=[t for t in candidates[:20] if t['project'] == project or t['id'] == target], project=project)
            self.store.update(task['id'], kind='control', state='completed', summary=reply)
        return None

    def notification(self, task):
        if task['kind'] == 'control':
            return task.get('summary', '')
        text = f'【{task["project"]}】{task["state"]}\n{task.get("summary", "")[:1400]}'
        if task['state'] == 'awaiting_approval':
            try:
                review = self.store.artifact(task['review_artifact'], task['owner'])
                preview = Path(review['path']).read_text(encoding='utf8')
                text += '\n\n差异预览（过长内容已截断，完整内容请索取文件）：\n'+preview[:1200]
            except (ValueError, OSError):
                text += '\n差异文件暂不可用，请在电脑检查任务记录。'
            text += '\n\n阅读后回复“确认修改”或“拒绝修改”。15 分钟内有效。'
        if task['state'] == 'awaiting_execution_approval':
            try:
                review = self.store.artifact(task['review_artifact'], task['owner'])
                preview = Path(review['path']).read_text(encoding='utf8')
                text += '\n\n命令预览：\n'+preview[:1600]
                if len(preview) > 1600:
                    text += '\n预览已截断，请先说“把结果发给我”核对完整命令。'
            except (ValueError, OSError):
                text += '\n命令文件暂不可用，请在电脑检查任务记录。'
            text += '\n\n核对后单独回复“确认执行”或“拒绝执行”。15 分钟内有效；执行可能修改文件或访问网络。'
        if task.get('review_artifact') or task.get('artifact_id'):
            text += '\n回复“把结果发给我”获取完整文件。'
        return text
