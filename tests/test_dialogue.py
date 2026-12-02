import json
from dataclasses import replace
from types import SimpleNamespace

import pytest

from test_task_service import setup_service
from steerwx.task_service import TaskService
from steerwx.tasks import TaskStore

SID = '12345678-1234-4234-8234-123456789abc'


def conversation(tmp_path, action='analyze', *, target='', project='demo'):
    service, store, root = setup_service(tmp_path)
    calls = []
    intent = dict(action=action, target=target, project=project, reply='请说明要操作哪一个任务。')
    def runner(config, name, prompt, directory, **kwargs):
        calls.append((name, prompt, directory.name, kwargs))
        directory.mkdir(parents=True, exist_ok=True)
        if directory.name == 'intent':
            content = json.dumps(intent, ensure_ascii=False)
        elif kwargs.get('output_schema'):
            content = json.dumps({'changes': [{'path': 'a.txt', 'content': 'new'}]})
        else:
            content = '这是项目的分析结果。'
        path = directory/'result.md'; path.write_text(content, encoding='utf8')
        return SimpleNamespace(ok=True, state='completed', message=content, session_id=SID, returncode=0, result_path=path)
    return TaskService(store, service.config, runner), store, root, calls, intent


def sent_preview(store, task):
    store.sent('finished:'+task['id'])


def test_raw_language_reaches_codex_and_queued_followup_resumes(tmp_path):
    svc, store, root, calls, _ = conversation(tmp_path)
    assert '收到' in svc.handle('u', 'one', '请看看项目结构')
    svc.handle('u', 'two', '刚才提到的部分再详细讲讲')
    assert len(store.list('u')) == 2
    assert svc.work_once() and svc.work_once()
    execution = [call for call in calls if call[2] != 'intent']
    assert execution[0][1] == '请看看项目结构'
    assert execution[0][3]['session_id'] is None
    assert execution[1][3]['session_id'] == SID
    assert all(t['state'] == 'completed' for t in store.list('u'))
    assert all('这是项目' in t['summary'] for t in store.list('u'))


def test_natural_write_requires_sent_preview_and_replay_never_approves_next(tmp_path):
    svc, store, root, calls, _ = conversation(tmp_path, 'write')
    svc.handle('u', 'one', '把 a.txt 改为 new'); svc.work_once()
    first = store.list('u')[0]
    assert first['state'] == 'awaiting_approval'
    assert (root/'a.txt').read_text() == 'old'
    svc.handle('u', 'early', '确认修改')
    assert (root/'a.txt').read_text() == 'old'
    sent_preview(store, first)
    svc.handle('u', 'confirm', '确认修改')
    assert (root/'a.txt').read_text() == 'new'
    (root/'a.txt').write_text('another version')
    svc.handle('u', 'two', '再改一次'); svc.work_once()
    second = store.list('u')[0]; sent_preview(store, second)
    # Both completed receipts and a crash after reservation must bind the original target.
    svc.handle('u', 'confirm', '确认修改')
    store.reserve_control('u', 'reserved', 'approve', first['id'])
    svc.handle('u', 'reserved', '确认修改')
    assert store.get(second['id'])['state'] == 'awaiting_approval'
    assert (root/'a.txt').read_text() == 'another version'


def test_simple_controls_need_no_model_and_file_is_owned(tmp_path):
    svc, store, root, calls, _ = conversation(tmp_path)
    svc.handle('u', 'one', '看看项目'); svc.work_once()
    count = len(calls)
    assert 'completed' in svc.handle('u', 'state', '进度怎么样')
    assert '发送' in svc.handle('u', 'file', '把结果发给我')
    assert len(calls) == count
    aid = store.list('u')[0]['artifact_id']
    assert any(row['artifact'] == aid for row in store.outbound('u'))
    svc.handle('other', 'file', '把结果发给我')
    assert not any(row['artifact'] for row in store.outbound('other'))


def test_cancel_is_immediate_and_reject_does_not_apply(tmp_path):
    svc, store, root, calls, _ = conversation(tmp_path, 'write')
    svc.handle('u', 'one', '先看看代码')
    svc.handle('u', 'stop', '取消当前任务')
    assert store.list('u')[0]['state'] == 'cancelled' and not calls
    svc.handle('u', 'two', '修改文件'); svc.work_once()
    svc.handle('u', 'reject', '拒绝修改')
    assert store.list('u')[0]['state'] == 'rejected'
    assert (root/'a.txt').read_text() == 'old'


def test_multiple_projects_require_choice_and_restart_remembers(tmp_path):
    svc, store, root, calls, _ = conversation(tmp_path)
    other = tmp_path/'other'; other.mkdir()
    svc.config = replace(svc.config, projects={'demo': root, 'other': other})
    reply = svc.handle('u', 'one', '查看项目')
    assert 'demo' in reply and 'other' in reply and not store.list('u')
    svc.handle('u', 'choose', 'demo')
    restarted = TaskService(TaskStore(store.home), svc.config, svc.runner)
    restarted.handle('u', 'two', '现在看看')
    assert store.list('u')[0]['project'] == 'demo'


