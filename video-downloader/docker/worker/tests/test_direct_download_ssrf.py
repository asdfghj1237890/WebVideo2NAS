"""Direct-download redirect handling (GHSA-vfxp-84cq-wv6f).

Runs the real _process_direct_download over a real requests.Session and only
replaces the transport adapter, so redirect following, header stripping and
URL parsing are the ones production uses. The adapter records the URL each
request would actually connect to.
"""

from __future__ import annotations

import io
import ipaddress
import sys
import threading
from pathlib import Path
from urllib.parse import urlparse

import pytest
import requests
from requests.adapters import HTTPAdapter
from urllib3.response import HTTPResponse

WORKER_DIR = Path(__file__).resolve().parents[1]
if str(WORKER_DIR) not in sys.path:
    sys.path.insert(0, str(WORKER_DIR))

import downloader  # noqa: E402
import ssl_adapter  # noqa: E402
import worker  # noqa: E402
from shared import security  # noqa: E402

JOB_URL = "https://public.example/leak.mp4"
CAPTURED = {
    "Cookie": "sid=secret",
    "Authorization": "Bearer secret",
    "X-Token": "secret",
    "User-Agent": "browser",
}
CREDENTIALS = {"cookie", "authorization", "x-token", "referer", "origin"}
LARGE = 64 * 1024 * 1024  # over the 32MB threshold: multi-connection download

# Each of the four fetches, told apart by its Range header and, for the two
# un-ranged ones, by order.
FETCHES = ["initial", "probe", "single", "part"]


class _Adapter(HTTPAdapter):
    """Answers JOB_URL like a range-capable origin, except that the fetch
    named `redirect_on` (or every fetch, for "all") 302s to `location`."""

    def __init__(self, location=None, redirect_on="all", total=LARGE):
        super().__init__()
        self.location = location
        self.redirect_on = redirect_on
        self.total = total
        self.requests = []
        self._plain_seen = 0
        self._lock = threading.Lock()

    def _fetch_kind(self, rng):
        if rng == "bytes=0-0":
            return "probe"
        if rng:
            return "part"
        with self._lock:
            self._plain_seen += 1
            return "initial" if self._plain_seen == 1 else "single"

    def send(self, request, **_kwargs):
        rng = request.headers.get("Range")
        with self._lock:
            self.requests.append(request)
        if request.url == JOB_URL and self.location:
            kind = self._fetch_kind(rng)
            if self.redirect_on in ("all", kind):
                return self._respond(request, 302, {"Location": self.location})
        if rng:
            return self._respond(
                request, 206, {"Content-Range": f"{rng.replace('=', ' ')}/{self.total}"}, b"media",
            )
        return self._respond(request, 200, {"Content-Length": str(self.total)}, b"media")

    def _respond(self, request, status, headers, body=b""):
        raw = HTTPResponse(
            body=io.BytesIO(body), headers=headers, status=status,
            preload_content=False, enforce_content_length=False,
        )
        return self.build_response(request, raw)

    @property
    def foreign(self):
        """Requests that left the job URL's host."""
        return [r for r in self.requests if urlparse(r.url).hostname != "public.example"]


@pytest.fixture
def run(monkeypatch, tmp_path):
    def _run(adapter, *, guard=True, job_url=JOB_URL):
        monkeypatch.setenv("SSRF_GUARD", "true" if guard else "false")
        monkeypatch.setattr(worker, "SSRF_GUARD_ENABLED", guard)

        def resolve(host):
            public = host.endswith(".example")
            return [ipaddress.ip_address("8.8.8.8" if public else "127.0.0.1")]

        monkeypatch.setattr(security, "resolve_host_ips", resolve)
        monkeypatch.setattr(worker, "_resolve_host_ips", resolve)
        monkeypatch.setattr(worker, "resolve_output_dir", lambda _subdir: tmp_path)

        def make_session():
            session = requests.Session()
            session.trust_env = False
            session.mount("https://", adapter)
            session.mount("http://", adapter)
            return session

        monkeypatch.setattr(ssl_adapter, "create_legacy_session", make_session)

        w = worker.DownloadWorker.__new__(worker.DownloadWorker)
        w._current_reservation = None
        w.outcome = None
        w.is_job_cancelled = lambda _id: False
        w.update_job_status = lambda *_a, **_k: True
        w._probe_duration_seconds = lambda _path: None

        def completed(_id, path, _size, *, context):
            w.outcome = Path(path).read_bytes()
            return True

        def failed(_id, _job, error):
            w.outcome = error

        w._commit_published_output = completed
        w._handle_job_failure = failed
        w._process_direct_download("job1", {
            "url": job_url,
            "title": "clip",
            "headers": dict(CAPTURED),
            "referer": "https://site.example/watch?token=secret",
            "source_page": "https://site.example/watch",
        })
        return w.outcome

    return _run


