"""What the worker does when a server answers HLS requests with an HTTP error.

Covers three things that depend on each other: how many requests a refusal
costs, whether the status survives into the job's error, and whether a job that
could still finish is left alone.
"""
import threading
from types import SimpleNamespace
from unittest.mock import MagicMock

import pytest
import requests

import downloader as downloader_mod
from downloader import (
    AesKeyRejected,
    PNG_MAGIC,
    SegmentDownloader,
    TS_PACKET_SIZE,
    TS_SYNC_BYTE,
    _adaptive_delay,
    _reset_host_headers_for_tests,
    classify_failures,
    explain_failures,
    summarize_http_statuses,
)

HOST = "https://media.cdn.example"
PLAYLIST = f"{HOST}/hls/index.m3u8"
PAGE = f"{HOST}/watch/1"
MEDIA = (TS_SYNC_BYTE + b"\x00" * (TS_PACKET_SIZE - 1)) * 5
PNG = PNG_MAGIC + b"\x00" * 400
KEY = b"\x22" * 16
# For tests that count key requests: the captured and the generated Referer are
# the same, so there is one header set to try and only retries are counted.
ONE_KEY_REFERER = {"Referer": PLAYLIST, "Origin": HOST, "User-Agent": "browser"}
SWEEP = ["source_page", "segment_domain", "m3u8_url", "no_referer", "mobile_ua"]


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
        if isinstance(self._body, BaseException):
            raise self._body
        yield self._body

    def close(self):
        pass


def _dies_mid_body():
    """HTTP 200 whose body ends in a stream error that is not a transport type."""
    return _Response(200, RuntimeError("curl: (92) stream was not closed cleanly"))


def _strategy_of(headers):
    referer = headers.get("Referer")
    if "iPhone" in headers.get("User-Agent", ""):
        return "mobile_ua"
    return {
        None: "no_referer", PAGE: "source_page",
        f"{HOST}/": "segment_domain", PLAYLIST: "m3u8_url",
    }.get(referer, referer)


class _Server:
    """policy(request) returns a status, a 200 body, a response, or an exception
    to raise. request: .kind ("key"/"media"), .url, .strategy, .nth (1-based per
    kind).
    """

    def __init__(self, policy):
        self._policy = policy
        self._lock = threading.Lock()
        self.calls = []

    def get(self, url, headers=None, **_kwargs):
        kind = "key" if "/key" in url else "media"
        with self._lock:
            request = SimpleNamespace(
                kind=kind, url=url, strategy=_strategy_of(dict(headers or {})),
                nth=self.count(kind) + 1, headers=dict(headers or {}),
            )
            self.calls.append(request)
        answer = self._policy(request)
        if isinstance(answer, BaseException):
            raise answer
        if isinstance(answer, _Response):
            return answer
        if isinstance(answer, int):
            body = {"key": KEY, "media": MEDIA}[kind] if answer == 200 else b"x" * 400
            return _Response(answer, body)
        return _Response(200, answer)

    def count(self, kind):
        return sum(1 for call in self.calls if call.kind == kind)

    def strategies(self):
        return [call.strategy for call in self.calls if call.kind == "media"]


class _InstantEvent(threading.Event):
    """A stop event that records backoff waits instead of sleeping."""

    def __init__(self):
        super().__init__()
        self.waits = []

    def wait(self, timeout=None):
        self.waits.append(timeout)
        return self.is_set()


@pytest.fixture(autouse=True)
def _isolation(monkeypatch):
    _adaptive_delay.reset_for_tests()
    _reset_host_headers_for_tests()
    monkeypatch.setattr(downloader_mod, "_HOST_HEADERS_BY_HOST", {})
    monkeypatch.setattr(downloader_mod, "_host_throttle", None)
    # Pacing has its own tests; here it would only add waits.
    monkeypatch.setattr(_adaptive_delay, "report_failure", lambda _host: 0.0)
    yield
    _adaptive_delay.reset_for_tests()
    _reset_host_headers_for_tests()


@pytest.fixture
def sleeps(monkeypatch):
    recorded = []
    monkeypatch.setattr(downloader_mod.time, "sleep", recorded.append)
    return recorded


def _segment(index=0, key=None):
    segment = {"url": f"{HOST}/hls/{index}.ts", "index": index, "sequence": index}
    if key is not None:
        segment["key"] = {
            "method": "AES-128", "uri": f"{HOST}/hls/key{key}.bin", "iv": None,
        }
    return segment


def _make(tmp_path, policy, segments=(), instant=True, **kwargs):
    server = _Server(policy)
    options = {
        "headers": {"Referer": PAGE, "Origin": HOST, "User-Agent": "browser"},
        "m3u8_url": PLAYLIST,
        "max_retries": 3,
        "max_workers": 4,
    }
    options.update(kwargs)
    downloader = SegmentDownloader(
        segments=list(segments), output_dir=str(tmp_path), session=server, **options,
    )
    if instant:
        downloader._stop_event = _InstantEvent()
    return downloader, server


def _reset():
    return requests.exceptions.ConnectionError("curl: (56) connection reset")


