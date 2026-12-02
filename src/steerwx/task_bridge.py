"""Durable WeChat entry point, using existing Chat and Work handlers."""
from __future__ import annotations

import json
import logging
import threading
import time

import requests

from steerwx.channels.credentials import CredentialStore
from steerwx.channels.media import MediaClient
from steerwx.channels.weixin import WeixinClient, ILinkStaleTokenError, extract_text, bound_outbound_text
from steerwx.config import load_config
from steerwx.runtime import local_app_data
from steerwx.state import RouteStore
from steerwx.tasks import TaskStore
from steerwx.task_service import TaskService

log = logging.getLogger(__name__)


def start_io_workers(stop, incoming, outgoing):
    """Keep slow media and replies off the polling thread; sessions are not shared."""
    def loop(action):
        while not stop.is_set():
            try:
                action()
            except Exception as exc:
                log.warning('Bridge worker failed: %s', type(exc).__name__)
            stop.wait(.25)
    workers = [threading.Thread(target=loop, args=(action,), name=name)
               for name, action in [('steerwx-inbox', incoming), ('steerwx-outbox', outgoing)]]
    for worker in workers:
        worker.start()
    return workers


def dispatch_pending(store, tasks, owner, legacy, media=None):
    for record in store.inbound():
        message = json.loads(record['message'])
        if message.get('from_user_id') != owner:
            store.handled(record['id'])
            continue
        text = extract_text(message)
        items = [i for i in message.get('item_list', []) if i.get('type') in (2,3,4,5)]
        attachment_task = None
        try:
            if items and media:
                attachment_task = store.create(owner, 'media:'+record['id'], '', '', 'attachment', '', initial_state='receiving')
                if attachment_task['state'] == 'receiving':
                    directory = store.home/'tasks'/attachment_task['id']
                    paths = media.receive_items(items, directory/'inbound')
                    aids = [store.register_artifact(attachment_task['id'],owner,p) for p in paths]
                    store.update(attachment_task['id'], state='completed', artifact_ids=aids, summary='附件已隔离保存；未执行或覆盖项目文件。')
                    store.enqueue(owner, f'附件已保存，未执行。任务：{attachment_task["id"]}', key='media:'+record['id'])
            if text and tasks.handle(owner, record['id'], text) is None:
                # Legacy browser calls have no durable execution identity: prefer at-most-once.
                store.handled(record['id'])
                legacy(text, record['id'])
            store.handled(record['id'])
        except Exception as exc:
            log.warning('Inbound handling failed: %s', type(exc).__name__)
            if attachment_task and store.get(attachment_task['id'])['state'] == 'receiving':
                store.update(attachment_task['id'], state='failed',
                    summary=f'附件接收失败：{type(exc).__name__}；已接收部分保留隔离，请重新发送。')
            store.enqueue(owner, '消息处理失败；请检查本机日志后重新提交。', key='inbound-error:'+record['id'])
            store.handled(record['id'])


def check_owned_watch(legacy_service, routes, client, token, credentials, suppress):
    route = routes.load_route()
    if route and route.user_id == credentials.user_id:
        legacy_service._check_watch(client, token, credentials.base_url, suppress_proactive=suppress)


def flush_outbox(store, client, token, credentials, routes, media=None):
    route = routes.load_route()
    context = routes.context_token(route) if route else None
    if not route or not context:
        return
    for row in store.outbound(credentials.user_id):
        if row['owner'] != credentials.user_id or row['owner'] != route.user_id:
            continue
        try:
            if row['artifact']:
                if media is None:
                    raise RuntimeError('Media client unavailable')
                artifact = store.artifact(row['artifact'], row['owner'])
                media.send_file(row['owner'], context, artifact['path'])
            else:
                client.send_text(token, credentials.base_url, row['owner'], context, bound_outbound_text(row['text']))
            store.sent(row['id'])
        except Exception as exc:
            log.warning('Outbound not confirmed (%s): %s', row['id'], type(exc).__name__)
            store.defer(row['id'])
            break


def run_bridge():
    from steerwx import service as legacy_service
    from steerwx.runner import single_instance, configure_logging
    home = local_app_data()
    configure_logging(home)
    with single_instance(home):
        loaded = CredentialStore().load()
        if not loaded or not loaded[0].user_id:
            raise RuntimeError('需要完整绑定用户身份；请在部署阶段执行 login。')
        credentials, token = loaded
        client, inbound, outbound = WeixinClient(), WeixinClient(), WeixinClient()
        incoming_media = MediaClient(inbound, token, credentials.base_url)
        media = MediaClient(outbound, token, credentials.base_url)
        store, routes = TaskStore(home), RouteStore()
        tasks = TaskService(store, load_config())
        tasks.start()
        stop = threading.Event()
        failures = 0

        def legacy(text, identity):
            route = routes.load_route()
            context = routes.context_token(route)
            if text.split(maxsplit=1)[0].lower() == '/chat':
                legacy_service._handle_chat(text, token, credentials.base_url, credentials.user_id, context, client=WeixinClient(), inbound_id=identity)
            else:
                reply = legacy_service._work_reply(text, routes) or '命令：/codex /write /tasks /status /result /resume /approve /reject /cancel /file'
                store.enqueue(credentials.user_id, reply, key='legacy:'+identity)

        last_watch = 0.0
        def outgoing():
            nonlocal last_watch
            flush_outbox(store, outbound, token, credentials, routes, media)
            # Existing Work observations remain distinct from Codex task state.
            if time.monotonic() - last_watch >= 30:
                last_watch = time.monotonic()
                check_owned_watch(legacy_service, routes, outbound, token, credentials,
                    bool(store.outbound(credentials.user_id)) or legacy_service._CHAT_LOCK.locked())

        workers = start_io_workers(stop,
            lambda: dispatch_pending(store, tasks, credentials.user_id, legacy, incoming_media), outgoing)

        try:
            try:
                client.notify_start(token, credentials.base_url)
            except Exception:
                log.warning('Lifecycle start notification unavailable')
            while True:
                started = time.monotonic()
                try:
                    data = client.get_updates(token, credentials.base_url, store.cursor(credentials.account_id), timeout=40)
                    authorized = []
                    for msg in data.get('msgs') or []:
                        if msg.get('from_user_id') != credentials.user_id or msg.get('message_type') != 1:
                            continue
                        if msg.get('context_token'):
                            routes.save_route(credentials.user_id, msg['context_token'])
                        authorized.append(msg)
                    store.ingest(credentials.account_id, data.get('get_updates_buf') or store.cursor(credentials.account_id), authorized)
                    if authorized:
                        store.reactivate(credentials.user_id)
                    failures = 0
                    if not authorized and time.monotonic()-started < 1:
                        time.sleep(1)
                except ILinkStaleTokenError:
                    log.error('WeChat credentials expired; local tasks/results retained; rebind required')
                    return 2
                except (requests.RequestException, ValueError, RuntimeError) as exc:
                    failures += 1
                    log.warning('Polling failed: %s', type(exc).__name__)
                    time.sleep(min(30, 2**min(failures, 5)))
        except KeyboardInterrupt:
            return 130
        finally:
            stop.set()
            tasks.stop()
            # Keep the single-instance lock until an in-flight approved write or
            # bounded media transfer finishes; never allow a second writer early.
            for worker in workers:
                worker.join()
            try:
                client.notify_stop(token, credentials.base_url)
            except Exception:
                pass
