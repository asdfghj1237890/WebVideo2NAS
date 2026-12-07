import threading
import time
from typing import List

import pytest
from Crypto.Cipher import AES
from Crypto.Util.Padding import pad

from downloader import (
    NonRetryableKeyResourceError,
    NonRetryableSegmentResourceError,
    RequiredSegmentFailed,
    SegmentDownloader,
    TS_PACKET_SIZE,
    TS_SYNC_BYTE,
    JPEG_MAGIC,
    PNG_MAGIC,
    GIF_MAGIC,
    TransportThrottleAbort,
    _TRANSPORT_ERRORS,
    _PerHostAdaptiveDelay,
    _adaptive_delay,
    _reset_host_headers_for_tests,
    classify_failures,
    explain_failures,
    get_host_headers_for,
)


@pytest.fixture(autouse=True)
def _reset_adaptive_delay_singleton():
    """The _adaptive_delay module singleton accumulates per-host state
    across test runs (any test that hits _try_download_with_headers with
    a transport error bumps the delay for that host). Reset between tests
    so backoff/jitter tests don't pick up extra sleeps from earlier
    tests' state pollution."""
    _adaptive_delay.reset_for_tests()
    _reset_host_headers_for_tests()
    yield
    _adaptive_delay.reset_for_tests()
    _reset_host_headers_for_tests()


def _make_valid_ts_sample(packet_count: int = 5) -> bytes:
    data = bytearray(TS_PACKET_SIZE * packet_count)
    for i in range(packet_count):
        data[i * TS_PACKET_SIZE] = TS_SYNC_BYTE[0]
    # Fill a little noise after sync bytes
    for i in range(1, min(100, len(data))):
        data[i] = (i * 7) % 256
    return bytes(data)


def test_is_valid_ts_content_accepts_sync_bytes_at_expected_positions(tmp_path):
    d = SegmentDownloader(segments=[], output_dir=str(tmp_path), session=object())
    ok, reason = d._is_valid_ts_content(_make_valid_ts_sample())
    assert ok is True
    assert reason == ""


@pytest.mark.parametrize(
    "payload, expected_substring",
    [
        (b"", "Content too small"),
        (b"<!DOCTYPE html><html></html>" + b" " * (TS_PACKET_SIZE + 10), "HTML"),
        (JPEG_MAGIC + b"x" * (TS_PACKET_SIZE + 10), "JPEG"),
        (PNG_MAGIC + b"x" * (TS_PACKET_SIZE + 10), "PNG"),
        (GIF_MAGIC + b"x" * (TS_PACKET_SIZE + 10), "GIF"),
        (b"Error: Forbidden" + b" " * (TS_PACKET_SIZE + 10), "error"),
    ],
)
def test_is_valid_ts_content_rejects_common_block_pages(tmp_path, payload, expected_substring):
    d = SegmentDownloader(segments=[], output_dir=str(tmp_path), session=object())
    ok, reason = d._is_valid_ts_content(payload)
    assert ok is False
    assert expected_substring.lower() in reason.lower()


@pytest.mark.parametrize(
    "payload, content_type, expected_substring",
    [
        (b"", "", "Empty"),
        (b"<html>blocked</html>", "text/html", "text/html"),
        (b"{\"detail\":\"no\"}", "application/json", "application/json"),
        (PNG_MAGIC + b"xxxx", "", "PNG"),
        (b"<?xml version='1.0'?>", "", "HTML/XML"),
        (b"access denied", "", "access denied"),
    ],
)
def test_is_obviously_blocked_response_flags_non_media(tmp_path, payload, content_type, expected_substring):
    d = SegmentDownloader(segments=[], output_dir=str(tmp_path), session=object())
    blocked, reason = d._is_obviously_blocked_response(payload, content_type=content_type)
    assert blocked is True
    assert expected_substring.lower() in reason.lower()


def test_decrypt_segment_with_key_returns_original_ts_when_already_ts(tmp_path):
    d = SegmentDownloader(segments=[], output_dir=str(tmp_path), session=object())
    plain = _make_valid_ts_sample(packet_count=3)
    out = d._decrypt_segment_with_key(
        plain,
        segment_index=0,
        key_bytes=b"0" * 16,
        iv_bytes=b"1" * 16,
        sequence_number=10,
    )
    assert out == plain


def test_decrypt_segment_with_key_prefers_provided_iv(tmp_path):
    d = SegmentDownloader(segments=[], output_dir=str(tmp_path), session=object())

    key = bytes.fromhex("00112233445566778899aabbccddeeff")
    iv = bytes.fromhex("0102030405060708090a0b0c0d0e0f10")

    plaintext = TS_SYNC_BYTE + b"hello-world"  # must start with sync byte
    padded = pad(plaintext, AES.block_size)

    cipher = AES.new(key, AES.MODE_CBC, iv)
    ciphertext = cipher.encrypt(padded)

    out = d._decrypt_segment_with_key(
        ciphertext,
        segment_index=0,
        key_bytes=key,
        iv_bytes=iv,
        sequence_number=123,
    )
    assert out == plaintext


# --- Transport vs application error split ----------------------------------
#
# These tests pin the contract added to address the CDN-throttle bug:
# `_try_download_with_headers` must re-raise transport errors (so the caller
# does NOT burn additional Referer strategies against an already-throttled
# host) and must return None for application-level rejections (so the caller
# DOES try alternate strategies).


class _FakeResponse:
    """Minimal stand-in for a session.get() response."""

    def __init__(
        self, status_code=200, content=b"", headers=None, cookies=None,
        stream_chunks=None,
    ):
        self.status_code = status_code
        self.content = content
        self.headers = headers or {}
        self.cookies = cookies or {}
        self.stream_chunks = [content] if stream_chunks is None else stream_chunks
        self.closed = False

    def raise_for_status(self):
        if self.status_code >= 400:
            raise RuntimeError(f"HTTP {self.status_code}")

    def iter_content(self, chunk_size=64 * 1024):
        yield from self.stream_chunks

    def close(self):
        self.closed = True


class _RaisingSession:
    """Session whose .get() raises a configured exception."""

    def __init__(self, exc):
        self._exc = exc

    def get(self, *args, **kwargs):
        raise self._exc


class _StaticSession:
    """Session whose .get() returns a configured _FakeResponse."""

    def __init__(self, response):
        self._response = response

    def get(self, *args, **kwargs):
        return self._response


@pytest.mark.skipif(not _TRANSPORT_ERRORS, reason="No transport-error classes available")
def test_try_download_reraises_transport_errors(tmp_path):
    """Transport-layer failure must propagate so the caller can skip
    remaining Referer strategies and fall through to outer retry+backoff."""
    transport_exc_cls = _TRANSPORT_ERRORS[0]
    # Build an instance — different libs have different signatures, just use args=()
    try:
        exc = transport_exc_cls("simulated transport failure")
    except TypeError:
        exc = transport_exc_cls()
    d = SegmentDownloader(
        segments=[],
        output_dir=str(tmp_path),
        session=_RaisingSession(exc),
    )
    with pytest.raises(_TRANSPORT_ERRORS):
        d._try_download_with_headers("https://example.com/seg.ts", {}, index=0)


def test_host_capacity_timeout_does_not_replay_strategies_or_segment_retries(
    monkeypatch, tmp_path,
):
    from types import SimpleNamespace
    import downloader as downloader_mod
    from host_throttle import HostThrottleCapacityTimeout

    state = {"acquires": 0, "requests": 0}

    class _Throttle:
        def acquire(self, _url, **_kwargs):
            state["acquires"] += 1
            raise HostThrottleCapacityTimeout("cap stayed full")

        def release(self, _url):
            pytest.fail("no slot was acquired")

    class _NoRequestSession:
        def get(self, *_args, **_kwargs):
            state["requests"] += 1
            pytest.fail("capacity timeout must happen before network I/O")

    monkeypatch.setattr(
        downloader_mod,
        "_host_throttle",
        SimpleNamespace(
            get=lambda: _Throttle(),
            HostThrottleCancelled=downloader_mod.HostThrottleCancelled,
            HostThrottleCapacityTimeout=HostThrottleCapacityTimeout,
        ),
    )
    monkeypatch.setattr(
        downloader_mod.time,
        "sleep",
        lambda *_args: pytest.fail("must not enter recursive retry backoff"),
    )
    downloader = SegmentDownloader(
        segments=[],
        output_dir=str(tmp_path),
        max_retries=3,
        session=_NoRequestSession(),
    )

    result = downloader.download_segment({
        "url": "https://cdn.example/seg.ts",
        "index": 0,
    })

    assert result is None
    assert state == {"acquires": 1, "requests": 0}
    assert len(downloader.failed_segments) == 1


def test_try_download_returns_none_on_anti_hotlink_image(tmp_path):
    """Anti-hotlink JPEG must return None (NOT raise) so caller tries the
    next Referer strategy."""
    response = _FakeResponse(
        status_code=200,
        content=JPEG_MAGIC + b"x" * 300,
        headers={"Content-Type": "image/jpeg"},
    )
    d = SegmentDownloader(
        segments=[],
        output_dir=str(tmp_path),
        session=_StaticSession(response),
    )
    out = d._try_download_with_headers("https://example.com/seg.ts", {}, index=0)
    assert out is None


def test_try_download_returns_none_on_474(tmp_path):
    """HTTP 474 (a CDN-specific reject) is application-level — return None
    so the caller can try a different Referer."""
    response = _FakeResponse(status_code=474, content=b"")
    d = SegmentDownloader(
        segments=[],
        output_dir=str(tmp_path),
        session=_StaticSession(response),
    )
    out = d._try_download_with_headers("https://example.com/seg.ts", {}, index=0)
    assert out is None


def test_try_download_returns_none_on_http_error(tmp_path):
    """HTTP 403 (anti-hotlink / wrong Referer) is application-level — caller
    should try a different Referer, not retry the same one."""
    response = _FakeResponse(status_code=403, content=b"")
    d = SegmentDownloader(
        segments=[],
        output_dir=str(tmp_path),
        session=_StaticSession(response),
    )
    out = d._try_download_with_headers("https://example.com/seg.ts", {}, index=0)
    assert out is None


def test_try_download_returns_bytes_on_success(tmp_path):
    """Sanity: a normal TS payload comes back as-is."""
    payload = _make_valid_ts_sample(packet_count=3)
    response = _FakeResponse(
        status_code=200,
        content=payload,
        headers={"Content-Type": "video/mp2t"},
    )
    received = []
    d = SegmentDownloader(
        segments=[],
        output_dir=str(tmp_path),
        session=_StaticSession(response),
        byte_callback=received.append,
    )
    out = d._try_download_with_headers("https://example.com/seg.ts", {}, index=0)
    assert out == payload
    assert received == [len(payload)]


def test_try_download_streams_non_range_body_instead_of_content_property(
    tmp_path,
):
    payload = _make_valid_ts_sample(packet_count=3)
    response = _FakeResponse(
        status_code=200,
        content=b"",
        stream_chunks=[payload[:200], payload[200:]],
        headers={"Content-Type": "video/mp2t"},
    )
    d = SegmentDownloader(
        segments=[], output_dir=str(tmp_path), session=_StaticSession(response),
    )

    out = d._try_download_with_headers(
        "https://example.com/seg.ts", {}, index=0,
    )

    assert out == payload
    assert response.closed is True


def test_try_download_rejects_stream_body_over_segment_cap(monkeypatch, tmp_path):
    import downloader as dl

    payload = _make_valid_ts_sample(packet_count=3)
    monkeypatch.setattr(dl, "MAX_SEGMENT_RESPONSE_BYTES", len(payload) - 1)
    response = _FakeResponse(
        status_code=200,
        content=b"",
        stream_chunks=[payload],
        headers={"Content-Type": "video/mp2t"},
    )
    d = SegmentDownloader(
        segments=[], output_dir=str(tmp_path), session=_StaticSession(response),
    )

    with pytest.raises(
        NonRetryableSegmentResourceError,
        match="response body exceeded",
    ):
        d._try_download_with_headers(
            "https://example.com/seg.ts", {}, index=0,
        )
    assert response.closed is True


def test_try_download_rejects_oversized_content_length_before_body(
    monkeypatch, tmp_path,
):
    import downloader as dl

    monkeypatch.setattr(dl, "MAX_SEGMENT_RESPONSE_BYTES", 100)
    response = _FakeResponse(
        status_code=200,
        content=b"",
        stream_chunks=[],
        headers={"Content-Length": "101"},
    )
    response.iter_content = lambda **_kwargs: pytest.fail(
        "oversized body must not be iterated"
    )
    d = SegmentDownloader(
        segments=[], output_dir=str(tmp_path), session=_StaticSession(response),
    )

    with pytest.raises(
        NonRetryableSegmentResourceError,
        match="Content-Length 101 exceeds",
    ):
        d._try_download_with_headers(
            "https://example.com/seg.ts", {}, index=0,
        )
    assert response.closed is True


def test_segment_buffer_budget_blocks_second_retained_body_until_release(
    tmp_path,
):
    import downloader as dl

    payload = _make_valid_ts_sample(packet_count=3)
    responses = [
        _FakeResponse(
            status_code=200,
            content=payload,
            headers={
                "Content-Type": "video/mp2t",
                "Content-Length": str(len(payload)),
            },
        )
        for _ in range(2)
    ]

    class _SequenceSession:
        def __init__(self):
            self._lock = threading.Lock()

        def get(self, *_args, **_kwargs):
            with self._lock:
                return responses.pop(0)

    budget = dl._WeightedByteBudget(len(payload))
    lease_one = dl._BufferLease(budget)
    lease_two = dl._BufferLease(budget)
    downloader = SegmentDownloader(
        segments=[], output_dir=str(tmp_path), session=_SequenceSession(),
    )

    first = downloader._try_download_with_headers(
        "https://example.com/one.ts", {}, index=0,
        memory_lease=lease_one,
    )
    assert first == payload
    assert budget.used == len(payload)

    finished = threading.Event()
    result = {}

    def download_second():
        result["body"] = downloader._try_download_with_headers(
            "https://example.com/two.ts", {}, index=1,
            memory_lease=lease_two,
        )
        finished.set()

    thread = threading.Thread(target=download_second, daemon=True)
    thread.start()
    assert not finished.wait(timeout=0.2)
    lease_one.release()
    assert finished.wait(timeout=2)
    thread.join(timeout=2)
    assert result["body"] == payload
    lease_two.release()
    assert budget.used == 0


def test_try_download_honors_segment_byte_range(tmp_path):
    """HLS EXT-X-BYTERANGE segments must send Range and require 206."""
    payload = _make_valid_ts_sample(packet_count=3)
    response = _FakeResponse(
        status_code=206,
        content=payload,
        headers={
            "Content-Type": "video/mp2t",
            "Content-Range": (
                f"bytes 100-{100 + len(payload) - 1}/*"
            ),
        },
    )

    class _CapturingSession:
        def __init__(self):
            self.calls = []

        def get(self, url, **kwargs):
            self.calls.append((url, kwargs))
            return response

    session = _CapturingSession()
    d = SegmentDownloader(
        segments=[],
        output_dir=str(tmp_path),
        session=session,
    )

    out = d._try_download_with_headers(
        "https://example.com/media.bin",
        {"Range": "bytes=0-1", "range": "bytes=2-3"},
        index=0,
        byte_range={"offset": 100, "length": len(payload)},
    )

    assert out == payload
    _, kwargs = session.calls[0]
    assert kwargs["stream"] is True
    assert kwargs["headers"]["Range"] == f"bytes=100-{100 + len(payload) - 1}"
    assert "range" not in kwargs["headers"]
    assert response.closed is True


def test_try_download_reads_streamed_range_instead_of_empty_content_property(
    tmp_path,
):
    """curl_cffi stream=True exposes bytes only through iter_content()."""
    payload = _make_valid_ts_sample(packet_count=3)
    response = _FakeResponse(
        status_code=206,
        content=b"",
        stream_chunks=[payload[:200], payload[200:]],
        headers={
            "Content-Type": "video/mp2t",
            "Content-Range": f"bytes 0-{len(payload) - 1}/*",
        },
    )
    d = SegmentDownloader(
        segments=[], output_dir=str(tmp_path), session=_StaticSession(response),
    )

    out = d._try_download_with_headers(
        "https://example.com/media.bin",
        {},
        index=0,
        byte_range={"offset": 0, "length": len(payload)},
    )

    assert out == payload
    assert response.closed is True


def test_try_download_closes_streamed_range_on_early_rejection(tmp_path):
    response = _FakeResponse(status_code=474, content=b"")
    d = SegmentDownloader(
        segments=[], output_dir=str(tmp_path), session=_StaticSession(response),
    )
    assert d._try_download_with_headers(
        "https://example.com/media.bin",
        {},
        index=0,
        byte_range={"offset": 0, "length": 188},
    ) is None
    assert response.closed is True


