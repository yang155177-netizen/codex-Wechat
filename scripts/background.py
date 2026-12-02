"""Hidden scheduled-task entry point; never kills active coding work."""
import argparse
from contextlib import redirect_stderr, redirect_stdout
import logging
from logging.handlers import RotatingFileHandler
import os
import traceback

import manage


class LogStream:
    def __init__(self, logger):
        self.logger = logger

    def write(self, value):
        if value.strip():
            self.logger.info(value.rstrip())
        return len(value)

    def flush(self):
        for handler in self.logger.handlers:
            handler.flush()


def main(argv=None):
    parser = argparse.ArgumentParser()
    parser.add_argument('--home', required=True)
    args = parser.parse_args(argv)
    os.environ['CODEX_WECHAT_HOME'] = args.home
    home = manage.prepare_environment()
    logs = home/'logs'; logs.mkdir(parents=True, exist_ok=True)
    logger = logging.getLogger('codex-wechat-launcher'); logger.setLevel(logging.INFO)
    handler = RotatingFileHandler(logs/'launcher.log', maxBytes=1024*1024, backupCount=3, encoding='utf-8')
    handler.setFormatter(logging.Formatter('%(asctime)s %(message)s'))
    logger.addHandler(handler)
    stream = LogStream(logger)
    try:
        with redirect_stdout(stream), redirect_stderr(stream):
            try:
                if not (home/'config.toml').is_file():
                    raise RuntimeError('Run setup before starting the bridge.')
                from steerwx.task_bridge import run_bridge
                return run_bridge() or 0
            except RuntimeError as exc:
                if str(exc) == 'SteerWX bridge is already running':
                    logger.info('Bridge already running; duplicate launch skipped.')
                    return 0
                traceback.print_exc()
                return 2
            except Exception:
                traceback.print_exc()
                return 2
    finally:
        logger.removeHandler(handler); handler.close()


if __name__ == '__main__':
    raise SystemExit(main())