# --- the status survives ------------------------------------------------------


@pytest.mark.parametrize("answer, recorded", [
    (401, [401]), (403, [403]), (404, [404]), (429, [429]), (474, [474]),
    (500, [500]), (503, [503]),
    (PNG, [200]), (b"<html>blocked</html>" * 20, [200]), (b"tiny", [200]),
    # No complete answer, so nothing is known about this header set.
    (RuntimeError("curl: (92) stream error"), []), (_dies_mid_body(), []),
])
def test_try_download_reports_the_answer_it_turns_into_none(
    tmp_path, answer, recorded,
):
    downloader, _server = _make(tmp_path, lambda _r: answer)
    answers = []

    assert downloader._try_download_with_headers(
        f"{HOST}/0.ts", {}, index=0, answers=answers,
    ) is None
    assert answers == recorded


def test_a_stream_error_only_withdraws_its_own_answer(tmp_path):
    downloader, _server = _make(tmp_path, lambda _r: _dies_mid_body())
    answers = [403]

    downloader._try_download_with_headers(f"{HOST}/0.ts", {}, index=0, answers=answers)

    assert answers == [403]


@pytest.mark.parametrize("status", [401, 403, 474])
def test_refused_segment_is_recorded_as_http_auth(tmp_path, sleeps, status):
    downloader, _server = _make(tmp_path, lambda _r: status)

    assert downloader.download_segment(_segment()) is None

    (failure,) = downloader.failed_segments
    assert failure["http_status"] == status
    assert failure["http_resource"] == "segment"
    assert f"HTTP {status} x5" in failure["error"]
    assert classify_failures([failure])["http_auth"] == 1


@pytest.mark.parametrize("status", [404, 410, 429, 500, 503])
def test_other_statuses_are_named_but_are_not_http_auth(tmp_path, sleeps, status):
    downloader, _server = _make(tmp_path, lambda _r: status)

    downloader.download_segment(_segment())

    (failure,) = downloader.failed_segments
    assert failure["http_status"] == status
    assert classify_failures([failure])["other"] == 1


@pytest.mark.parametrize("answers, status, category", [
    # One odd answer must not hide the refusals, whichever position it is in.
    ({"mobile_ua": 404}, 403, "http_auth"),
    ({"source_page": 404}, 403, "http_auth"),
    ({"mobile_ua": PNG, "no_referer": PNG}, 403, "http_auth"),
    # One stray 403 must not turn an outage into an expired token.
    ({s: 503 for s in SWEEP if s != "no_referer"}, 503, "other"),
    ({s: 404 for s in SWEEP if s != "source_page"}, 404, "other"),
    # 403 twice and block pages otherwise: no majority, and no status to name.
    ({s: PNG for s in SWEEP[:3]}, None, "other"),
    # A strategy that got no answer still counts as one that was tried.
    ({s: RuntimeError("curl: (92)") for s in SWEEP[:3]}, None, "other"),
])
def test_majority_of_strategies_decides(tmp_path, sleeps, answers, status, category):
    downloader, _server = _make(
        tmp_path, lambda r: answers.get(r.strategy, 403), max_retries=0,
    )

    downloader.download_segment(_segment())

    (failure,) = downloader.failed_segments
    assert failure["http_status"] == status
    assert classify_failures([failure])[category] == 1


@pytest.mark.parametrize("answers, status, category", [
    ({}, 403, "http_auth"),
    # Two of four is a tie, not a majority.
    ({"source_page": 503, "segment_domain": 503}, 503, "other"),
])
def test_majority_counts_the_strategies_that_exist(
    tmp_path, sleeps, answers, status, category,
):
    """Without a playlist URL there are four strategies instead of five."""
    downloader, server = _make(
        tmp_path, lambda r: answers.get(r.strategy, 403), max_retries=0, m3u8_url=None,
        header_trust_base=PLAYLIST,
    )

    downloader.download_segment(_segment())

    assert len(server.calls) == 4
    assert downloader.failed_segments[0]["http_status"] == status
    assert classify_failures(downloader.failed_segments)[category] == 1


def test_the_cached_strategy_attempt_has_no_vote(tmp_path, sleeps):
    sweep = iter([403, 403, 503, 503, 503])
    downloader, server = _make(
        tmp_path, lambda r: 403 if r.nth == 1 else next(sweep), max_retries=0,
    )
    downloader.working_referer_strategy = {
        "name": "source_page", "Referer": PAGE, "Origin": HOST,
    }

    downloader.download_segment(_segment())

    assert len(server.calls) == 6
    assert downloader.failed_segments[0]["http_status"] == 503


@pytest.mark.parametrize("answer", [503, PNG])
@pytest.mark.parametrize("index", [401, 403, 474, 1403])
def test_segment_index_never_looks_like_a_status(tmp_path, sleeps, answer, index):
    downloader, _server = _make(tmp_path, lambda _r: answer, max_retries=0)

    downloader.download_segment(_segment(index))

    assert classify_failures(downloader.failed_segments)["other"] == 1


