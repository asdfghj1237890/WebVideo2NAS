"""Direct (mp4/mov) download across redirects, with and without SSRF_GUARD.

The real ``_process_direct_download`` and a real ``requests.Session`` run
against an in-memory transport, so every recorded request is what would go
out on the wire. ``source.example`` is the job's own host.
"""

from __future__ import annotations

import io
import ipaddress
import os
import threading
from email.message import Message
from types import SimpleNamespace

import pytest
import requests
import urllib3
from requests.adapters import HTTPAdapter

JOB_URL = "https://source.example/f.mp4"
FOREIGN_URL = "https://cdn.foreign.example/f.mp4?sig=1"
PAGE = "https://source.example/watch?token=secret"
PAGE_ORIGIN = "https://source.example/"
CAPTURED = {
    "Cookie": "sid=secret",
    "Authorization": "Bearer secret",
    "X-Playback-Token": "secret",
    "X-WV2NAS-Format": "mp4",
    "Accept-Language": "zh-TW",
    "Sec-Fetch-Mode": "cors",
    "User-Agent": "browser",
}
LARGE = 32 * 1024 * 1024  # at or above this the job downloads in four parts
SMALL = 1024
KINDS = ["initial", "probe", "single", "part"]
# What one job asks its own host for, in order, when ranges are supported.
SMALL_JOB = ["initial", "probe", "single"]
LARGE_JOB = ["initial", "probe", "part", "part", "part", "part"]
# Headers a host outside the boundary may see.
PUBLIC = {
    "accept", "accept-encoding", "accept-language", "connection", "range",
    "sec-fetch-mode", "user-agent",
}


def _size_for(kind):
    return LARGE if kind == "part" else SMALL


class _Wire(HTTPAdapter):
    """Transport that records every request and answers like an origin.

    ``redirect(kind, url)`` returns a Location (or ``(status, location)``) to
    answer that request with a redirect, or None. ``refuse(seen)`` returns a
    status (401/403) to refuse a request that would otherwise be served.
    """

    def __init__(self, size, redirect, refuse, set_cookie, ranges, body):
        super().__init__()
        self.size = size
        self.redirect = redirect
        self.refuse = refuse
        self.set_cookie = set_cookie
        self.ranges = ranges
        self.body = body
        self.requests = []
        self.bodies = []
        self.lock = threading.Lock()
        self.plain_started = False

    def _kind(self, request):
        wanted = request.headers.get("Range")
        if wanted == "bytes=0-0":
            return "probe"
        if wanted:
            return "part"
        # A redirected or refused request is followed by one of the same kind.
        if self.requests and self.requests[-1].status != 200 and (
            "Range" not in self.requests[-1].headers
        ):
            return self.requests[-1].kind
        kind = "single" if self.plain_started else "initial"
        self.plain_started = True
        return kind

    def send(self, request, **kwargs):
        with self.lock:
            seen = SimpleNamespace(
                kind=self._kind(request),
                url=request.url,
                # The host urllib3 really connects to.
                host=urllib3.util.parse_url(request.url).host,
                headers=dict(request.headers),
                timeout=kwargs["timeout"],
                status=200,
            )
            self.requests.append(seen)
            location = self.redirect(seen.kind, request.url)
            if location is not None:
                status, location = (
                    location if isinstance(location, tuple) else (302, location)
                )
                seen.status = status
        # Outside the lock, so a test can hold parallel requests back.
        refused = None if location is not None else self.refuse(seen)
        if refused:
            seen.status = refused
        if location is not None:
            return self._respond(
                request, status, {"Location": location, "Content-Length": "0"},
                b"", self.set_cookie,
            )
        if refused:
            return self._respond(request, refused, {"Content-Length": "2"}, b"no")
        wanted = request.headers.get("Range")
        if wanted and self.ranges:
            span = wanted.split("=", 1)[1]
            body = b"x" if span == "0-0" else f"[{span}]".encode()
            return self._respond(
                request, 206, {"Content-Range": f"bytes {span}/{self.size}"},
                body,
            )
        return self._respond(
            request, 200, {"Content-Length": str(self.size)}, self.body,
        )

    def _respond(self, request, status, headers, body, set_cookie=None):
        message = Message()
        if set_cookie:
            message["Set-Cookie"] = set_cookie
        raw = io.BytesIO(body)
        with self.lock:
            self.bodies.append(raw)
        return self.build_response(
            request,
            urllib3.HTTPResponse(
                body=raw,
                headers=headers,
                status=status,
                preload_content=False,
                enforce_content_length=False,
                original_response=SimpleNamespace(
                    msg=message, close=lambda: None, isclosed=lambda: True,
                ),
            ),
        )


