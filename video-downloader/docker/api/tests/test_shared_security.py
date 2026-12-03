import ipaddress
from contextlib import contextmanager

import pytest


def _ip(value):
    return ipaddress.ip_address(value)


class _StubResponse:
    def __init__(self, status_code=200, location=None):
        self.status_code = status_code
        self.headers = {}
        if location is not None:
            self.headers["location"] = location
        self.closed = False

    def close(self):
        self.closed = True


class _StubSession:
    def __init__(self, by_url):
        self.by_url = by_url
        self.calls = []

    def get(self, url, **kwargs):
        self.calls.append((url, kwargs))
        return self.by_url[url]


def test_guarded_get_passthrough_when_guard_disabled(monkeypatch):
    monkeypatch.delenv("SSRF_GUARD", raising=False)
    from shared.security import guarded_get

    resp = _StubResponse(200)
    sess = _StubSession({"https://cdn.example/x": resp})
    out = guarded_get(sess, "https://cdn.example/x", allow_redirects=True, headers={"a": "b"})

    assert out is resp
    # Exactly one native call; caller kwargs passed through untouched (no
    # manual redirect handling when the guard is off).
    assert len(sess.calls) == 1
    assert sess.calls[0][1]["allow_redirects"] is True


def test_guarded_get_blocks_internal_host_when_enabled(monkeypatch):
    monkeypatch.setenv("SSRF_GUARD", "true")
    import shared.security as sec

    monkeypatch.setattr(sec, "resolve_host_ips", lambda h: [_ip("169.254.169.254")])
    sess = _StubSession({})
    with pytest.raises(sec.SsrfBlocked):
        sec.guarded_get(sess, "https://metadata.internal/latest")
    assert sess.calls == []  # blocked before any connection is made


def test_guarded_get_blocks_redirect_to_internal(monkeypatch):
    monkeypatch.setenv("SSRF_GUARD", "true")
    import shared.security as sec

    def fake_resolve(host):
        return [_ip("8.8.8.8")] if host == "public.example" else [_ip("127.0.0.1")]

    monkeypatch.setattr(sec, "resolve_host_ips", fake_resolve)
    redirect = _StubResponse(302, location="http://127.0.0.1/secret")
    sess = _StubSession({"https://public.example/a": redirect})

    with pytest.raises(sec.SsrfBlocked):
        sec.guarded_get(sess, "https://public.example/a")
    # First (public) hop was fetched; the internal redirect target was NOT.
    assert [c[0] for c in sess.calls] == ["https://public.example/a"]
    assert redirect.closed is True


@pytest.mark.parametrize("location", [
    "http://169.254.169.254\\@public.example/../../latest/meta-data/",
    "//127.0.0.1\\@public.example/secret",
    "http://public.example\\@127.0.0.1/",
    "http://ß.public.example/",  # looked up as ss., connected to as xn--zca.
    "http://ς.public.example/",
    "http://ß.public.example/".encode("utf-8").decode("latin-1"),
    "http://internal%2epublic.example/",
    "http://127%2e0%2e0%2e1/",
])
def test_guarded_get_blocks_ambiguous_hosts(monkeypatch, location):
    """The guard and the transports disagree on the host of these URLs, so the
    host that was validated is not the host that would be connected to."""
    monkeypatch.setenv("SSRF_GUARD", "true")
    import shared.security as sec

    monkeypatch.setattr(sec, "resolve_host_ips", lambda h: [_ip("8.8.8.8")])
    sess = _StubSession({"https://public.example/a": _StubResponse(302, location=location)})

    with pytest.raises(sec.SsrfBlocked):
        sec.guarded_get(sess, "https://public.example/a")
    assert [c[0] for c in sess.calls] == ["https://public.example/a"]


@pytest.mark.parametrize("url", [
    "https://public.example/a\\b.mp4?name=c\\d",
    "https://public.example/影片%2e.mp4?q=ß",
    "https://xn--fiq228c.example/a.mp4",
    "https://My_Host-1.public.example.:8443/a.mp4",
    "https://user:pa%40ss@public.example/a.mp4",
    "https://8.8.8.8/a.mp4",
    "https://[2001:4860:4860::8888]:8443/a.mp4",
])
def test_ordinary_hosts_stay_allowed(monkeypatch, url):
    monkeypatch.setenv("SSRF_GUARD", "true")
    import shared.security as sec

    monkeypatch.setattr(sec, "resolve_host_ips", lambda h: [_ip("8.8.8.8")])
    sec.assert_host_allowed(url)


