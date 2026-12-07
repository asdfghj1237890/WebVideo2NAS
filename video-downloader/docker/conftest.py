"""Fixtures shared by the API and worker suites."""
import sys
from unittest.mock import Mock

import pytest


@pytest.fixture(autouse=True)
def _stub_speed_redis_client(monkeypatch):
    from shared import download_speed

    client = Mock()
    client.mget.side_effect = lambda keys: [None] * len(keys)
    # Cover both already imported modules and tests that reload their app.
    monkeypatch.setattr(download_speed, 'create_speed_redis_client', lambda *_: client)
    for name in ('main', 'worker'):
        module = sys.modules.get(name)
        if module is not None and hasattr(module, 'speed_redis_client'):
            monkeypatch.setattr(module, 'speed_redis_client', client)