class _Job:
    """Outcome of one ``_process_direct_download`` run."""

    def __init__(self, wire, output_dir):
        self.wire = wire
        self.output_dir = output_dir
        self.statuses = []
        self.failures = []

    @property
    def requests(self):
        return self.wire.requests

    def to(self, host):
        return [seen for seen in self.requests if seen.host == host]

    @property
    def completed(self):
        return not self.failures and "completed" in self.statuses

    @property
    def output(self):
        (path,) = self.output_dir.iterdir()
        return path.read_bytes()


@pytest.fixture
def run(monkeypatch, tmp_path):
    import downloader as downloader_mod
    import shared.security as security_mod
    import ssl_adapter
    import worker as worker_mod

    output_dir = tmp_path / "out"
    monkeypatch.setattr(
        worker_mod, "resolve_output_dir", lambda _subdir: output_dir,
    )

    def resolve(host):
        try:
            return [ipaddress.ip_address(host)]
        except ValueError:
            return [ipaddress.ip_address("8.8.8.8")]

    monkeypatch.setattr(security_mod, "resolve_host_ips", resolve)
    monkeypatch.setattr(worker_mod, "_resolve_host_ips", resolve)

    def _run(
        redirect=lambda _kind, _url: None,
        *,
        refuse=lambda _seen: None,
        size=SMALL,
        url=JOB_URL,
        headers=None,
        guard=False,
        host_headers=None,
        set_cookie=None,
        ranges=True,
        body=b"whole file",
        cancelled=lambda _wire: False,
        **job_fields,
    ):
        monkeypatch.setenv("SSRF_GUARD", "true" if guard else "false")
        monkeypatch.setattr(worker_mod, "SSRF_GUARD_ENABLED", guard)
        monkeypatch.setattr(
            downloader_mod, "_HOST_HEADERS_BY_HOST", host_headers or {},
        )
        wire = _Wire(size, redirect, refuse, set_cookie, ranges, body)

        def create_session():
            session = requests.Session()
            session.trust_env = False
            session.mount("https://", wire)
            session.mount("http://", wire)
            return session

        monkeypatch.setattr(
            ssl_adapter, "create_legacy_session", create_session,
        )
        job = _Job(wire, output_dir)
        worker = worker_mod.DownloadWorker.__new__(worker_mod.DownloadWorker)
        worker._current_reservation = None
        worker.is_job_cancelled = lambda _job_id: cancelled(wire)
        worker._probe_duration_seconds = lambda _path: None
        worker._handle_job_failure = (
            lambda _job_id, _job, error: job.failures.append(error)
        )

        def update_job_status(_job_id, status, **_fields):
            job.statuses.append(status)
            return True

        worker.update_job_status = update_job_status
        worker._process_direct_download("job-direct", {
            "url": url,
            "title": "video",
            "headers": dict(CAPTURED if headers is None else headers),
            "referer": PAGE,
            "source_page": PAGE,
            **job_fields,
        })
        return job

    return _run


def _host(url):
    return urllib3.util.parse_url(url).host


def _redirect_only(kind, location, host="source.example"):
    def redirect(seen_kind, url):
        if seen_kind == kind and _host(url) == host:
            return location
        return None

    return redirect


def _redirect_all(location, host="source.example"):
    def redirect(_kind, url):
        return location if _host(url) == host else None

    return redirect


def _refuse_without_referer(host="cdn.foreign.example", status=403):
    def refuse(seen):
        if seen.host == host and "Referer" not in seen.headers:
            return status
        return None

    return refuse


def _expected_output(size):
    if size < LARGE:
        return b"whole file"
    part = size // 4
    return b"".join(
        f"[{index * part}-{index * part + part - 1}]".encode()
        for index in range(4)
    )


