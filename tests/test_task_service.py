import json
from types import SimpleNamespace
from pathlib import Path
from steerwx.config import AppConfig, ChatConfig
from steerwx.tasks import TaskStore
from steerwx.task_service import TaskService


def setup_service(tmp_path, result='analysis'):
    project = tmp_path/'project'; project.mkdir()
    (project/'a.txt').write_text('old')
    config = AppConfig(project, None, ChatConfig(), {'demo':project}, tmp_path/'config.toml')
    store = TaskStore(tmp_path/'home')
    def runner(config, name, prompt, directory, **kwargs):
        directory.mkdir(parents=True, exist_ok=True)
        path = directory/'result.md'; path.write_text(result, encoding='utf8')
        return SimpleNamespace(ok=True, state='completed',message=result,session_id='12345678-1234-1234-1234-123456789abc',returncode=0,result_path=path)
    return TaskService(store, config, runner=runner), store, project


def test_analyze_is_durable_and_result_artifact_owned(tmp_path):
    svc, store, root = setup_service(tmp_path)
    reply = svc.handle('u','msg-1','/codex demo inspect')
    assert '排队' in reply
    svc.handle('u','msg-1','/codex demo inspect')
    assert len(store.list('u')) == 1
    assert svc.work_once()
    t = store.list('u')[0]
    assert t['state'] == 'completed'
    assert 'analysis' in svc.handle('u','msg-2',f'/result {t["id"]}')
    assert '找不到' in svc.handle('other','msg-2',f'/result {t["id"]}')
    assert store.artifact(t['artifact_id'],'u')['name'] == 'result.md'


def test_write_approval_is_frozen_one_time_and_owner_bound(tmp_path):
    svc, store, root = setup_service(tmp_path,json.dumps({'changes':[{'path':'a.txt','content':'new'}]}))
    svc.handle('u','1','/write demo change text')
    svc.work_once()
    t = store.list('u')[0]
    assert t['state'] == 'awaiting_approval'
    assert (root/'a.txt').read_text() == 'old'
    svc.handle('other','2',f'/approve {t["id"]}')
    assert (root/'a.txt').read_text() == 'old'
    svc.handle('u','3',f'/approve {t["id"]}')
    assert (root/'a.txt').read_text() == 'new'
    assert store.get(t['id'])['state'] == 'completed'
    (root/'a.txt').write_text('user edit')
    svc.handle('u','4',f'/approve {t["id"]}')
    assert (root/'a.txt').read_text() == 'user edit'


def test_approval_rejects_changed_source(tmp_path):
    svc, store, root = setup_service(tmp_path,json.dumps({'changes':[{'path':'a.txt','content':'new'}]}))
    svc.handle('u','1','/write demo change')
    svc.work_once()
    t = store.list('u')[0]
    (root/'a.txt').write_text('saved in editor')
    svc.handle('u','2',f'/approve {t["id"]}')
    assert store.get(t['id'])['state'] == 'failed'
    assert (root/'a.txt').read_text() == 'saved in editor'


def test_resume_only_bridge_owned_completed_analysis(tmp_path):
    svc, store, root = setup_service(tmp_path)
    svc.handle('u','1','/codex demo inspect'); svc.work_once()
    t = store.list('u')[0]
    svc.handle('u','2',f'/resume {t["id"]} follow up')
    new = store.list('u')[0]
    assert new['session_id'] == t['session_id']
    svc.handle('other','3',f'/resume {t["id"]} follow up')
    assert not store.list('other')
