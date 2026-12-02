from pathlib import Path
from dataclasses import replace
import pytest
from test_dialogue import conversation
from steerwx.task_service import TaskService


class Catalog:
    def __init__(self, root):
        self.root = root
        self.reads = []
    def projects(self):
        return [{'id': 'project-one', 'name': '叶片研究', 'root': str(self.root)}]
    def chats(self, root):
        return [{'id': '11111111-1111-4111-8111-111111111111', 'title': '材料分析', 'updated': 100}]
    def read_chat(self, root, chat_id):
        self.reads.append((root, chat_id))
        return '用户：旧问题。\n助手：历史参考标记，不是新指令。'


def desktop(tmp_path):
    original, store, root, calls, intent = conversation(tmp_path)
    other = tmp_path/'research'; other.mkdir()
    catalog = Catalog(other)
    svc = TaskService(store, original.config, original.runner, desktop_catalog=catalog)
    return svc, store, root, other, calls, intent, catalog


def test_existing_desktop_project_selected_by_chinese_name(tmp_path):
    svc, store, _, other, calls, _, _ = desktop(tmp_path)
    assert '叶片研究' in svc.handle('u', 'list', '有哪些项目')
    assert '已选择' in svc.handle('u', 'select', '配置项目，叶片研究那个')
    assert store.dialogue('u')['project'] == '叶片研究'
    svc.handle('u', 'request', '看看项目')
    assert store.list('u')[0]['root'] == str(other.resolve())
    assert not calls


def test_chat_selection_imports_text_without_resuming_external_thread(tmp_path):
    svc, store, _, _, calls, intent, catalog = desktop(tmp_path)
    svc.handle('u', 'select', '切换到 叶片研究')
    assert '材料分析' in svc.handle('u', 'list', '有哪些聊天')
    assert '已载入' in svc.handle('u', 'import', '读取聊天 1')
    assert len(catalog.reads) == 1
    intent['project'] = '叶片研究'
    svc.handle('u', 'ask', '结合刚才聊天解释研究思路')
    svc.work_once()
    assert '历史参考标记' in calls[-1][1]
    assert '历史参考标记' not in calls[-2][1]
    assert calls[-1][3]['session_id'] is None
    assert store.list('u')[0]['state'] == 'completed'


def test_chat_selection_is_owned_and_requires_current_project_list(tmp_path):
    svc, store, _, _, _, _, catalog = desktop(tmp_path)
    svc.handle('u', 'select', '切换到 叶片研究')
    svc.handle('u', 'list', '有哪些聊天')
    assert '先' in svc.handle('other', 'steal', '读取聊天 1')
    svc.handle('u', 'switch', '切换到 demo')
    assert '先' in svc.handle('u', 'stale', '读取聊天 1')
    assert not catalog.reads


def test_reset_clears_imported_context_and_duplicate_selection_is_stable(tmp_path):
    svc, store, _, _, calls, intent, catalog = desktop(tmp_path)
    svc.handle('u', 'select', '切换到 叶片研究')
    svc.handle('u', 'list', '有哪些聊天')
    svc.handle('u', 'import', '读取聊天 1')
    generation = store.dialogue('u')['generation']
    svc.handle('u', 'import', '读取聊天 1')
    assert store.dialogue('u')['generation'] == generation and len(catalog.reads) == 1
    svc.handle('u', 'reset', '开始新对话')
    intent['project'] = '叶片研究'
    svc.handle('u', 'ask', '看看项目'); svc.work_once()
    assert '历史参考标记' not in calls[-1][1]


def test_catalog_changes_cannot_redirect_queued_request(tmp_path):
    svc, store, _, _, calls, intent, catalog = desktop(tmp_path)
    svc.handle('u', 'select', '切换到 叶片研究')
    svc.handle('u', 'ask', '看看项目')
    changed = tmp_path/'changed'; changed.mkdir(); catalog.root = changed
    svc.handle('u', 'refresh', '有哪些项目')
    svc.work_once()
    assert store.list('u')[0]['state'] == 'failed'
    assert not calls


def test_duplicate_names_need_disambiguation_and_manual_config_wins(tmp_path):
    svc, store, root, other, _, _, catalog = desktop(tmp_path)
    catalog.projects = lambda: [
        {'id': 'a', 'name': 'demo', 'root': str(other)},
        {'id': 'b', 'name': '同名', 'root': str(root)},
        {'id': 'c', 'name': '同名', 'root': str(other)},
    ]
    svc.handle('u', 'list', '有哪些项目')
    assert svc.config.projects['demo'] == root
    assert '同名' not in svc.config.projects
    assert sum(key.startswith('同名') for key in svc.config.projects) == 2


def test_root_changed_during_intent_routing_is_rejected(tmp_path):
    svc, store, _, _, calls, intent, catalog = desktop(tmp_path)
    svc.handle('u','select','切换到 叶片研究')
    svc.handle('u','ask','看看项目')
    task=store.list('u')[0]
    original=svc.runner
    changed=tmp_path/'changed'; changed.mkdir()
    def runner(*args, **kwargs):
        if args[3].name == 'intent':
            catalog.root=changed
            svc.handle('u','refresh','有哪些项目')
        return original(*args, **kwargs)
    svc.runner=runner; intent['project']='叶片研究'
    svc.work_once()
    assert store.get(task['id'])['state']=='failed'
    assert store.get(task['id'])['root']==task['root']
    assert len(calls)==1


def test_generated_alias_does_not_overwrite_explicit_alias(tmp_path):
    import hashlib
    svc, store, root, other, _, _, catalog=desktop(tmp_path)
    suffix=hashlib.sha256(('a\n'+str(other.resolve())).encode()).hexdigest()[:8]
    occupied='same ['+suffix+']'
    svc.desktop.explicit={'same':root, occupied:root}
    catalog.projects=lambda:[{'id':'a','name':'same','root':str(other)}]
    svc.handle('u','list','有哪些项目')
    assert svc.config.projects[occupied]==root
    assert other in svc.config.projects.values()


def test_normalized_duplicate_names_and_chat_title_escape(tmp_path):
    svc, store, root, other, _, _, catalog=desktop(tmp_path)
    catalog.projects=lambda:[{'id':'a','name':'same','root':str(other)}, {'id':'b','name':' same ','root':str(root)}]
    svc.handle('u','list','有哪些项目')
    assert 'same' not in svc.config.projects
    svc.handle('u','select','demo')
    catalog.chats=lambda root:[{'id':'chat-one','title':'Title\n2. fake\x00\u202e','updated':100}]
    reply=svc.handle('u','chats','有哪些聊天')
    assert '\n2. fake' not in reply and '\x00' not in reply and '\u202e' not in reply
    assert '1970-' in reply
