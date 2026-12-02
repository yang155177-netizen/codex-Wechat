from steerwx.tasks import TaskStore


def test_dialogue_survives_restart_and_uses_generation(tmp_path):
    store = TaskStore(tmp_path)
    assert store.dialogue('u') == {'project': '', 'generation': 0}
    first = store.select_project('u', 'demo')
    assert first == {'project': 'demo', 'generation': 1}
    assert TaskStore(tmp_path).dialogue('u') == first
    assert store.dialogue('other')['project'] == ''
    assert store.select_project('u', 'demo') == first
    assert store.select_project('u', 'demo', reset=True)['generation'] == 2


def test_control_replay_keeps_original_target_even_before_receipt(tmp_path):
    store = TaskStore(tmp_path)
    original = store.reserve_control('u', 'message', 'approve', 'first')
    assert original['target'] == 'first' and original['reply'] is None
    replay = TaskStore(tmp_path).reserve_control('u', 'message', 'approve', 'second')
    assert replay['target'] == 'first'
    store.finish_control('u', 'message', 'done')
    assert store.control('u', 'message')['reply'] == 'done'
    assert store.control('other', 'message') is None


def test_sent_preview_is_not_just_enqueued(tmp_path):
    store = TaskStore(tmp_path)
    store.enqueue('u', 'preview', key='finished:task')
    assert not store.preview_sent('task', 'u')
    store.sent('finished:task')
    assert store.preview_sent('task', 'u')
    assert not store.preview_sent('task', 'other')


def test_pending_proposals_expire_before_selecting_current_target(tmp_path):
    import time
    store = TaskStore(tmp_path)
    old = store.create('u', 'old', 'demo', str(tmp_path), 'write', 'old', initial_state='awaiting_approval', expires=0)
    current = store.create('u', 'new', 'demo', str(tmp_path), 'write', 'new', initial_state='awaiting_approval', expires=time.time()+900)
    assert [t['id'] for t in store.pending_proposals('u', 'demo')] == [current['id']]
    assert store.get(old['id'])['state'] == 'expired'


def test_preceding_tasks_use_insertion_order_even_with_equal_timestamps(tmp_path, monkeypatch):
    monkeypatch.setattr('steerwx.tasks.time.time', lambda: 1)
    store = TaskStore(tmp_path)
    first = store.create('u', 'first', 'demo', str(tmp_path), 'analyze', 'before')
    current = store.create('u', 'current', 'demo', str(tmp_path), 'natural', 'now')
    store.create('u', 'future', 'demo', str(tmp_path), 'analyze', 'later')
    assert [t['id'] for t in store.prior_tasks(current['id'], 'u')] == [first['id']]
    assert store.prior_tasks(current['id'], 'other') == []