def test_new_chat_breaks_session_continuity(tmp_path):
    svc, store, root, calls, _ = conversation(tmp_path)
    svc.handle('u', 'one', '看代码'); svc.work_once()
    svc.handle('u', 'reset', '开始新对话')
    svc.handle('u', 'two', '重新看看'); svc.work_once()
    assert calls[-1][3]['session_id'] is None


def test_new_chat_does_not_send_old_conversation_text_to_router(tmp_path):
    svc, store, root, calls, intent = conversation(tmp_path)
    svc.handle('u', 'one', 'old-topic-marker'); svc.work_once()
    svc.handle('u', 'reset', '开始新对话')
    svc.handle('u', 'two', '新问题'); svc.work_once()
    assert 'old-topic-marker' not in calls[-2][1]


def test_explicit_followup_uses_named_owned_session(tmp_path):
    svc, store, root, calls, intent = conversation(tmp_path)
    svc.handle('u', 'one', '首次分析'); svc.work_once()
    first = store.list('u')[0]
    svc.handle('u', 'two', '另一轮分析'); svc.work_once()
    store.update(store.list('u')[0]['id'], session_id='87654321-4321-4321-8321-123456789abc')
    intent['target'] = first['id']
    svc.handle('u', 'three', '继续第一轮 '+first['id']); svc.work_once()
    assert calls[-1][3]['session_id'] == first['session_id']


@pytest.mark.parametrize('action,project,target', [('approve','demo',''),('write','unknown',''),('cancel','demo','f'*32)])
def test_model_cannot_approve_or_target_unknown_resources(tmp_path, action, project, target):
    svc, store, root, calls, _ = conversation(tmp_path, action, project=project, target=target)
    svc.handle('u', 'one', '处理一下'); svc.work_once()
    assert store.list('u')[0]['state'] == 'failed'
    assert len(calls) == 1 and (root/'a.txt').read_text() == 'old'


def test_arbitrary_status_language_is_interpreted_by_codex(tmp_path):
    svc, store, root, calls, intent = conversation(tmp_path)
    svc.handle('u', 'one', '看看项目'); svc.work_once()
    original = store.list('u')[0]
    intent.update(action='status', target=original['id'])
    svc.handle('u', 'two', '刚刚让你做的事情如今到了哪一步呢'); svc.work_once()
    control = store.list('u')[0]
    assert control['state'] == 'completed' and control['kind'] == 'control'
    assert 'completed' in control['summary']
    assert len(calls) == 3


def test_ambiguous_or_multiple_confirmation_does_not_write(tmp_path):
    svc, store, root, calls, _ = conversation(tmp_path, 'write')
    svc.handle('u', 'one', '修改文件'); svc.work_once()
    first = store.list('u')[0]; sent_preview(store, first)
    for index, text in enumerate(['好', '继续', 'ok']):
        svc.handle('u', 'ambiguous'+str(index), text)
    assert len(store.list('u')) == 1
    svc.handle('u', 'two', '再次生成方案'); svc.work_once()
    second = store.list('u')[0]; sent_preview(store, second)
    reply = svc.handle('u', 'confirm', '确认修改')
    assert first['id'] in reply and second['id'] in reply
    assert (root/'a.txt').read_text() == 'old'


def test_expired_and_cross_owner_confirmation_are_rejected(tmp_path):
    svc, store, root, calls, _ = conversation(tmp_path, 'write')
    svc.handle('u', 'one', '修改文件'); svc.work_once()
    task = store.list('u')[0]; sent_preview(store, task)
    svc.handle('other', 'bad', '确认修改 '+task['id'])
    store.update(task['id'], expires=0)
    svc.handle('u', 'late', '确认修改')
    assert (root/'a.txt').read_text() == 'old'


def test_only_valid_sent_proposal_is_implicit_confirmation_target(tmp_path):
    svc, store, root, calls, _ = conversation(tmp_path, 'write')
    svc.handle('u', 'one', '修改文件'); svc.work_once()
    first = store.list('u')[0]; sent_preview(store, first)
    svc.handle('u', 'two', '还有一种修改方案'); svc.work_once()
    second = store.list('u')[0]  # not delivered yet
    svc.handle('u', 'confirm', '确认修改')
    assert store.get(first['id'])['state'] == 'completed'
    assert store.get(second['id'])['state'] == 'awaiting_approval'


def test_message_replay_creates_one_natural_task(tmp_path):
    svc, store, root, calls, _ = conversation(tmp_path)
    svc.handle('u', 'one', '看看项目')
    svc.handle('u', 'one', '看看项目')
    assert len(store.list('u')) == 1