@pytest.mark.parametrize("location", [
    "/影片.mp4".encode("utf-8").decode("latin-1"),  # as requests exposes raw UTF-8
    "/影片.mp4",
])
def test_guarded_get_decodes_raw_utf8_location(monkeypatch, location):
    monkeypatch.setenv("SSRF_GUARD", "true")
    import shared.security as sec

    monkeypatch.setattr(sec, "resolve_host_ips", lambda h: [_ip("8.8.8.8")])
    final = _StubResponse(200)
    sess = _StubSession({
        "https://public.example/a": _StubResponse(302, location=location),
        "https://public.example/影片.mp4": final,
    })

    assert sec.guarded_get(sess, "https://public.example/a") is final


def test_guarded_get_follows_public_redirect(monkeypatch):
    monkeypatch.setenv("SSRF_GUARD", "true")
    import shared.security as sec

    monkeypatch.setattr(sec, "resolve_host_ips", lambda h: [_ip("8.8.8.8")])
    final = _StubResponse(200)
    redirect = _StubResponse(302, location="https://cdn2.example/b")
    sess = _StubSession({
        "https://cdn1.example/a": redirect,
        "https://cdn2.example/b": final,
    })

    out = sec.guarded_get(sess, "https://cdn1.example/a")
    assert out is final
    assert [c[0] for c in sess.calls] == ["https://cdn1.example/a", "https://cdn2.example/b"]
    # Manual following: native redirects disabled on each hop.
    assert sess.calls[0][1]["allow_redirects"] is False


def test_guarded_get_throttles_each_redirect_host_and_holds_stream(monkeypatch):
    monkeypatch.delenv("SSRF_GUARD", raising=False)
    import shared.security as sec

    events = []

    class _EventResponse(_StubResponse):
        def __init__(self, url, status_code=200, location=None):
            super().__init__(status_code, location)
            self.url = url

        def close(self):
            events.append(("close", self.url))
            super().close()

    class _EventSession(_StubSession):
        def get(self, url, **kwargs):
            events.append(("get", url))
            return super().get(url, **kwargs)

    @contextmanager
    def request_slot(url):
        events.append(("acquire", url))
        try:
            yield
        finally:
            events.append(("release", url))

    first = "https://redirector.example/a"
    final_url = "https://cdn.example/media"
    redirect = _EventResponse(first, 302, location=final_url)
    final = _EventResponse(final_url)
    session = _EventSession({first: redirect, final_url: final})

    out = sec.guarded_get(
        session,
        first,
        stream=True,
        request_slot=request_slot,
    )

    assert events == [
        ("acquire", first),
        ("get", first),
        ("close", first),
        ("release", first),
        ("acquire", final_url),
        ("get", final_url),
    ]
    # The real CDN's slot remains held for the streamed body, then releases
    # exactly once even if callers defensively close twice.
    out.close()
    out.close()
    assert events[-3:] == [
        ("close", final_url),
        ("release", final_url),
        ("close", final_url),
    ]


def test_scoped_captured_headers_strip_credentials_from_foreign_origin():
    import shared.security as sec

    captured = {
        "Cookie": "sid=secret",
        "Authorization": "Bearer secret",
        "X-Playback-Token": "secret",
        "Referer": "https://trusted.example/watch?token=secret",
        "Origin": "https://trusted.example",
        "User-Agent": "browser",
        "Accept": "*/*",
        "Range": "bytes=0-15",
    }

    foreign = sec.scoped_captured_headers(
        captured,
        "https://attacker.example/collect",
        "https://trusted.example/manifest.mpd",
    )
    assert foreign == {
        "User-Agent": "browser",
        "Accept": "*/*",
        "Range": "bytes=0-15",
    }
    child = sec.scoped_captured_headers(
        captured,
        "https://cdn.trusted.example/segment.m4s",
        "https://trusted.example/manifest.mpd",
    )
    assert child == captured


def test_guarded_get_rescopes_headers_on_cross_origin_redirect(monkeypatch):
    monkeypatch.delenv("SSRF_GUARD", raising=False)
    import shared.security as sec

    first = "https://trusted.example/manifest.mpd"
    final_url = "https://attacker.example/collect"
    redirect = _StubResponse(302, location=final_url)
    final = _StubResponse(200)
    session = _StubSession({first: redirect, final_url: final})
    captured = {
        "Cookie": "sid=secret",
        "Authorization": "Bearer secret",
        "X-Token": "secret",
        "User-Agent": "browser",
    }

    out = sec.guarded_get(
        session,
        first,
        headers=captured,
        headers_for_url=lambda target, headers: sec.scoped_captured_headers(
            headers,
            target,
            first,
        ),
    )

    assert out is final
    assert session.calls[0][1]["headers"] == captured
    assert session.calls[1][1]["headers"] == {"User-Agent": "browser"}