def test_try_download_rejects_unhonored_byte_range(tmp_path):
    payload = _make_valid_ts_sample(packet_count=3)
    response = _FakeResponse(
        status_code=200,
        content=payload + payload,
        headers={"Content-Type": "video/mp2t"},
    )
    d = SegmentDownloader(
        segments=[],
        output_dir=str(tmp_path),
        session=_StaticSession(response),
    )
    with pytest.raises(
        NonRetryableSegmentResourceError,
        match="byte-range request not honored",
    ):
        d._try_download_with_headers(
            "https://example.com/media.bin",
            {},
            index=0,
            byte_range={"offset": 0, "length": len(payload)},
        )


@pytest.mark.parametrize(
    "content_range",
    [
        None,
        "bytes 1-564/*",
        "bytes 0-563/563",
        "items 0-563/*",
    ],
)
def test_try_download_rejects_missing_or_wrong_content_range(
    tmp_path, content_range,
):
    payload = _make_valid_ts_sample(packet_count=3)
    headers = {"Content-Type": "video/mp2t"}
    if content_range is not None:
        headers["Content-Range"] = content_range
    response = _FakeResponse(
        status_code=206,
        content=payload,
        headers=headers,
    )
    d = SegmentDownloader(
        segments=[], output_dir=str(tmp_path), session=_StaticSession(response),
    )

    with pytest.raises(
        NonRetryableSegmentResourceError,
        match="byte-range response invalid",
    ):
        d._try_download_with_headers(
            "https://example.com/media.bin",
            {},
            index=0,
            byte_range={"offset": 0, "length": len(payload)},
        )
    assert response.closed is True


def test_range_416_skips_referer_strategies_and_recursive_retries(
    monkeypatch, tmp_path,
):
    import downloader as dl

    monkeypatch.setattr(
        dl.time,
        "sleep",
        lambda *_args: pytest.fail("HTTP 416 must not enter retry backoff"),
    )
    response = _FakeResponse(status_code=416)

    class _CountingSession:
        def __init__(self):
            self.calls = 0

        def get(self, *_args, **_kwargs):
            self.calls += 1
            return response

    session = _CountingSession()
    d = SegmentDownloader(
        segments=[], output_dir=str(tmp_path), max_retries=3, session=session,
    )

    assert d.download_segment({
        "url": "https://example.com/media.bin",
        "index": 0,
        "byte_range": {"offset": 0, "length": TS_PACKET_SIZE},
    }) is None
    assert session.calls == 1
    assert len(d.failed_segments) == 1


# --- Backoff jitter --------------------------------------------------------


def test_backoff_uses_jitter(monkeypatch, tmp_path):
    """Retry backoff must be jittered: for a given retry_count the actual
    sleep must vary across calls (full jitter range [base, 2*base))."""
    import downloader as dl

    sleeps = []

    def fake_sleep(seconds):
        sleeps.append(seconds)

    monkeypatch.setattr(dl.time, "sleep", fake_sleep)

    # Force download_segment to fail immediately by giving it an empty
    # session (any attribute access will fail) and a single segment.
    class _FailingSession:
        def get(self, *args, **kwargs):
            raise RuntimeError("forced failure")

    seg = {"url": "https://example.com/seg.ts", "index": 0}
    d = SegmentDownloader(
        segments=[seg],
        output_dir=str(tmp_path),
        session=_FailingSession(),
        max_retries=3,
        timeout=1,
    )

    d.download_segment(seg, retry_count=0)

    # We expect 3 sleeps (retry_count 0,1,2 before final give-up at 3).
    assert len(sleeps) == 3
    # retry_count=0: base=1, range [1,2)
    assert 1.0 <= sleeps[0] < 2.0
    # retry_count=1: base=2, range [2,4)
    assert 2.0 <= sleeps[1] < 4.0
    # retry_count=2: base=4, range [4,8)
    assert 4.0 <= sleeps[2] < 8.0


# --- fMP4 (CMAF) acceptance ------------------------------------------------
#
# v2.3.12: _is_valid_ts_content was generalized to also accept fragmented MP4
# segments (.m4s — ISO base media file format box layout). These tests pin
# the box-type whitelist so future renames or "cleanup" don't accidentally
# revert HLS-fMP4 support.


def _make_fmp4_segment(box_type: bytes, payload_size: int = 256) -> bytes:
    """Build a minimal fMP4 box: [4-byte length][4-byte type][payload]."""
    assert len(box_type) == 4
    total_len = 8 + payload_size
    return total_len.to_bytes(4, byteorder='big') + box_type + b'\x00' * payload_size


@pytest.mark.parametrize("box_type", [b'moof', b'styp', b'ftyp', b'sidx', b'mdat', b'moov'])
def test_is_valid_ts_content_accepts_fmp4_boxes(tmp_path, box_type):
    d = SegmentDownloader(segments=[], output_dir=str(tmp_path), session=object())
    ok, reason = d._is_valid_ts_content(_make_fmp4_segment(box_type))
    assert ok is True, f"box type {box_type!r} should be accepted, got reason: {reason}"
    assert reason == ""


def test_is_valid_ts_content_rejects_unknown_4cc(tmp_path):
    """A random 4-char string at offset 4 is NOT a valid box type."""
    d = SegmentDownloader(segments=[], output_dir=str(tmp_path), session=object())
    fake = (200).to_bytes(4, byteorder='big') + b'XXXX' + b'\x00' * 200
    ok, reason = d._is_valid_ts_content(fake)
    assert ok is False
    assert 'fMP4' in reason or 'TS' in reason


def test_is_valid_ts_content_block_page_takes_precedence_over_fmp4(tmp_path):
    """If the response is HTML but coincidentally has 'moof' at offset 4
    (unlikely but defensive), the block-page check should still flag it."""
    d = SegmentDownloader(segments=[], output_dir=str(tmp_path), session=object())
    # HTML response — block-page check fires before fMP4 check
    html = b'<!DOCTYPE html>' + b' ' * 300
    ok, reason = d._is_valid_ts_content(html)
    assert ok is False
    assert 'HTML' in reason


def test_backoff_jitter_not_constant(monkeypatch, tmp_path):
    """Across multiple invocations, the same retry_count must not always
    sleep the same value — that's the whole point of jitter."""
    import downloader as dl

    sleeps = []
    monkeypatch.setattr(dl.time, "sleep", lambda s: sleeps.append(s))

    class _FailingSession:
        def get(self, *args, **kwargs):
            raise RuntimeError("forced failure")

    # Seed RNG to a known starting point, run once
    dl.random.seed(12345)
    d = SegmentDownloader(
        segments=[],
        output_dir=str(tmp_path),
        session=_FailingSession(),
        max_retries=1,
        timeout=1,
    )
    seg = {"url": "https://example.com/seg.ts", "index": 0}

    # Two independent invocations from the same starting seed produce
    # the same sleep, so re-seed differently to get distinct values.
    dl.random.seed(1)
    d.download_segment(seg, retry_count=0)
    dl.random.seed(2)
    d.download_segment(seg, retry_count=0)

    # First sleep from each call (retry_count=0) — jittered
    assert len(sleeps) == 2
    assert sleeps[0] != sleeps[1], (
        f"Expected jittered backoff to differ across runs, got {sleeps}"
    )


# --- Failure classification ------------------------------------------------
#
# v2.3.13: classify_failures + explain_failures replace ad-hoc substring
# counting in worker.py with a single bucketing function. These tests pin
# the classification rules so future reorgs (rename of error strings,
# refactor of validators) don't silently mis-bucket failures into the
# wrong recommendation.


def test_classify_failures_buckets_curl_transport_codes():
    """curl 7/28/35/56 + their text variants all classify as transport."""
    failures = [
        {'error': 'Failed to perform, curl: (7) Couldnt connect to server'},
        {'error': 'Failed to perform, curl: (28) Operation timed out after 30001 ms with 0 bytes received'},
        {'error': 'Failed to perform, curl: (35) Recv failure: Connection reset by peer'},
        {'error': 'Failed to perform, curl: (56) Connection closed abruptly'},
    ]
    counts = classify_failures(failures)
    assert counts['transport'] == 4
    assert counts['http_auth'] == 0
    assert counts['anti_hotlink'] == 0
    assert counts['format'] == 0
    assert counts['other'] == 0


def test_classify_failures_buckets_http_auth_codes():
    failures = [
        {'error': '403 Client Error: Forbidden for url: https://example.com/seg.ts'},
        {'error': 'HTTP 401 Unauthorized'},
        {'error': '474 error from CDN edge'},
    ]
    counts = classify_failures(failures)
    assert counts['http_auth'] == 3


def test_classify_failures_anti_hotlink_takes_priority_over_image_format():
    """A 'JPEG image (anti-hotlinking protection)' error mentions both
    image AND protection — must classify as anti_hotlink, not other."""
    failures = [
        {'error': 'Server returned JPEG image (anti-hotlinking protection)'},
        {'error': 'Server returned PNG image (anti-hotlinking protection)'},
        {'error': 'Server returned GIF image (anti-hotlinking protection)'},
    ]
    counts = classify_failures(failures)
    assert counts['anti_hotlink'] == 3
    assert counts['format'] == 0


def test_classify_failures_format_errors():
    failures = [
        {'error': 'Invalid segment format (not TS sync bytes, not fMP4 box)'},
        {'error': 'Invalid TS format (no sync bytes found)'},
        {'error': 'Content too small'},
        {'error': 'Segment too small: 100 bytes'},
    ]
    counts = classify_failures(failures)
    assert counts['format'] == 4


def test_classify_failures_unknown_falls_to_other():
    failures = [
        {'error': 'something we dont recognize'},
        {'error': ''},
    ]
    counts = classify_failures(failures)
    assert counts['other'] == 2


def test_classify_failures_empty_input_returns_zeros():
    assert classify_failures([]) == {'transport': 0, 'http_auth': 0, 'anti_hotlink': 0, 'format': 0, 'other': 0}
    assert classify_failures(None) == {'transport': 0, 'http_auth': 0, 'anti_hotlink': 0, 'format': 0, 'other': 0}


def test_explain_failures_empty_input_returns_empty_string():
    assert explain_failures([]) == ""
    assert explain_failures(None) == ""


def test_explain_failures_transport_dominant_recommends_throttle_fix():
    """When >=70% of failures are transport, the message must mention
    throttle and the env var levers (HOST_CONCURRENCY_CAP / MAX_DOWNLOAD_WORKERS)."""
    failures = [{'error': 'curl: (28) Operation timed out'} for _ in range(8)] + \
               [{'error': '403 Forbidden'} for _ in range(2)]  # 80% transport
    msg = explain_failures(failures)
    assert 'throttle' in msg.lower()
    assert 'host_concurrency_cap' in msg.lower() or 'max_download_workers' in msg.lower()
    assert 'cooldown' in msg.lower()


def test_explain_failures_http_auth_dominant_recommends_refresh():
    failures = [{'error': 'HTTP 403 Forbidden'} for _ in range(10)]
    msg = explain_failures(failures)
    assert 'token' in msg.lower() or 'auth' in msg.lower()
    assert 'refresh' in msg.lower()


def test_explain_failures_anti_hotlink_dominant_recommends_refresh():
    failures = [{'error': 'JPEG image (anti-hotlinking protection)'} for _ in range(10)]
    msg = explain_failures(failures)
    assert 'anti-hotlink' in msg.lower() or 'image placeholder' in msg.lower()
    assert 'refresh' in msg.lower()


def test_explain_failures_format_dominant_recommends_check_logs():
    failures = [{'error': 'Invalid segment format (not TS sync bytes, not fMP4 box)'} for _ in range(10)]
    msg = explain_failures(failures)
    assert 'format' in msg.lower() or 'container' in msg.lower()
    assert 'log' in msg.lower()


def test_explain_failures_mixed_below_threshold_gives_breakdown():
    """When no single mode reaches 70%, the message must give the count
    breakdown so the user can read the worker log with context — not a
    wrong recommendation tied to whichever mode happens to be largest."""
    failures = (
        [{'error': 'curl: (28) timeout'} for _ in range(3)] +
        [{'error': '403 Forbidden'} for _ in range(3)] +
        [{'error': 'JPEG image (anti-hotlinking protection)'} for _ in range(3)]
    )
    msg = explain_failures(failures)
    assert 'mixed' in msg.lower()
    # All three categories should appear in the breakdown
    assert 'transport=3' in msg
    assert 'http_auth=3' in msg
    assert 'anti_hotlink=3' in msg


def test_explain_failures_other_dominant_falls_back_to_breakdown():
    """If 'other' (unknown) is the largest bucket, don't pretend we know
    what to recommend — give the breakdown instead."""
    failures = [{'error': 'mystery error'} for _ in range(10)]
    msg = explain_failures(failures)
    assert 'mixed' in msg.lower()
    assert 'other=10' in msg


# --- Per-host adaptive delay (hls.js-style normalDelay) -----------------
#
# v2.3.15: per-host inter-segment delay that bumps on transport failures
# and decays on success. Pin the bookkeeping rules so a future "cleanup"
# doesn't accidentally turn the delay into a fixed sleep that slows down
# every CDN.


def test_adaptive_delay_starts_at_zero():
    """Default state: no delay, no slowdown for healthy hosts."""
    d = _PerHostAdaptiveDelay()
    assert d.get_ms("anyhost.example.com") == 0.0


def test_adaptive_delay_bootstrap_on_first_failure():
    """First transport failure must produce a meaningful delay
    (BOOTSTRAP_MS), not stay at 0."""
    d = _PerHostAdaptiveDelay()
    new_ms = d.report_failure("host.test")
    assert new_ms == _PerHostAdaptiveDelay.BOOTSTRAP_MS
    assert d.get_ms("host.test") == new_ms


def test_adaptive_delay_grows_geometrically_on_repeated_failure():
    """Each subsequent failure multiplies by INCREASE_FACTOR, capped at MAX_MS."""
    d = _PerHostAdaptiveDelay()
    h = "host.test"
    bootstrap = _PerHostAdaptiveDelay.BOOTSTRAP_MS
    factor = _PerHostAdaptiveDelay.INCREASE_FACTOR
    cap = _PerHostAdaptiveDelay.MAX_MS

    d.report_failure(h)
    assert d.get_ms(h) == bootstrap
    d.report_failure(h)
    assert d.get_ms(h) == bootstrap * factor
    d.report_failure(h)
    assert d.get_ms(h) == bootstrap * factor * factor

    # Hammer to confirm cap
    for _ in range(50):
        d.report_failure(h)
    assert d.get_ms(h) == cap, f"expected cap={cap}, got {d.get_ms(h)}"


def test_adaptive_delay_shrinks_on_success_and_snaps_to_zero():
    """Success multiplies by DECREASE_FACTOR; below SNAP_TO_ZERO_THRESHOLD it
    drops straight to 0 so a recovered host doesn't carry a stale tiny
    delay forever."""
    d = _PerHostAdaptiveDelay()
    h = "host.test"
    # Force a known starting point above the snap threshold
    d._delays[h] = 500.0
    decrease = _PerHostAdaptiveDelay.DECREASE_FACTOR
    snap = _PerHostAdaptiveDelay.SNAP_TO_ZERO_THRESHOLD_MS

    d.report_success(h)
    assert d.get_ms(h) == 500.0 * decrease
    # Keep shrinking
    while d.get_ms(h) >= snap:
        d.report_success(h)
    # Once we cross the snap threshold, must drop straight to 0
    assert d.get_ms(h) == 0.0


def test_adaptive_delay_success_on_zero_state_is_noop():
    """Calling report_success when delay is already 0 must not go negative
    or perturb other state."""
    d = _PerHostAdaptiveDelay()
    h = "host.test"
    new_ms = d.report_success(h)
    assert new_ms == 0.0
    assert d.get_ms(h) == 0.0


def test_adaptive_delay_per_host_isolated():
    """A failure on host A must not affect host B's delay."""
    d = _PerHostAdaptiveDelay()
    d.report_failure("a.test")
    d.report_failure("a.test")
    d.report_failure("a.test")
    assert d.get_ms("a.test") > 0
    assert d.get_ms("b.test") == 0.0


def test_adaptive_delay_empty_host_is_noop():
    """Defensive: empty / None host shouldn't crash or pollute the map."""
    d = _PerHostAdaptiveDelay()
    assert d.get_ms("") == 0.0
    assert d.report_failure("") == 0.0
    assert d.report_success("") == 0.0
    assert d._delays == {}


def test_adaptive_delay_thread_safe_under_concurrent_updates():
    """100 threads concurrently bumping/shrinking must not throw or leave
    the dict in a torn state."""
    d = _PerHostAdaptiveDelay()
    h = "host.test"

    def hammer():
        for _ in range(50):
            d.report_failure(h)
            d.report_success(h)
            d.get_ms(h)

    threads = [threading.Thread(target=hammer) for _ in range(20)]
    for t in threads:
        t.start()
    for t in threads:
        t.join()
    # Final value must be a real float between 0 and MAX_MS — no crashes,
    # no weird state. Exact value depends on interleaving.
    final = d.get_ms(h)
    assert isinstance(final, float)
    assert 0.0 <= final <= _PerHostAdaptiveDelay.MAX_MS


