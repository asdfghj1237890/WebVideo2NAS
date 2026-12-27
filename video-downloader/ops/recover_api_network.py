"""One-shot host check for an IP-bound WebVideo2NAS Compose API."""
import argparse
import ipaddress
import json
import subprocess
import sys

PROJECT = "com.docker.compose.project"
SERVICE = "com.docker.compose.service"
NETWORK = "com.docker.compose.network"


def run(*args):
    # Keep inspect output (including the container environment) out of logs.
    return subprocess.run(args, capture_output=True, check=True, text=True,
                          timeout=15).stdout


def docker(*args):
    return run("docker", "--host", "unix:///var/run/docker.sock", *args)


def local_addresses():
    links = json.loads(run("ip", "-j", "address", "show", "up"))
    return {
        ipaddress.ip_address(addr["local"])
        for link in links for addr in link.get("addr_info", [])
        if "local" in addr and not addr.get("tentative") and not addr.get("dadfailed")
    }


def inspect(kind, name):
    obj, = json.loads(docker(kind, "inspect", "--", name))
    return obj


def recover(project, container="video_api", apply=False):
    api = inspect("container", container)
    labels = api["Config"].get("Labels") or {}
    if labels.get(PROJECT) != project or labels.get(SERVICE) != "api":
        raise ValueError("Unexpected Compose project or service")

    host = api["HostConfig"]
    if host["RestartPolicy"]["Name"] != "unless-stopped":
        return "Skipped: expected the Compose unless-stopped policy"

    state = api["State"]
    networks = api["NetworkSettings"].get("Networks") or {}
    target = host["NetworkMode"]
    if networks and set(networks) != {target}:
        raise ValueError("Unexpected network membership")
    if state["Status"] == "running":
        if networks:
            return "API already connected"
        action = "connect"
    elif state["Status"] in ("created", "exited"):
        # Do not start a service stopped for maintenance or a general crash.
        error = state.get("Error", "").lower()
        if "failed to bind host port" not in error or "cannot assign requested address" not in error:
            return "Skipped: no host-address binding failure"
        action = "start"
    else:
        return "Skipped: container is not ready for recovery"

    bindings = (host.get("PortBindings") or {}).get("8000/tcp") or []
    ips = {ipaddress.ip_address(b["HostIp"]) for b in bindings if b.get("HostIp")}
    if not any(not ip.is_unspecified for ip in ips):
        return "Skipped: no explicit host IP binding"
    if any(ip.is_unspecified for ip in ips) or any(not b.get("HostIp") for b in bindings):
        raise ValueError("Mixed wildcard and explicit bindings")
    if not ips.issubset(local_addresses()):
        return "Waiting for all configured host addresses"

    net = inspect("network", target)
    tags = net.get("Labels") or {}
    if (net["Name"] != target or net["Driver"] != "bridge"
            or tags.get(PROJECT) != project or tags.get(NETWORK) != "video_network"):
        raise ValueError("Unexpected Compose network")

    # Pin both IDs to avoid touching replacements during a Compose deployment.
    if not apply:
        return "Dry run: would " + action + " the API"
    if action == "connect":
        docker("network", "connect", "--alias", "api", net["Id"], api["Id"])
        return "Reconnected the API to its Compose network"
    docker("container", "start", api["Id"])
    return "Retried API start after host-address binding failure"


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--project", required=True, help="expected Compose project label")
    parser.add_argument("--container", default="video_api", help="API name or ID")
    parser.add_argument("--apply", action="store_true", help="perform the proposed repair")
    args = parser.parse_args()
    try:
        print(recover(args.project, args.container, args.apply))
    except (OSError, ValueError, KeyError, TypeError, subprocess.SubprocessError) as exc:
        # Do not echo exception payloads, container details or credentials.
        print("API network check failed ({}). Check Docker, project labels and IP bindings."
              .format(type(exc).__name__), file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
