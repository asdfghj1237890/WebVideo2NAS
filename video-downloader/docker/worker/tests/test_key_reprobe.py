"""A refused AES-128 key probes its Referer sets again before the last retry.

The first probe can meet a refusal that ends a moment later. Without a second
probe the host stays on the playlist Referer, which a server that wants the
page Referer never accepts, for every retry that follows.
"""
import threading

import pytest

import downloader as downloader_mod
from downloader import SegmentDownloader, TS_PACKET_SIZE, TS_SYNC_BYTE, _adaptive_delay

PLAYLIST = "https://media.cdn.example/hls/index.m3u8"
PAGE = "https://media.cdn.example/watch/1"
KEY_URL = "https://media.cdn.example/hls/key0.bin"
MEDIA = (TS_SYNC_BYTE + b"\x00" * (TS_PACKET_SIZE - 1)) * 5


class _Response:
    def __init__(self, status, body):
        self.status_code = status
        self.headers = {}
        self.cookies = {}
        self._body = body

    def raise_for_status(self):
        if self.status_code >= 400:
            raise RuntimeError(f"HTTP Error {self.status_code}")

    def iter_content(self, chunk_size=1):
        yield self._body

    def close(self):
        pass


class _Server:
    """key(referer, nth_with_that_referer) returns the key request's status."""

    def __init__(self, key):
        self._key = key
        self._lock = threading.Lock()
        self.key_referers = []

    def get(self, url, headers=None, **_kwargs):
        headers = dict(headers or {})
        if "/key" not in url:
            return _Response(200, MEDIA)
        with self._lock:
            referer = headers.get("Referer")
            self.key_referers.append(referer)
            nth = self.key_referers.count(referer)
        status = self._key(referer, nth)
        return _Response(status, b"\x22" * 16 if status == 200 else b"x" * 64)


class _InstantEvent(threading.Event):
    def wait(self, timeout=None):
        return self.is_set()


@pytest.fixture(autouse=True)
def _isolation(monkeypatch):
    _adaptive_delay.reset_for_tests()
    monkeypatch.setattr(downloader_mod, "_HOST_HEADERS_BY_HOST", {})
    monkeypatch.setattr(downloader_mod, "_host_throttle", None)
    monkeypatch.setattr(downloader_mod.time, "sleep", lambda _s: None)
    yield
    _adaptive_delay.reset_for_tests()


def _downloader(tmp_path, key, **kwargs):
    server = _Server(key)
    options = {"max_retries": 3}
    options.update(kwargs)
    downloader = SegmentDownloader(
        segments=[], output_dir=str(tmp_path), session=server,
        headers={"Referer": PAGE, "Origin": "https://media.cdn.example",
                 "User-Agent": "browser"},
        m3u8_url=PLAYLIST, header_trust_base=PLAYLIST, referer_trust_base=PLAYLIST,
        **options,
    )
    downloader._stop_event = _InstantEvent()
    return downloader, server


def _segment(index=0):
    return {
        "url": f"https://media.cdn.example/hls/{index}.ts", "index": index,
        "sequence": index,
        "key": {"method": "AES-128", "uri": KEY_URL, "iv": None},
    }


def _page_refused_once(referer, nth):
    return 200 if referer == PAGE and nth > 1 else 403


@pytest.mark.parametrize("status", [401, 403, 474])
def test_page_referer_refused_only_at_the_first_probe_is_tried_again(tmp_path, status):
    downloader, server = _downloader(
        tmp_path, lambda referer, nth: 200 if referer == PAGE and nth > 1 else status,
    )

    assert downloader.download_segment(_segment())

    assert server.key_referers == [PAGE] + [PLAYLIST] * 4 + [PAGE]
    assert downloader._key_strategy_by_host["media.cdn.example"] == "source_page"


def test_single_connection_mode_also_probes_again(tmp_path):
    downloader, server = _downloader(
        tmp_path, lambda _referer, _nth: 403, max_retries=1,
    )

    downloader.download_segment(_segment())

    assert server.key_referers == [PAGE, PLAYLIST, PLAYLIST, PAGE, PLAYLIST]


def _key_url(index):
    return f"https://media.cdn.example/hls/key{index}.bin"


def test_a_dead_key_does_not_move_a_host_off_a_working_choice(tmp_path):
    """Rotating keys: one key is refused for good, the others take the page
    Referer. Both header sets failing on the dead key says nothing about the
    others."""
    downloader, server = _downloader(tmp_path, lambda _referer, _nth: 403)
    server.get = _per_key(server, dead={"key1"})

    downloader._get_key_bytes(_key_url(0))
    with pytest.raises(Exception, match="HTTP 403"):
        downloader._get_key_bytes(_key_url(1))
    before = len(server.key_referers)
    downloader._get_key_bytes(_key_url(2))

    assert server.key_referers[before:] == [PAGE]
    assert downloader._key_strategy_by_host["media.cdn.example"] == "source_page"


def _per_key(server, dead):
    """Keys named in `dead` are refused for good; the rest take only the page."""
    def get(url, headers=None, **_kwargs):
        referer = dict(headers or {}).get("Referer")
        with server._lock:
            server.key_referers.append(referer)
        name = url.rsplit("/", 1)[1].split(".")[0]
        ok = name not in dead and referer == PAGE
        return _Response(200 if ok else 403, b"\x22" * 16 if ok else b"x" * 64)
    return get