@pytest.mark.parametrize("location", [
    "http://169.254.169.254/latest/meta-data/",
    "http://127.0.0.1:8080/admin",
    # Validated as public.example by urlparse, connected to 169.254.169.254.
    "http://169.254.169.254\\@public.example/../../latest/meta-data/",
    # Validated as ss.attacker.example, connected to xn--zca.attacker.example.
    # (UTF-8 bytes read as latin-1, which is how header values arrive.)
    "http://ß.attacker.example/".encode("utf-8").decode("latin-1"),
    # Validated as a literal "%2e" name, connected to internal.attacker.example.
    "http://internal%2eattacker.example/",
])
@pytest.mark.parametrize("fetch", FETCHES)
def test_redirect_to_internal_host_is_never_requested(run, fetch, location):
    # "single" is only reached below the multi-connection threshold.
    adapter = _Adapter(location, redirect_on=fetch, total=1024 if fetch == "single" else LARGE)

    outcome = run(adapter)

    assert adapter.foreign == []
    if fetch == "part":
        # A refused part falls back to the (un-redirected) single stream.
        assert outcome == b"media"
    else:
        assert isinstance(outcome, security.SsrfBlocked)


@pytest.mark.parametrize("total", [1024, LARGE])
def test_foreign_redirect_gets_no_captured_credentials(run, total):
    adapter = _Adapter("https://cdn.example/file.mp4", total=total)

    outcome = run(adapter)

    # initial + probe + (single stream | four parts) all ended on the CDN.
    assert len(adapter.foreign) == (3 if total == 1024 else 6)
    for request in adapter.foreign:
        assert not CREDENTIALS & {name.lower() for name in request.headers}
        assert request.headers["User-Agent"] == "browser"
    assert outcome == (b"media" if total == 1024 else b"media" * 4)


def test_range_headers_survive_a_foreign_redirect(run):
    adapter = _Adapter("https://cdn.example/file.mp4")

    run(adapter)

    ranges = {r.headers.get("Range") for r in adapter.foreign}
    quarter = LARGE // 4
    assert ranges == {None, "bytes=0-0"} | {
        f"bytes={i * quarter}-{(i + 1) * quarter - 1}" for i in range(4)
    }


def test_same_origin_redirect_keeps_captured_headers(run):
    adapter = _Adapter("/moved.mp4", total=1024)

    assert run(adapter) == b"media"

    moved = [r for r in adapter.requests if r.url.endswith("/moved.mp4")]
    assert len(moved) == 3
    for request in moved:
        assert request.headers["Cookie"] == "sid=secret"
        assert request.headers["Referer"] == "https://site.example/watch?token=secret"


def test_host_headers_file_can_restore_a_referer_for_a_foreign_cdn(run, monkeypatch):
    monkeypatch.setattr(
        downloader, "get_host_headers_for",
        lambda host: {"Referer": "https://site.example/"} if host == "cdn.example" else {},
    )
    adapter = _Adapter("https://cdn.example/file.mp4", total=1024)

    assert run(adapter) == b"media"

    assert {r.headers.get("Referer") for r in adapter.foreign} == {"https://site.example/"}


def test_redirect_loop_fails_the_job(run):
    adapter = _Adapter(JOB_URL)

    assert isinstance(run(adapter), security.SsrfBlocked)


def test_guard_off_keeps_native_redirects_and_lan_sources(run):
    """Default deployments: exactly what requests did before this fix."""
    adapter = _Adapter("http://192.168.1.10/file.mp4", total=1024)

    assert run(adapter, guard=False) == b"media"

    assert len(adapter.foreign) == 3
    for request in adapter.foreign:
        assert "Cookie" not in request.headers
        assert "Authorization" not in request.headers
        assert request.headers["Referer"] == "https://site.example/watch?token=secret"


@pytest.mark.parametrize("guard", [True, False])
def test_download_without_redirect_is_unchanged(run, guard):
    adapter = _Adapter()

    assert run(adapter, guard=guard) == b"media" * 4

    assert adapter.foreign == []
    for request in adapter.requests:
        for name, value in CAPTURED.items():
            assert request.headers[name] == value
