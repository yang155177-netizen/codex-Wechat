import json
import sys
from types import SimpleNamespace
import pytest
from test_task_service import setup_service
from steerwx.task_service import TaskService


def service(tmp_path, description='运行一个明确的示例命令'):
    original, store, root = setup_service(tmp_path)
    calls, executions = [], []
    def model(config, project, prompt, directory, **kwargs):
        calls.append(prompt)
        directory.mkdir(parents=True, exist_ok=True)
        content = ({'action':'execute','project':'demo','target':'','reply':''} if directory.name == 'intent'
                   else {'program':sys.executable, 'args':['-c', 'print("done")'],
                         'description':description, 'timeout_seconds':30})
        path=directory/'result.md'; path.write_text(json.dumps(content), encoding='utf8')
        return SimpleNamespace(ok=True,state='completed',message='planned',session_id=None,returncode=0,result_path=path)
    def command(plan, directory, cancel_event=None):
        executions.append(plan)
        path=directory/'execution-result.md'; path.write_text('done', encoding='utf8')
        return SimpleNamespace(ok=True,state='completed',message='done',session_id=None,returncode=0,result_path=path)
    return TaskService(store, original.config, model, command_runner=command), store, root, calls, executions


def plan(svc, store, source='request'):
    svc.handle('u', source, '运行项目的测试命令')
    svc.work_once()
    task=store.list('u')[0]
    assert task['state'] == 'awaiting_execution_approval'
    return task


def test_command_needs_separate_sent_approval_and_runs_only_frozen_plan(tmp_path):
    svc, store, root, calls, executions=service(tmp_path)
    task=plan(svc,store)
    svc.handle('u','early','确认执行')
    assert not executions and store.get(task['id'])['state']=='awaiting_execution_approval'
    store.sent('finished:'+task['id'])
    svc.handle('u','wrong','确认修改')
    assert store.get(task['id'])['state']=='awaiting_execution_approval'
    svc.handle('u','approve','确认执行')
    assert store.get(task['id'])['state']=='execution_queued' and not executions
    assert svc.work_once()
    assert len(executions)==1 and len(calls)==2
    assert store.get(task['id'])['state']=='completed'
    assert store.get(task['id'])['review_artifact'] is None
    assert any(r['id']=='executed:'+task['id'] for r in store.outbound('u'))
    assert (root/'a.txt').read_text()=='old'


@pytest.mark.parametrize('text',['好','继续','ok','确认执行？','请说确认执行','“确认执行”','批准执行'])
def test_ambiguous_text_does_not_authorize_command(tmp_path,text):
    svc,store,_,_,executions=service(tmp_path)
    task=plan(svc,store); store.sent('finished:'+task['id'])
    svc.handle('u','ambiguous',text)
    assert store.get(task['id'])['state']=='awaiting_execution_approval' and not executions


def test_wrong_owner_expiry_and_replay_cannot_execute(tmp_path):
    svc,store,_,_,executions=service(tmp_path)
    task=plan(svc,store); store.sent('finished:'+task['id'])
    svc.handle('other','wrong','确认执行 '+task['id'])
    assert store.get(task['id'])['state']=='awaiting_execution_approval'
    store.update(task['id'],expires=0)
    svc.handle('u','expired','确认执行 '+task['id'])
    assert store.get(task['id'])['state']=='expired' and not executions
    next_task=plan(svc,store,'next'); store.sent('finished:'+next_task['id'])
    svc.handle('u','expired','确认执行')
    assert store.get(next_task['id'])['state']=='awaiting_execution_approval'


def test_changed_command_after_approval_never_runs(tmp_path):
    svc,store,_,_,executions=service(tmp_path)
    task=plan(svc,store); store.sent('finished:'+task['id'])
    svc.handle('u','approve','确认执行')
    path=store.home/'tasks'/task['id']/'command.json'
    raw=json.loads(path.read_text(encoding='utf8')); raw['args']=['-c','print("changed")']
    path.write_text(json.dumps(raw),encoding='utf8')
    svc.work_once()
    assert store.get(task['id'])['state']=='failed' and not executions


def test_restart_never_replays_approved_execution(tmp_path):
    svc,store,_,_,executions=service(tmp_path)
    task=plan(svc,store); store.sent('finished:'+task['id'])
    svc.handle('u','approve','确认执行')
    store.recover()
    assert store.get(task['id'])['state']=='interrupted'
    assert not svc.work_once() and not executions


def test_multiple_plans_need_id_and_reject_is_separate(tmp_path):
    svc,store,_,_,executions=service(tmp_path)
    first=plan(svc,store); second=plan(svc,store,'second')
    for task in (first,second): store.sent('finished:'+task['id'])
    reply=svc.handle('u','ambiguous','确认执行')
    assert first['id'] in reply and second['id'] in reply
    svc.handle('u','reject','拒绝执行 '+first['id'])
    assert store.get(first['id'])['state']=='rejected'
    svc.handle('u','approve','确认执行 '+second['id']); svc.work_once()
    assert len(executions)==1


def test_truncated_preview_requires_full_file_delivery(tmp_path):
    svc,store,_,_,executions=service(tmp_path, description='长说明'*700)
    task=plan(svc,store); store.sent('finished:'+task['id'])
    reply=svc.handle('u','early','确认执行')
    assert store.get(task['id'])['state']=='awaiting_execution_approval'
    assert '完整' in reply
    files=[r for r in store.outbound('u') if r['artifact']==task['review_artifact']]
    assert files
    for row in files: store.sent(row['id'])
    svc.handle('u','approve','确认执行'); svc.work_once()
    assert len(executions)==1


def test_command_planner_receives_concrete_interpreter_hint():
    from steerwx.execution_service import planning_prompt
    prompt=planning_prompt('打印 Python 版本')
    assert sys.executable in json.loads(prompt.split('AVAILABLE_PROGRAMS_JSON:\n',1)[1].split('\n用户原话：\n',1)[0]).values()