def test_explanations_name_what_was_refused():
    def failure(status, resource="segment"):
        return {"error": "x", "http_status": status, "http_resource": resource}

    assert summarize_http_statuses([]) == ""
    assert summarize_http_statuses([{"error": "HTTP 403"}]) == ""
    assert summarize_http_statuses(
        [failure(403, "key")] + [failure(403)] * 3 + [failure(None)],
    ) == "HTTP 403 x3, AES-128 key HTTP 403 x1"

    auth = explain_failures([failure(403)] * 10)
    assert "HTTP 401/403/474" in auth and "Seen: HTTP 403 x10." in auth
    assert "AES-128 key HTTP 403 x4" in explain_failures([failure(403, "key")] * 4)

    other = explain_failures([failure(404)] * 10)
    assert "other=10" in other and "HTTP 404 x10" in other
    # No recorded status: the text must not change.
    assert explain_failures([{"error": "mystery"}] * 3) == (
        "Mixed failure modes (other=3). Check worker logs for per-segment errors."
    )


# --- what a refused segment costs ----------------------------------------------


@pytest.mark.parametrize("answer", [403, 503, PNG])
def test_rejected_segment_sweeps_first_and_last_and_probes_between(
    tmp_path, sleeps, answer,
):
    downloader, server = _make(tmp_path, lambda _r: answer)

    downloader.download_segment(_segment())

    assert server.strategies() == SWEEP + ["source_page"] * 2 + SWEEP
    # The backoff windows are the ones every other failure gets.
    assert [1 <= sleeps[0] < 2, 2 <= sleeps[1] < 4, 4 <= sleeps[2] < 8] == [True] * 3


@pytest.mark.parametrize("max_retries, expected", [(0, 5), (1, 10), (2, 11), (3, 12)])
def test_refused_segment_request_count(tmp_path, sleeps, max_retries, expected):
    downloader, server = _make(tmp_path, lambda _r: 403, max_retries=max_retries)

    downloader.download_segment(_segment())

    assert len(server.calls) == expected


def test_transient_refusal_recovers_on_the_cheap_probe(tmp_path, sleeps):
    downloader, server = _make(tmp_path, lambda r: 403 if r.nth <= 5 else 200)

    assert downloader.download_segment(_segment())
    assert server.strategies() == SWEEP + ["source_page"]
    assert downloader.failed_segments == []


def test_last_attempt_still_finds_an_unusual_strategy(tmp_path, sleeps):
    """Refused during the first sweep, then only the playlist Referer works.
    Probing source_page alone would lose this segment."""
    downloader, _server = _make(
        tmp_path,
        lambda r: 200 if r.nth > 5 and r.strategy == "m3u8_url" else 403,
    )

    assert downloader.download_segment(_segment())
    assert downloader.working_referer_strategy["name"] == "m3u8_url"
    assert downloader.last_good_strategy == "m3u8_url"


def test_probe_uses_the_strategy_another_segment_found(tmp_path, monkeypatch):
    downloader, server = _make(
        tmp_path,
        lambda r: 200 if r.nth > 5 and r.strategy == "no_referer" else 403,
    )
    monkeypatch.setattr(
        downloader_mod.time, "sleep",
        lambda _s: setattr(downloader, "last_good_strategy", "no_referer"),
    )

    assert downloader.download_segment(_segment())
    assert server.strategies() == SWEEP + ["no_referer"]


def test_probe_remembers_what_worked_before_the_refusal(tmp_path, monkeypatch):
    """The refused segment itself drops the cached strategy. Probing source_page
    would be wasted on a host that only takes the playlist Referer."""
    down = []
    downloader, server = _make(
        tmp_path,
        lambda r: 200 if r.strategy == "m3u8_url" and not down else 403,
        max_workers=1,
    )
    assert downloader.download_segment(_segment(0))
    down.append(True)
    del server.calls[:]
    # The server recovers during the first backoff.
    monkeypatch.setattr(downloader_mod.time, "sleep", lambda _s: down.clear())

    assert downloader.download_segment(_segment(1))
    assert server.strategies() == ["m3u8_url"] + SWEEP + ["m3u8_url"]


def test_probe_takes_the_values_for_its_own_url(tmp_path, sleeps):
    """segment_domain is built from the URL it is sent to."""
    downloader, server = _make(tmp_path, lambda _r: 403, max_retries=2)
    downloader.last_good_strategy = "segment_domain"

    downloader.download_segment(_segment())

    probe = server.calls[5]
    assert probe.headers["Referer"] == f"{HOST}/"
    assert probe.headers["Origin"] == HOST


def test_probe_ignores_a_strategy_this_url_does_not_have(tmp_path, sleeps):
    downloader, server = _make(
        tmp_path, lambda _r: 403, max_retries=2, m3u8_url=None,
        header_trust_base=PLAYLIST,
    )
    downloader.last_good_strategy = "m3u8_url"

    downloader.download_segment(_segment())

    assert server.calls[4].strategy == "source_page"