def _names(seen):
    return {name.lower() for name in seen.headers}


def _assert_full_captured(seen):
    assert seen.headers["Referer"] == PAGE
    assert seen.headers["Origin"] == "https://source.example"
    assert seen.headers["Cookie"] == "sid=secret"
    assert seen.headers["Authorization"] == "Bearer secret"
    assert seen.headers["X-Playback-Token"] == "secret"
    assert "x-wv2nas-format" not in _names(seen)


# --- hosts outside the boundary get no captured header ----------------------


@pytest.mark.parametrize("guard", [False, True])
@pytest.mark.parametrize("kind", KINDS)
def test_redirect_to_foreign_host_carries_no_captured_header(run, kind, guard):
    job = run(
        _redirect_only(kind, FOREIGN_URL), size=_size_for(kind), guard=guard,
    )

    foreign = job.to("cdn.foreign.example")
    assert [seen.kind for seen in foreign] == [kind] * (4 if kind == "part" else 1)
    for seen in foreign:
        assert "secret" not in repr(seen.headers)
        assert "source.example" not in repr(seen.headers)
        assert _names(seen) <= PUBLIC
        # Representation headers still go along.
        assert seen.headers["User-Agent"] == "browser"
        assert seen.headers["Accept-Language"] == "zh-TW"
        assert seen.headers["Sec-Fetch-Mode"] == "cors"
        assert ("range" in _names(seen)) == (kind in ("probe", "part"))
    for seen in job.to("source.example"):
        _assert_full_captured(seen)
    assert job.completed
    assert job.output == _expected_output(_size_for(kind))


@pytest.mark.parametrize("status", [301, 302, 303, 307, 308])
def test_every_redirect_status_is_scoped(run, status):
    job = run(_redirect_all((status, FOREIGN_URL)))

    assert len(job.to("cdn.foreign.example")) == 3
    for seen in job.to("cdn.foreign.example"):
        assert _names(seen) <= PUBLIC
    assert job.completed


@pytest.mark.parametrize("spelling", [str.lower, str.upper])
def test_header_spelling_does_not_matter(run, spelling):
    headers = {
        spelling(name): value for name, value in {
            **CAPTURED, "Referer": PAGE, "Origin": "https://source.example",
        }.items() if name != "X-WV2NAS-Format"
    }
    job = run(
        _redirect_all(FOREIGN_URL), headers=headers, referer=None,
        source_page=None,
    )

    for seen in job.to("cdn.foreign.example"):
        assert _names(seen) <= PUBLIC
    for seen in job.to("source.example"):
        assert {"cookie", "referer", "authorization"} <= _names(seen)


@pytest.mark.parametrize("location", [
    "https://example/f.mp4",                  # parent of the job host
    "https://evilsource.example/f.mp4",       # suffix without a dot
    "https://source.example.evil.test/f.mp4",
    "https://source.example@evil.test/f.mp4",
    "https://evil.test/f.mp4#@source.example/",
    "//evil.test/f.mp4",
    "http://source.example/f.mp4",            # downgrade on the same host
    "https://source.example:8443/f.mp4",      # another port is another origin
])
def test_only_the_job_origin_and_deeper_subdomains_are_trusted(run, location):
    job = run(lambda _kind, url: location if url == JOB_URL else None)

    moved = [seen for seen in job.requests if seen.url != JOB_URL]
    assert len(moved) == 3
    for seen in moved:
        assert _names(seen) <= PUBLIC


def test_second_foreign_hop_is_scoped_too(run):
    def redirect(_kind, url):
        return {
            JOB_URL: FOREIGN_URL,
            FOREIGN_URL: "https://edge.other.example/f.mp4",
        }.get(url)

    job = run(redirect)

    assert len(job.requests) == 9
    for seen in job.requests:
        if seen.url != JOB_URL:
            assert _names(seen) <= PUBLIC
    assert job.completed


