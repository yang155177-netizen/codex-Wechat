import pytest
from steerwx.runner import single_instance, configure_logging


def test_single_instance_releases_after_exception(tmp_path):
    with single_instance(tmp_path):
        with pytest.raises(RuntimeError, match='already running'):
            with single_instance(tmp_path):
                pass
    with single_instance(tmp_path):
        pass


def test_logs_rotate_configuration_is_local(tmp_path):
    configure_logging(tmp_path)
    assert (tmp_path/'logs').is_dir()
