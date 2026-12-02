from types import SimpleNamespace
import pytest
from steerwx.tasks import TaskStore
from steerwx.task_bridge import dispatch_pending, flush_outbox


@pytest.mark.parametrize('text', ['/codex demo inspect', '请查看项目结构'])
def test_dispatch_replay_creates_one_task(tmp_path, text):
    from test_task_service import setup_service
    service, store, root = setup_service(tmp_path)
    msg = {'message_id':'1','from_user_id':'u','message_type':1,'item_list':[{'type':1,'text_item':{'text':text}}]}
    store.ingest('bot','c',[msg])
    dispatch_pending(store, service, 'u', lambda *a: None)
    store.ingest('bot','c',[msg])
    dispatch_pending(store, service, 'u', lambda *a: None)
    assert len(store.list('u')) == 1
    assert not store.inbound()


def test_outbox_uses_current_route_and_keeps_failed_message(tmp_path):
    store = TaskStore(tmp_path)
    store.enqueue('u','result',key='1')
    calls = []
    class Client:
        def send_text(self,*args):
            calls.append(args)
            raise RuntimeError('network')
    route = SimpleNamespace(user_id='u')
    routes = SimpleNamespace(load_route=lambda:route,context_token=lambda route:'fresh-context')
    creds = SimpleNamespace(base_url='https://ilinkai.weixin.qq.com',user_id='u')
    flush_outbox(store,Client(),'token',creds,routes)
    assert calls[0][3] == 'fresh-context'
    assert not store.outbound()  # backoff, not a busy retry loop
    with store.connect() as db:
        assert db.execute('SELECT state FROM outbox').fetchone()[0] == 'pending'


def test_cancellation_wins_over_completion(tmp_path):
    store = TaskStore(tmp_path)
    task = store.create('u','1','p',str(tmp_path),'analyze','hello')
    store.claim(); store.cancel(task['id'],'u'); store.cancel(task['id'],'u')
    store.update(task['id'],state='completed',summary='done')
    assert store.get(task['id'])['state'] == 'cancelled'


def test_io_workers_are_independent_and_stop_cleanly():
    import threading
    from steerwx.task_bridge import start_io_workers
    stop, blocked, release, sent = (threading.Event() for _ in range(4))
    def incoming():
        blocked.set()
        release.wait(3)
    workers = start_io_workers(stop, incoming, sent.set)
    try:
        assert blocked.wait(2)
        assert sent.wait(2)  # outbound continues while inbound media is blocked
    finally:
        stop.set(); release.set()
        for worker in workers:
            worker.join(3)
    assert all(not worker.is_alive() for worker in workers)


def test_media_failure_does_not_leave_receiving_task(tmp_path):
    from test_task_service import setup_service
    service, store, root = setup_service(tmp_path)
    store.ingest('bot','c',[{'message_id':'1','from_user_id':'u','message_type':1,
                           'item_list':[{'type':4,'file_item':{}}]}])
    class Media:
        def receive_items(self, *args):
            raise ValueError('malformed encrypted attachment')
    dispatch_pending(store,service,'u',lambda *a:None,Media())
    assert store.list('u')[0]['state'] == 'failed'
    assert not store.inbound()


def test_watch_is_not_sent_to_previous_binding():
    from steerwx.task_bridge import check_owned_watch
    calls = []
    route = SimpleNamespace(user_id='old-owner')
    routes = SimpleNamespace(load_route=lambda:route)
    legacy = SimpleNamespace(_check_watch=lambda *a,**k:calls.append(a))
    credentials = SimpleNamespace(user_id='new-owner',base_url='https://ilinkai.weixin.qq.com')
    check_owned_watch(legacy, routes, None, 'token', credentials, False)
    assert not calls
    route.user_id = 'new-owner'
    check_owned_watch(legacy, routes, None, 'token', credentials, False)
    assert len(calls) == 1


def test_old_owner_outbox_cannot_starve_current_owner(tmp_path):
    store = TaskStore(tmp_path)
    for index in range(10):
        store.enqueue('old-owner','old',key=str(index))
    store.enqueue('new-owner','new',key='new')
    calls = []
    client = SimpleNamespace(send_text=lambda *args:calls.append(args))
    routes = SimpleNamespace(load_route=lambda:SimpleNamespace(user_id='new-owner'),context_token=lambda r:'ctx')
    credentials = SimpleNamespace(user_id='new-owner',base_url='https://ilinkai.weixin.qq.com')
    flush_outbox(store,client,'t',credentials,routes)
    assert len(calls) == 1 and calls[0][-1] == 'new'