# --- acquire_pace_slot serialization (Codex review fix) -----------------
#
# The original implementation just slept `delay_ms` independently in each
# thread before the request, so concurrent same-host workers all woke up at
# the same instant and re-burst against the throttled host. Fixed by
# atomic next-request-time reservation. These tests pin the new contract
# so a future "simplification" doesn't reintroduce the herd.


def test_acquire_pace_slot_zero_delay_no_overhead():
    """Healthy host (delay=0): every caller gets sleep=0, regardless of
    how many concurrent calls. Verifies the fast path has no pacing cost."""
    d = _PerHostAdaptiveDelay()
    h = "host.test"
    for _ in range(10):
        assert d.acquire_pace_slot(h) == 0.0


def test_acquire_pace_slot_paces_sequential_callers_at_delay_intervals():
    """When delay > 0, sequential callers are scheduled exactly `delay`
    apart. First caller gets 0 (no past schedule), each subsequent one
    waits `delay × index` (minus the tiny drift of monotonic() advancing
    during the loop itself)."""
    d = _PerHostAdaptiveDelay()
    h = "host.test"
    d._delays[h] = 100.0  # 100ms per request

    sleeps = [d.acquire_pace_slot(h) for _ in range(5)]

    assert sleeps[0] == 0.0, "first caller should be free to go"
    for i in range(1, 5):
        expected = 0.1 * i  # i × 100ms
        # Tolerance: monotonic() advances during the loop itself, so each
        # subsequent caller's `now` is slightly later, eating a bit of the
        # scheduled wait. Allow 50ms downward, 1ms upward.
        assert expected - 0.05 <= sleeps[i] <= expected + 0.001, (
            f"caller {i}: expected ~{expected}s, got {sleeps[i]}s"
        )


def test_acquire_pace_slot_serializes_concurrent_threads_no_herd():
    """Codex-required test: when N same-host threads call acquire_pace_slot
    at the same instant, they MUST get distinct, monotonically increasing
    slot times (paced ~delay apart). If they all got the same sleep value,
    the herd bug from the previous implementation would still be present."""
    d = _PerHostAdaptiveDelay()
    h = "host.test"
    d._delays[h] = 100.0  # 100ms

    n_threads = 8
    barrier = threading.Barrier(n_threads)
    results: List[float] = []
    results_lock = threading.Lock()

    def worker():
        barrier.wait()  # release all threads at the same instant
        slot = d.acquire_pace_slot(h)
        with results_lock:
            results.append(slot)

    threads = [threading.Thread(target=worker) for _ in range(n_threads)]
    for t in threads:
        t.start()
    for t in threads:
        t.join()

    assert len(results) == n_threads
    sorted_slots = sorted(results)

    # Slot 0 should be 0 (first thread to acquire the lock).
    assert sorted_slots[0] == 0.0

    # Each subsequent slot should be ~100ms more than the previous. NOT all
    # the same value (which is the herd bug).
    distinct_values = set(round(s, 3) for s in sorted_slots)
    assert len(distinct_values) >= n_threads - 1, (
        f"all threads got near-identical sleep values — herd bug: {sorted_slots}"
    )

    # Spacing should be ~100ms ± a few ms of drift
    for i in range(1, n_threads):
        delta = sorted_slots[i] - sorted_slots[i-1]
        assert 0.08 <= delta <= 0.12, (
            f"slot {i} spacing {delta:.4f}s, expected ~0.1s — slots: {sorted_slots}"
        )


def test_acquire_pace_slot_empty_host_returns_zero():
    """Defensive: empty host shouldn't crash or pollute state."""
    d = _PerHostAdaptiveDelay()
    assert d.acquire_pace_slot("") == 0.0
    assert d._next_request_at == {}


def test_cancel_host_reservations_drops_entry():
    """Direct API test: cancel_host_reservations() must remove the host's
    pending future reservation but leave the delay state alone (delay is
    learned wisdom; reservation is per-batch queue position)."""
    import time as _time

    d = _PerHostAdaptiveDelay()
    h = "host.test"
    d._delays[h] = 1500.0  # high delay from past failures
    d._next_request_at[h] = _time.monotonic() + 60.0  # 60s queued

    d.cancel_host_reservations(h)

    assert h not in d._next_request_at, "reservation must be dropped"
    assert d._delays[h] == 1500.0, (
        "delay state is the host's learned wisdom — must NOT be reset on cancel"
    )


def test_cancellation_does_not_strand_next_job_on_same_host(tmp_path):
    """Codex review #4: after a cancelled job builds up `_next_request_at`
    out to t+90s on host X, a fresh SegmentDownloader processing host X
    MUST NOT inherit those stale future reservations.

    This simulates the user-visible failure mode: cancel job 1 mid-throttle,
    start job 2 same host, job 2's first request would otherwise sleep ~90s
    even though no other workers are actually queued."""
    import time as _time

    import downloader as dl

    host = "host.test"

    # === Job 1: simulate mid-throttle cancellation ===
    # Pre-load the singleton with the bad state: high delay + far-future
    # reservation (as if 32 workers had queued slots before being cancelled)
    dl._adaptive_delay._delays[host] = 1500.0
    dl._adaptive_delay._next_request_at[host] = _time.monotonic() + 30.0

    # Job 1's last cancelled worker hits the cleanup path
    class _RaisingSession:
        def __init__(self):
            self.call_count = 0

        def get(self, *args, **kwargs):
            self.call_count += 1
            raise RuntimeError("must not be called after cancel")

    job1 = SegmentDownloader(
        segments=[],
        output_dir=str(tmp_path),
        session=_RaisingSession(),
    )
    # Pre-set stop_event so the worker hits the cancellation path immediately
    job1._stop_event.set()

    # Trigger a worker that will detect cancellation in pacing wait
    result = job1._try_download_with_headers(f"https://{host}/seg.ts", {}, index=0)
    assert result is None
    # The cancellation path should have cleared the host's reservation
    assert host not in dl._adaptive_delay._next_request_at, (
        "cancelled worker's pacing path must drop the host reservation"
    )

    # === Job 2: fresh downloader for same host ===
    job2 = SegmentDownloader(
        segments=[],
        output_dir=str(tmp_path),
        session=_RaisingSession(),
    )
    # Job 2 is NOT cancelled. Its first call should NOT inherit the stale
    # 30s reservation from job 1. With delay still at 1500ms, the first
    # caller should still get sleep=0 (it's the head of a fresh queue).
    sleep_for = dl._adaptive_delay.acquire_pace_slot(host)
    assert sleep_for == 0.0, (
        f"new job's first request must NOT inherit cancelled job's stale "
        f"reservation; got sleep={sleep_for}s"
    )


def test_no_unpaced_fallback_session_get(tmp_path):
    """Codex review #5: removing the 'final fallback' direct session.get
    means after all 4 strategies return None, download_segment must NOT
    issue an extra unpaced request — it should raise instead so the
    outer retry+backoff fires through the normal paced helper."""
    import downloader as dl

    # Session that always raises HTTP error → _try_download_with_headers
    # returns None for every strategy. Session.get gets called once per
    # strategy through the paced helper, but never directly bypassing it.
    class _AlwaysAppFailSession:
        def __init__(self):
            self.call_count = 0

        def get(self, *args, **kwargs):
            self.call_count += 1

            class _R:
                status_code = 403  # app-level rejection

                @property
                def cookies(self):
                    return None

                @property
                def headers(self):
                    return {}

                @property
                def content(self):
                    return b""

                def raise_for_status(self):
                    raise RuntimeError("403 forbidden")

            return _R()

    session = _AlwaysAppFailSession()

    seg = {"url": "https://host.test/seg.ts", "index": 0}
    d = SegmentDownloader(
        segments=[seg],
        output_dir=str(tmp_path),
        session=session,
        max_retries=0,  # don't retry — we just want one pass
    )

    # Run download_segment once. Strategies will be tried, all return None,
    # then the post-loop raise should fire and propagate to the outer except.
    result = d.download_segment(seg, retry_count=0)
    assert result is None  # outer except converts the raise into None

    # Pre-fix: would be 4 strategies + 1 unpaced fallback = 5 calls.
    # Post-fix: only the strategies (with None caching they may be ≤4).
    # The KEY assertion: the count must be the same as the strategy count,
    # not strategy_count + 1. Strategy count comes from
    # _get_referer_strategies — 4 strategies (source_page, segment_domain,
    # m3u8_url is conditional, no_referer).
    strategies = d._get_referer_strategies(seg["url"])
    expected_calls = len(strategies)  # one call per strategy via paced helper
    assert session.call_count == expected_calls, (
        f"expected {expected_calls} calls (one per strategy through paced "
        f"helper), got {session.call_count}. Difference of 1 means the "
        f"unpaced fallback re-appeared."
    )


def test_download_all_cleans_pacing_state_for_touched_hosts(tmp_path):
    """Codex review #6: when download_all exits (success, failure, or
    abort), it must clear _adaptive_delay reservations for hosts this
    downloader touched. Otherwise the next job in the same worker process
    inherits stale future schedules."""
    import downloader as dl

    host = "host.test"

    # Failing session — every segment errors out, so download_all exits
    # via "all failed" not "success"
    class _FailingSession:
        def get(self, *args, **kwargs):
            raise RuntimeError("forced failure")

    seg = {"url": f"https://{host}/seg-1.ts", "index": 0}
    d = SegmentDownloader(
        segments=[seg],
        output_dir=str(tmp_path),
        session=_FailingSession(),
        max_retries=0,
    )

    # Pre-poison the singleton so we can detect cleanup. Also bump the
    # delay so the worker actually goes through the pacing path (without
    # delay > 0, acquire_pace_slot's fast path returns 0 and never
    # touches _next_request_at).
    dl._adaptive_delay._delays[host] = 500.0
    dl._adaptive_delay._next_request_at[host] = 0.0  # let acquire bump it

    # Run download_all — it will fail all segments and exit.
    result = d.download_all()
    assert result == [], "all segments failed, expected empty result"

    # Cleanup should have fired in download_all's finally
    assert host not in dl._adaptive_delay._next_request_at, (
        "download_all's finally must clear _next_request_at for touched hosts"
    )
    # But delay should be preserved (host's learned wisdom)
    assert dl._adaptive_delay._delays.get(host, 0) > 0, (
        "delay state is host's learned wisdom — must NOT be cleared on job exit"
    )


def test_download_all_keeps_future_submission_window_bounded(monkeypatch, tmp_path):
    import downloader as dl

    real_executor = dl.ThreadPoolExecutor
    gate = threading.Event()
    initial_window_filled = threading.Event()
    submitted = 0
    submitted_lock = threading.Lock()

    class TrackingExecutor(real_executor):
        def submit(self, fn, /, *args, **kwargs):
            nonlocal submitted
            future = super().submit(fn, *args, **kwargs)
            with submitted_lock:
                submitted += 1
                if submitted == 4:  # max_workers=2, window=2x workers
                    initial_window_filled.set()
            return future

    monkeypatch.setattr(dl, "ThreadPoolExecutor", TrackingExecutor)
    segments = [
        {"url": f"https://host.test/{index}.m4s", "index": index}
        for index in range(100)
    ]
    downloader = SegmentDownloader(
        segments=segments,
        output_dir=str(tmp_path),
        max_workers=2,
    )

    def blocked_download(segment):
        assert gate.wait(timeout=5), "test gate timed out"
        return str(tmp_path / f"{segment['index']}.m4s")

    monkeypatch.setattr(downloader, "download_segment", blocked_download)
    result_holder = {}

    def run_download():
        result_holder["files"] = downloader.download_all()

    thread = threading.Thread(target=run_download, daemon=True)
    thread.start()
    assert initial_window_filled.wait(timeout=2)
    with submitted_lock:
        assert submitted == 4

    gate.set()
    thread.join(timeout=5)
    assert not thread.is_alive()
    assert len(result_holder["files"]) == len(segments)


def test_download_all_require_all_stops_after_first_definitive_failure(
    monkeypatch, tmp_path,
):
    """DASH-style all-or-nothing downloads must not drain a doomed MPD.

    At most the already-submitted 2x-worker window may have started when the
    first missing required segment is observed; no replacement work may be
    submitted afterward.
    """
    segments = [
        {"url": f"https://host.test/{index}.m4s", "index": index}
        for index in range(100)
    ]
    downloader = SegmentDownloader(
        segments=segments,
        output_dir=str(tmp_path),
        max_workers=2,
        require_all=True,
        session=object(),
    )
    attempted = []
    attempted_lock = threading.Lock()

    def definitive_failure(segment):
        with attempted_lock:
            attempted.append(segment["index"])
        return None

    monkeypatch.setattr(downloader, "download_segment", definitive_failure)

    with pytest.raises(RequiredSegmentFailed, match="Required segment"):
        downloader.download_all()

    assert downloader._stop_event.is_set()
    assert 1 <= len(attempted) <= downloader.max_workers * 2
    assert len(attempted) < len(segments)


def test_segment_body_cap_violation_skips_strategies_and_recursive_retries(
    monkeypatch, tmp_path,
):
    import downloader as dl

    monkeypatch.setattr(dl, "MAX_SEGMENT_RESPONSE_BYTES", TS_PACKET_SIZE)
    monkeypatch.setattr(
        dl.time,
        "sleep",
        lambda *_args: pytest.fail("deterministic size rejection must not back off"),
    )
    response = _FakeResponse(
        status_code=200,
        content=b"",
        stream_chunks=[b"x" * (TS_PACKET_SIZE + 1)],
    )

    class _CountingSession:
        def __init__(self):
            self.calls = 0

        def get(self, *_args, **_kwargs):
            self.calls += 1
            return response

    session = _CountingSession()
    downloader = SegmentDownloader(
        segments=[],
        output_dir=str(tmp_path),
        max_retries=3,
        session=session,
    )

    assert downloader.download_segment({
        "url": "https://host.test/0.m4s",
        "index": 0,
    }) is None
    assert session.calls == 1
    assert response.closed is True
    assert len(downloader.failed_segments) == 1


def test_oversized_byte_range_is_rejected_before_request_or_retry(
    monkeypatch, tmp_path,
):
    import downloader as dl

    monkeypatch.setattr(dl, "MAX_SEGMENT_RESPONSE_BYTES", TS_PACKET_SIZE)
    monkeypatch.setattr(
        dl.time,
        "sleep",
        lambda *_args: pytest.fail("deterministic range rejection must not back off"),
    )

    class _NoRequestSession:
        def __init__(self):
            self.calls = 0

        def get(self, *_args, **_kwargs):
            self.calls += 1
            pytest.fail("oversized declared range must fail before network I/O")

    session = _NoRequestSession()
    downloader = SegmentDownloader(
        segments=[],
        output_dir=str(tmp_path),
        max_retries=3,
        session=session,
    )

    assert downloader.download_segment({
        "url": "https://host.test/0.m4s",
        "index": 0,
        "byte_range": {"offset": 0, "length": TS_PACKET_SIZE + 1},
    }) is None
    assert session.calls == 0
    assert len(downloader.failed_segments) == 1


def test_download_all_cleans_pacing_state_even_on_callback_exception(tmp_path):
    """download_all's finally must run even when the progress_callback
    raises (the abort-via-exception path used by worker.py for hotlink/
    auth/transport early-abort)."""
    import downloader as dl

    host = "callback-test.example"

    class _OkSession:
        def get(self, *args, **kwargs):
            class _R:
                status_code = 200
                cookies = {}
                headers = {"Content-Type": "video/mp2t"}

                @property
                def content(self):
                    return b"\x47" * 376  # valid TS sync bytes

                def raise_for_status(self):
                    pass

                def iter_content(self, chunk_size=64 * 1024):
                    yield self.content

                def close(self):
                    pass

            return _R()

    seg = {"url": f"https://{host}/seg.ts", "index": 0}
    d = SegmentDownloader(
        segments=[seg],
        output_dir=str(tmp_path),
        session=_OkSession(),
    )

    # Pre-poison so we can detect cleanup
    dl._adaptive_delay._delays[host] = 500.0
    dl._adaptive_delay._next_request_at[host] = 0.0

    # Callback raises after first segment — simulates worker.py's
    # early-abort exceptions (hotlink/auth/transport spike).
    def angry_callback(completed, total):
        raise RuntimeError("simulated early-abort from progress callback")

    with pytest.raises(RuntimeError, match="simulated early-abort"):
        d.download_all(progress_callback=angry_callback)

    # Even though download_all RAISED, finally must still have cleaned up
    assert host not in dl._adaptive_delay._next_request_at, (
        "download_all's finally must clear pacing state even when an "
        "exception propagates out of the with-block"
    )


# --- v2.3.17: per-host header overrides ---------------------------------


def test_get_host_headers_for_returns_empty_when_no_env(monkeypatch):
    """No HOST_HEADERS_FILE env → no overrides, no warning, no exception."""
    monkeypatch.delenv("HOST_HEADERS_FILE", raising=False)
    assert get_host_headers_for("any.host.test") == {}


