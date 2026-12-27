# Recover the API after a late network start

This optional host check is for Linux installations that publish the API on
**specific host IPs**, for example `192.0.2.10:52052:8000`. The stock Compose
files use a wildcard binding and need no changes for this check.

If the host loses an address during Docker startup, the daemon can log
`failed to bind host port ... cannot assign requested address`. The API may
fail to start, or subsequently run with no network endpoint, no published
port and no DNS resolution for `db`. In the latter case a health check may
return 503 even after the host address comes back.

## Check once

Run these commands from this directory on the Docker host. The helper needs
Python 3.8+, iproute2, the Docker CLI and permission to use the local Docker
socket. It runs outside the application containers. Keep the Docker socket
private to the host.

```sh
sudo docker inspect -f '{{.State.Status}} {{json .NetworkSettings.Networks}}' video_api
sudo docker inspect -f '{{index .Config.Labels "com.docker.compose.project"}}' video_api
```

Set `project` to the exact project label printed above. Review the dry run
before opting in.

```sh
project=example
sudo python3 -I recover_api_network.py --project "$project"
sudo python3 -I recover_api_network.py --project "$project" --apply
sudo docker inspect -f '{{.State.Health.Status}} {{json .NetworkSettings.Ports}}' video_api
```

The check waits for every configured API IP and validates the Compose
project, service, network and restart policy. For an isolated running API
it reconnects the original bridge with alias `api`. For a created or exited
API it retries start only when Docker recorded the specific host-address
binding error. A later check can reconnect a missing endpoint after start.
A normal manual stop, a port conflict, an unrelated network or an attached
but unhealthy container does not trigger a restart.

The helper leaves application data, jobs, published ports and volumes alone.
It cannot supply a missing DHCP lease, repair a deleted network or resume an
interrupted media transfer. Check the NAS address reservation if it keeps
waiting. Investigate the database and logs separately if the API is attached
but still unhealthy. Do not widen the bind address to work around a slow NIC.

## Optional systemd timer

Review the code before installing it with Docker privileges. The timer uses
the standard `video_api` container name. Use the same project label as above.
If the NAS does not support custom systemd units, use its host scheduler to
run the one-shot command instead.

```sh
sudo install -d -m 0755 /usr/local/lib/webvideo2nas
sudo install -m 0644 recover_api_network.py /usr/local/lib/webvideo2nas/
sudo install -m 0644 webvideo2nas-recover@.service webvideo2nas-recover@.timer /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now "webvideo2nas-recover@$project.timer"
sudo systemctl list-timers "webvideo2nas-recover@$project.timer"
sudo journalctl -u "webvideo2nas-recover@$project.service" -n 10
```

The first check is scheduled 90 seconds after boot and runs immediately if
that time has passed. It checks again about a minute after each run. To
stop automatic recovery, including before intentionally isolating the API,
run `sudo systemctl disable --now "webvideo2nas-recover@$project.timer"`.
This leaves the application and its network untouched.

## Tests

Run `python3 -m unittest discover -s video-downloader/ops` from the repository
root. The unit tests use simulated Docker and network state and need no
running daemon.
