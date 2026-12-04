import sqlite3
import sys
from datetime import datetime
from pathlib import Path

# Python 3.12 deprecates sqlite3's default datetime adapter. Tests bind
# datetime objects into in-memory SQLite TIMESTAMP columns; register the
# adapter explicitly so SQLAlchemy doesn't hit the deprecated fallback.
sqlite3.register_adapter(datetime, lambda value: value.isoformat(" "))

# Allow importing worker modules that use flat imports (e.g. `from ssl_adapter import ...`).
WORKER_DIR = Path(__file__).resolve().parents[1]
if str(WORKER_DIR) not in sys.path:
    sys.path.insert(0, str(WORKER_DIR))

# Allow `import shared` for the post-v2.5 shared package layout. Docker
# production sets PYTHONPATH=/app for the same effect; here we replicate
# it so pytest works without docker.
DOCKER_ROOT = WORKER_DIR.parent
if str(DOCKER_ROOT) not in sys.path:
    sys.path.insert(0, str(DOCKER_ROOT))


import pytest
import redis

@pytest.fixture(autouse=True)
def _stub_optional_speed_redis(monkeypatch):
    for name in ('delete', 'set', 'mget'):
        original = getattr(redis.Redis, name)
        def call(self, key, *args, _name=name, _original=original, **kwargs):
            keys = key if isinstance(key, (list, tuple)) else [key]
            if keys and all(str(k).startswith('wv2nas:download_speed:') for k in keys):
                return [None] * len(keys) if _name == 'mget' else True
            return _original(self, key, *args, **kwargs)
        monkeypatch.setattr(redis.Redis, name, call)