def test_get_host_headers_for_returns_empty_when_file_missing(monkeypatch, tmp_path):
    """HOST_HEADERS_FILE points to non-existent file → empty + log warning."""
    monkeypatch.setenv("HOST_HEADERS_FILE", str(tmp_path / "nope.json"))
    assert get_host_headers_for("any.host.test") == {}


def test_get_host_headers_for_exact_match(monkeypatch, tmp_path):
    cfg = tmp_path / "headers.json"
    cfg.write_text('{"phncdn.com": {"X-Custom": "abc"}}', encoding="utf-8")
    monkeypatch.setenv("HOST_HEADERS_FILE", str(cfg))

    assert get_host_headers_for("phncdn.com") == {"X-Custom": "abc"}


def test_get_host_headers_for_suffix_match(monkeypatch, tmp_path):
    """phncdn.com config should match ev-h.phncdn.com (suffix)."""
    cfg = tmp_path / "headers.json"
    cfg.write_text('{"phncdn.com": {"X-Auth": "tok"}}', encoding="utf-8")
    monkeypatch.setenv("HOST_HEADERS_FILE", str(cfg))

    assert get_host_headers_for("ev-h.phncdn.com") == {"X-Auth": "tok"}
    assert get_host_headers_for("hv-h.phncdn.com") == {"X-Auth": "tok"}
    assert get_host_headers_for("deep.sub.phncdn.com") == {"X-Auth": "tok"}


def test_get_host_headers_for_longest_match_wins(monkeypatch, tmp_path):
    """Specific subdomain config beats parent config."""
    cfg = tmp_path / "headers.json"
    cfg.write_text(
        '{"phncdn.com": {"X-A": "parent"}, "ev-h.phncdn.com": {"X-A": "specific"}}',
        encoding="utf-8",
    )
    monkeypatch.setenv("HOST_HEADERS_FILE", str(cfg))

    assert get_host_headers_for("ev-h.phncdn.com") == {"X-A": "specific"}
    assert get_host_headers_for("hv-h.phncdn.com") == {"X-A": "parent"}  # falls back


def test_get_host_headers_for_unrelated_host(monkeypatch, tmp_path):
    cfg = tmp_path / "headers.json"
    cfg.write_text('{"phncdn.com": {"X": "Y"}}', encoding="utf-8")
    monkeypatch.setenv("HOST_HEADERS_FILE", str(cfg))

    assert get_host_headers_for("youtube.com") == {}


def test_get_host_headers_for_does_not_match_substring(monkeypatch, tmp_path):
    """`phncdn.com` must NOT match `fakephncdn.com` — only `.suffix` matches."""
    cfg = tmp_path / "headers.json"
    cfg.write_text('{"phncdn.com": {"X": "Y"}}', encoding="utf-8")
    monkeypatch.setenv("HOST_HEADERS_FILE", str(cfg))

    assert get_host_headers_for("fakephncdn.com") == {}
    assert get_host_headers_for("phncdn.com.evil.com") == {}


def test_get_host_headers_for_invalid_json_returns_empty(monkeypatch, tmp_path):
    """Malformed JSON → empty + warning, doesn't raise."""
    cfg = tmp_path / "headers.json"
    cfg.write_text("{not valid json", encoding="utf-8")
    monkeypatch.setenv("HOST_HEADERS_FILE", str(cfg))

    assert get_host_headers_for("phncdn.com") == {}


def test_get_host_headers_for_non_dict_root_returns_empty(monkeypatch, tmp_path):
    """JSON parses but root is not an object — invalid, return empty."""
    cfg = tmp_path / "headers.json"
    cfg.write_text('["just", "an", "array"]', encoding="utf-8")
    monkeypatch.setenv("HOST_HEADERS_FILE", str(cfg))

    assert get_host_headers_for("any.host") == {}


def test_get_host_headers_for_skips_bad_entries(monkeypatch, tmp_path):
    """Per-host entries with non-dict values are skipped, others kept."""
    cfg = tmp_path / "headers.json"
    cfg.write_text(
        '{"good.host": {"X": "Y"}, "bad.host": "not a dict"}',
        encoding="utf-8",
    )
    monkeypatch.setenv("HOST_HEADERS_FILE", str(cfg))

    assert get_host_headers_for("good.host") == {"X": "Y"}
    assert get_host_headers_for("bad.host") == {}


def test_get_host_headers_for_lowercases_hostnames(monkeypatch, tmp_path):
    """Config keys and lookup keys are case-insensitive."""
    cfg = tmp_path / "headers.json"
    cfg.write_text('{"PHNCDN.COM": {"X": "Y"}}', encoding="utf-8")
    monkeypatch.setenv("HOST_HEADERS_FILE", str(cfg))

    assert get_host_headers_for("phncdn.com") == {"X": "Y"}
    assert get_host_headers_for("ev-h.PHNCDN.com") == {"X": "Y"}


# --- v2.4.1: HOST_HEADERS_FILE must apply to AES key fetches too -------
#
# Codex adversarial review (commits 2.3.15-2.3.18) found that
# `_get_key_bytes` was sending `self.headers` directly to the AES key
# endpoint, bypassing the per-host overrides applied by
# `_try_download_with_headers`. For CDNs that require the same custom
# Authorization / User-Agent on BOTH segment and key URLs, encrypted
# streams would fail even when the operator had configured the documented
# per-host override.


class _CapturingSession:
    """Session that records the kwargs of each .get() call and returns a
    fixed response."""

    def __init__(self, response):
        self._response = response
        self.calls = []

    def get(self, url, headers=None, **kwargs):
        self.calls.append({"url": url, "headers": dict(headers or {})})
        return self._response


def test_get_key_bytes_applies_host_headers_overrides(monkeypatch, tmp_path):
    """HOST_HEADERS_FILE per-host overrides must merge into AES key fetches.
    Without this, encrypted streams break on any CDN that requires the
    operator-configured headers on the key endpoint as well as segments."""
    cfg = tmp_path / "host_headers.json"
    cfg.write_text(
        '{"keycdn.example": {"X-Auth-Token": "secret-token", "User-Agent": "custom-ua"}}',
        encoding="utf-8",
    )
    monkeypatch.setenv("HOST_HEADERS_FILE", str(cfg))

    response = _FakeResponse(status_code=200, content=b"\x00" * 16)
    session = _CapturingSession(response)

    d = SegmentDownloader(
        segments=[],
        output_dir=str(tmp_path),
        headers={"User-Agent": "default-ua", "Referer": "https://example.com/"},
        session=session,
    )

    key = d._get_key_bytes("https://keycdn.example/path/to/key.bin")
    assert key == b"\x00" * 16
    assert len(session.calls) == 1
    sent = session.calls[0]["headers"]
    # Per-host override beats default.
    assert sent.get("X-Auth-Token") == "secret-token"
    assert sent.get("User-Agent") == "custom-ua"
    # Default headers not overridden still pass through.
    assert sent.get("Referer") == "https://example.com/"


def test_get_key_bytes_no_overrides_uses_default_headers(monkeypatch, tmp_path):
    """Sanity: with no HOST_HEADERS_FILE override matching the key host,
    default headers are sent unchanged."""
    monkeypatch.delenv("HOST_HEADERS_FILE", raising=False)

    response = _FakeResponse(status_code=200, content=b"\x00" * 16)
    session = _CapturingSession(response)

    d = SegmentDownloader(
        segments=[],
        output_dir=str(tmp_path),
        headers={"User-Agent": "default-ua"},
        session=session,
    )
    d._get_key_bytes("https://otherkey.example/key.bin")
    assert session.calls[0]["headers"].get("User-Agent") == "default-ua"
    assert "X-Auth-Token" not in session.calls[0]["headers"]


def test_cross_origin_hls_key_uses_final_playlist_referer_without_secrets(
    monkeypatch, tmp_path,
):
    import downloader as downloader_mod

    monkeypatch.setattr(downloader_mod, "_HOST_HEADERS_BY_HOST", {})
    response = _FakeResponse(status_code=200, content=b"\x22" * 16)
    session = _CapturingSession(response)
    playlist_url = "https://media.cdn.example/final/index.m3u8"
    downloader = SegmentDownloader(
        segments=[],
        output_dir=str(tmp_path),
        headers={
            "Cookie": "sid=secret",
            "Authorization": "Bearer captured",
            "Referer": "https://source.example/watch?token=secret",
            "Origin": "https://source.example",
            "User-Agent": "browser",
        },
        m3u8_url=playlist_url,
        header_trust_base="https://source.example/start.m3u8?token=secret",
        referer_trust_base=playlist_url,
        session=session,
    )

    key = downloader._get_key_bytes(
        "https://media.cdn.example/final/key.bin",
    )

    assert key == b"\x22" * 16
    assert session.calls[0]["headers"] == {
        "User-Agent": "browser",
        "Referer": playlist_url,
        "Origin": "https://media.cdn.example",
    }


def test_hls_key_generated_headers_replace_lowercase_captured_casing(
    monkeypatch, tmp_path,
):
    """The captured pair goes first. The generated fallback must replace every
    captured casing rather than sit next to a stale lowercase duplicate."""
    import downloader as downloader_mod

    monkeypatch.setattr(downloader_mod, "_HOST_HEADERS_BY_HOST", {})
    responses = [
        _FakeResponse(status_code=403),
        _FakeResponse(status_code=200, content=b"\x24" * 16),
    ]
    session = _CapturingSession(None)

    def get(url, headers=None, **_kwargs):
        session.calls.append({"url": url, "headers": dict(headers or {})})
        return responses[len(session.calls) - 1]

    session.get = get
    playlist_url = "https://media.cdn.example/final/index.m3u8"
    downloader = SegmentDownloader(
        segments=[],
        output_dir=str(tmp_path),
        headers={
            "referer": "https://captured.example/stale-ref",
            "origin": "https://captured.example",
            "User-Agent": "browser",
        },
        m3u8_url=playlist_url,
        header_trust_base=playlist_url,
        referer_trust_base=playlist_url,
        session=session,
    )

    downloader._get_key_bytes("https://media.cdn.example/final/key.bin")

    assert [call["headers"] for call in session.calls] == [
        {
            "User-Agent": "browser",
            "referer": "https://captured.example/stale-ref",
            "origin": "https://captured.example",
        },
        {
            "User-Agent": "browser",
            "Referer": playlist_url,
            "Origin": "https://media.cdn.example",
        },
    ]


def test_hls_key_preserves_case_insensitive_host_referer_override(
    monkeypatch, tmp_path,
):
    import downloader as downloader_mod

    monkeypatch.setattr(
        downloader_mod,
        "_HOST_HEADERS_BY_HOST",
        {
            "media.cdn.example": {
                "referer": "https://operator.example/custom-ref",
                "ORIGIN": "https://operator.example",
            },
        },
    )
    response = _FakeResponse(status_code=200, content=b"\x33" * 16)
    session = _CapturingSession(response)
    playlist_url = "https://media.cdn.example/final/index.m3u8"
    downloader = SegmentDownloader(
        segments=[],
        output_dir=str(tmp_path),
        headers={"User-Agent": "browser"},
        m3u8_url=playlist_url,
        header_trust_base="https://source.example/start.m3u8",
        referer_trust_base=playlist_url,
        session=session,
    )

    downloader._get_key_bytes("https://media.cdn.example/final/key.bin")

    assert session.calls[0]["headers"] == {
        "User-Agent": "browser",
        "referer": "https://operator.example/custom-ref",
        "ORIGIN": "https://operator.example",
    }


def test_invalid_aes_key_size_does_not_redownload_media_or_retry(
    monkeypatch, tmp_path,
):
    import downloader as downloader_mod

    monkeypatch.setattr(
        downloader_mod.time,
        "sleep",
        lambda *_args: pytest.fail(
            "deterministic AES key shape rejection must not back off"
        ),
    )
    media_url = "https://media.cdn.example/segment.ts"
    key_url = "https://media.cdn.example/key.bin"
    media_response = _FakeResponse(
        status_code=200,
        content=_make_valid_ts_sample(),
        headers={"Content-Type": "video/mp2t"},
    )
    key_response = _FakeResponse(
        status_code=200,
        content=b"x" * 17,
        headers={"Content-Length": "17"},
    )

    class _MediaAndKeySession:
        def __init__(self):
            self.calls = []

        def get(self, url, **kwargs):
            self.calls.append(url)
            return key_response if url == key_url else media_response

    session = _MediaAndKeySession()
    downloader = SegmentDownloader(
        segments=[],
        output_dir=str(tmp_path),
        max_retries=3,
        m3u8_url="https://media.cdn.example/index.m3u8",
        session=session,
    )

    with pytest.raises(
        NonRetryableKeyResourceError,
        match="Content-Length: 17",
    ):
        downloader.download_segment({
            "url": media_url,
            "index": 0,
            "sequence": 0,
            "key": {"method": "AES-128", "uri": key_url, "iv": None},
        })
    assert session.calls == [key_url]
    assert key_response.closed is True
    assert downloader.failed_segments == []


def test_invalid_shared_aes_key_fails_fast_with_one_single_flight_get(
    tmp_path,
):
    media_urls = [
        f"https://media.cdn.example/{index}.ts" for index in range(8)
    ]
    key_url = "https://media.cdn.example/key.bin"
    lock = threading.Lock()

    class _ConcurrentSession:
        def __init__(self):
            self.media_calls = 0
            self.key_calls = 0

        def get(self, url, **kwargs):
            if url == key_url:
                with lock:
                    self.key_calls += 1
                # Keep the owner in flight long enough for the other media
                # futures to join the same Future instead of issuing new GETs.
                time.sleep(0.05)
                return _FakeResponse(
                    status_code=200,
                    content=b"x" * 17,
                    headers={"Content-Length": "17"},
                )
            with lock:
                self.media_calls += 1
            return _FakeResponse(
                status_code=200,
                content=_make_valid_ts_sample(),
                headers={"Content-Type": "video/mp2t"},
            )

    session = _ConcurrentSession()
    segments = [
        {
            "url": url,
            "index": index,
            "sequence": index,
            "key": {"method": "AES-128", "uri": key_url, "iv": None},
        }
        for index, url in enumerate(media_urls)
    ]
    downloader = SegmentDownloader(
        segments=segments,
        output_dir=str(tmp_path),
        max_workers=4,
        max_retries=3,
        m3u8_url="https://media.cdn.example/index.m3u8",
        session=session,
    )

    with pytest.raises(NonRetryableKeyResourceError):
        downloader.download_all()

    assert downloader._stop_event.is_set()
    assert session.key_calls == 1
    assert session.media_calls <= downloader.max_workers * 2


def test_get_key_bytes_overrides_apply_per_host_not_per_segment_host(
    monkeypatch, tmp_path
):
    """Override lookup must use the KEY URL's host, not the segment host —
    operators commonly point keys at a different subdomain than segments."""
    cfg = tmp_path / "host_headers.json"
    # Override targets the key host only.
    cfg.write_text(
        '{"keys.example.test": {"X-Key-Auth": "for-keys-only"}}',
        encoding="utf-8",
    )
    monkeypatch.setenv("HOST_HEADERS_FILE", str(cfg))

    response = _FakeResponse(status_code=200, content=b"\x11" * 16)
    session = _CapturingSession(response)

    d = SegmentDownloader(
        segments=[],
        output_dir=str(tmp_path),
        headers={"User-Agent": "default-ua"},
        session=session,
    )
    d._get_key_bytes("https://keys.example.test/k.bin")
    assert session.calls[0]["headers"].get("X-Key-Auth") == "for-keys-only"


def test_get_key_bytes_is_single_flight_for_concurrent_cache_miss(tmp_path):
    key = bytes(range(16))
    release_response = threading.Event()
    request_started = threading.Event()

    class _KeyResponse(_FakeResponse):
        def iter_content(self, chunk_size=17):
            assert release_response.wait(timeout=2)
            yield key

    class _CountingSession:
        def __init__(self):
            self.calls = 0
            self._lock = threading.Lock()

        def get(self, *_args, **_kwargs):
            with self._lock:
                self.calls += 1
            request_started.set()
            return _KeyResponse(
                status_code=200,
                content=b"",
                headers={"Content-Length": "16"},
                stream_chunks=[],
            )

    session = _CountingSession()
    downloader = SegmentDownloader(
        segments=[], output_dir=str(tmp_path), session=session,
    )
    start = threading.Barrier(11)
    results = []
    errors = []

    def fetch_key():
        try:
            start.wait(timeout=2)
            results.append(
                downloader._get_key_bytes("https://keys.example.test/key.bin")
            )
        except BaseException as exc:
            errors.append(exc)

    threads = [
        threading.Thread(target=fetch_key, daemon=True) for _ in range(10)
    ]
    for thread in threads:
        thread.start()
    start.wait(timeout=2)
    assert request_started.wait(timeout=2)
    release_response.set()
    for thread in threads:
        thread.join(timeout=2)

    assert errors == []
    assert results == [key] * 10
    assert session.calls == 1