def test_analysis_to_proposal_and_followup_share_owned_readonly_context(tmp_path):
    svc, store, root, calls, intent = conversation(tmp_path)
    svc.handle('u', 'one', '分析一下怎么改'); svc.work_once()
    intent['action'] = 'write'
    svc.handle('u', 'two', '按刚才的方案生成修改'); svc.work_once()
    assert calls[-1][3]['session_id'] == SID
    intent['action'] = 'analyze'
    svc.handle('u', 'three', '解释刚才的修改'); svc.work_once()
    assert calls[-1][3]['session_id'] == SID
    assert 'awaiting_approval' in calls[-1][1]


def test_old_queued_project_switch_cannot_reset_new_dialogue(tmp_path):
    svc, store, root, calls, intent = conversation(tmp_path, 'project', project='other')
    other = tmp_path/'other'; other.mkdir()
    svc.config = replace(svc.config, projects={'demo':root, 'other':other})
    svc.handle('u', 'choose', 'demo')
    svc.handle('u', 'one', '请换到另外那个项目')
    svc.handle('u', 'reset', '开始新对话')
    svc.work_once()
    assert store.dialogue('u')['project'] == 'demo'
    assert store.list('u')[0]['state'] == 'failed'


def test_owner_and_project_context_never_cross(tmp_path):
    svc, store, root, calls, intent = conversation(tmp_path)
    other = tmp_path/'other'; other.mkdir()
    svc.config = replace(svc.config, projects={'demo':root, 'other':other})
    svc.handle('u', 'choose', 'demo')
    svc.handle('u', 'one', '分析项目'); svc.work_once()
    svc.handle('u', 'switch', '切换到 other')
    intent['project'] = 'other'
    svc.handle('u', 'two', '继续分析'); svc.work_once()
    assert calls[-1][0] == 'other' and calls[-1][3]['session_id'] is None
    svc.handle('other-owner', 'choose', 'other')
    svc.handle('other-owner', 'three', '继续'); svc.work_once()
    assert calls[-1][3]['session_id'] is None
    router_prompt = calls[-2][1]
    assert store.list('u')[0]['id'] not in router_prompt


def test_model_file_request_only_sends_registered_artifact(tmp_path):
    svc, store, root, calls, intent = conversation(tmp_path)
    svc.handle('u', 'one', '分析项目'); svc.work_once()
    original = store.list('u')[0]
    intent.update(action='file', target=original['id'])
    svc.handle('u', 'two', '我想下载刚才那一份完整报告'); svc.work_once()
    assert any(row['artifact'] == original['artifact_id'] for row in store.outbound('u'))


def test_route_failure_cannot_fall_through_to_executor(tmp_path):
    svc, store, root, calls, intent = conversation(tmp_path)
    original_runner = svc.runner
    def failing(*args, **kwargs):
        result = original_runner(*args, **kwargs)
        result.ok = False; result.state = 'timed_out'; result.message = '理解请求超时'
        return result
    svc.runner = failing
    svc.handle('u', 'one', '看看项目'); svc.work_once()
    assert len(calls) == 1 and store.list('u')[0]['state'] == 'timed_out'


def test_cancellation_during_route_never_starts_execution(tmp_path):
    svc, store, root, calls, _ = conversation(tmp_path)
    original_runner = svc.runner
    def cancelling(*args, **kwargs):
        result = original_runner(*args, **kwargs)
        svc.handle('u', 'cancel', '取消当前任务')
        return result
    svc.runner = cancelling
    svc.handle('u', 'one', '看看项目'); svc.work_once()
    assert len(calls) == 1 and store.list('u')[0]['state'] == 'cancelled'


def test_queued_control_cannot_see_or_cancel_a_later_request(tmp_path):
    svc, store, root, calls, intent = conversation(tmp_path)
    svc.handle('u', 'first', '最先分析'); svc.work_once()
    svc.handle('u', 'cancel', '请停下刚才的工作')
    svc.handle('u', 'future', 'future-request-marker')
    future = store.list('u')[0]
    intent['action'] = 'cancel'
    svc.work_once()
    assert 'future-request-marker' not in calls[-1][1]
    assert store.get(future['id'])['state'] == 'queued'


def test_queued_request_after_model_project_switch_must_be_resubmitted(tmp_path):
    svc, store, root, calls, intent = conversation(tmp_path, 'project', project='other')
    other = tmp_path/'other'; other.mkdir()
    svc.config = replace(svc.config, projects={'demo':root, 'other':other})
    svc.handle('u', 'choose', 'demo')
    svc.handle('u', 'switch', '后续请使用另外一个项目')
    svc.handle('u', 'later', '接着修改文件')
    svc.work_once()
    assert store.dialogue('u')['project'] == 'other'
    intent.update(action='write', project='demo')
    svc.work_once()
    assert len(calls) == 1  # no work silently executed in the previous project
    assert store.list('u')[0]['state'] == 'failed'
    assert '重新' in store.list('u')[0]['summary']