def test_other_keys_keep_the_working_choice_while_one_key_probes_again(tmp_path):
    """While a dead key tries its header sets once more, another key on the
    same host must keep using the choice that works."""
    downloader, server = _downloader(tmp_path, lambda _referer, _nth: 403)
    plain = _per_key(server, dead={"key1"})
    in_second_probe = threading.Event()
    other_done = threading.Event()
    dead_requests = []

    def get(url, headers=None, **kwargs):
        if url.endswith("/key1.bin"):
            dead_requests.append(dict(headers or {}).get("Referer"))
            if len(dead_requests) == 6:           # the second probe's last request
                in_second_probe.set()
                other_done.wait(2)
        return plain(url, headers=headers, **kwargs)

    server.get = get
    downloader._get_key_bytes(_key_url(0))
    dead = threading.Thread(
        target=lambda: pytest.raises(Exception, downloader._get_key_bytes, _key_url(1)),
    )
    dead.start()
    assert in_second_probe.wait(5)
    before = len(server.key_referers)
    key = downloader._get_key_bytes(_key_url(2))
    other = server.key_referers[before:]
    other_done.set()
    dead.join(5)

    assert key == b"\x22" * 16
    assert other == [PAGE]
    assert dead_requests == [PAGE] * 4 + [PAGE, PLAYLIST]


def test_the_probe_that_worked_is_kept_for_the_next_key(tmp_path):
    downloader, server = _downloader(tmp_path, _page_refused_once)
    downloader.download_segment(_segment())
    before = len(server.key_referers)

    downloader._get_key_bytes("https://media.cdn.example/hls/key1.bin")

    assert server.key_referers[before:] == [PAGE]


def test_the_second_probe_costs_one_request(tmp_path):
    downloader, server = _downloader(tmp_path, lambda _referer, _nth: 403)

    assert downloader.download_segment(_segment()) is None

    # First probe (page, playlist), playlist on the retries in between, and a
    # second probe on the last one.
    assert server.key_referers == (
        [PAGE] + [PLAYLIST] * 4 + [PAGE, PLAYLIST]
    )


def test_the_second_probe_leaves_other_hosts_alone(tmp_path):
    """Another key host already found that only the playlist Referer works."""
    other = "https://keys.cdn.example/hls/key9.bin"
    calls = []

    class _TwoHosts(_Server):
        def get(self, url, headers=None, **kwargs):
            if "//keys.cdn.example/" in url:
                referer = dict(headers or {}).get("Referer")
                calls.append(referer)
                return _Response(200 if referer == PLAYLIST else 403, b"\x22" * 16)
            return super().get(url, headers=headers, **kwargs)

    downloader, server = _downloader(tmp_path, lambda _referer, _nth: 403)
    downloader.session = _TwoHosts(lambda _referer, _nth: 403)
    # Both key hosts are inside the boundary, so both get two header sets.
    downloader.header_trust_base = "https://cdn.example/"
    downloader.referer_trust_base = "https://cdn.example/"

    downloader._get_key_bytes(other)
    assert calls == [PAGE, PLAYLIST]
    assert downloader.download_segment(_segment()) is None
    downloader._get_key_bytes(other.replace("key9", "key8"))

    assert calls == [PAGE, PLAYLIST, PLAYLIST]


def test_no_second_probe_without_retries(tmp_path):
    downloader, server = _downloader(
        tmp_path, lambda _referer, _nth: 403, max_retries=0,
    )

    downloader.download_segment(_segment())

    assert server.key_referers == [PAGE, PLAYLIST]


def test_the_second_probe_stops_at_a_status_that_is_not_a_refusal(tmp_path):
    """A struggling host gets no further header set in the same attempt."""
    downloader, server = _downloader(
        tmp_path, lambda referer, nth: 503 if referer == PAGE and nth > 1 else 403,
    )

    downloader.download_segment(_segment())

    assert server.key_referers == [PAGE] + [PLAYLIST] * 4 + [PAGE]
    assert downloader.failed_segments[0]["http_status"] == 503


def test_the_second_probe_tries_the_page_referer_first(tmp_path):
    downloader, server = _downloader(tmp_path, lambda _referer, _nth: 403)
    downloader.download_segment(_segment())

    assert server.key_referers[-2:] == [PAGE, PLAYLIST]


def test_no_second_probe_after_a_status_that_is_not_a_refusal(tmp_path):
    """A struggling host gets no extra request for a header set it refused."""
    downloader, server = _downloader(
        tmp_path, lambda referer, _nth: 403 if referer == PAGE else 503,
    )

    downloader.download_segment(_segment())

    assert server.key_referers == [PAGE] + [PLAYLIST] * 4


def test_no_second_probe_with_a_single_header_set(tmp_path):
    downloader, server = _downloader(tmp_path, lambda _referer, _nth: 403)
    downloader.headers = {"User-Agent": "browser"}

    downloader.download_segment(_segment())

    assert server.key_referers == [PLAYLIST] * 5