@pytest.mark.parametrize("location", [
    "https://evil.test\\.source.example/f.mp4",
    "https://evil.test\\@source.example/f.mp4",
    "https://evil.test\\@www.source.example/f.mp4",
])
def test_backslash_cannot_pass_a_foreign_host_off_as_trusted(run, location):
    """urlparse and urllib3 disagree on where this authority ends."""
    job = run(
        lambda _kind, url: location if url == JOB_URL else None,
        host_headers={"source.example": {"X-Operator": "secret"}},
    )

    assert len(job.to("evil.test")) == 3
    for seen in job.to("evil.test"):
        assert _names(seen) <= PUBLIC


def test_backslash_redirect_is_refused_with_the_guard_on(run):
    job = run(
        lambda _kind, url: (
            "https://evil.test\\@www.source.example/f.mp4"
            if url == JOB_URL else None
        ),
        guard=True,
    )

    assert job.to("evil.test") == []
    assert not job.completed


# --- HOST_HEADERS_FILE -------------------------------------------------------


def test_operator_headers_reach_only_the_host_they_name(run):
    job = run(_redirect_all(FOREIGN_URL), host_headers={
        "foreign.example": {"Referer": "https://operator.example/"},
    })

    foreign = job.to("cdn.foreign.example")
    assert len(foreign) == 3
    for seen in foreign:
        assert seen.headers["Referer"] == "https://operator.example/"
        assert _names(seen) <= PUBLIC | {"referer"}
    for seen in job.to("source.example"):
        assert seen.headers["Referer"] == PAGE


def test_operator_headers_for_the_job_host_do_not_follow_a_redirect(run):
    job = run(_redirect_all(FOREIGN_URL), host_headers={
        "source.example": {"X-Operator": "secret", "cookie": "op=secret"},
    })

    for seen in job.to("source.example"):
        assert seen.headers["X-Operator"] == "secret"
        assert [
            value for name, value in seen.headers.items()
            if name.lower() == "cookie"
        ] == ["op=secret"]
    for seen in job.to("cdn.foreign.example"):
        assert _names(seen) <= PUBLIC


# --- inside the boundary ----------------------------------------------------


@pytest.mark.parametrize("guard", [False, True])
@pytest.mark.parametrize("location", [
    "https://source.example/moved/f.mp4",
    "/moved/f.mp4",
    "https://media.source.example/f.mp4",
])
@pytest.mark.parametrize("kind", KINDS)
def test_redirect_inside_the_boundary_keeps_captured_headers(
    run, kind, location, guard,
):
    """Same rule with and without the guard: the job origin and its deeper
    subdomains get what the browser sent the job URL."""
    def redirect(seen_kind, url):
        return location if seen_kind == kind and url == JOB_URL else None

    job = run(redirect, size=_size_for(kind), guard=guard)

    moved = [seen for seen in job.requests if seen.url != JOB_URL]
    assert len(moved) == (4 if kind == "part" else 1)
    for seen in moved:
        assert seen.kind == kind
        _assert_full_captured(seen)
    assert job.completed


@pytest.mark.parametrize("url", [
    "http://localhost:8080/f.mp4",
    "http://media.localhost/f.mp4",
    "https://b\u00fccher.example/f.mp4",
    "http://192.168.1.10./f.mp4",
    "http://127.1/f.mp4",
])
@pytest.mark.parametrize("redirected", [False, True])
def test_job_host_of_any_spelling_trusts_itself(run, url, redirected):
    """The job's own authority gets what the browser sent it, even when
    clients read that authority differently; it is the same text."""
    job = run(
        (lambda _kind, target: (
            None if target.endswith("/moved.mp4") else "/moved.mp4"
        ))
        if redirected else (lambda *_args: None),
        url=url,
        host_headers={"localhost": {"X-Operator": "1"}},
    )

    assert len(job.requests) == 3 * (2 if redirected else 1)
    for seen in job.requests:
        _assert_full_captured(seen)
        assert ("X-Operator" in seen.headers) == ("localhost" in url)
    assert job.completed


def test_internationalized_job_host_trusts_itself(run):
    moved = "https://media.xn--p3t423b.example/f.mp4"
    job = run(
        lambda _kind, url: None if url == moved else moved,
        url="https://xn--p3t423b.example/f.mp4",
    )

    assert len(job.to("media.xn--p3t423b.example")) == 3
    for seen in job.requests:
        assert seen.headers["Referer"] == PAGE
    assert job.completed


