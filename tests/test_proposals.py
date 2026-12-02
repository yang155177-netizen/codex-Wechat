import json
import pytest
from steerwx.proposals import snapshot, freeze, apply_proposal


def test_freeze_then_apply_keeps_backups(tmp_path):
    root = tmp_path / 'project'; root.mkdir()
    (root / 'a.txt').write_text('before', encoding='utf8')
    before = snapshot(root)
    proposal = freeze(root, before, {'changes':[{'path':'a.txt','content':'after'}, {'path':'new.txt','content':'new'}]})
    audit = tmp_path / 'audit'
    apply_proposal(root, proposal, audit)
    assert (root / 'a.txt').read_text() == 'after'
    assert (root / 'new.txt').read_text() == 'new'
    assert (audit / 'backup-0.bin').read_text() == 'before'
    assert json.loads((audit / 'apply.json').read_text())['state'] == 'completed'


def test_conflict_refuses_all_changes(tmp_path):
    (tmp_path / 'a.txt').write_text('a')
    (tmp_path / 'b.txt').write_text('b')
    proposal = freeze(tmp_path, snapshot(tmp_path), {'changes':[{'path':'a.txt','content':'A'},{'path':'b.txt','content':'B'}]})
    (tmp_path / 'b.txt').write_text('user edit')
    with pytest.raises(ValueError, match='changed'):
        apply_proposal(tmp_path, proposal, tmp_path / 'audit')
    assert (tmp_path / 'a.txt').read_text() == 'a'


@pytest.mark.parametrize('path', ['../escape', '/absolute', 'C:/secret', 'a\\b', '.git/config', '.env', '.codex/config.toml', 'NUL.txt', 'name:stream', 'a./x', '.npmrc', '.pypirc', 'credentials.json', 'private.pem'])
def test_dangerous_paths_rejected(tmp_path, path):
    with pytest.raises(ValueError):
        freeze(tmp_path, {}, {'changes':[{'path':path,'content':'bad'}]})


def test_existing_unsnapshotted_and_duplicate_rejected(tmp_path):
    (tmp_path / 'a.txt').write_text('old')
    with pytest.raises(ValueError):
        freeze(tmp_path, {}, {'changes':[{'path':'a.txt','content':'bad'}]})
    with pytest.raises(ValueError):
        freeze(tmp_path, snapshot(tmp_path), {'changes':[{'path':'a.txt','content':'x'},{'path':'A.txt','content':'y'}]})


def test_replaced_by_symlink_rejected(tmp_path):
    root = tmp_path / 'p'; root.mkdir()
    outside = tmp_path / 'secret'; outside.write_text('secret')
    p = root / 'file.txt'; p.write_text('old')
    proposal = freeze(root, snapshot(root), {'changes':[{'path':'file.txt','content':'bad'}]})
    p.unlink()
    try:
        p.symlink_to(outside)
    except OSError:
        pytest.skip('Windows symlink privilege unavailable')
    with pytest.raises(ValueError):
        apply_proposal(root, proposal, tmp_path / 'audit')
    assert outside.read_text() == 'secret'


def test_windows_junction_to_protected_directory_rejected(tmp_path):
    import sys
    if sys.platform != 'win32':
        pytest.skip('Windows junction regression')
    import _winapi
    from steerwx.proposals import checked_path
    secret = tmp_path/'.ssh'; secret.mkdir()
    (secret/'key.txt').write_text('secret')
    alias = tmp_path/'alias'
    _winapi.CreateJunction(str(secret), str(alias))
    try:
        assert 'alias/key.txt' not in snapshot(tmp_path)
        with pytest.raises(ValueError):
            checked_path(tmp_path, 'alias/key.txt')
    finally:
        alias.rmdir()


def test_hardlinked_file_is_not_editable(tmp_path):
    import os
    from steerwx.proposals import checked_path
    original = tmp_path/'original.txt'; original.write_text('secret')
    os.link(original, tmp_path/'alias.txt')
    with pytest.raises(ValueError):
        checked_path(tmp_path, 'alias.txt')