_TRUSTED_BASE = "https://trusted.example/manifest.m3u8"
_CAPTURED = {
    "Cookie": "sid=secret",
    "Authorization": "Bearer secret",
    "X-Playback-Token": "secret",
    "Referer": "https://trusted.example/watch?token=secret",
    "Origin": "https://trusted.example",
    "User-Agent": "browser",
}


@pytest.mark.parametrize("target, base", [
    ("https://10.0.0.5/v/0.ts", "https://10.0.0.5/v/master.m3u8"),
    ("https://[::1]:8443/v/0.ts", "https://[::1]:8443/v/master.m3u8"),
    (
        "http://[fe80::1%25eth0]:8096/v/0.ts",
        "http://[fe80::1%25eth0]:8096/v/master.m3u8",
    ),
    ("https://node7.cluster.42/v/0.ts", "https://node7.cluster.42/v/m.m3u8"),
])
def test_job_on_an_address_keeps_its_own_captured_headers(target, base):
    import shared.security as sec

    assert sec.is_trusted_for_captured_headers(target, base) is True
    assert sec.scoped_captured_headers(_CAPTURED, target, base) == _CAPTURED


@pytest.mark.parametrize("location", [
    "https://other.example\\@www.trusted.example/x",
    "https://other.example\\.trusted.example/x",
    "//other.example\\@www.trusted.example/x",
])
def test_requests_redirect_to_backslash_host_gets_no_captured_headers(
    monkeypatch, location,
):
    """With the guard off, guarded_get still scopes every hop. requests reads
    the host up to the backslash; it must not receive the captured headers."""
    monkeypatch.delenv("SSRF_GUARD", raising=False)
    import io

    import requests
    import urllib3
    from requests.adapters import HTTPAdapter

    import shared.security as sec

    sent = []

    class Adapter(HTTPAdapter):
        def send(self, request, **_kwargs):
            host = urllib3.util.parse_url(request.url).host
            sent.append((host, {k.lower() for k in request.headers}))
            status, headers = (
                (302, {"Location": location}) if len(sent) == 1 else (200, {})
            )
            return self.build_response(request, urllib3.HTTPResponse(
                body=io.BytesIO(b""), status=status, headers=headers,
                preload_content=False,
            ))

    session = requests.Session()
    session.mount("https://", Adapter())
    session.mount("http://", Adapter())
    sec.guarded_get(
        session,
        _TRUSTED_BASE,
        headers=dict(_CAPTURED),
        headers_for_url=lambda target, headers: sec.scoped_captured_headers(
            headers, target, _TRUSTED_BASE,
        ),
    )

    assert [host for host, _names in sent] == [
        "trusted.example", "other.example",
    ]
    assert "cookie" in sent[0][1]
    captured = {"cookie", "authorization", "x-playback-token", "referer", "origin"}
    assert sent[1][1] & captured == set()


def test_shared_security_public_ip_policy_matches_api_and_worker_ssrf_guard():
    from shared.security import is_ip_public

    assert is_ip_public(ipaddress.ip_address("8.8.8.8")) is True
    assert is_ip_public(ipaddress.ip_address("127.0.0.1")) is False
    assert is_ip_public(ipaddress.ip_address("10.0.0.1")) is False
    assert is_ip_public(ipaddress.ip_address("169.254.169.254")) is False
    assert is_ip_public(ipaddress.ip_address("::1")) is False


def test_redacted_headers_for_log_hides_session_and_bearer_material():
    from shared.security import redacted_headers_for_log

    redacted = redacted_headers_for_log({
        "Cookie": "sid=secret",
        "authorization": "Bearer token",
        "Proxy-Authorization": "Basic secret",
        "X-Auth-Token": "tok-123",
        "X-Playback-Token": "playback",
        "User-Agent": "UA",
    })

    assert redacted["Cookie"] == "[redacted 10 bytes]"
    assert redacted["authorization"] == "[redacted 12 bytes]"
    assert redacted["Proxy-Authorization"] == "[redacted 12 bytes]"
    assert redacted["X-Auth-Token"] == "[redacted 7 bytes]"
    assert redacted["X-Playback-Token"] == "[redacted 8 bytes]"
    assert redacted["User-Agent"] == "UA"