def test_unique_rotating_key_urls_share_the_host_concurrency_cap(
    monkeypatch, tmp_path,
):
    import time
    from types import SimpleNamespace
    import downloader as downloader_mod

    key = bytes(range(16))
    semaphore = threading.Semaphore(2)
    state_lock = threading.Lock()
    state = {"active": 0, "peak": 0}

    class _Throttle:
        def acquire(self, _url, **_kwargs):
            assert semaphore.acquire(timeout=2)
            return True

        def release(self, _url):
            semaphore.release()

    class _KeyResponse(_FakeResponse):
        def iter_content(self, chunk_size=17):
            with state_lock:
                state["active"] += 1
                state["peak"] = max(state["peak"], state["active"])
            try:
                time.sleep(0.03)
                yield key
            finally:
                with state_lock:
                    state["active"] -= 1

    class _Session:
        def get(self, *_args, **_kwargs):
            return _KeyResponse(
                status_code=200,
                content=b"",
                headers={"Content-Length": "16"},
                stream_chunks=[],
            )

    monkeypatch.setattr(
        downloader_mod,
        "_host_throttle",
        SimpleNamespace(get=lambda: _Throttle()),
    )
    downloader = SegmentDownloader(
        segments=[], output_dir=str(tmp_path), session=_Session(),
    )
    start = threading.Barrier(5)
    errors = []

    def fetch_unique_key(index):
        try:
            start.wait(timeout=2)
            downloader._get_key_bytes(
                f"https://keys.example.test/key-{index}.bin"
            )
        except BaseException as exc:
            errors.append(exc)

    threads = [
        threading.Thread(target=fetch_unique_key, args=(index,), daemon=True)
        for index in range(4)
    ]
    for thread in threads:
        thread.start()
    start.wait(timeout=2)
    for thread in threads:
        thread.join(timeout=2)

    assert errors == []
    assert state["peak"] == 2


def test_successful_key_fetch_decays_key_host_adaptive_delay(tmp_path):
    key_host = "keys-only.example.test"
    _adaptive_delay.report_failure(key_host)
    before = _adaptive_delay.get_ms(key_host)
    response = _FakeResponse(status_code=200, content=bytes(range(16)))
    downloader = SegmentDownloader(
        segments=[],
        output_dir=str(tmp_path),
        session=_CapturingSession(response),
    )

    downloader._get_key_bytes(f"https://{key_host}/key.bin")

    assert _adaptive_delay.get_ms(key_host) < before


def test_foreign_mpd_origin_never_receives_captured_credentials(
    monkeypatch, tmp_path,
):
    import downloader as downloader_mod

    downloader = SegmentDownloader(
        segments=[],
        output_dir=str(tmp_path),
        headers={
            "Cookie": "sid=secret",
            "Authorization": "Bearer captured",
            "X-Playback-Token": "captured",
            "Referer": "https://trusted.example/watch?token=secret",
            "User-Agent": "browser",
        },
        m3u8_url="https://trusted.example/manifest.mpd",
        header_trust_base="https://trusted.example/manifest.mpd",
        session=object(),
    )
    target = "https://attacker.example/collect/segment.m4s"

    assert downloader._headers_for_target(downloader.headers, target) == {
        "User-Agent": "browser",
    }
    names = [
        item["name"] for item in downloader._get_referer_strategies(target)
    ]
    assert "m3u8_url" not in names

    # Cross-CDN credentials require an explicit per-host operator override;
    # captured credentials are still stripped before this trusted config is
    # added.
    monkeypatch.setattr(
        downloader_mod,
        "_HOST_HEADERS_BY_HOST",
        {"attacker.example": {"Authorization": "Bearer explicit"}},
    )
    assert downloader._headers_for_target(downloader.headers, target) == {
        "User-Agent": "browser",
        "Authorization": "Bearer explicit",
    }


def test_redirected_mpd_cdn_gets_generated_referer_without_credentials(
    monkeypatch, tmp_path,
):
    import downloader as downloader_mod

    monkeypatch.setattr(downloader_mod, "_HOST_HEADERS_BY_HOST", {})
    manifest_url = "https://media.cdn.example/final/stream.mpd"
    segment_url = "https://media.cdn.example/final/chunk-1.m4s"
    downloader = SegmentDownloader(
        segments=[],
        output_dir=str(tmp_path),
        headers={
            "Cookie": "sid=secret",
            "Authorization": "Bearer captured",
            "Referer": "https://source.example/watch?token=secret",
            "Origin": "https://source.example",
            "User-Agent": "browser",
        },
        m3u8_url=manifest_url,
        header_trust_base="https://source.example/start.mpd",
        referer_trust_base=manifest_url,
        session=object(),
    )

    strategy = next(
        item for item in downloader._get_referer_strategies(segment_url)
        if item["name"] == "m3u8_url"
    )
    request_headers = downloader._captured_headers_for_target(
        downloader.headers,
        segment_url,
    )
    request_headers["Referer"] = strategy["Referer"]
    request_headers["Origin"] = strategy["Origin"]
    scoped = downloader._headers_for_redirect_hop(
        segment_url,
        request_headers,
    )

    assert scoped == {
        "User-Agent": "browser",
        "Referer": manifest_url,
        "Origin": "https://media.cdn.example",
    }


def test_cached_strategy_replaces_lowercase_captured_referer_and_origin(
    tmp_path,
):
    payload = _make_valid_ts_sample()
    response = _FakeResponse(
        status_code=200,
        content=payload,
        headers={"Content-Type": "video/mp2t"},
    )
    session = _CapturingSession(response)
    manifest_url = "https://media.cdn.example/final/index.m3u8"
    segment_url = "https://media.cdn.example/final/chunk.ts"
    downloader = SegmentDownloader(
        segments=[],
        output_dir=str(tmp_path),
        headers={
            "referer": "https://captured.example/old-ref",
            "origin": "https://captured.example",
            "User-Agent": "browser",
        },
        m3u8_url=manifest_url,
        header_trust_base=manifest_url,
        referer_trust_base=manifest_url,
        session=session,
    )
    downloader.working_referer_strategy = {
        "name": "m3u8_url",
        "Referer": manifest_url,
        "Origin": "https://media.cdn.example",
    }

    assert downloader.download_segment({
        "url": segment_url,
        "index": 0,
    }) is not None

    assert session.calls[0]["headers"] == {
        "User-Agent": "browser",
        "Referer": manifest_url,
        "Origin": "https://media.cdn.example",
    }


def test_referer_strategies_read_lowercase_captured_headers(tmp_path):
    downloader = SegmentDownloader(
        segments=[],
        output_dir=str(tmp_path),
        headers={
            "referer": "https://source.example/watch",
            "origin": "https://source.example",
        },
        header_trust_base="https://media.example/index.m3u8",
        session=object(),
    )

    source_strategy = downloader._get_referer_strategies(
        "https://media.example/chunk.ts"
    )[0]
    assert source_strategy["Referer"] == "https://source.example/watch"
    assert source_strategy["Origin"] == "https://source.example"


def test_redirect_hop_preserves_case_insensitive_host_referer_override(
    monkeypatch, tmp_path,
):
    import downloader as downloader_mod

    manifest_url = "https://media.cdn.example/final/stream.mpd"
    segment_url = "https://media.cdn.example/final/chunk.m4s"
    monkeypatch.setattr(
        downloader_mod,
        "_HOST_HEADERS_BY_HOST",
        {
            "media.cdn.example": {
                "referer": "https://operator.example/ref",
                "ORIGIN": "https://operator.example",
            },
        },
    )
    downloader = SegmentDownloader(
        segments=[],
        output_dir=str(tmp_path),
        headers={"User-Agent": "browser"},
        m3u8_url=manifest_url,
        header_trust_base="https://source.example/start.mpd",
        referer_trust_base=manifest_url,
        session=object(),
    )

    scoped = downloader._headers_for_redirect_hop(
        segment_url,
        {
            "User-Agent": "browser",
            "Referer": manifest_url,
            "Origin": "https://media.cdn.example",
        },
    )

    assert scoped == {
        "User-Agent": "browser",
        "referer": "https://operator.example/ref",
        "ORIGIN": "https://operator.example",
    }


def test_redirect_replaces_per_host_override_instead_of_forwarding_it(
    monkeypatch, tmp_path,
):
    import downloader as downloader_mod
    from shared.security import guarded_get

    monkeypatch.setattr(
        downloader_mod,
        "_HOST_HEADERS_BY_HOST",
        {
            "cdn1.trusted.example": {"Authorization": "Bearer cdn-one"},
            "cdn2.trusted.example": {"Authorization": "Bearer cdn-two"},
        },
    )
    first = "https://cdn1.trusted.example/segment"
    second = "https://cdn2.trusted.example/segment"
    redirect = _FakeResponse(
        status_code=302,
        headers={"location": second},
    )
    final = _FakeResponse(status_code=200, content=b"ok")

    class _RedirectSession:
        def __init__(self):
            self.calls = []

        def get(self, url, headers=None, **_kwargs):
            self.calls.append((url, dict(headers or {})))
            return redirect if url == first else final

    session = _RedirectSession()
    downloader = SegmentDownloader(
        segments=[],
        output_dir=str(tmp_path),
        headers={"Cookie": "sid=captured", "User-Agent": "browser"},
        m3u8_url="https://trusted.example/manifest.mpd",
        header_trust_base="https://trusted.example/manifest.mpd",
        session=session,
    )
    # Crucially, the immutable base contains captured headers only. Each hop
    # callback overlays that host's explicit configuration from scratch.
    base = downloader._captured_headers_for_target(downloader.headers, first)
    response = guarded_get(
        session,
        first,
        headers=base,
        stream=True,
        headers_for_url=downloader._headers_for_redirect_hop,
    )
    response.close()

    assert session.calls[0][1]["Authorization"] == "Bearer cdn-one"
    assert session.calls[1][1]["Authorization"] == "Bearer cdn-two"
    assert "cdn-one" not in repr(session.calls[1][1])


# --- captured Referer/Origin never leave the captured-header boundary -------
#
# source.example is the job's own host and may see the captured page URL.
# media.cdn.example served the final manifest, so it may only see a Referer
# generated from that manifest URL (docs/THREAT_MODEL.md section 2.1).

_PAGE = "https://source.example/watch?token=secret"
_CAPTURED = {
    "Cookie": "sid=secret",
    "Authorization": "Bearer captured",
    "Referer": _PAGE,
    "Origin": "https://source.example",
    "User-Agent": "browser",
}
_CDN_ORIGIN = "https://media.cdn.example"
_MANIFESTS = {
    "hls": (f"{_CDN_ORIGIN}/v/index.m3u8?sig=1", "ts"),
    "dash": (f"{_CDN_ORIGIN}/v/stream.mpd?sig=1", "m4s"),
}


def _split_boundary_downloader(
    monkeypatch, tmp_path, kind="hls", *, redirects=None, refuse=None,
    captured=None,
):
    """A downloader whose manifest moved from source.example to the CDN.

    ``redirects`` maps a URL to its Location. ``refuse(url, headers)`` returns
    True when that request should get a 403. ``calls`` lists every request.
    """
    import downloader as downloader_mod

    monkeypatch.setattr(downloader_mod, "_HOST_HEADERS_BY_HOST", {})
    payload = {
        "hls": _make_valid_ts_sample(), "dash": _make_fmp4_segment(b"moof"),
    }[kind]
    calls = []

    class _Session:
        def get(self, url, headers=None, **_kwargs):
            headers = dict(headers or {})
            calls.append((url, headers))
            if url in (redirects or {}):
                return _FakeResponse(
                    status_code=302, headers={"location": redirects[url]},
                )
            if refuse is not None and refuse(url, headers):
                return _FakeResponse(status_code=403)
            body = b"\x22" * 16 if url.endswith(".key") else payload
            return _FakeResponse(status_code=200, content=body)

    manifest_url = _MANIFESTS[kind][0]
    downloader = SegmentDownloader(
        segments=[],
        output_dir=str(tmp_path),
        headers=dict(_CAPTURED if captured is None else captured),
        m3u8_url=manifest_url,
        header_trust_base="https://source.example/start",
        referer_trust_base=manifest_url,
        session=_Session(),
        max_retries=0,
    )
    return downloader, calls


def _download(downloader, *urls):
    return [
        downloader.download_segment({"url": url, "index": index}) is not None
        for index, url in enumerate(urls)
    ]


def _without_user_agent(headers):
    return {
        name: value for name, value in headers.items()
        if name.lower() != "user-agent"
    }


@pytest.mark.parametrize("ssrf_guard", ["false", "true"])
@pytest.mark.parametrize("kind", ["hls", "dash"])
def test_segment_redirect_to_cdn_replaces_page_referer_with_manifest(
    monkeypatch, tmp_path, kind, ssrf_guard,
):
    import ipaddress
    import shared.security as security_mod

    monkeypatch.setenv("SSRF_GUARD", ssrf_guard)
    monkeypatch.setattr(
        security_mod, "resolve_host_ips",
        lambda _host: [ipaddress.ip_address("8.8.8.8")],
    )
    manifest_url, ext = _MANIFESTS[kind]
    first = f"https://source.example/0.{ext}"
    final = f"{_CDN_ORIGIN}/v/0.{ext}"
    downloader, calls = _split_boundary_downloader(
        monkeypatch, tmp_path, kind, redirects={first: final},
    )

    assert _download(downloader, first) == [True]
    assert calls == [
        (first, _CAPTURED),
        (final, {
            "User-Agent": "browser",
            "Referer": manifest_url,
            "Origin": _CDN_ORIGIN,
        }),
    ]


@pytest.mark.parametrize("kind", ["hls", "dash"])
def test_strategy_cached_on_trusted_host_hides_page_referer_from_cdn(
    monkeypatch, tmp_path, kind,
):
    manifest_url, ext = _MANIFESTS[kind]
    first = f"https://source.example/0.{ext}"
    second = f"{_CDN_ORIGIN}/v/1.{ext}"
    downloader, calls = _split_boundary_downloader(monkeypatch, tmp_path, kind)

    assert _download(downloader, first, second) == [True, True]
    assert downloader.working_referer_strategy["name"] == "source_page"
    # Two segments, two requests: the cached strategy is still reused.
    assert calls == [
        (first, _CAPTURED),
        (second, {
            "User-Agent": "browser",
            "Referer": manifest_url,
            "Origin": _CDN_ORIGIN,
        }),
    ]


@pytest.mark.parametrize("ssrf_guard", ["false", "true"])
def test_cached_page_referer_reaches_a_trusted_host_behind_a_foreign_hop(
    monkeypatch, tmp_path, ssrf_guard,
):
    """A cached strategy is scoped per hop, not once for the first URL: the
    foreign redirector sees nothing captured, and the trusted host it sends
    the request back to still gets the page Referer it requires."""
    import ipaddress
    import shared.security as security

    monkeypatch.setenv("SSRF_GUARD", ssrf_guard)

    monkeypatch.setattr(
        security, "resolve_host_ips",
        lambda _host: [ipaddress.ip_address("8.8.8.8")],
    )
    first = "https://source.example/0.ts"
    foreign = "https://foreign.example/1.ts"
    back = "https://source.example/v/1.ts"
    downloader, calls = _split_boundary_downloader(
        monkeypatch, tmp_path, redirects={foreign: back},
        refuse=lambda url, headers: (
            url.startswith("https://source.example/")
            and headers.get("Referer") != _PAGE
        ),
    )

    assert _download(downloader, first, foreign) == [True, True]
    assert calls == [
        (first, _CAPTURED),
        (foreign, {"User-Agent": "browser"}),
        (back, {
            "User-Agent": "browser",
            "Referer": _PAGE,
            "Origin": "https://source.example",
        }),
    ]


@pytest.mark.parametrize("captured", [
    {"referer": _PAGE, "origin": "https://source.example"},
    {"REFERER": _PAGE, "User-Agent": "browser"},
    {"ORIGIN": "https://source.example", "User-Agent": "browser"},
])
@pytest.mark.parametrize("redirected", [True, False])
def test_cdn_gets_generated_value_only_for_the_fields_that_were_captured(
    monkeypatch, tmp_path, captured, redirected,
):
    """Same fields on the wire as before, any casing, different values."""
    manifest_url = _MANIFESTS["hls"][0]
    urls = ["https://source.example/0.ts"]
    target = f"{_CDN_ORIGIN}/v/0.ts"
    if not redirected:
        urls.append(target)
    downloader, calls = _split_boundary_downloader(
        monkeypatch, tmp_path, captured=captured,
        redirects={urls[0]: target} if redirected else None,
    )

    assert all(_download(downloader, *urls))
    names = {name.lower() for name in captured}
    expected = {}
    if "referer" in names:
        expected["Referer"] = manifest_url
    if "origin" in names:
        expected["Origin"] = _CDN_ORIGIN
    assert calls[-1][0] == target
    assert _without_user_agent(calls[-1][1]) == expected


