"""Which target URLs may receive browser-captured headers."""

from __future__ import annotations

import pytest

from shared.security import is_trusted_for_captured_headers, scoped_captured_headers

BASE = "https://source.example/v/f.mp4"


@pytest.mark.parametrize("target, trusted", [
    ("https://source.example/other", True),
    ("https://media.source.example/x", True),
    ("https://SOURCE.example/x", True),
    # A login is not part of the origin, on either side.
    ("https://user:pw@source.example/x", True),
    ("https://user@media.source.example/x", True),
    ("https://source.example@evil.test/x", False),
    # Hosts that clients read differently from urlparse.
    ("https://evil.test\\@source.example/x", False),
    ("https://evil.test\\.source.example/x", False),
    ("https://evil.test\\@www.source.example/x", False),
    ("https://xn--p3t423b.source.example/x", True),
    ("https://影片.source.example/x", False),
    ("https://a%2e.source.example/x", False),
    # Unchanged: other scheme, port, parent and look-alike hosts.
    ("http://source.example/x", False),
    ("https://source.example:8443/x", False),
    ("https://example/x", False),
    ("https://evilsource.example/x", False),
])
def test_trust_follows_the_connected_origin(target, trusted):
    assert is_trusted_for_captured_headers(target, BASE) is trusted


def test_login_in_the_base_url_does_not_change_its_origin():
    base = "https://user:pw@source.example/f.mp4"
    assert is_trusted_for_captured_headers("https://source.example/g", base)
    assert not is_trusted_for_captured_headers("https://evil.test/g", base)


def test_backslash_authority_trusts_nothing():
    base = "https://evil.test\\@source.example/f.mp4"
    for target in (
        base, "https://evil.test\\@source.example/g.mp4",
        "https://source.example/x", "https://evil.test/x",
        "https://a.source.example/x",
    ):
        assert not is_trusted_for_captured_headers(target, base)
    assert not is_trusted_for_captured_headers(base, "https://source.example/")


@pytest.mark.parametrize("base", [
    "http://localhost:8096/v/master.m3u8",
    "http://media.localhost/v/m.m3u8",
    "https://b\u00fccher.example/v/m.m3u8",
    "http://192.168.1.10./v/m.m3u8",
])
def test_host_of_any_spelling_trusts_its_own_authority(base):
    target = base.rsplit("/", 1)[0] + "/seg1.ts"
    assert is_trusted_for_captured_headers(target, base)
    assert not is_trusted_for_captured_headers(
        target.replace("://", "://x.", 1), base,
    )


def test_ambiguous_target_gets_only_representation_headers():
    scoped = scoped_captured_headers(
        {"Cookie": "a", "Referer": "b", "User-Agent": "c", "Range": "bytes=0-0"},
        "https://evil.test\\@source.example/x",
        BASE,
    )
    assert scoped == {"User-Agent": "c", "Range": "bytes=0-0"}