# --- redirects --------------------------------------------------------------


def test_non_ascii_location_is_read_as_utf8(run):
    """http.client hands header bytes over as latin-1."""
    location = "/影片.mp4".encode().decode("latin-1")
    job = run(lambda _kind, url: location if url == JOB_URL else None)

    moved = {seen.url for seen in job.requests if seen.url != JOB_URL}
    assert moved == {"https://source.example/%E5%BD%B1%E7%89%87.mp4"}
    assert job.completed


# Each mode keeps its limit: requests' 30 without the guard, 10 with it.
@pytest.mark.parametrize("guard, limit", [(False, 30), (True, 10)])
def test_redirect_limit_is_unchanged(run, guard, limit):
    def redirect(_kind, url):
        step = int(url.rpartition("=")[2]) if "=" in url else 0
        return f"/f.mp4?step={step + 1}" if step < limit else None

    job = run(redirect, guard=guard)

    assert len(job.requests) == 3 * (limit + 1)
    assert job.completed


@pytest.mark.parametrize("guard, limit", [(False, 30), (True, 10)])
def test_redirect_loop_stops_at_the_limit(run, guard, limit):
    job = run(lambda _kind, _url: JOB_URL, guard=guard)

    assert len(job.requests) == limit + 1
    assert len(job.failures) == 1
    assert not job.completed


# --- no extra requests, same bytes ------------------------------------------


@pytest.mark.parametrize("guard", [False, True])
@pytest.mark.parametrize("size, expected", [
    (SMALL, SMALL_JOB), (LARGE, LARGE_JOB),
])
@pytest.mark.parametrize("redirected", [False, True])
def test_request_count_is_unchanged(run, size, expected, redirected, guard):
    redirect = _redirect_all(FOREIGN_URL) if redirected else lambda *_args: None
    job = run(redirect, size=size, guard=guard)

    own = job.to("source.example")
    assert sorted(seen.kind for seen in own) == sorted(expected)
    assert [seen.kind for seen in own][:2] == expected[:2]
    assert len(job.requests) == len(expected) * (2 if redirected else 1)
    assert {seen.timeout for seen in job.requests} == {30}
    assert job.completed
    assert job.output == _expected_output(size)


def test_range_parts_cover_the_file_after_a_redirect(run):
    job = run(_redirect_all(FOREIGN_URL), size=LARGE + 3)

    part = (LARGE + 3) // 4
    expected = [
        f"bytes={index * part}-"
        f"{index * part + part - 1 if index < 3 else LARGE + 2}"
        for index in range(4)
    ]
    for host in ("source.example", "cdn.foreign.example"):
        parts = [seen for seen in job.to(host) if seen.kind == "part"]
        assert sorted(seen.headers["Range"] for seen in parts) == sorted(expected)
        for seen in parts:
            assert seen.headers["Accept-Encoding"] == "identity"
    assert job.output == b"".join(
        f"[{span.split('=')[1]}]".encode() for span in expected
    )


def test_origin_without_ranges_is_streamed_after_a_redirect(run):
    job = run(_redirect_all(FOREIGN_URL), size=LARGE, ranges=False)

    assert [seen.kind for seen in job.to("source.example")] == SMALL_JOB
    assert len(job.requests) == 6
    assert job.output == b"whole file"


def test_captured_range_is_not_forwarded(run):
    job = run(headers={**CAPTURED, "Range": "bytes=5-9", "range": "bytes=5-9"})

    assert "range" not in _names(job.requests[0])
    assert job.completed


# --- a host outside the boundary that wants a Referer -----------------------


@pytest.mark.parametrize("status", [401, 403])
@pytest.mark.parametrize("size", [SMALL, LARGE])
def test_refused_foreign_host_is_retried_once_with_the_page_origin(
    run, size, status,
):
    job = run(
        _redirect_all(FOREIGN_URL), refuse=_refuse_without_referer(status=status),
        size=size,
    )

    foreign = job.to("cdn.foreign.example")
    # The first request is refused, then everything carries the origin.
    assert [seen.status for seen in foreign][:2] == [status, 200]
    assert "referer" not in _names(foreign[0])
    for seen in foreign[1:]:
        assert seen.headers["Referer"] == PAGE_ORIGIN
        assert _names(seen) <= PUBLIC | {"referer"}
    for seen in job.to("source.example"):
        _assert_full_captured(seen)
    expected = SMALL_JOB if size == SMALL else LARGE_JOB
    assert len(job.requests) == 2 * len(expected) + 2
    assert job.completed
    assert job.output == _expected_output(size)


