"""CDN-to-NAS live throughput and download-phase summaries."""
import json
import math
import threading
import time
from collections import deque
from contextlib import contextmanager

import redis
from redis.backoff import NoBackoff
from redis.retry import Retry

TTL_SECONDS = 6
WINDOW_SECONDS = 15.0
PUBLISH_INTERVAL_SECONDS = 1.0


def create_speed_redis_client(url, configured_timeout):
    """Keep optional telemetry I/O short, even with a longer queue timeout."""
    timeout = min(configured_timeout, 0.25)
    pool = redis.ConnectionPool.from_url(url)
    # Apply the telemetry budget after parsing any timeout in the URL.
    pool.connection_kwargs.update(
        decode_responses=True,
        socket_connect_timeout=timeout,
        socket_timeout=timeout,
        retry=Retry(NoBackoff(), 0),
    )
    return redis.Redis.from_pool(pool)


def speed_key(job_id):
    return f"wv2nas:download_speed:{job_id}"


class DownloadSpeedMeter:
    """Count streamed media bytes and publish speed during each download phase."""

    def __init__(self, redis_client, job_id, *, clock=time.monotonic, wall_clock=time.time):
        self.redis = redis_client
        self.key = speed_key(job_id)
        self.clock, self.wall_clock = clock, wall_clock
        self.lock = threading.Lock()
        self.total = 0
        self.active_since = None
        self.active_seconds = 0.0

    @contextmanager
    def measure(self):
        """Publish only while this network phase is active, including on failure."""
        with self.lock:
            self.active_since = self.clock()
            baseline = (self.active_since, self.total)
        stop = threading.Event()
        publisher = threading.Thread(
            target=self._publish_until_stopped, args=(stop, baseline), daemon=True,
        )
        try:
            publisher.start()
        except RuntimeError:
            publisher = None  # Summary accounting still works without live telemetry.

        try:
            yield
        finally:
            with self.lock:
                self.active_seconds += max(0.0, self.clock() - self.active_since)
                self.active_since = None
            stop.set()
            # Finish cleanup before assembly or a subsequent track can start.
            # Redis uses the short telemetry budget without retries.
            if publisher is not None:
                publisher.join()

    def summary(self):
        with self.lock:
            seconds = self.active_seconds
            if self.active_since is not None:
                seconds += max(0.0, self.clock() - self.active_since)
            if self.total <= 0 or seconds <= 0:
                return None
            return {"download_bytes": self.total, "download_seconds": seconds}

    def add(self, byte_count):
        if byte_count <= 0:
            return
        with self.lock:
            self.total += byte_count

    def _publish_until_stopped(self, stop, baseline):
        samples = deque([baseline])
        try:
            while not stop.is_set():
                with self.lock:
                    now, total, updated_at = self.clock(), self.total, self.wall_clock()
                if now > samples[-1][0]:
                    samples.append((now, total))
                while len(samples) > 1 and samples[1][0] <= now - WINDOW_SECONDS:
                    samples.popleft()
                start, previous_total = samples[0]
                elapsed = now - start
                sample = {
                    "bytes_per_second": (total - previous_total) / elapsed if elapsed > 0 else 0.0,
                    "updated_at": updated_at,
                }
                try:
                    self.redis.set(self.key, json.dumps(sample), ex=TTL_SECONDS)
                except Exception:
                    pass  # Optional telemetry cannot fail a download.
                stop.wait(PUBLISH_INTERVAL_SECONDS)
        finally:
            # Delete after any pending SET on this phase's publisher. On Redis
            # failure, the previous sample expires within its short TTL.
            try:
                self.redis.delete(self.key)
            except Exception:
                pass


def read_download_speeds(redis_client, job_ids, *, now=None):
    """Return fresh MB/s (binary convention) samples for active transfers."""
    ids = list(dict.fromkeys(str(value) for value in job_ids))
    if not ids:
        return {}
    try:
        values = redis_client.mget([speed_key(value) for value in ids])
    except Exception:
        return {}
    now = time.time() if now is None else now
    result = {}
    for job_id, raw in zip(ids, values):
        try:
            sample = json.loads(raw)
            rate, at = float(sample['bytes_per_second']), float(sample['updated_at'])
            if math.isfinite(rate) and math.isfinite(at) and rate >= 0 and -1 <= now - at <= TTL_SECONDS:
                result[job_id] = round(rate / (1024 * 1024), 2)
        except (TypeError, ValueError, KeyError, OverflowError):
            continue
    return result