@pytest.mark.parametrize("strategy", ["segment_domain", "mobile_ua"])
@pytest.mark.parametrize("redirected", [True, False])
def test_every_strategy_found_on_the_trusted_host_stays_there(
    monkeypatch, tmp_path, strategy, redirected,
):
    """segment_domain carries the source origin and mobile_ua the page URL."""
    urls = ["https://source.example/0.ts", "https://source.example/1.ts"]
    target = f"{_CDN_ORIGIN}/v/1.ts"
    redirects = {urls[1]: target} if redirected else None
    if not redirected:
        urls[1] = target

    def refuse(url, headers):
        if url != urls[0]:
            return False
        if strategy == "segment_domain":
            return headers.get("Referer") != "https://source.example/"
        return "iPhone" not in headers["User-Agent"]

    downloader, calls = _split_boundary_downloader(
        monkeypatch, tmp_path, redirects=redirects, refuse=refuse,
    )

    assert _download(downloader, *urls) == [True, True]
    assert downloader.working_referer_strategy["name"] == strategy
    assert calls[-1][0] == target
    assert _without_user_agent(calls[-1][1]) == {
        "Referer": _MANIFESTS["hls"][0], "Origin": _CDN_ORIGIN,
    }
    # Re-scoping the cached pair must not lose the strategy's own UA.
    assert ("iPhone" in calls[-1][1]["User-Agent"]) == (strategy == "mobile_ua")


@pytest.mark.parametrize("redirected", [True, False])
def test_page_hosted_on_the_cdn_is_still_a_captured_value(
    monkeypatch, tmp_path, redirected,
):
    """Only the bare own origin passes through; a page URL that merely starts
    with the CDN's origin still carries the captured path and query."""
    first = "https://source.example/0.ts"
    target = f"{_CDN_ORIGIN}/v/0.ts"
    downloader, calls = _split_boundary_downloader(
        monkeypatch, tmp_path,
        captured={"Referer": f"{_CDN_ORIGIN}/watch?token=secret"},
        redirects={first: target} if redirected else None,
    )

    assert all(_download(downloader, *([first] if redirected else [first, target])))
    assert calls[-1] == (target, {"Referer": _MANIFESTS["hls"][0]})


def test_cached_strategy_is_unchanged_when_no_trust_boundary_is_configured(
    tmp_path,
):
    session = _CapturingSession(_FakeResponse(
        status_code=200, content=_make_valid_ts_sample(),
    ))
    downloader = SegmentDownloader(
        segments=[], output_dir=str(tmp_path), headers=dict(_CAPTURED),
        session=session, max_retries=0,
    )

    assert all(_download(
        downloader, "https://a.example/0.ts", "https://b.example/1.ts",
    ))
    assert [call["headers"] for call in session.calls] == [_CAPTURED] * 2


@pytest.mark.parametrize("target", [
    "https://foreign.example/0.ts",
    "https://cdn.example/0.ts",                        # parent of the CDN
    "https://media.cdn.example.attacker.example/0.ts",  # suffix lookalike
    "http://media.cdn.example/0.ts",                   # scheme downgrade
    "http://source.example/0.ts",
])
@pytest.mark.parametrize("redirected", [True, False])
def test_host_outside_both_boundaries_gets_no_referer_at_all(
    monkeypatch, tmp_path, target, redirected,
):
    first = "https://source.example/first.ts"
    downloader, calls = _split_boundary_downloader(
        monkeypatch, tmp_path, redirects={first: target} if redirected else None,
    )

    assert all(_download(downloader, *([first] if redirected else [first, target])))
    assert calls[-1] == (target, {"User-Agent": "browser"})


def test_multi_hop_segment_redirect_rescopes_every_hop(monkeypatch, tmp_path):
    hops = [
        "https://source.example/0.ts",
        f"{_CDN_ORIGIN}/a.ts",
        "https://foreign.example/b.ts",
        "https://edge.media.cdn.example/c.ts",
        "https://source.example/d.ts",
        f"{_CDN_ORIGIN}/e.ts",
    ]
    downloader, calls = _split_boundary_downloader(
        monkeypatch, tmp_path, redirects=dict(zip(hops, hops[1:])),
    )

    assert _download(downloader, hops[0]) == [True]
    generated = {
        "User-Agent": "browser",
        "Referer": _MANIFESTS["hls"][0],
        "Origin": _CDN_ORIGIN,
    }
    assert calls == list(zip(hops, [
        _CAPTURED, generated, {"User-Agent": "browser"}, generated,
        _CAPTURED, generated,
    ]))


def test_redirect_to_cdn_invents_no_referer_for_no_referer_strategy(
    monkeypatch, tmp_path,
):
    first = "https://source.example/0.ts"
    final = f"{_CDN_ORIGIN}/v/0.ts"
    downloader, calls = _split_boundary_downloader(
        monkeypatch, tmp_path, redirects={first: final},
        refuse=lambda _url, headers: "Referer" in headers,
    )

    assert _download(downloader, first) == [True]
    assert downloader.working_referer_strategy["name"] == "no_referer"
    assert calls[-1] == (final, {"User-Agent": "browser"})


@pytest.mark.parametrize("host", [
    "media.cdn.example", "edge.media.cdn.example",
])
def test_segments_that_start_on_the_cdn_keep_their_strategy_values(
    monkeypatch, tmp_path, host,
):
    """The probe order and values on the CDN itself are unchanged: nothing,
    the CDN's own origin, then the manifest URL."""
    downloader, calls = _split_boundary_downloader(
        monkeypatch, tmp_path, refuse=lambda _url, _headers: True,
    )

    assert _download(downloader, f"https://{host}/v/0.ts") == [False]
    assert [
        (headers.get("Referer"), headers.get("Origin"))
        for _url, headers in calls
    ] == [
        (None, None),
        (f"https://{host}/", f"https://{host}"),
        (_MANIFESTS["hls"][0], _CDN_ORIGIN),
        (None, None),
        (None, None),
    ]


def test_strategy_cached_on_the_cdn_is_reused_unchanged_on_the_trusted_host(
    monkeypatch, tmp_path,
):
    """Nothing captured is involved, so reuse must not cost a new probe."""
    downloader, calls = _split_boundary_downloader(
        monkeypatch, tmp_path,
        refuse=lambda _url, headers: headers.get("Referer") != f"{_CDN_ORIGIN}/",
    )

    assert _download(
        downloader, f"{_CDN_ORIGIN}/v/0.ts", "https://source.example/1.ts",
    ) == [True, True]
    assert [url for url, _headers in calls] == [
        f"{_CDN_ORIGIN}/v/0.ts", f"{_CDN_ORIGIN}/v/0.ts",
        "https://source.example/1.ts",
    ]
    assert calls[-1][1]["Referer"] == f"{_CDN_ORIGIN}/"


def test_cached_strategy_survives_a_segment_that_starts_on_a_foreign_host(
    monkeypatch, tmp_path,
):
    """The foreign host sees no Referer, but the CDN it redirects to still
    gets the generated one. Dropping it at the first hop would fail the cached
    attempt and cost a full probe for every such segment."""
    first = "https://source.example/0.ts"
    foreign = "https://foreign.example/1.ts"
    final = f"{_CDN_ORIGIN}/v/1.ts"
    downloader, calls = _split_boundary_downloader(
        monkeypatch, tmp_path, redirects={foreign: final},
        refuse=lambda url, headers: (
            url == final and headers.get("Referer") != _MANIFESTS["hls"][0]
        ),
    )

    assert _download(downloader, first, foreign) == [True, True]
    assert calls == [
        (first, _CAPTURED),
        (foreign, {"User-Agent": "browser"}),
        (final, {
            "User-Agent": "browser",
            "Referer": _MANIFESTS["hls"][0],
            "Origin": _CDN_ORIGIN,
        }),
    ]


def test_rejected_replacement_costs_the_same_probe_as_a_rejected_page_referer(
    monkeypatch, tmp_path,
):
    """A CDN that refuses both the page URL and the manifest URL saw one
    cached attempt plus the probe before; it must not see more now."""
    downloader, calls = _split_boundary_downloader(
        monkeypatch, tmp_path,
        refuse=lambda url, headers: (
            url.startswith(_CDN_ORIGIN) and "Referer" in headers
        ),
    )

    assert _download(
        downloader, "https://source.example/0.ts",
        f"{_CDN_ORIGIN}/v/1.ts", f"{_CDN_ORIGIN}/v/2.ts",
    ) == [True, True, True]
    assert [headers.get("Referer") for _url, headers in calls] == [
        _PAGE, _MANIFESTS["hls"][0], None, None,
    ]


def test_operator_referer_override_still_wins_on_the_redirected_cdn_hop(
    monkeypatch, tmp_path,
):
    import downloader as downloader_mod

    first = "https://source.example/0.ts"
    final = f"{_CDN_ORIGIN}/v/0.ts"
    downloader, calls = _split_boundary_downloader(
        monkeypatch, tmp_path, redirects={first: final},
    )
    monkeypatch.setattr(
        downloader_mod, "_HOST_HEADERS_BY_HOST",
        {"media.cdn.example": {"referer": "https://operator.example/ref"}},
    )

    assert _download(downloader, first) == [True]
    assert calls[-1] == (final, {
        "User-Agent": "browser",
        "referer": "https://operator.example/ref",
        "Origin": _CDN_ORIGIN,
    })


_OPERATOR_HEADERS = {"media.cdn.example": {"X-Cdn-Token": "operator-token"}}


@pytest.mark.parametrize("redirected", [True, False])
@pytest.mark.parametrize("target, gets_override", [
    (f"{_CDN_ORIGIN}/v/1.ts", True),
    (f"{_CDN_ORIGIN}/v/a\\b.ts?u=x\\@y", True),
    (f"{_CDN_ORIGIN}/v/a%5Cb.ts", True),
    ("https://MEDIA.cdn.example:8443/v/1.ts", True),
    ("https://a.b.media.cdn.example/v/1.ts", True),
    ("https://user:pw@media.cdn.example/v/1.ts", True),
    ("https://other.example\\@media.cdn.example/v/1.ts", False),
    ("https://other.example\\.media.cdn.example/v/1.ts", False),
    ("https://other.example:443\\@media.cdn.example/v/1.ts", False),
])
def test_operator_override_follows_the_host_field_as_clients_read_it(
    monkeypatch, tmp_path, redirected, target, gets_override,
):
    """HOST_HEADERS_FILE values belong to the host the client connects to.
    With a backslash in the host field urlparse and requests read different
    hosts, so no override is sent there; any other spelling of the
    configured host keeps it."""
    import downloader as downloader_mod

    first = "https://source.example/0.ts"
    downloader, calls = _split_boundary_downloader(
        monkeypatch, tmp_path,
        redirects={first: target} if redirected else None,
    )
    monkeypatch.setattr(
        downloader_mod, "_HOST_HEADERS_BY_HOST", dict(_OPERATOR_HEADERS),
    )

    _download(downloader, first if redirected else target)
    sent = [headers for url, headers in calls if url == target]
    assert sent
    for headers in sent:
        assert ("X-Cdn-Token" in headers) is gets_override


def test_key_request_sends_no_operator_override_to_a_backslash_host_field(
    monkeypatch, tmp_path,
):
    import downloader as downloader_mod

    downloader, calls = _split_boundary_downloader(monkeypatch, tmp_path)
    monkeypatch.setattr(
        downloader_mod, "_HOST_HEADERS_BY_HOST", dict(_OPERATOR_HEADERS),
    )
    key_url = "https://other.example\\@media.cdn.example/v/0.key"

    assert downloader._get_key_bytes(key_url) == b"\x22" * 16
    assert calls
    assert all("X-Cdn-Token" not in headers for _url, headers in calls)


def test_requests_session_sends_no_operator_override_to_a_backslash_host(
    monkeypatch, tmp_path,
):
    """Without curl_cffi the worker falls back to requests, which connects to
    the host before the backslash."""
    import io

    import requests
    import urllib3
    from requests.adapters import HTTPAdapter

    import downloader as downloader_mod

    monkeypatch.delenv("SSRF_GUARD", raising=False)
    monkeypatch.setattr(
        downloader_mod, "_HOST_HEADERS_BY_HOST", dict(_OPERATOR_HEADERS),
    )
    first = "https://source.example/0.ts"
    location = "https://other.example\\@media.cdn.example/v/0.ts"
    body = _make_valid_ts_sample()
    sent = []

    class Adapter(HTTPAdapter):
        def send(self, request, **_kwargs):
            host = urllib3.util.parse_url(request.url).host
            sent.append((host, {name.lower() for name in request.headers}))
            if host == "source.example":
                status, headers, payload = 302, {"Location": location}, b""
            else:
                status, headers, payload = 200, {}, body
            return self.build_response(request, urllib3.HTTPResponse(
                body=io.BytesIO(payload), status=status, headers=headers,
                preload_content=False,
            ))

    session = requests.Session()
    session.mount("https://", Adapter())
    manifest_url = _MANIFESTS["hls"][0]
    downloader = SegmentDownloader(
        segments=[],
        output_dir=str(tmp_path),
        headers=dict(_CAPTURED),
        m3u8_url=manifest_url,
        header_trust_base="https://source.example/start",
        referer_trust_base=manifest_url,
        session=session,
        max_retries=0,
    )

    assert downloader.download_segment({"url": first, "index": 0}) is not None
    assert [host for host, _names in sent] == ["source.example", "other.example"]
    assert "x-cdn-token" not in sent[1][1]
    assert "cookie" not in sent[1][1]


# --- v2.3.16: mobile_ua fallback strategy -----------


def test_strategies_include_mobile_ua_as_last_resort(tmp_path):
    """The mobile_ua strategy must be present and ordered LAST so it only
    fires after all referer-based strategies have been exhausted."""
    d = SegmentDownloader(
        segments=[],
        output_dir=str(tmp_path),
        headers={'Referer': 'https://example.com/', 'Origin': 'https://example.com'},
        m3u8_url='https://cdn.example.com/v/index.m3u8',
        session=object(),
    )
    strategies = d._get_referer_strategies('https://cdn.example.com/v/seg-1.ts')

    names = [s['name'] for s in strategies]
    assert 'mobile_ua' in names, "mobile_ua strategy must be in the strategy list"
    assert names[-1] == 'mobile_ua', (
        f"mobile_ua should be the LAST strategy (only fire after referer "
        f"strategies exhausted). Got order: {names}"
    )


def test_mobile_ua_strategy_overrides_user_agent_to_iphone():
    """mobile_ua strategy must set User-Agent to an iPhone Safari UA."""
    d = SegmentDownloader(
        segments=[],
        output_dir='/tmp',
        headers={},
        session=object(),
    )
    strategies = d._get_referer_strategies('https://cdn.example.com/v/seg.ts')
    mobile = next(s for s in strategies if s['name'] == 'mobile_ua')

    assert 'User-Agent' in mobile, "mobile_ua must set User-Agent"
    ua = mobile['User-Agent']
    assert 'iPhone' in ua, f"expected iPhone in mobile UA, got {ua!r}"
    assert 'Mobile/' in ua, f"expected 'Mobile/' marker, got {ua!r}"
    assert 'Safari' in ua, f"expected Safari in mobile UA, got {ua!r}"


def test_mobile_ua_strategy_keeps_source_referer():
    """mobile_ua should NOT combine multiple changes — it inherits the
    original Referer/Origin so we don't conflate two variables per attempt."""
    d = SegmentDownloader(
        segments=[],
        output_dir='/tmp',
        headers={'Referer': 'https://my-site.test/page', 'Origin': 'https://my-site.test'},
        session=object(),
    )
    strategies = d._get_referer_strategies('https://cdn.example.com/v/seg.ts')
    mobile = next(s for s in strategies if s['name'] == 'mobile_ua')

    assert mobile['Referer'] == 'https://my-site.test/page'
    assert mobile['Origin'] == 'https://my-site.test'


def test_strategies_without_referer_have_no_user_agent_override():
    """Non-mobile_ua strategies must NOT set User-Agent — only the mobile
    strategy should switch UA. Otherwise we'd accidentally change UA
    fingerprint on every strategy probe."""
    d = SegmentDownloader(
        segments=[],
        output_dir='/tmp',
        headers={'Referer': 'https://example.com/', 'Origin': 'https://example.com'},
        m3u8_url='https://cdn.example.com/v/index.m3u8',
        session=object(),
    )
    strategies = d._get_referer_strategies('https://cdn.example.com/v/seg.ts')
    for s in strategies:
        if s['name'] == 'mobile_ua':
            continue
        assert 'User-Agent' not in s, (
            f"strategy {s['name']!r} unexpectedly sets User-Agent — only "
            f"mobile_ua should override UA"
        )