def test_foreign_host_that_still_refuses_is_asked_only_twice(run):
    job = run(_redirect_all(FOREIGN_URL), refuse=lambda seen: (
        403 if seen.host == "cdn.foreign.example" else None
    ))

    assert [seen.host for seen in job.requests] == [
        "source.example", "cdn.foreign.example",
    ] * 2
    assert len(job.failures) == 1
    assert not job.completed


@pytest.mark.parametrize("refusing, location", [
    ("source.example", None),                       # no redirect at all
    ("media.source.example", "https://media.source.example/f.mp4"),
])
def test_refusal_inside_the_boundary_is_not_retried(run, refusing, location):
    job = run(
        _redirect_all(location) if location else lambda *_args: None,
        refuse=lambda seen: 403 if seen.host == refusing else None,
    )

    assert len(job.requests) == (2 if location else 1)
    assert len(job.failures) == 1


def test_page_origin_from_the_captured_referer(run):
    job = run(
        _redirect_all(FOREIGN_URL), refuse=_refuse_without_referer(),
        headers={**CAPTURED, "referer": "https://page.example/w?t=1"},
        referer=None, source_page=None,
    )

    assert job.to("cdn.foreign.example")[-1].headers["Referer"] == (
        "https://page.example/"
    )
    assert job.completed


@pytest.mark.parametrize("fields", [
    {"referer": None, "source_page": None},
    {"referer": "not a url", "source_page": None},
])
def test_without_a_page_there_is_no_retry(run, fields):
    job = run(
        _redirect_all(FOREIGN_URL), refuse=_refuse_without_referer(), **fields,
    )

    assert len(job.requests) == 2
    assert len(job.failures) == 1


def test_page_origin_is_not_sent_from_https_down_to_http(run):
    job = run(
        _redirect_all("http://cdn.foreign.example/f.mp4"),
        refuse=_refuse_without_referer(),
    )

    assert len(job.requests) == 2
    assert "referer" not in _names(job.requests[1])
    assert len(job.failures) == 1


def test_operator_referer_is_kept_after_a_refusal(run):
    job = run(
        _redirect_all(FOREIGN_URL),
        refuse=lambda seen: (
            403 if seen.host == "cdn.foreign.example"
            and seen.headers.get("X-Pass") != "1" else None
        ),
        host_headers={"foreign.example": {
            "Referer": "https://operator.example/",
        }},
    )

    for seen in job.to("cdn.foreign.example"):
        assert seen.headers["Referer"] == "https://operator.example/"


def test_page_origin_from_source_page_when_no_referer(run):
    job = run(
        _redirect_all(FOREIGN_URL), refuse=_refuse_without_referer(),
        referer=None, source_page="https://Page.Example:8443/a/b?c=1#d",
    )

    assert job.to("cdn.foreign.example")[-1].headers["Referer"] == (
        "https://page.example:8443/"
    )
    assert job.completed


@pytest.mark.parametrize("page, expected", [
    ("https://source.example/watch?token=secret#x", "https://source.example/"),
    ("https://user:pw@source.example:443/w", "https://source.example:443/"),
    ("http://source.example:8080/w", "http://source.example:8080/"),
    ("https://[2001:db8::1]:8443/w", "https://[2001:db8::1]:8443/"),
    ("https://evil.test\\@source.example/w", None),
    ("https://source.example:bad/w", None),
    ("ftp://source.example/w", None),
    ("", None),
    (None, None),
])
def test_origin_referer(page, expected):
    import worker as worker_mod

    assert worker_mod._origin_referer(page) == expected


