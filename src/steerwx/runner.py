"""Local lifecycle utilities; never registers or starts an OS background task."""
import logging
from logging.handlers import RotatingFileHandler
import os
from contextlib import contextmanager


@contextmanager
def single_instance(home):
    home.mkdir(parents=True, exist_ok=True)
    stream = (home/'bridge.lock').open('a+b')
    if stream.tell() == 0:
        stream.write(b'0'); stream.flush()
    stream.seek(0)
    locked = False
    try:
        try:
            if os.name == 'nt':
                import msvcrt
                msvcrt.locking(stream.fileno(), msvcrt.LK_NBLCK, 1)
            else:
                import fcntl
                fcntl.flock(stream.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
            locked = True
        except OSError as exc:
            raise RuntimeError('SteerWX bridge is already running') from exc
        yield
    finally:
        if locked:
            stream.seek(0)
            if os.name == 'nt':
                import msvcrt
                msvcrt.locking(stream.fileno(), msvcrt.LK_UNLCK, 1)
            else:
                import fcntl
                fcntl.flock(stream.fileno(), fcntl.LOCK_UN)
        stream.close()


def configure_logging(home):
    directory = home/'logs'; directory.mkdir(parents=True, exist_ok=True)
    logger = logging.getLogger('steerwx')
    for old in list(logger.handlers):
        if getattr(old, '_steerwx_file', False):
            logger.removeHandler(old); old.close()
    handler = RotatingFileHandler(directory/'bridge.log', maxBytes=2*1024*1024, backupCount=3, encoding='utf8')
    handler._steerwx_file = True
    handler.setFormatter(logging.Formatter('%(asctime)s %(levelname)s %(name)s %(message)s'))
    logger.setLevel(logging.INFO)
    logger.addHandler(handler)
