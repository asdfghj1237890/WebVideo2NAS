import json
from concurrent.futures import ThreadPoolExecutor

import pytest

from shared.download_speed import DownloadSpeedMeter, read_download_speeds, speed_key, TTL_SECONDS


class Clock:
    value = 100.0
    def __call__(self):
        return self.value


class Redis:
    def __init__(self):
        self.values = {}
        self.writes = []
    def delete(self, key):
        self.values.pop(key, None)
    def set(self, key, value, ex):
        self.values[key] = value
        self.writes.append((key, ex))
    def mget(self, keys):
        return [self.values.get(key) for key in keys]


def test_counts_concurrent_bytes_and_excludes_idle_mux_time():
    redis, clock = Redis(), Clock()
    meter = DownloadSpeedMeter(redis, 'job', clock=clock, wall_clock=clock)
    clock.value += 50  # manifest planning is not download time
    meter.start()
    clock.value += 1
    with ThreadPoolExecutor(max_workers=8) as pool:
        list(pool.map(meter.add, [1024] * 1024))
    clock.value += 1
    meter.add(1048576)
    meter.stop()
    clock.value += 100  # local merging is not download time
    assert meter.summary() == {'download_bytes': 2097152, 'download_seconds': 2}
    assert len(redis.writes) == 3
    assert all(ttl == TTL_SECONDS for _, ttl in redis.writes)
    assert read_download_speeds(redis, ['job'], now=152) == {'job': 1.0}
    assert read_download_speeds(redis, ['job'], now=clock.value) == {'job': 0.0}
    meter.start()
    clock.value += 1
    meter.add(1048576)
    meter.stop()
    assert meter.summary() == {'download_bytes': 3145728, 'download_seconds': 3}
    assert read_download_speeds(redis, ['job'], now=clock.value) == {'job': 1.0}


@pytest.mark.parametrize('raw', [None, 'bad json', '{}', '[]', 'null',
    '{"bytes_per_second":-1,"updated_at":100}',
    '{"bytes_per_second":"nan","updated_at":100}',
    '{"bytes_per_second":1,"updated_at":-10000}',
    '{"bytes_per_second":1,"updated_at":110}'])
def test_ignores_missing_stale_and_malformed_samples(raw):
    redis = Redis()
    redis.values[speed_key('job')] = raw
    assert read_download_speeds(redis, ['job'], now=100) == {}


def test_metrics_outage_does_not_fail_download_and_retry_clears_sample():
    class BrokenRedis:
        def __getattr__(self, _):
            def fail(*args, **kwargs):
                raise ConnectionError('unavailable')
            return fail
    clock = Clock()
    meter = DownloadSpeedMeter(BrokenRedis(), 'job', clock=clock)
    meter.start()
    clock.value += 1
    meter.add(10)
    meter.stop()
    assert meter.summary() == {'download_bytes': 10, 'download_seconds': 1}
    assert read_download_speeds(BrokenRedis(), ['job']) == {}
    redis = Redis()
    redis.values[speed_key('job')] = 'old sample'
    meter = DownloadSpeedMeter(redis, 'job')
    assert speed_key('job') not in redis.values
    assert meter.summary() is None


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
    import threading
    clock=Clock()
    entered, release = threading.Event(), threading.Event()
    class SlowRedis(Redis):
        def set(self,*args,**kwargs):
            entered.set()
            assert release.wait(2)
            super().set(*args,**kwargs)
    meter=DownloadSpeedMeter(SlowRedis(),'job',clock=clock,wall_clock=clock)
    clock.value+=1
    writer=threading.Thread(target=meter.add,args=(100,));writer.start()
    try:
        assert entered.wait(1)
        with ThreadPoolExecutor() as pool:
            pool.submit(meter.add,50).result(timeout=1)
        assert meter.total==150
    finally:
        release.set();writer.join(2)


def test_slow_or_stalled_transfer_stays_visible_as_zero_between_chunks():
    redis,clock=Redis(),Clock()
    meter=DownloadSpeedMeter(redis,'job',clock=clock,wall_clock=clock);meter.start()
    assert read_download_speeds(redis,['job'],now=clock.value)=={'job':0.0}
    clock.value+=10;meter.add(1048576)
    assert read_download_speeds(redis,['job'],now=clock.value)=={'job':0.1}
    assert read_download_speeds(redis,['job'],now=clock.value+10)=={'job':0.0}
