"""Run with python3 -m unittest discover -s video-downloader/ops."""
import json
import subprocess
import unittest
from unittest.mock import patch

import recover_api_network as recovery


class RecoveryTests(unittest.TestCase):
    def setUp(self):
        self.project = "sample"
        self.net = "sample_video_network"
        self.ips = ["192.0.2.1", "198.51.100.2"]
        self.api = {
            "Id": "container-id",
            "Config": {"Labels": {recovery.PROJECT: self.project, recovery.SERVICE: "api"}},
            "HostConfig": {
                "NetworkMode": self.net,
                "RestartPolicy": {"Name": "unless-stopped"},
                "PortBindings": {"8000/tcp": [
                    {"HostIp": ip, "HostPort": "52052"} for ip in self.ips
                ]},
            },
            "State": {"Status": "running", "Error": ""},
            "NetworkSettings": {"Networks": {}},
        }
        self.network = {
            "Name": self.net, "Id": "network-id", "Driver": "bridge",
            "Labels": {recovery.PROJECT: self.project, recovery.NETWORK: "video_network"},
        }
        self.addresses = [{"local": ip} for ip in self.ips]
        self.changes = []

        def fake_run(*args):
            if args[0] == "ip":
                return json.dumps([{"addr_info": self.addresses}])
            self.assertEqual(args[:3], ("docker", "--host", "unix:///var/run/docker.sock"))
            cmd = args[3:]
            if cmd == ("container", "inspect", "--", "video_api"):
                return json.dumps([self.api])
            if cmd == ("network", "inspect", "--", self.net):
                return json.dumps([self.network])
            self.changes.append(cmd)
            return ""

        runner = patch.object(recovery, "run", side_effect=fake_run)
        self.runner = runner.start()
        self.addCleanup(runner.stop)

    def apply(self):
        return recovery.recover(self.project, apply=True)

    def test_reconnect_after_both_ips_return_then_noop(self):
        self.addresses.pop()
        self.apply()
        self.addresses.append({"local": self.ips[1], "tentative": True})
        self.apply()
        self.assertEqual(self.changes, [])
        self.addresses[-1].pop("tentative")
        self.apply()
        self.api["NetworkSettings"]["Networks"] = {self.net: {"IPAddress": "172.18.0.5"}}
        self.apply()
        self.assertEqual(self.changes, [
            ("network", "connect", "--alias", "api", "network-id", "container-id")
        ])

    def test_dry_run_by_default(self):
        self.assertIn("would connect", recovery.recover(self.project))
        self.assertEqual(self.changes, [])

    def test_bind_error_on_initial_creation_waits_for_address(self):
        self.api["State"] = {
            "Status": "created",
            "Error": "failed to bind host port 198.51.100.2:52052/tcp: cannot assign requested address",
        }
        self.addresses.pop()
        self.apply()
        self.assertEqual(self.changes, [])
        self.addresses.append({"local": self.ips[1]})
        self.apply()
        self.assertEqual(self.changes, [("container", "start", "container-id")])

    def test_mixed_wildcard_and_explicit_bindings_fail_closed(self):
        self.api["HostConfig"]["PortBindings"]["8000/tcp"].append({"HostIp": "0.0.0.0"})
        with self.assertRaises(ValueError):
            self.apply()
        self.assertEqual(self.changes, [])

    def test_connected_but_unhealthy_is_not_restarted(self):
        self.api["State"]["Health"] = {"Status": "unhealthy"}
        self.api["NetworkSettings"]["Networks"] = {self.net: {}}
        self.apply()
        self.assertEqual(self.changes, [])

    def test_start_only_for_recorded_bind_failure(self):
        self.api["State"] = {
            "Status": "exited",
            "Error": "failed to bind host port 192.0.2.1:52052/tcp: cannot assign requested address",
        }
        self.apply()
        self.assertEqual(self.changes, [("container", "start", "container-id")])

    def test_respect_manual_stop_crash_and_port_conflict(self):
        for status, error in [("created", ""), ("exited", ""), ("paused", ""),
                              ("restarting", ""), ("exited", "database offline"),
                              ("exited", "failed to bind host port: address already in use")]:
            self.api["State"] = {"Status": status, "Error": error}
            self.apply()
        self.assertEqual(self.changes, [])

    def test_no_changes_to_unrelated_deployments(self):
        for obj, key, value in [
            (self.api["Config"]["Labels"], recovery.SERVICE, "worker"),
            (self.api["Config"]["Labels"], recovery.PROJECT, "another"),
            (self.network["Labels"], recovery.PROJECT, "another"),
            (self.network["Labels"], recovery.NETWORK, "default"),
            (self.network, "Driver", "overlay"),
            (self.api["NetworkSettings"], "Networks", {"other": {}}),
        ]:
            with self.subTest(key=key), patch.dict(obj, {key: value}), self.assertRaises(ValueError):
                self.apply()
        self.assertEqual(self.changes, [])

    def test_no_explicit_ip_or_no_restart_policy(self):
        with patch.dict(self.api["HostConfig"]["RestartPolicy"], Name="no"):
            self.apply()
        for ip in ["", "0.0.0.0", "::"]:
            self.api["HostConfig"]["PortBindings"]["8000/tcp"] = [{"HostIp": ip}]
            self.apply()
        self.assertEqual(self.changes, [])

    def test_docker_unavailable_never_falls_back_to_compose_up(self):
        self.runner.side_effect = subprocess.CalledProcessError(1, "docker")
        with self.assertRaises(subprocess.CalledProcessError):
            self.apply()
        self.assertEqual(self.runner.call_count, 1)
        self.assertEqual(self.changes, [])


if __name__ == "__main__":
    unittest.main()
