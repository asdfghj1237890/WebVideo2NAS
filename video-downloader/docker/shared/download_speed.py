"""CDN-to-NAS live throughput and download-phase summaries."""
import json
import math
import threading
import time
from collections import deque

TTL_SECONDS = 2 * 60 * 60
WINDOW_SECONDS = 3.0


def speed_key(job_id):
    return f"wv2nas:download_speed:{job_id}"


class DownloadSpeedMeter:
    """Aggregate network bytes across download threads; publish at most once/s.

    Bytes include retried response bodies. Muxing and local disk copies never
    call add(), so they cannot masquerade as network throughput.
    """
    def __init__(self, redis_client, job_id, *, clock=time.monotonic, wall_clock=time.time):
        self.redis = redis_client
        self.key = speed_key(job_id)
        self.clock, self.wall_clock = clock, wall_clock
        self.lock = threading.Lock()
        self.total = 0
        self.active_since = None
        self.active_seconds = 0.0
        self.last_publish = clock()
        self.samples = deque([(self.last_publish, 0)])
        try:
            self.redis.delete(self.key)  # A retry starts with no prior attempt's sample.
        except Exception:
            pass

    def start(self):
        with self.lock:
            if self.active_since is None:
                self.active_since = self.clock()
                self.samples = deque([(self.active_since, self.total)])
                self.last_publish = self.active_since
        self._publish({"bytes_per_second": 0, "updated_at": self.wall_clock()})

    def stop(self):
        with self.lock:
            if self.active_since is not None:
                self.active_seconds += max(0.0, self.clock() - self.active_since)
                self.active_since = None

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
            now = self.clock()
            self.total += byte_count
            # Coalesce bursts within 250ms, bounding state even on fast LANs.
            if len(self.samples) > 1 and int(now * 4) == int(self.samples[-1][0] * 4):
                self.samples[-1] = (now, self.total)
            else:
                self.samples.append((now, self.total))
            while len(self.samples) > 1 and self.samples[1][0] <= now - WINDOW_SECONDS:
                self.samples.popleft()
            if now - self.last_publish < 1.0:
                return
            self.last_publish = now
            start, baseline = self.samples[0]
            elapsed = now - start
            if elapsed <= 0:
                return
            sample = {"bytes_per_second": (self.total - baseline) / elapsed,
                      "updated_at": self.wall_clock()}
        self._publish(sample)

    def _publish(self, sample):
        # Network I/O never holds the lock used by chunk callbacks.
        try:
            self.redis.set(self.key, json.dumps(sample), ex=TTL_SECONDS)
        except Exception:
            pass  # Optional telemetry cannot fail a download.



def read_download_speeds(redis_client, job_ids, *, now=None):
    """Return MB/s (binary convention), decaying idle transfers to zero."""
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
                result[job_id] = round(rate / (1024 * 1024), 2) if now - at <= WINDOW_SECONDS else 0.0
        except (TypeError, ValueError, KeyError, OverflowError):
            continue
    return result