def test_every_part_refused_without_the_origin_is_retried(run):
    """Parts run in parallel; each one sent without the origin-only Referer
    gets its own retry instead of falling back to a single stream."""
    all_sent = threading.Barrier(4, timeout=10)

    def refuse(seen):
        if seen.kind == "part" and seen.host == "cdn.foreign.example" and (
            "Referer" not in seen.headers
        ):
            all_sent.wait()  # all four went out before any refusal
            return 403
        return None

    job = run(_redirect_all(FOREIGN_URL), size=LARGE, refuse=refuse)

    parts = [seen for seen in job.to("cdn.foreign.example") if seen.kind == "part"]
    served = [seen for seen in parts if seen.status == 200]
    assert len(served) == 4
    assert {seen.headers["Referer"] for seen in served} == {PAGE_ORIGIN}
    assert not [seen for seen in job.requests if seen.kind == "single"]
    assert job.output == _expected_output(LARGE)


# --- cookies set along a redirect --------------------------------------------


@pytest.mark.parametrize("guard", [False, True])
def test_cookie_set_by_a_redirect_replaces_the_captured_one(run, guard):
    moved = "https://source.example/f.mp4?ok=1"
    job = run(
        lambda _kind, url: moved if url == JOB_URL else None,
        set_cookie="sid=fresh; Path=/",
        refuse=lambda seen: (
            403 if seen.url == moved
            and seen.headers.get("Cookie") != "sid=fresh" else None
        ),
        guard=guard,
    )

    assert [seen.headers.get("Cookie") for seen in job.requests] == [
        "sid=secret", "sid=fresh",
    ] * 3
    assert job.completed


def test_cookie_set_by_a_redirect_is_added_to_the_captured_ones(run):
    moved = "https://source.example/f.mp4?ok=1"
    job = run(
        lambda _kind, url: moved if url == JOB_URL else None,
        set_cookie="bounce=tok; Path=/",
    )

    assert {seen.headers["Cookie"] for seen in job.requests[1::2]} == {
        "sid=secret; bounce=tok",
    }


def test_cookie_set_by_the_job_host_does_not_reach_a_foreign_host(run):
    job = run(_redirect_all(FOREIGN_URL), set_cookie="bounce=tok; Path=/")

    for seen in job.to("cdn.foreign.example"):
        assert _names(seen) <= PUBLIC


def test_cookie_set_for_the_foreign_host_goes_to_it_alone(run):
    """Cookies a host sets for itself are its own, as in a browser."""
    job = run(
        lambda _kind, url: (
            FOREIGN_URL if _host(url) == "source.example" and "?" not in url
            else "https://cdn.foreign.example/g.mp4" if url == FOREIGN_URL
            else None
        ),
        set_cookie="edge=1; Path=/",
    )

    edge = [seen for seen in job.to("cdn.foreign.example") if "g.mp4" in seen.url]
    assert edge and all(seen.headers.get("Cookie") == "edge=1" for seen in edge)


@pytest.mark.parametrize("captured, jar, expected", [
    # A more specific path comes first, as a browser sends it.
    ("sid=cap", [("sid", "root", "/"), ("sid", "specific", "/v")],
     "sid=specific; sid=root"),
    # Captured duplicates and their order survive an unrelated new cookie.
    ("sid=good; sid=old; a=1", [("x", "1", "/")], "sid=good; sid=old; a=1; x=1"),
    # A quoted value with ";" is not split.
    ('q="a;b"; z=1', [("x", "1", "/")], 'q="a;b"; z=1; x=1'),
    ("a=1;b=2", [("b", "9", "/")], "a=1; b=9"),
    ("a=1", [], "a=1"),
    ("a=1", [("x", "1", "/other")], "a=1"),
])
def test_session_cookie_merge(captured, jar, expected):
    import worker as worker_mod

    session = requests.Session()
    for name, value, path in jar:
        session.cookies.set(name, value, domain="source.example", path=path)

    merged = worker_mod._with_session_cookies(
        {"cookie": captured, "User-Agent": "u"}, session,
        "https://source.example/v/f.mp4",
    )

    assert merged == {"cookie": expected, "User-Agent": "u"}


def test_session_cookie_merge_without_a_cookie_header_is_left_to_requests():
    import worker as worker_mod

    session = requests.Session()
    session.cookies.set("x", "1", domain="source.example", path="/")

    assert worker_mod._with_session_cookies(
        {"User-Agent": "u"}, session, "https://source.example/f.mp4",
    ) == {"User-Agent": "u"}