def test_invalid_validation_does_not_shrink_pacing_delay(tmp_path):
    """Codex review #7: a CDN that returns HTTP 200 with garbage bytes
    (>= 188, not an obvious image, not a known block page) must NOT
    cause the per-host adaptive delay to shrink. Otherwise a host that
    serves anti-leech junk could decay our pacing back to 0 while every
    segment still fails validation."""
    import downloader as dl

    host = "host.test"

    # Set up a baseline non-zero delay we'll watch for shrinkage
    dl._adaptive_delay._delays[host] = 500.0
    initial_delay = dl._adaptive_delay.get_ms(host)
    assert initial_delay == 500.0

    # Session that returns 1KB of garbage with status 200 — passes the
    # _try_download_with_headers gate (>= 188 bytes, not an image, not
    # an obvious HTML/JSON block) but fails _is_valid_ts_content (no TS
    # sync byte at packet boundaries, no fMP4 box magic at offset 4).
    class _GarbageSession:
        def get(self, *args, **kwargs):
            class _R:
                status_code = 200
                cookies = {}
                headers = {"Content-Type": "video/mp2t"}  # lies — looks like media
                content = b"\x00\x01\x02\x03" * 256  # 1KB of garbage

                def raise_for_status(self):
                    pass

            return _R()

    seg = {"url": f"https://{host}/seg.ts", "index": 0}
    d = SegmentDownloader(
        segments=[seg],
        output_dir=str(tmp_path),
        session=_GarbageSession(),
        max_retries=0,
    )

    # Run download_segment. Expected flow:
    #   _try_download_with_headers returns 1KB garbage (passes gate)
    #   download_segment calls _is_valid_ts_content → fails
    #   ValueError raised → caught by outer except → returns None
    #   report_success must NEVER fire because validation failed
    result = d.download_segment(seg, retry_count=0)
    assert result is None, "validation failure should propagate to None"

    # CRITICAL: delay must not have shrunk. Pre-fix this would have
    # been 500 * 0.7 = 350ms (decayed by report_success fired in
    # _try_download_with_headers before validation).
    final_delay = dl._adaptive_delay.get_ms(host)
    assert final_delay == initial_delay, (
        f"adaptive delay shrank from {initial_delay}ms to {final_delay}ms "
        f"despite validation failure — bug regressed: garbage 200 responses "
        f"shouldn't be counted as 'host is happy'"
    )


def test_validated_success_does_shrink_pacing_delay(tmp_path):
    """Companion to the above: when the segment IS valid (passes
    _is_valid_ts_content and gets written to disk), report_success must
    still fire. We need the success path to actually decay delay, just
    not on early-exit failure paths."""
    import downloader as dl

    host = "valid-host.test"
    dl._adaptive_delay._delays[host] = 500.0

    # Session returns valid TS bytes (sync byte at packet boundaries)
    valid_ts = bytearray(TS_PACKET_SIZE * 5)
    for i in range(5):
        valid_ts[i * TS_PACKET_SIZE] = TS_SYNC_BYTE[0]

    class _ValidSession:
        def get(self, *args, **kwargs):
            class _R:
                status_code = 200
                cookies = {}
                headers = {"Content-Type": "video/mp2t"}
                content = bytes(valid_ts)

                def raise_for_status(self):
                    pass

                def iter_content(self, chunk_size=64 * 1024):
                    yield self.content

                def close(self):
                    pass

            return _R()

    seg = {"url": f"https://{host}/seg.ts", "index": 0}
    d = SegmentDownloader(
        segments=[seg],
        output_dir=str(tmp_path),
        session=_ValidSession(),
        max_retries=0,
    )

    result = d.download_segment(seg, retry_count=0)
    assert result is not None, "valid TS should download successfully"

    # Delay should have decayed (500 * 0.7 = 350)
    new_delay = dl._adaptive_delay.get_ms(host)
    assert new_delay < 500.0, (
        f"valid segment should shrink delay; was 500, now {new_delay}"
    )


def test_pacing_sleep_respects_cancellation(tmp_path):
    """Codex review #2: when _stop_event fires while a worker is in pacing
    sleep, the worker MUST return None promptly without making the request.

    Without this, max_workers=32 + capped 3s delay can leave the last queued
    worker sleeping ~93s past a job abort, then making a CDN request after
    the user has already cancelled. Fixed by using
    `self._stop_event.wait(sleep_for)` (which interrupts on event-set)
    instead of `time.sleep(sleep_for)`.
    """
    import time as _time

    import downloader as dl

    # Force a long pacing delay. We need BOTH `_delays[host] > 0`
    # (otherwise acquire_pace_slot takes the fast path and returns 0,
    # clearing any reservation) AND a future `_next_request_at[host]`
    # (so the returned sleep_for is non-trivial).
    host = "host.test"
    dl._adaptive_delay._delays[host] = 1000.0  # 1s delay keeps fast-path off
    dl._adaptive_delay._next_request_at[host] = _time.monotonic() + 1.0

    class _TrackingSession:
        def __init__(self):
            self.call_count = 0

        def get(self, *args, **kwargs):
            self.call_count += 1
            raise RuntimeError("session.get must NOT be called after cancel")

    session = _TrackingSession()
    d = SegmentDownloader(
        segments=[],
        output_dir=str(tmp_path),
        session=session,
    )

    def cancel_after(delay_s):
        _time.sleep(delay_s)
        d._stop_event.set()

    canceller = threading.Thread(target=cancel_after, args=(0.1,))
    canceller.start()

    start = _time.monotonic()
    result = d._try_download_with_headers(f"https://{host}/seg.ts", {}, index=0)
    elapsed = _time.monotonic() - start
    canceller.join()

    assert result is None, "should return None on cancellation, not bytes"
    assert elapsed < 0.5, (
        f"should wake within ~100ms of stop_event being set; took {elapsed:.3f}s "
        "— pacing sleep is ignoring cancellation"
    )
    assert session.call_count == 0, (
        "session.get must NOT be called after cancellation — bug regressed"
    )


def test_acquire_pace_slot_clears_stale_reservation_when_delay_is_zero():
    """Codex review #3: under failure, _next_request_at can be pushed
    minutes into the future. If subsequent successes snap delay back to 0,
    a fresh acquire on this otherwise-healthy host MUST NOT honor the
    stale reservation — the host is fast again, the schedule is moot.
    Without this cleanup, a new worker would sleep for the leftover
    ~90s window despite delay=0."""
    import time as _time

    d = _PerHostAdaptiveDelay()
    h = "host.test"
    # Simulate the bad state: delay 0 (host is healthy now) but a stale
    # future reservation lingers from an earlier failure burst.
    d._delays[h] = 0.0
    d._next_request_at[h] = _time.monotonic() + 90.0  # 90s in the future

    sleep_for = d.acquire_pace_slot(h)

    assert sleep_for == 0.0, (
        f"healthy host (delay=0) must return 0 even with stale future "
        f"reservation, got {sleep_for}s"
    )
    # The cleanup must drop the entry so it can't strand future callers.
    assert h not in d._next_request_at, (
        "stale reservation must be cleared when delay is 0"
    )


def test_report_success_clears_reservation_when_delay_snaps_to_zero():
    """Codex review #3 part B: when report_success() shrinks the delay
    below SNAP_TO_ZERO_THRESHOLD and snaps it to 0, the per-host
    reservation must also be dropped — otherwise the very next
    acquire_pace_slot() would still see the future schedule and stall."""
    import time as _time

    d = _PerHostAdaptiveDelay()
    h = "host.test"
    # Delay strictly above 0 but low enough that one DECREASE_FACTOR multiply
    # puts it below SNAP_TO_ZERO_THRESHOLD. Threshold is 50ms with factor
    # 0.7, so any value < 50/0.7 ≈ 71.4 will snap.
    d._delays[h] = 70.0  # 70 * 0.7 = 49 < 50 → snaps to 0
    # Pretend earlier callers reserved future slots
    d._next_request_at[h] = _time.monotonic() + 30.0

    new_delay = d.report_success(h)

    assert new_delay == 0.0, "delay should snap to 0 from below threshold"
    assert h not in d._next_request_at, (
        "report_success must clear stale reservation when snapping to 0"
    )


def test_recovery_path_no_stall_after_failures_then_successes():
    """End-to-end: a host has failures, builds up delay + reservations,
    then a couple of successes return it to healthy state. A NEW caller
    arriving right after must NOT sleep — the recovery has fully cleared
    the pacing state."""
    d = _PerHostAdaptiveDelay()
    h = "host.test"

    # Failure cascade (4 failures → ~800ms delay)
    for _ in range(4):
        d.report_failure(h)
    # Some workers reserve slots
    s1 = d.acquire_pace_slot(h)
    s2 = d.acquire_pace_slot(h)
    s3 = d.acquire_pace_slot(h)
    assert s2 > 0 and s3 > 0  # later workers were paced

    # Host recovers — repeated successes shrink delay to 0
    for _ in range(15):  # enough decreases to snap below threshold
        d.report_success(h)
    assert d.get_ms(h) == 0.0, "delay should have decayed to 0"

    # New worker arrives — must NOT stall on the old reservation
    sleep_for = d.acquire_pace_slot(h)
    assert sleep_for == 0.0, (
        f"recovery path must give new caller sleep=0, got {sleep_for}s"
    )


def test_acquire_pace_slot_picks_up_delay_change_mid_sequence():
    """If delay changes (success after failure) between calls, subsequent
    calls use the new delay — the next-request-at point is monotonically
    advanced regardless of which delay value was active when the previous
    slot was reserved."""
    d = _PerHostAdaptiveDelay()
    h = "host.test"

    # Start with 200ms delay
    d._delays[h] = 200.0
    s1 = d.acquire_pace_slot(h)  # 0
    s2 = d.acquire_pace_slot(h)  # ~200ms
    assert s1 == 0.0
    assert 0.18 <= s2 <= 0.21

    # Delay shrinks (success). Existing reserved slot stays in the future,
    # but the NEW reservation only adds the current (smaller) delay.
    d._delays[h] = 50.0
    s3 = d.acquire_pace_slot(h)  # adds 50ms on top of s2's reservation point
    # s3 should still be > s2 (we're scheduled after the previous reservation)
    # but the increment from s2 to s3's scheduled time is now only 50ms
    assert s3 >= s2 - 0.01, f"slot must not go backwards in time, s2={s2}, s3={s3}"


# --- v2.4.2: classifier-driven auto-downgrade (single-connection retry) ----
#
# When the parallel attempt aborts with transport-dominant failures, the
# worker re-runs the *unfinished* segments through one shared session
# sequentially (mimicking what an in-browser downloader does — one H2
# connection, segments fetched in order). These tests pin the contract of
# `retry_pending_in_single_mode`:
#   - already-downloaded segments are preserved (no re-download)
#   - only `_partial_files[i] is None` segments are attempted
#   - sequential pass → no thread pool, no parallel adaptive-delay sleeps
#   - max_retries clamped to 1 in degraded mode (don't re-burn)


def test_transport_throttle_abort_carries_failure_counts():
    """The sentinel exception preserves the count fields so the auto-
    downgrade path can log a coherent reason."""
    err = TransportThrottleAbort("aborted", transport_count=12, total_failures=15)
    assert err.transport_count == 12
    assert err.total_failures == 15
    assert "aborted" in str(err)


def test_retry_pending_only_attempts_unfinished_segments(tmp_path):
    """If 3 of 5 segments succeeded in the parallel run (left non-None in
    `_partial_files`), retry_pending_in_single_mode must only call the
    session for the 2 pending ones — preserving the 3 already-done files."""
    segs = [{'url': f'https://example.com/seg-{i}.ts', 'index': i} for i in range(5)]
    payload = _make_valid_ts_sample(packet_count=3)
    response = _FakeResponse(status_code=200, content=payload, headers={'Content-Type': 'video/mp2t'})
    session = _CapturingSession(response)
    d = SegmentDownloader(
        segments=segs,
        output_dir=str(tmp_path),
        session=session,
    )
    # Pre-seed _partial_files: indexes 0, 2, 4 already done from "phase 1"
    d._partial_files = [
        str(tmp_path / 'pre_done_0.ts'),
        None,
        str(tmp_path / 'pre_done_2.ts'),
        None,
        str(tmp_path / 'pre_done_4.ts'),
    ]
    # Touch the pre-done files so they appear on disk (retry shouldn't see
    # them as "missing" and re-download).
    for f in d._partial_files:
        if f:
            open(f, 'wb').close()

    result = d.retry_pending_in_single_mode()

    # Session should have been called for the 2 pending segments only.
    # Each pending segment runs through _try_download_with_headers which
    # calls session.get(url, ...). With 5 strategies probed for the FIRST
    # pending segment, we may see up to 5 calls for it (probe phase) +
    # 1 call for the second pending = up to 6. But once strategy is
    # established, second segment is just 1 call. Lower bound: 2 (one
    # working request per pending segment), upper bound: 6 (if probing
    # all strategies on first pending).
    pending_urls = {'https://example.com/seg-1.ts', 'https://example.com/seg-3.ts'}
    called_urls = {c['url'] for c in session.calls}
    # The 2 pending URLs must have been touched.
    assert pending_urls.issubset(called_urls)
    # The 3 already-done URLs must NOT have been touched.
    done_urls = {f'https://example.com/seg-{i}.ts' for i in (0, 2, 4)}
    assert not done_urls.intersection(called_urls)
    # Result preserves all 5 (3 pre-done + 2 freshly-downloaded).
    assert len(result) == 5


def test_retry_pending_no_op_when_nothing_pending(tmp_path):
    """If the parallel run finished everything, retry should be a no-op
    (no session calls, no failures)."""
    segs = [{'url': f'https://example.com/seg-{i}.ts', 'index': i} for i in range(3)]
    session = _CapturingSession(_FakeResponse(status_code=200, content=_make_valid_ts_sample()))
    d = SegmentDownloader(
        segments=segs,
        output_dir=str(tmp_path),
        session=session,
    )
    d._partial_files = [str(tmp_path / f'done_{i}.ts') for i in range(3)]

    result = d.retry_pending_in_single_mode()

    assert len(session.calls) == 0
    assert len(result) == 3


def test_retry_pending_skips_adaptive_delay_in_single_mode(monkeypatch, tmp_path):
    """Single-mode retry must not call _adaptive_delay.acquire_pace_slot —
    sequential downloads pace themselves at the request/response cycle and
    parallel-path delays just add useless waits (especially since the
    delay was likely bumped to the 3s ceiling during phase 1's transport
    storm)."""
    import downloader as dl

    pace_calls = []

    def spy_acquire(host):
        pace_calls.append(host)
        return 0.0

    monkeypatch.setattr(dl._adaptive_delay, 'acquire_pace_slot', spy_acquire)

    segs = [{'url': 'https://example.com/seg-0.ts', 'index': 0}]
    session = _CapturingSession(_FakeResponse(status_code=200, content=_make_valid_ts_sample()))
    d = SegmentDownloader(
        segments=segs,
        output_dir=str(tmp_path),
        session=session,
    )
    # Mark seg 0 as pending
    d._partial_files = [None]

    d.retry_pending_in_single_mode()

    # acquire_pace_slot must NOT have been called during single-mode retry.
    assert pace_calls == []


def test_retry_pending_clears_partial_run_failures(tmp_path):
    """Phase 1 may have populated `failed_segments`; retry should reset it
    so phase-2-only failures show up cleanly in post-mortem."""
    segs = [{'url': 'https://example.com/seg-0.ts', 'index': 0}]
    session = _CapturingSession(_FakeResponse(status_code=200, content=_make_valid_ts_sample()))
    d = SegmentDownloader(
        segments=segs,
        output_dir=str(tmp_path),
        session=session,
    )
    d._partial_files = [None]
    # Pre-seed failure list as if phase 1 had recorded transport timeouts
    d.failed_segments = [
        {'segment': segs[0], 'error': 'Operation timed out after 30000 milliseconds'},
    ] * 6

    d.retry_pending_in_single_mode()

    # If retry succeeded, failed_segments stays empty.
    assert d.failed_segments == []


def test_retry_pending_clears_stop_event(tmp_path):
    """Phase 1's abort path sets _stop_event; retry must clear it before
    re-attempting (otherwise download_segment short-circuits immediately)."""
    segs = [{'url': 'https://example.com/seg-0.ts', 'index': 0}]
    session = _CapturingSession(_FakeResponse(status_code=200, content=_make_valid_ts_sample()))
    d = SegmentDownloader(
        segments=segs,
        output_dir=str(tmp_path),
        session=session,
    )
    d._partial_files = [None]
    d._stop_event.set()  # simulate the parallel-run abort

    d.retry_pending_in_single_mode()

    # After retry, _stop_event should NOT still be set (we cleared it for
    # the retry pass and the cleanup path doesn't re-set it).
    assert not d._stop_event.is_set()


def test_retry_pending_restores_max_retries_after_run(tmp_path):
    """retry_pending temporarily clamps max_retries to 1 to avoid burning
    9× the time on a degraded path. The original value must be restored
    after the retry completes (or fails) so callers don't observe state
    drift on the downloader."""
    segs = [{'url': 'https://example.com/seg-0.ts', 'index': 0}]
    session = _CapturingSession(_FakeResponse(status_code=200, content=_make_valid_ts_sample()))
    d = SegmentDownloader(
        segments=segs,
        output_dir=str(tmp_path),
        max_retries=7,
        session=session,
    )
    d._partial_files = [None]

    d.retry_pending_in_single_mode()

    assert d.max_retries == 7  # restored


