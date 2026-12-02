from concurrent.futures import ThreadPoolExecutor

from steerwx.tasks import TaskStore


def test_durable_dedup_claim_and_recovery(tmp_path):
    s = TaskStore(tmp_path)
    first = s.create('u', 'message-1', 'demo', str(tmp_path), 'analyze', 'hello')
    assert s.create('u', 'message-1', 'demo', str(tmp_path), 'analyze', 'hello')['id'] == first['id']
    with ThreadPoolExecutor(4) as pool:
        claimed = list(pool.map(lambda _: s.claim(), range(4)))
    assert sum(t is not None for t in claimed) == 1
    s.recover()
    assert TaskStore(tmp_path).get(first['id'], 'u')['state'] == 'interrupted'
    assert s.claim() is None


def test_ownership_cancel_and_approval_once(tmp_path):
    s = TaskStore(tmp_path)
    t = s.create('u', '1', 'p', str(tmp_path), 'write', 'change')
    assert s.get(t['id'], 'other') is None
    s.update(t['id'], state='awaiting_approval', expires=100)
    assert not s.begin_approval(t['id'], 'other', now=1)
    assert s.begin_approval(t['id'], 'u', now=1)
    assert not s.begin_approval(t['id'], 'u', now=1)
    s.recover()
    assert s.get(t['id'], 'u')['state'] == 'interrupted'
    t = s.create('u', '2', 'p', str(tmp_path), 'write', 'change')
    s.update(t['id'], state='awaiting_approval', expires=1)
    assert not s.begin_approval(t['id'], 'u', now=2)
    assert s.get(t['id'], 'u')['state'] == 'expired'
    t = s.create('u', '3', 'p', str(tmp_path), 'analyze', 'hello')
    assert s.cancel(t['id'], 'u')
    assert s.get(t['id'], 'u')['state'] == 'cancelled'


def test_inbox_cursor_and_outbox_survive_restart(tmp_path):
    s = TaskStore(tmp_path)
    s.ingest('bot', 'cursor-2', [{'message_id':'1','from_user_id':'u','text':'hello'}])
    s.ingest('bot', 'cursor-2', [{'message_id':'1','from_user_id':'u','text':'hello'}])
    s = TaskStore(tmp_path)
    assert s.cursor('bot') == 'cursor-2'
    assert len(s.inbound()) == 1
    s.enqueue('u', 'done', key='completion-1')
    s.enqueue('u', 'done', key='completion-1')
    assert len(s.outbound()) == 1
    row = s.outbound()[0]
    s.sent(row['id'])
    assert s.outbound() == []


def test_artifact_rejects_owner_mismatch_links_and_changed_content(tmp_path):
    import os
    import pytest
    s = TaskStore(tmp_path)
    t = s.create('u','1','p',str(tmp_path),'analyze','read')
    directory = tmp_path/'tasks'/t['id']; directory.mkdir(parents=True)
    path = directory/'result.txt'; path.write_text('private')
    with pytest.raises(ValueError):
        s.register_artifact(t['id'],'other',path)
    identity = s.register_artifact(t['id'],'u',path)
    with pytest.raises(ValueError):
        s.artifact(identity,'other')
    path.write_text('changed')
    with pytest.raises(ValueError):
        s.artifact(identity,'u')
    os.link(path, directory/'alias.txt')
    with pytest.raises(ValueError):
        s.register_artifact(t['id'],'u',directory/'alias.txt')