def test_unrelated_segments_are_unaffected_by_one_refused_segment(tmp_path, sleeps):
    downloader, server = _make(
        tmp_path, lambda r: 403 if r.url.endswith("/2.ts") else 200,
        segments=[_segment(i) for i in range(6)], max_workers=1,
    )

    assert len(downloader.download_all()) == 5
    assert [f["segment"]["index"] for f in downloader.failed_segments] == [2]
    # One request per good segment. The refused one spends one on the cached
    # strategy before its sweep, two probes and second sweep.
    assert server.count("media") == 5 + 1 + 12


# --- transport errors never switch strategy ---------------------------------------


def test_transport_error_costs_one_request_per_attempt(tmp_path, sleeps):
    downloader, server = _make(tmp_path, lambda _r: _reset())

    downloader.download_segment(_segment())

    assert server.strategies() == ["source_page"] * 4
    (failure,) = downloader.failed_segments
    assert "http_status" not in failure


def test_transport_error_is_not_a_sweep(tmp_path, sleeps):
    """The attempt after a transport error still has to try every strategy."""
    downloader, server = _make(tmp_path, lambda r: _reset() if r.nth == 1 else 403)

    downloader.download_segment(_segment())

    assert server.strategies() == (
        ["source_page"] + SWEEP + ["source_page"] + SWEEP
    )


def test_transport_error_does_not_undo_a_finished_sweep(tmp_path, sleeps):
    downloader, server = _make(tmp_path, lambda r: _reset() if r.nth == 6 else 403)

    downloader.download_segment(_segment())

    assert server.strategies() == SWEEP + ["source_page"] * 2 + SWEEP


def test_transport_error_during_the_last_sweep_stops_it(tmp_path, sleeps):
    downloader, server = _make(tmp_path, lambda r: _reset() if r.nth > 5 else 403)

    downloader.download_segment(_segment())

    assert server.strategies() == SWEEP + ["source_page"] * 3
    assert "http_status" not in downloader.failed_segments[0]


@pytest.mark.parametrize("answer", [
    RuntimeError("curl: (92) stream error"), _dies_mid_body(),
])
def test_a_sweep_without_answers_is_not_a_rejection(tmp_path, sleeps, answer):
    """One strategy never got an answer, so probing would skip it for good."""
    downloader, server = _make(
        tmp_path, lambda r: answer if r.strategy == "m3u8_url" else 403,
    )

    downloader.download_segment(_segment())

    assert server.strategies() == SWEEP * 4


# --- AES keys ---------------------------------------------------------------------


def test_key_is_fetched_before_its_segment(tmp_path):
    downloader, server = _make(tmp_path, lambda _r: 200)

    assert downloader.download_segment(_segment(key=0))
    assert [call.kind for call in server.calls] == ["key", "media"]


def test_missing_key_uri_never_requests_the_segment(tmp_path, sleeps):
    downloader, server = _make(tmp_path, lambda _r: 200)
    segment = _segment(key=0)
    segment["key"]["uri"] = None

    assert downloader.download_segment(segment) is None
    assert server.calls == []
    assert "missing key URI" in downloader.failed_segments[0]["error"]


@pytest.mark.parametrize("method", [None, "NONE", "SAMPLE-AES"])
def test_only_aes_128_fetches_a_key(tmp_path, method):
    downloader, server = _make(tmp_path, lambda _r: 200)
    segment = _segment(key=0)
    segment["key"]["method"] = method

    assert downloader.download_segment(segment)
    assert server.count("key") == 0


def _windows(waits):
    """Which backoff step each wait belongs to: 1 -> [1, 2), 2 -> [2, 4) ..."""
    return [next(n for n in range(1, 9) if 2 ** (n - 1) <= w < 2 ** n) for w in waits]


@pytest.mark.parametrize("status", [401, 403, 474])
def test_refused_key_costs_one_budget_per_round_and_no_media(
    tmp_path, sleeps, status,
):
    """Every segment that waits shares the owner's retries."""
    downloader, server = _make(
        tmp_path,
        # Long enough for every worker to join before the first answer.
        lambda r: (threading.Event().wait(0.05), status)[1] if r.kind == "key" else 200,
        segments=[_segment(i, key=0) for i in range(4)], headers=ONE_KEY_REFERER,
    )

    assert downloader.download_all() == []

    assert server.count("media") == 0
    assert server.count("key") == 5
    assert sleeps == []                      # no per-segment retry on top
    assert _windows(downloader._stop_event.waits) == [1, 2, 3, 4]
    assert len(downloader.failed_segments) == 4
    assert {
        (f["http_status"], f["http_resource"]) for f in downloader.failed_segments
    } == {(status, "key")}
    assert classify_failures(downloader.failed_segments)["http_auth"] == 4
    assert f"HTTP {status}" in downloader.failed_segments[0]["error"]


@pytest.mark.parametrize("max_retries, requests_sent", [(0, 1), (1, 3), (2, 4), (3, 5)])
def test_refused_key_request_count(tmp_path, sleeps, max_retries, requests_sent):
    downloader, server = _make(
        tmp_path, lambda _r: 403, max_retries=max_retries, headers=ONE_KEY_REFERER,
    )

    downloader.download_segment(_segment(key=0))

    assert len(server.calls) == requests_sent


