"""A redirect's body must not get past the planner's manifest size cap.

Real sockets on loopback and a real requests session; only the URL safety
check is replaced, because loopback is refused by it.
"""

from __future__ import annotations

import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import pytest
import requests

import manifest_planner

MANIFEST = b"#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXTINF:4,\ns.ts\n#EXT-X-ENDLIST\n"
BIG = 64 * 1024 * 1024  # well over the 10 MiB manifest cap


class _Origin(ThreadingHTTPServer):
    daemon_threads = True

    def __init__(self, redirect_body, declare_length):
        self.redirect_body = redirect_body
        self.declare_length = declare_length
        self.sent = 0
        self.paths = []
        super().__init__(("127.0.0.1", 0), _Handler)


class _Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, *_args):
        pass

    def do_GET(self):
        server = self.server
        server.paths.append(self.path)
        if self.path.startswith("/hop"):
            hop = int(self.path[4:] or 0)
            self.send_response(302)
            self.send_header("Location", f"/hop{hop + 1}" if hop < 2 else "/m.m3u8")
            if server.declare_length:
                self.send_header("Content-Length", str(server.redirect_body))
            else:
                self.send_header("Connection", "close")
            self.end_headers()
            chunk = bytes(1024 * 1024)
            try:
                for _ in range(server.redirect_body // len(chunk)):
                    self.wfile.write(chunk)
                    server.sent += len(chunk)
            except OSError:
                pass
            return
        self.send_response(200)
        self.send_header("Content-Length", str(len(MANIFEST)))
        self.end_headers()
        self.wfile.write(MANIFEST)


@pytest.fixture
def origin(monkeypatch):
    servers = []

    def start(redirect_body, *, declare_length=True):
        server = _Origin(redirect_body, declare_length)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        servers.append(server)
        return server, f"http://127.0.0.1:{server.server_address[1]}"

    monkeypatch.setattr(manifest_planner, "_validate_url_safety", lambda _url: None)
    yield start
    for server in servers:
        server.shutdown()
        server.server_close()


@pytest.mark.parametrize("declare_length", [True, False])
def test_redirect_body_is_not_read(origin, declare_length):
    server, base = origin(BIG, declare_length=declare_length)

    text, final_url = manifest_planner._safe_fetch(
        f"{base}/hop0", session=requests.Session(),
    )

    assert text == MANIFEST.decode()
    assert final_url == f"{base}/m.m3u8"
    assert server.paths == ["/hop0", "/hop1", "/hop2", "/m.m3u8"]
    # Three redirects of 64 MiB each; only socket buffers may have gone out.
    assert server.sent < 3 * 16 * 1024 * 1024


def test_connections_stay_usable_after_a_skipped_body(origin):
    server, base = origin(4 * 1024 * 1024)
    session = requests.Session()

    for _ in range(3):
        text, _final = manifest_planner._safe_fetch(f"{base}/hop0", session=session)
        assert text == MANIFEST.decode()

    assert server.paths.count("/m.m3u8") == 3


def test_short_redirect_bodies_are_still_fine(origin):
    _server, base = origin(0)

    text, _final = manifest_planner._safe_fetch(
        f"{base}/hop0", session=requests.Session(),
    )

    assert text == MANIFEST.decode()


def test_hook_leaves_other_responses_alone():
    response = requests.Response()
    response.status_code = 200
    response.headers["Location"] = "/elsewhere"
    response._content = False

    manifest_planner._skip_redirect_body(response)

    assert response._content is False