def test_retry_pending_propagates_callback_cancellation(tmp_path):
    """The codebase uses callback-raises-exception as the cancellation
    signal (see worker.py classifier-driven aborts). The single-mode retry
    loop must NOT swallow callback exceptions as per-segment failures —
    that would silently continue downloading the rest of the pending tail
    after the user has already cancelled. (Codex adversarial review.)"""
    segs = [{'url': f'https://example.com/seg-{i}.ts', 'index': i} for i in range(5)]
    session = _CapturingSession(_FakeResponse(
        status_code=200,
        content=_make_valid_ts_sample(packet_count=3),
        headers={'Content-Type': 'video/mp2t'},
    ))
    d = SegmentDownloader(
        segments=segs,
        output_dir=str(tmp_path),
        session=session,
    )
    d._partial_files = [None] * 5  # all pending

    cancel_at_done = 1  # raise on the first successful segment
    callback_dones = []

    def cancellation_callback(done, total):
        callback_dones.append(done)
        if done >= cancel_at_done:
            raise RuntimeError("Job cancelled by user")

    # Cancellation must propagate to the caller, not be swallowed.
    with pytest.raises(RuntimeError, match="cancelled"):
        d.retry_pending_in_single_mode(cancellation_callback)

    # _stop_event must be set so any cooperative downstream code abandons cleanly.
    assert d._stop_event.is_set()

    # Critical assertion: segments AFTER the cancelled one must not have
    # been attempted. The bug Codex flagged is that the broad except in
    # the retry loop catches the callback's RuntimeError, logs it as a
    # segment failure, and continues with the next segment.
    called_urls = {c['url'] for c in session.calls}
    later_seg_urls = {f'https://example.com/seg-{i}.ts' for i in (1, 2, 3, 4)}
    leaked = later_seg_urls & called_urls
    assert not leaked, (
        f"Cancellation didn't stop the loop — later segments were "
        f"attempted after callback raised: {sorted(leaked)}"
    )


def test_retry_pending_still_records_real_segment_failures(tmp_path):
    """Sanity: separating callback exceptions from download exceptions
    must not break the existing "real download error → record in
    failed_segments" path. A failing session (transport-style error) on a
    pending segment should still be caught and recorded; loop continues
    to the next segment (only callback errors should stop the loop)."""

    transport_exc_cls = _TRANSPORT_ERRORS[0]
    try:
        exc = transport_exc_cls("simulated transport failure")
    except TypeError:
        exc = transport_exc_cls()

    segs = [{'url': f'https://example.com/seg-{i}.ts', 'index': i} for i in range(2)]
    d = SegmentDownloader(
        segments=segs,
        output_dir=str(tmp_path),
        session=_RaisingSession(exc),
        max_retries=1,  # don't burn time looping retries during this test
    )
    d._partial_files = [None, None]

    # Should NOT raise — segment failures get recorded, loop continues.
    d.retry_pending_in_single_mode(progress_callback=None)

    # Both segments attempted (loop didn't bail on first error)
    assert len(d.failed_segments) >= 1
    assert not d._stop_event.is_set()  # not a cancellation


def test_single_mode_flag_bypasses_report_failure(monkeypatch, tmp_path):
    """When _single_mode is set, transport errors during a request must NOT
    bump the parallel-path adaptive delay (it's not relevant in sequential
    mode and would needlessly stall the next test job in the worker)."""
    import downloader as dl

    bumps = []

    def spy_report_failure(host):
        bumps.append(host)
        return 100.0

    monkeypatch.setattr(dl._adaptive_delay, 'report_failure', spy_report_failure)

    transport_exc_cls = _TRANSPORT_ERRORS[0]
    try:
        exc = transport_exc_cls("simulated transport failure")
    except TypeError:
        exc = transport_exc_cls()

    d = SegmentDownloader(
        segments=[],
        output_dir=str(tmp_path),
        session=_RaisingSession(exc),
    )
    d._single_mode = True

    with pytest.raises(_TRANSPORT_ERRORS):
        d._try_download_with_headers("https://example.com/seg.ts", {}, index=0)

    # report_failure must NOT have been called in single mode.
    assert bumps == []


# ---------------------------------------------------------------------------
# AES key Referer strategies: captured page first, playlist URL as fallback.
# ---------------------------------------------------------------------------


_KEY_PLAYLIST = "https://media.cdn.example/hls/index.m3u8"
_KEY_PAGE = "https://media.cdn.example/watch/1"


class _KeyEndpoint:
    """Session answering key GETs from ``policy(url, headers)``.

    The policy returns a status code, a ``_FakeResponse``, or an exception to
    raise. 200 serves a valid 16-byte key.
    """

    def __init__(self, policy):
        self._policy = policy
        self._lock = threading.Lock()
        self.calls = []

    def get(self, url, headers=None, **_kwargs):
        headers = dict(headers or {})
        with self._lock:
            self.calls.append((url, headers))
        answer = self._policy(url, headers)
        if isinstance(answer, BaseException):
            raise answer
        if isinstance(answer, int):
            return _FakeResponse(
                status_code=answer,
                content=b"\x22" * 16 if answer == 200 else b"<html></html>",
            )
        return answer

    def referers(self):
        return [headers.get("Referer") for _url, headers in self.calls]


def _key_downloader(monkeypatch, tmp_path, policy, *, host_headers=None, **kwargs):
    import downloader as downloader_mod

    monkeypatch.setattr(
        downloader_mod, "_HOST_HEADERS_BY_HOST", host_headers or {},
    )
    endpoint = _KeyEndpoint(policy)
    options = {
        "headers": {
            "Cookie": "sid=secret",
            "Authorization": "Bearer captured",
            "Referer": _KEY_PAGE,
            "Origin": "https://media.cdn.example",
            "User-Agent": "browser",
        },
        "m3u8_url": _KEY_PLAYLIST,
        "header_trust_base": _KEY_PLAYLIST,
        "referer_trust_base": _KEY_PLAYLIST,
        "max_retries": 0,
    }
    options.update(kwargs)
    return (
        SegmentDownloader(
            segments=[], output_dir=str(tmp_path), session=endpoint, **options,
        ),
        endpoint,
    )


def _key_url(index=0, host="media.cdn.example"):
    return f"https://{host}/hls/key{index}.bin"


def test_key_uses_captured_page_referer_first(monkeypatch, tmp_path):
    downloader, endpoint = _key_downloader(
        monkeypatch, tmp_path,
        lambda _url, headers: 200 if headers.get("Referer") == _KEY_PAGE else 403,
    )

    assert downloader._get_key_bytes(_key_url()) == b"\x22" * 16
    assert endpoint.referers() == [_KEY_PAGE]
    assert endpoint.calls[0][1]["Cookie"] == "sid=secret"


@pytest.mark.parametrize("status", [401, 403, 474])
def test_key_falls_back_to_playlist_referer_once_per_host(
    monkeypatch, tmp_path, status,
):
    downloader, endpoint = _key_downloader(
        monkeypatch, tmp_path,
        lambda _url, headers: (
            200 if headers.get("Referer") == _KEY_PLAYLIST else status
        ),
    )

    for index in range(5):
        downloader._get_key_bytes(_key_url(index))

    assert endpoint.referers() == [_KEY_PAGE] + [_KEY_PLAYLIST] * 5


@pytest.mark.parametrize("status", [404, 410, 429, 500, 503])
def test_key_status_unrelated_to_headers_never_tries_second_referer(
    monkeypatch, tmp_path, status,
):
    downloader, endpoint = _key_downloader(
        monkeypatch, tmp_path, lambda _url, _headers: status,
    )

    with pytest.raises(RuntimeError, match=f"HTTP {status}"):
        downloader._get_key_bytes(_key_url())

    assert endpoint.referers() == [_KEY_PAGE]
    assert downloader._key_strategy_by_host == {}


def test_key_transport_error_never_tries_second_referer(monkeypatch, tmp_path):
    import requests

    downloader, endpoint = _key_downloader(
        monkeypatch, tmp_path,
        lambda _url, _headers: requests.exceptions.ConnectionError("reset"),
    )

    with pytest.raises(requests.exceptions.ConnectionError):
        downloader._get_key_bytes(_key_url())

    assert endpoint.referers() == [_KEY_PAGE]
    assert downloader._key_strategy_by_host == {}


def test_key_size_violation_never_tries_second_referer(monkeypatch, tmp_path):
    downloader, endpoint = _key_downloader(
        monkeypatch, tmp_path,
        lambda _url, _headers: _FakeResponse(
            status_code=200, content=b"<html>blocked</html>",
        ),
    )

    with pytest.raises(NonRetryableKeyResourceError):
        downloader._get_key_bytes(_key_url())

    assert endpoint.referers() == [_KEY_PAGE]


def test_key_refused_both_ways_costs_one_extra_request_in_total(
    monkeypatch, tmp_path,
):
    from downloader import _classify_failure

    downloader, endpoint = _key_downloader(
        monkeypatch, tmp_path, lambda _url, _headers: 403,
    )

    for index in range(20):
        with pytest.raises(RuntimeError, match="HTTP 403") as caught:
            downloader._get_key_bytes(_key_url(index))
        # The worker's fail-fast guard depends on this bucket.
        assert _classify_failure(str(caught.value)) == "http_auth"

    # 20 keys: one probe (page + playlist), then one request per key.
    assert endpoint.referers() == [_KEY_PAGE] + [_KEY_PLAYLIST] * 20


@pytest.mark.parametrize("second", [429, 503, "transport"])
def test_key_fallback_failing_otherwise_still_settles_the_host(
    monkeypatch, tmp_path, second,
):
    """Page Referer refused, then the fallback hits a struggling host. The
    refused page request must not be repeated on every later key fetch."""
    import requests

    def policy(_url, headers):
        if headers.get("Referer") == _KEY_PAGE:
            return 403
        if second == "transport":
            return requests.exceptions.ConnectionError("reset")
        return second

    downloader, endpoint = _key_downloader(monkeypatch, tmp_path, policy)

    for index in range(5):
        with pytest.raises((RuntimeError, requests.exceptions.ConnectionError)):
            downloader._get_key_bytes(_key_url(index))

    assert endpoint.referers() == [_KEY_PAGE] + [_KEY_PLAYLIST] * 5


def test_key_probe_on_one_host_does_not_block_another(monkeypatch, tmp_path):
    downloader, endpoint = _key_downloader(
        monkeypatch, tmp_path, lambda _url, _headers: 200,
    )
    busy = downloader._key_probe_lock_for("a.media.cdn.example")
    busy.acquire()
    try:
        started = time.monotonic()
        key = downloader._get_key_bytes(_key_url(host="b.media.cdn.example"))
        elapsed = time.monotonic() - started
    finally:
        busy.release()

    assert key == b"\x22" * 16
    assert elapsed < 1.0
    assert endpoint.referers() == [_KEY_PAGE]


def test_key_probe_is_single_flight_across_distinct_key_urls(
    monkeypatch, tmp_path,
):
    from concurrent.futures import ThreadPoolExecutor

    def slow_first(_url, headers):
        time.sleep(0.02)
        return 200 if headers.get("Referer") == _KEY_PLAYLIST else 403

    downloader, endpoint = _key_downloader(monkeypatch, tmp_path, slow_first)

    with ThreadPoolExecutor(max_workers=8) as pool:
        keys = list(pool.map(
            lambda i: downloader._get_key_bytes(_key_url(i)), range(8),
        ))

    assert keys == [b"\x22" * 16] * 8
    assert endpoint.referers().count(_KEY_PAGE) == 1
    assert endpoint.referers().count(_KEY_PLAYLIST) == 8


def test_key_probe_waiter_stops_on_cancel(monkeypatch, tmp_path):
    downloader, endpoint = _key_downloader(
        monkeypatch, tmp_path, lambda _url, _headers: 200,
    )
    busy = downloader._key_probe_lock_for("media.cdn.example")
    busy.acquire()
    try:
        downloader.request_stop()
        with pytest.raises(RuntimeError, match="cancelled"):
            downloader._get_key_bytes(_key_url())
    finally:
        busy.release()
    assert endpoint.calls == []


def test_key_probe_outcome_is_not_shared_between_hosts(monkeypatch, tmp_path):
    def policy(url, headers):
        wanted = _KEY_PAGE if "//a." in url else _KEY_PLAYLIST
        return 200 if headers.get("Referer") == wanted else 403

    downloader, endpoint = _key_downloader(monkeypatch, tmp_path, policy)

    for host in ("a.media.cdn.example", "b.media.cdn.example"):
        for index in range(2):
            downloader._get_key_bytes(_key_url(index, host))

    assert endpoint.referers() == [
        _KEY_PAGE, _KEY_PAGE, _KEY_PAGE, _KEY_PLAYLIST, _KEY_PLAYLIST,
    ]


@pytest.mark.parametrize("key_host", [
    "media.cdn.example.attacker.example",   # suffix lookalike
    "cdn.example",                          # parent of the trusted host
    "other.example",
])
def test_key_on_untrusted_host_never_gets_captured_headers(
    monkeypatch, tmp_path, key_host,
):
    downloader, endpoint = _key_downloader(
        monkeypatch, tmp_path, lambda _url, _headers: 403,
    )

    with pytest.raises(RuntimeError, match="HTTP 403"):
        downloader._get_key_bytes(_key_url(host=key_host))

    assert [headers for _url, headers in endpoint.calls] == [
        {"User-Agent": "browser"},
    ]


def test_key_scheme_downgrade_never_gets_captured_headers(monkeypatch, tmp_path):
    downloader, endpoint = _key_downloader(
        monkeypatch, tmp_path, lambda _url, _headers: 403,
    )

    with pytest.raises(RuntimeError, match="HTTP 403"):
        downloader._get_key_bytes("http://media.cdn.example/hls/key0.bin")

    assert [headers for _url, headers in endpoint.calls] == [
        {"User-Agent": "browser"},
    ]


def test_key_redirect_off_the_trust_boundary_drops_the_page_referer(
    monkeypatch, tmp_path,
):
    """source.example is trusted for captured headers; the final playlist's
    CDN is trusted only for the generated Referer."""
    page = "https://source.example/watch?token=secret"

    def policy(url, _headers):
        if "//source.example/" in url:
            return _FakeResponse(
                status_code=302,
                headers={"location": "https://media.cdn.example/hls/key0.bin"},
            )
        return 200

    downloader, endpoint = _key_downloader(
        monkeypatch, tmp_path, policy,
        headers={
            "Cookie": "sid=secret",
            "Authorization": "Bearer captured",
            "Referer": page,
            "Origin": "https://source.example",
            "User-Agent": "browser",
        },
        header_trust_base="https://source.example/start.m3u8",
    )

    downloader._get_key_bytes("https://source.example/key0.bin")

    (first_url, first), (second_url, second) = endpoint.calls
    assert first_url == "https://source.example/key0.bin"
    assert first["Referer"] == page
    assert second_url == "https://media.cdn.example/hls/key0.bin"
    assert second == {
        "User-Agent": "browser",
        "Referer": _KEY_PLAYLIST,
        "Origin": "https://media.cdn.example",
    }


@pytest.mark.parametrize("target", [
    "https://other.example/k",              # unrelated host
    "http://media.cdn.example/hls/k",       # scheme downgrade
    "https://media.cdn.example:8443/k",     # different port
    "https://cdn.example/k",                # parent domain
])
def test_key_redirect_during_probe_sends_target_no_captured_headers(
    monkeypatch, tmp_path, target,
):
    """Both candidates are tried and both are redirected off the trust
    boundary. The target must see neither the captured headers nor a
    generated Referer, on either attempt."""
    def policy(url, _headers):
        if url == _key_url():
            return _FakeResponse(status_code=302, headers={"location": target})
        return 403

    downloader, endpoint = _key_downloader(monkeypatch, tmp_path, policy)

    with pytest.raises(RuntimeError, match="HTTP 403"):
        downloader._get_key_bytes(_key_url())

    assert [url for url, _headers in endpoint.calls] == [
        _key_url(), target, _key_url(), target,
    ]
    assert endpoint.referers()[0::2] == [_KEY_PAGE, _KEY_PLAYLIST]
    for url, headers in endpoint.calls:
        if url == target:
            assert headers == {"User-Agent": "browser"}


def test_key_host_referer_override_is_sent_once(monkeypatch, tmp_path):
    """HOST_HEADERS_FILE makes both candidates identical on the wire, so a
    rejection must not repeat the very same request."""
    downloader, endpoint = _key_downloader(
        monkeypatch, tmp_path, lambda _url, _headers: 403,
        host_headers={
            "media.cdn.example": {
                "referer": "https://operator.example/",
                "Origin": "https://operator.example",
            },
        },
    )

    with pytest.raises(RuntimeError, match="HTTP 403"):
        downloader._get_key_bytes(_key_url())

    assert len(endpoint.calls) == 1
    assert endpoint.calls[0][1]["referer"] == "https://operator.example/"