def test_refused_key_gets_a_new_budget_in_the_next_round(tmp_path, sleeps):
    """Remembering the refusal would condemn every later segment on this key."""
    downloader, server = _make(
        tmp_path, lambda r: 403 if r.kind == "key" and r.nth <= 5 else 200,
        headers=ONE_KEY_REFERER,
    )

    assert downloader.download_segment(_segment(0, key=0)) is None
    assert downloader.download_segment(_segment(1, key=0))
    assert server.count("key") == 6


def test_transiently_refused_key_loses_no_segment(tmp_path, sleeps):
    downloader, server = _make(
        tmp_path,
        lambda r: (threading.Event().wait(0.02), 403 if r.nth <= 4 else 200)[1]
        if r.kind == "key" else 200,
        segments=[_segment(i, key=0) for i in range(6)], headers=ONE_KEY_REFERER,
    )

    assert len(downloader.download_all()) == 6
    assert server.count("key") == 5
    assert server.count("media") == 6


def test_refused_key_is_not_fatal_for_segments_with_other_keys(tmp_path, sleeps):
    downloader, server = _make(
        tmp_path, lambda r: 403 if r.url.endswith("/key1.bin") else 200,
        segments=[_segment(i, key=i) for i in range(6)],
    )

    assert len(downloader.download_all()) == 5
    assert [f["segment"]["index"] for f in downloader.failed_segments] == [1]
    assert server.count("media") == 5


@pytest.mark.parametrize("status", [404, 429, 500, 503])
def test_key_statuses_that_are_not_refusals(tmp_path, sleeps, status):
    downloader, server = _make(tmp_path, lambda _r: status)

    assert downloader.download_segment(_segment(key=0)) is None

    assert (server.count("key"), server.count("media")) == (4, 0)
    assert sleeps == []
    assert _windows(downloader._stop_event.waits) == [1, 2, 3]
    (failure,) = downloader.failed_segments
    assert (failure["http_status"], failure["http_resource"]) == (status, "key")
    assert classify_failures([failure])["other"] == 1


def test_key_transport_error_keeps_its_type_and_category(tmp_path, sleeps):
    downloader, server = _make(tmp_path, lambda _r: _reset())

    with pytest.raises(requests.exceptions.ConnectionError):
        downloader._get_key_bytes(f"{HOST}/hls/key0.bin")
    assert downloader.download_segment(_segment(key=0)) is None

    assert (server.count("key"), server.count("media")) == (8, 0)
    assert sleeps == []
    (failure,) = downloader.failed_segments
    assert "http_status" not in failure
    assert classify_failures([failure])["transport"] == 1


@pytest.mark.parametrize("last", [503, _reset()])
def test_mixed_key_failures_share_one_budget(tmp_path, sleeps, last):
    """A different failure in between must not start a fresh set of retries."""
    downloader, server = _make(
        tmp_path, lambda r: last if r.nth % 4 == 0 else 403, headers=ONE_KEY_REFERER,
    )

    assert downloader.download_segment(_segment(key=0)) is None
    assert len(server.calls) == 4


def test_key_body_error_is_not_an_http_status(tmp_path, sleeps):
    downloader, server = _make(tmp_path, lambda _r: _dies_mid_body())

    downloader.download_segment(_segment(key=0))

    assert server.count("key") == 4
    assert "http_status" not in downloader.failed_segments[0]


def test_key_failure_keeps_its_exception_type_for_the_retry_loop(tmp_path):
    """Other code matches key failures by type, so the status is only attached."""
    class _Custom(RuntimeError):
        pass

    downloader, _server = _make(tmp_path, lambda _r: 503)
    response = _Response(503, b"")
    response.raise_for_status = MagicMock(side_effect=_Custom("no"))
    downloader.session = SimpleNamespace(get=lambda *_a, **_k: response)

    with pytest.raises(_Custom) as caught:
        downloader._fetch_key_bytes_uncached(f"{HOST}/hls/key0.bin")
    assert caught.value.http_status == 503

    with pytest.raises(AesKeyRejected, match="HTTP 503") as caught:
        downloader._get_key_bytes(f"{HOST}/hls/key0.bin")
    assert isinstance(caught.value.__cause__, _Custom)


@pytest.mark.parametrize("error", [
    downloader_mod.HostThrottleCapacityTimeout("cap stayed full"),
    downloader_mod.HostThrottleCancelled("cancelled"),
])
def test_key_fetch_does_not_wait_for_a_host_slot_twice(tmp_path, monkeypatch, error):
    acquired = []

    class _Throttle:
        def acquire(self, url, **_kwargs):
            acquired.append(url)
            raise error

    monkeypatch.setattr(
        downloader_mod, "_host_throttle", SimpleNamespace(get=lambda: _Throttle()),
    )
    downloader, server = _make(tmp_path, lambda _r: 200)

    assert downloader.download_segment(_segment(key=0)) is None
    assert len(acquired) == 1
    assert downloader._stop_event.waits == [] and server.calls == []