# --- cancellation -----------------------------------------------------------


@pytest.mark.parametrize("redirected", [False, True])
def test_cancelled_stream_stops_reading_and_closes(run, redirected):
    """The body is read as it arrives; cancelling leaves the rest unread."""
    positions = []
    body = bytes(40 * 1024 * 1024)

    def cancelled(wire):
        positions.append(wire.bodies[-1].tell())
        return True

    job = run(
        _redirect_all(FOREIGN_URL) if redirected else lambda *_args: None,
        size=len(body), ranges=False, body=body, cancelled=cancelled,
    )

    assert positions and 0 < positions[0] < len(body)
    assert job.wire.bodies[-1].closed
    assert "completed" not in job.statuses
    assert len(job.requests) == len(SMALL_JOB) * (2 if redirected else 1)
    if os.name != "nt":  # Windows cannot unlink the still-open output file
        assert list(job.output_dir.iterdir()) == []
        assert job.failures == []


@pytest.mark.parametrize("redirected", [False, True])
def test_cancelled_range_download_leaves_nothing_behind(run, redirected):
    job = run(
        _redirect_all(FOREIGN_URL) if redirected else lambda *_args: None,
        size=LARGE, cancelled=lambda _wire: True,
    )

    assert list(job.output_dir.iterdir()) == []
    assert "completed" not in job.statuses
    assert len(job.requests) == len(LARGE_JOB) * (2 if redirected else 1)
    assert all(raw.closed for raw in job.wire.bodies)


# --- SSRF_GUARD -------------------------------------------------------------


@pytest.mark.parametrize("target", [
    "http://127.0.0.1/admin", "https://localhost/admin",
    "http://169.254.169.254/latest/meta-data/", "https://192.168.1.1/f.mp4",
    "https://127.0.0.1\\@public.example/f.mp4",
])
@pytest.mark.parametrize("kind", KINDS)
def test_ssrf_guard_blocks_redirect_to_internal_host(run, kind, target):
    from shared.security import SsrfBlocked

    # A range part that fails falls back to a single stream, so keep blocking.
    blocked = {"part": ("part", "single")}.get(kind, (kind,))
    job = run(
        lambda seen_kind, url: (
            target if seen_kind in blocked and url == JOB_URL else None
        ),
        size=_size_for(kind), guard=True,
    )

    assert {seen.host for seen in job.requests} == {"source.example"}
    assert len(job.failures) == 1
    assert isinstance(job.failures[0], SsrfBlocked)


@pytest.mark.parametrize("kind", KINDS)
def test_lan_redirect_still_works_with_the_guard_off(run, kind):
    job = run(
        _redirect_only(kind, "http://192.168.1.1/f.mp4"), size=_size_for(kind),
    )

    assert job.to("192.168.1.1")
    for seen in job.to("192.168.1.1"):
        assert _names(seen) <= PUBLIC
    assert job.completed


def test_other_refusals_abroad_are_not_retried(run):
    job = run(_redirect_all(FOREIGN_URL), refuse=lambda seen: (
        404 if seen.host == "cdn.foreign.example" else None
    ))

    assert len(job.requests) == 2
    assert len(job.failures) == 1


def test_retry_happens_once_per_job(run):
    """After the origin-only Referer is in use, a later refusal is final."""
    def refuse(seen):
        if seen.host != "cdn.foreign.example":
            return None
        if "Referer" not in seen.headers or seen.kind == "probe":
            return 403
        return None

    job = run(_redirect_all(FOREIGN_URL), refuse=refuse)

    # initial: refused + retried, probe: refused once (no ranges then),
    # single stream: served.
    assert [(seen.kind, seen.host) for seen in job.requests] == [
        ("initial", "source.example"), ("initial", "cdn.foreign.example"),
        ("initial", "source.example"), ("initial", "cdn.foreign.example"),
        ("probe", "source.example"), ("probe", "cdn.foreign.example"),
        ("single", "source.example"), ("single", "cdn.foreign.example"),
    ]
    assert job.completed
