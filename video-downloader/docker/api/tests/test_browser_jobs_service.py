import pytest
from fastapi import HTTPException


def test_browser_job_paths_canonicalize_uuid_and_bound_staging(tmp_path):
    from browser_jobs import BrowserJobPaths

    paths = BrowserJobPaths(staging_dir=str(tmp_path), max_segments=100)
    staging = paths.staging_path_for("11111111-2222-3333-4444-AAAAAAAAAAAA")

    assert staging == tmp_path / "11111111-2222-3333-4444-aaaaaaaaaaaa"
    assert paths.segment_path(str(staging.name), "video", 7).name == "seg_00000007.bin"

    with pytest.raises(HTTPException):
        paths.segment_path(str(staging.name), "subtitle", 0)


def test_enforce_plan_url_safety_uses_injected_resolver_for_browser_plans():
    from browser_jobs import enforce_plan_url_safety

    plan = {
        "tracks": {
            "video": {
                "segments": [
                    {"seq": 0, "url": "https://cdn.example.com/v/0.ts"},
                ],
            },
        },
    }

    enforce_plan_url_safety(
        plan,
        resolve_host_ips=lambda host: ["8.8.8.8"],
    )

    with pytest.raises(HTTPException) as exc:
        enforce_plan_url_safety(
            plan,
            resolve_host_ips=lambda host: ["127.0.0.1"],
        )

    assert exc.value.status_code == 422
    assert "non-public IP" in exc.value.detail


AMBIGUOUS_HOST_URLS = [
    # Chrome reads the host as 192.168.1.1, urlparse as public.example.
    "https://192.168.1.1\\@public.example/0.ts",
    "https://public.example\\@192.168.1.1/0.ts",
    # Chrome connects to xn--zca., getaddrinfo looks up ss.
    "https://ß.public.example/0.ts",
    # Chrome decodes the host, urlparse does not.
    "https://internal%2epublic.example/0.ts",
    "https://127%2e0%2e0%2e1/0.ts",
    # Chrome reads these as loopback or private; the resolver may ask DNS.
    "https://127.0.0.1./0.ts",
    "https://192.168.1.1./0.ts",
    "https://0x7f000001./0.ts",
    "https://0x7f.1/0.ts",
    "https://2130706433/0.ts",
    "https://localhost./0.ts",
    "https://localhost../0.ts",
    "https://127.0.0.1../0.ts",
    "https://a.localhost/0.ts",
    "https://a.localhost./0.ts",
]


def _segment(url):
    return {"tracks": {"video": {"segments": [{"seq": 0, "url": url}]}}}


def _key(url):
    plan = _segment("https://public.example/0.ts")
    plan["tracks"]["video"]["segments"][0]["key"] = {"method": "AES-128", "uri": url}
    return plan


def _track_init(url):
    plan = _segment("https://public.example/0.ts")
    plan["tracks"]["video"]["init_segment_url"] = url
    return plan


def _plan_init(url):
    return {"init_segment_url": url, **_segment("https://public.example/0.ts")}


@pytest.mark.parametrize("url", AMBIGUOUS_HOST_URLS)
@pytest.mark.parametrize("make_plan", [_segment, _key, _track_init, _plan_init])
def test_enforce_plan_url_safety_rejects_ambiguous_hosts(make_plan, url):
    from browser_jobs import enforce_plan_url_safety

    with pytest.raises(HTTPException) as exc:
        enforce_plan_url_safety(make_plan(url), resolve_host_ips=lambda host: ["8.8.8.8"])

    assert exc.value.status_code == 422
    assert "ambiguous" in exc.value.detail


def test_ambiguous_host_cannot_hide_behind_an_ordinary_url_with_the_same_host():
    """Hosts are deduped before lookup, keeping one sample URL per host."""
    from browser_jobs import enforce_plan_url_safety

    urls = [f"https://public.example/{i}.ts" for i in range(200)]
    urls.append("https://192.168.1.1\\@public.example/200.ts")
    plan = {"tracks": {"video": {"segments": [{"seq": i, "url": u} for i, u in enumerate(urls)]}}}

    with pytest.raises(HTTPException) as exc:
        enforce_plan_url_safety(plan, resolve_host_ips=lambda host: ["8.8.8.8"])

    assert "ambiguous" in exc.value.detail


@pytest.mark.parametrize("url", [
    "https://public.example/a\\b.ts?name=c\\d",
    "https://public.example/影片%2e.ts?q=ß",
    "https://xn--fiq228c.example/a.ts",
    "https://My_Host-1.public.example.:8443/a.ts",
    "https://[2001:4860:4860::8888]:8443/a.ts",
    "https://8.8.8.8/a.ts",
    "https://[::ffff:8.8.8.8]/a.ts",
    "https://1.2.3.4.example/a.ts",
    "https://cdn1.example2.com/a.ts",
    "https://notlocalhost/a.ts",
    "https://localhost.example/a.ts",
    "https://0xcdn.example/a.ts",
    "https://cdn.0x7fz/a.ts",
])
def test_enforce_plan_url_safety_accepts_ordinary_hosts(url):
    from browser_jobs import enforce_plan_url_safety

    enforce_plan_url_safety(_segment(url), resolve_host_ips=lambda host: ["8.8.8.8"])