def test_key_backoff_stops_on_cancel(tmp_path):
    asked = threading.Event()

    def policy(_request):
        asked.set()
        return 403

    downloader, server = _make(
        tmp_path, policy, instant=False, headers=ONE_KEY_REFERER,
    )
    result = []
    thread = threading.Thread(
        target=lambda: result.append(downloader.download_segment(_segment(key=0))),
    )
    thread.start()
    assert asked.wait(5)
    downloader.request_stop()
    thread.join(5)

    assert not thread.is_alive()
    assert result == [None]
    assert len(server.calls) == 1
    assert downloader.failed_segments == []


@pytest.mark.parametrize("answer", [403, 503, RuntimeError("stream error")])
def test_cancel_during_the_last_key_attempt_is_not_a_failure(tmp_path, answer):
    def policy(_request):
        downloader.request_stop()
        return answer

    downloader, server = _make(
        tmp_path, policy, max_retries=0, headers=ONE_KEY_REFERER,
    )

    assert downloader.download_segment(_segment(key=0)) is None
    assert len(server.calls) == 1
    assert downloader.failed_segments == []


class _SteppedEvent(threading.Event):
    """Each backoff wait blocks until the test releases one step."""

    def __init__(self):
        super().__init__()
        self.waits = 0
        self.steps = threading.Semaphore(0)

    def wait(self, timeout=None):
        self.waits += 1
        self.steps.acquire(timeout=5)
        return self.is_set()


def _until(condition, seconds=5):
    stop = threading.Event()
    for _ in range(int(seconds * 100)):
        if condition():
            return True
        stop.wait(0.01)
    return False


def test_segment_that_joins_a_failing_key_round_late_gets_its_own_round(tmp_path):
    """Without its own round, a segment that started a second before the end of
    someone else's retries would fail without the attempts it used to get."""
    downloader, server = _make(
        tmp_path, lambda r: 403 if r.kind == "key" and r.nth <= 5 else 200,
        instant=False, headers=ONE_KEY_REFERER,
    )
    event = downloader._stop_event = _SteppedEvent()
    results = {}

    def run(index):
        results[index] = downloader.download_segment(_segment(index, key=0))

    first = threading.Thread(target=run, args=(0,))
    first.start()
    assert _until(lambda: event.waits == 1)      # first attempt refused
    late = threading.Thread(target=run, args=(1,))
    late.start()
    threading.Event().wait(0.2)                   # let it join the round
    for _ in range(4):
        event.steps.release()
    first.join(5)
    late.join(5)

    assert results[0] is None
    assert results[1]
    assert server.count("key") == 6 and server.count("media") == 1
    assert [f["segment"]["index"] for f in downloader.failed_segments] == [0]


def test_next_round_starts_with_nobody_late(tmp_path):
    """Segments that wait from the first request of a round share it, also
    after an earlier round failed."""
    def policy(request):
        if request.nth == 6:
            threading.Event().wait(0.2)           # both join this round
        return 403

    downloader, server = _make(tmp_path, policy, headers=ONE_KEY_REFERER)
    assert downloader.download_segment(_segment(0, key=0)) is None
    assert server.count("key") == 5

    threads = [
        threading.Thread(target=downloader.download_segment, args=(_segment(i, key=0),))
        for i in (1, 2)
    ]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join(5)

    assert server.count("key") == 10
    assert len(downloader.failed_segments) == 3


def test_waiting_for_a_key_holds_no_segment_buffer(tmp_path, monkeypatch):
    budget = downloader_mod._WeightedByteBudget(10 ** 9)
    monkeypatch.setattr(downloader_mod, "_segment_buffer_budget", budget)
    used_while_fetching = []

    def policy(request):
        if request.kind == "key":
            used_while_fetching.append(budget.used)
        return 200

    downloader, _server = _make(tmp_path, policy)
    downloader.download_segment(_segment(key=0))

    assert used_while_fetching == [0]


# --- the job ------------------------------------------------------------------------


def _run_job(monkeypatch, segments, *, downloader_cls=None, session=None, job=None):
    """Run the real m3u8 job with the real failure handler."""
    import m3u8_parser
    import ssl_adapter
    import worker as worker_mod

    monkeypatch.setattr(worker_mod, "SSRF_GUARD_ENABLED", False)
    monkeypatch.setattr(ssl_adapter, "create_impersonated_session", lambda: session)
    monkeypatch.setattr(m3u8_parser, "parse_m3u8", lambda *_a, **_k: {
        "segments": segments, "segment_count": len(segments), "duration": 1,
        "resolution": None, "has_encryption": False, "init_segment_url": None,
        "init_segment_byte_range": None, "is_fmp4": False, "playlist_url": PLAYLIST,
    })
    if downloader_cls is not None:
        monkeypatch.setattr(downloader_mod, "SegmentDownloader", downloader_cls)
    redis = MagicMock()
    monkeypatch.setattr(worker_mod, "redis_client", redis)

    worker = worker_mod.DownloadWorker.__new__(worker_mod.DownloadWorker)
    worker.db = MagicMock()
    worker.db.execute.return_value.rowcount = 1
    worker.update_job_status = MagicMock()
    worker.is_job_cancelled = MagicMock(return_value=False)
    merged = []

    class _ReachedMerge(Exception):
        pass

    def reached_merge(files, *_args):
        merged.append(len(files))
        raise _ReachedMerge("Download aborted: test stops before the merge")

    worker._diagnose_segment_durations = reached_merge
    worker._process_m3u8_download("job", job or {"url": PLAYLIST, "headers": {}})

    failed = [
        call.kwargs["error_message"] for call in worker.update_job_status.call_args_list
        if call.args[1:2] == ("failed",)
    ]
    return SimpleNamespace(
        merged=merged[0] if merged else None,
        message=failed[0] if failed else None,
        requeued=redis.rpush.called,
    )


