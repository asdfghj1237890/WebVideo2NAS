import json
import threading
from concurrent.futures import ThreadPoolExecutor

import pytest

from shared import download_speed
from shared.download_speed import (
    DownloadSpeedMeter, TTL_SECONDS, create_speed_redis_client, read_download_speeds, speed_key,
)


class Clock:
    value = 100.0
    def __call__(self):
        return self.value


class Redis:
    def __init__(self):
        self.values = {}
        self.changed = threading.Condition()

    def delete(self, key):
        with self.changed:
            self.values.pop(key, None)

    def set(self, key, value, ex):
        assert ex == TTL_SECONDS
        with self.changed:
            self.values[key] = value
            self.changed.notify_all()

    def mget(self, keys):
        with self.changed:
            return [self.values.get(key) for key in keys]

    def speed_at(self, now):
        def published():
            sample = json.loads(self.values.get(speed_key('job'), '{}'))
            return sample.get('updated_at') == now

        with self.changed:
            assert self.changed.wait_for(published, timeout=2)
            return read_download_speeds(self, ['job'], now=now)['job']


@pytest.mark.parametrize(('configured_timeout', 'expected'), [(5.0, 0.25), (0.15, 0.15)])
def test_telemetry_connection_caps_connect_and_read_timeouts(configured_timeout, expected):
    with create_speed_redis_client('redis://unused:6379/0?socket_timeout=9', configured_timeout) as client:
        settings = client.connection_pool.connection_kwargs
        assert settings['socket_connect_timeout'] == settings['socket_timeout'] == expected
        assert settings['retry'].get_retries() == 0


def test_counts_concurrent_bytes_and_excludes_idle_mux_time():
    redis, clock = Redis(), Clock()
    meter = DownloadSpeedMeter(redis, 'job', clock=clock, wall_clock=clock)
    clock.value += 50  # manifest planning is not download time
    with meter.measure():
        clock.value += 1
        with ThreadPoolExecutor(max_workers=8) as pool:
            list(pool.map(meter.add, [1024] * 1024))
        clock.value += 1
        meter.add(1048576)
    clock.value += 100  # local merging is not download time
    assert meter.summary() == {'download_bytes': 2097152, 'download_seconds': 2}
    assert read_download_speeds(redis, ['job'], now=clock.value) == {}
    with meter.measure():
        clock.value += 1
        meter.add(1048576)
    assert meter.summary() == {'download_bytes': 3145728, 'download_seconds': 3}


@pytest.mark.parametrize('raw', [None, 'bad json', '{}', '[]', 'null',
    '{"bytes_per_second":-1,"updated_at":100}',
    '{"bytes_per_second":"nan","updated_at":100}',
    '{"bytes_per_second":1,"updated_at":-10000}',
    '{"bytes_per_second":1,"updated_at":110}'])
def test_ignores_missing_stale_and_malformed_samples(raw):
    redis = Redis()
    redis.values[speed_key('job')] = raw
    assert read_download_speeds(redis, ['job'], now=100) == {}


def test_metrics_outage_does_not_fail_download():
    class BrokenRedis:
        def __getattr__(self, _):
            def fail(*args, **kwargs):
                raise ConnectionError('unavailable')
            return fail
    clock = Clock()
    meter = DownloadSpeedMeter(BrokenRedis(), 'job', clock=clock)
    with meter.measure():
        clock.value += 1
        meter.add(10)
    assert meter.summary() == {'download_bytes': 10, 'download_seconds': 1}
    assert read_download_speeds(BrokenRedis(), ['job']) == {}


def test_summary_persistence_is_optional_even_when_rollback_fails(monkeypatch):
    import worker
    class Database:
        def execute(self, *args):
            raise ConnectionError('database unavailable')
        def rollback(self):
            raise ConnectionError('connection lost')
    class Meter:
        def summary(self):
            return {'download_bytes': 100, 'download_seconds': 2}
    instance = worker.DownloadWorker.__new__(worker.DownloadWorker)
    instance.db = Database()
    instance._save_download_summary('job', Meter())  # Must not raise.


def test_summary_persistence_retains_network_bytes_and_active_time():
    import worker
    class Database:
        def execute(self, query, params):
            self.query, self.params = str(query), params
        def commit(self):
            self.committed = True
    class Meter:
        def summary(self):
            return {'download_bytes': 2097152, 'download_seconds': 4}
    instance = worker.DownloadWorker.__new__(worker.DownloadWorker)
    instance.db = Database()
    instance._save_download_summary('job', Meter())
    assert instance.db.committed
    assert instance.db.params == {'job_id': 'job', 'download_bytes': 2097152, 'download_seconds': 4}
    assert 'WHERE EXISTS' in instance.db.query
    assert 'ON CONFLICT' in instance.db.query


def test_redis_write_does_not_block_other_chunk_callbacks():
    entered, release = threading.Event(), threading.Event()

    class SlowRedis(Redis):
        def set(self, *args, **kwargs):
            entered.set()
            assert release.wait(2)
            super().set(*args, **kwargs)

    redis = SlowRedis()
    meter = DownloadSpeedMeter(redis, 'job')
    with meter.measure(), ThreadPoolExecutor() as pool:
        try:
            assert entered.wait(1)
            pool.submit(meter.add, 100).result(timeout=1)
            pool.submit(meter.add, 50).result(timeout=1)
            assert meter.total == 150
        finally:
            release.set()
    # A SET that was still in progress just before stop can't resurrect speed.
    assert speed_key('job') not in redis.values


def test_slow_downloads_stay_visible_until_a_sustained_stall(monkeypatch):
    monkeypatch.setattr(download_speed, 'PUBLISH_INTERVAL_SECONDS', 0.005)
    redis, clock = Redis(), Clock()
    meter = DownloadSpeedMeter(redis, 'job', clock=clock, wall_clock=clock)
    with meter.measure():
        assert redis.speed_at(clock.value) == 0.0
        for second in range(1, 21):
            if second % 5 == 0:
                meter.add(1048576)  # 1 MiB every five seconds.
            clock.value += 1
            rate = redis.speed_at(clock.value)
            if second >= 5:
                assert rate > 0
            if second >= 15:
                assert rate == 0.2
        for _ in range(15):
            clock.value += 1
            rate = redis.speed_at(clock.value)
        assert rate == 0.0
    assert read_download_speeds(redis, ['job'], now=clock.value) == {}


def test_failed_network_phase_removes_previous_speed_before_retry():
    redis, clock = Redis(), Clock()
    meter = DownloadSpeedMeter(redis, 'job', clock=clock, wall_clock=clock)
    with pytest.raises(OSError, match='read failed'), meter.measure():
        assert redis.speed_at(clock.value) == 0.0
        raise OSError('read failed')
    assert read_download_speeds(redis, ['job'], now=clock.value) == {}