def _scripted_downloader(script, single_mode=None, calls=None):
    """A downloader that reports `script`: one entry per finished segment, None
    for a success or the failed_segments fields of a failure. `single_mode` is
    the script for retry_pending_in_single_mode, which starts afresh."""
    class _Scripted:
        def __init__(self, segments, **_kwargs):
            self.segments = segments
            self.failed_segments = []
            self.done = []

        def cleanup(self):
            pass

        def _play(self, entries, progress_callback):
            for entry in entries:
                if entry is None:
                    self.done.append("file.ts")
                else:
                    self.failed_segments.append({"segment": {}, "error": "x", **entry})
                progress_callback(len(self.done), len(self.segments))
            return list(self.done)

        def download_all(self, progress_callback):
            return self._play(script, progress_callback)

        def retry_pending_in_single_mode(self, progress_callback):
            if calls is not None:
                calls.append("single mode")
            self.failed_segments = []
            return self._play(single_mode or [], progress_callback)
    return _Scripted


REFUSED = {"http_status": 403, "http_resource": "segment"}
RESET = {"error": "Failed to perform, curl: (56) connection reset"}


def _job(monkeypatch, script, total=None, single_mode=None, calls=None, **job):
    return _run_job(
        monkeypatch, [_segment(i) for i in range(total or len(script))],
        downloader_cls=_scripted_downloader(script, single_mode, calls),
        job={"url": PLAYLIST, "headers": {}, **job},
    )


@pytest.mark.parametrize("count", [1, 3, 5])
def test_job_with_every_segment_refused_is_still_run_again(monkeypatch, count):
    """A refusal can outlast one attempt's retries; the next run may succeed."""
    assert _job(monkeypatch, [REFUSED] * count).requeued

    result = _job(monkeypatch, [REFUSED] * count, retry_count=2)
    assert result.message.startswith("No segments downloaded successfully.")
    assert f"HTTP 403 x{count}" in result.message


def test_job_with_every_key_refused_says_so(monkeypatch):
    result = _job(
        monkeypatch, [{"http_status": 403, "http_resource": "key"}] * 3, retry_count=2,
    )

    assert "AES-128 key HTTP 403 x3" in result.message


@pytest.mark.parametrize("script", [
    [REFUSED, REFUSED, {"http_status": 503, "http_resource": "segment"}],
    [{"http_status": 404, "http_resource": "segment"}] * 3,
    [{"http_status": 429, "http_resource": "segment"}] * 3,
    [{"http_status": 503, "http_resource": "key"}] * 3,
    # Digits that only look like a status must not end the job for good.
    [{"error": "Segment 0 Content-Length 1474560 exceeds expected limit"}],
    [RESET] * 3,
])
def test_other_failures_still_run_the_job_again(monkeypatch, script):
    result = _job(monkeypatch, script)

    assert result.requeued and result.message is None


def test_last_run_of_a_job_names_the_status(monkeypatch):
    result = _job(
        monkeypatch, [{"http_status": 503, "http_resource": "segment"}] * 3,
        retry_count=2,
    )

    assert result.message.startswith("No segments downloaded successfully.")
    assert "HTTP 503 x3" in result.message


def test_job_without_any_recorded_failure_keeps_its_message(monkeypatch):
    result = _job(monkeypatch, [], total=1, retry_count=2)

    assert result.message == "No segments downloaded successfully"


def test_guard_waits_until_the_job_is_lost(monkeypatch):
    """Nothing succeeded yet, but the refusal may still end: abort only once too
    many segments are gone for MIN_SEGMENT_SUCCESS_RATIO."""
    result = _job(monkeypatch, [REFUSED] * 1000)

    assert result.message.startswith("Download aborted: 101/101 segments failed")
    assert "Seen: HTTP 403 x101." in result.message
    assert not result.requeued


@pytest.mark.parametrize("refused", [19, 99])
def test_guard_lets_a_job_finish_whose_first_segments_are_gone(monkeypatch, refused):
    script = [REFUSED] * refused + [None] * (1000 - refused)

    assert _job(monkeypatch, script).merged == 1000 - refused


def test_one_success_is_enough_to_wait_for_the_ratio(monkeypatch):
    assert _job(
        monkeypatch, [None] + [REFUSED] * 100 + [None] * 899,
    ).merged == 900


@pytest.mark.parametrize("failures", [6, 8, 10])
@pytest.mark.parametrize("resource", ["segment", "key"])
def test_guard_lets_a_job_finish_that_still_can(monkeypatch, failures, resource):
    """Exactly MIN_SEGMENT_SUCCESS_RATIO is still a success, also in floats."""
    failure = {"http_status": 403, "http_resource": resource}
    script = [None] * 50 + [failure] * failures + [None] * (50 - failures)

    assert _job(monkeypatch, script).merged == 100 - failures


def test_guard_aborts_as_soon_as_the_job_is_lost(monkeypatch):
    result = _job(monkeypatch, [None] * 50 + [REFUSED] * 50)

    assert result.message.startswith("Download aborted: 11/11 segments failed")
    assert not result.requeued


def test_guard_follows_the_configured_success_ratio(monkeypatch):
    script = [None] * 50 + [REFUSED] * 50
    monkeypatch.setenv("MIN_SEGMENT_SUCCESS_RATIO", "0.5")
    assert _job(monkeypatch, script).merged == 50

    monkeypatch.setenv("MIN_SEGMENT_SUCCESS_RATIO", "0.97")
    result = _job(monkeypatch, [None] * 50 + [REFUSED] * 10 + [None] * 40)
    assert result.message.startswith("Download aborted: 6/6 segments failed")


def test_guard_needs_the_refusals_to_dominate(monkeypatch):
    outage = {"http_status": 503, "http_resource": "segment"}
    result = _job(monkeypatch, [REFUSED, outage] * 10 + [None] * 80)

    assert "only 80/100 segments succeeded" in result.message
    assert "HTTP 403 x10" in result.message and "HTTP 503 x10" in result.message


MIXED = [None] * 5 + [RESET] + [REFUSED] * 15 + [None] * 79


def test_refusals_with_transport_failures_get_the_single_connection_retry(monkeypatch):
    """Refusals mixed with resets can be a per-IP throttle that one connection
    gets past, and that retry also covers the refused segments."""
    calls = []

    result = _job(monkeypatch, MIXED, single_mode=[None] * 95, calls=calls)

    assert calls == ["single mode"]
    assert result.merged == 100


def test_refusals_that_persist_in_single_mode_abort_the_job(monkeypatch):
    calls = []

    result = _job(monkeypatch, MIXED, single_mode=[REFUSED] * 95, calls=calls)

    assert calls == ["single mode"]
    assert result.message.startswith("Download aborted: 11/11 segments failed")
    assert not result.requeued


def test_single_mode_that_gets_nothing_reports_the_refusals(monkeypatch):
    script = [RESET] + [REFUSED] * 15 + [None] * 84

    result = _job(monkeypatch, script, single_mode=[])

    assert result.message.startswith("Download aborted: 10/11 segments failed with HTTP")
    assert not result.requeued


def test_refusals_without_transport_failures_skip_single_mode(monkeypatch):
    calls = []

    result = _job(monkeypatch, [None] * 50 + [REFUSED] * 50, calls=calls)

    assert calls == []
    assert result.message.startswith("Download aborted: 11/11 segments failed")


def test_transport_guard_does_not_wait_for_the_job_to_be_lost(monkeypatch):
    calls = []

    _job(monkeypatch, [None] * 50 + [RESET] * 6 + [None] * 44, calls=calls)

    assert calls == ["single mode"]


def test_image_placeholder_guard_does_not_wait_for_the_job_to_be_lost(monkeypatch):
    placeholder = {"error": "Server returned PNG image (anti-hotlinking protection)"}
    result = _job(monkeypatch, [None] * 50 + [placeholder] * 6 + [None] * 44)

    assert "Server blocked segment downloads" in result.message


def test_refused_job_end_to_end(monkeypatch, sleeps):
    """The real downloader under the real job: each run of a 3-segment job used
    to cost 60 requests and end without mentioning 403."""
    server = _Server(lambda _r: 403)

    result = _run_job(
        monkeypatch, [_segment(i) for i in range(3)], session=server,
        job={"url": PLAYLIST, "headers": {"Referer": PAGE}, "retry_count": 2},
    )

    assert len(server.calls) == 3 * 12
    assert result.message.startswith("No segments downloaded successfully.")
    assert "HTTP 403 x3" in result.message


def test_single_mode_still_rescues_refused_segments_end_to_end(monkeypatch, sleeps):
    """403 on some segments, then resets: the shape of a per-IP throttle. The
    single connection that follows gets everything."""
    def policy(request):
        # Single mode runs in the main thread, the parallel phase in a pool.
        if threading.current_thread() is threading.main_thread():
            return 200
        index = int(request.url.rsplit("/", 1)[1].split(".")[0])
        return 200 if index < 5 else 403 if index < 12 else _reset()

    result = _run_job(
        monkeypatch, [_segment(i) for i in range(100)], session=_Server(policy),
        job={"url": PLAYLIST, "headers": {"Referer": PAGE}},
    )

    assert result.merged == 100
