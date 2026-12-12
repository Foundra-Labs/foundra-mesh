# Run Mesh workers with systemd

Use two hosts for a standalone stream. The source runs one [publisher](foundra-mesh-publish@.service) per route. A separate reader runs one [follower](foundra-mesh-follow.service) against both routes. Keep a single authoritative award ledger. Leave the paired pilot stopped for this stream.

## Prepare the hosts

Use Linux x86-64 with systemd, a synchronized clock and encrypted local storage supporting SQLite locking and hard links. Run the administrative commands below as root on the indicated host.

1. Deploy the same [built checkout](../../README.md#run-a-three-peer-demo) at `/opt/foundra-mesh` on both hosts. Make the code and binaries root-owned, readable by the service accounts and writable only by administrators. Include `.lake/build/bin/meshPolicy` from Lean 4.36.0, Node.js 24.22.3 at `/usr/local/bin/node`, and age and age-keygen 1.4.0 in `/opt/foundra-mesh/.mesh-bin`. The units use `/usr/bin/env` and `/usr/bin/test`. They cannot access tools under a home directory.
2. Create only the account for the local role. Use a dedicated system user and matching group with login disabled. For example, on the source run `useradd --system --user-group --no-create-home --shell /usr/sbin/nologin mesh-source`. On the reader use `mesh-reader` instead.
3. [Provision both roles together](../../docs/peers.md#1-provision-the-endpoints) once on a trusted machine. Transfer each complete, stopped role directory through a confidential, authenticated channel to the path below. The target directory itself should contain `stream.sqlite`. Keep the issuer private key with the issuer.

| Host | User and group | Provisioned directory | Additional state |
| --- | --- | --- | --- |
| Source | `mesh-source` | `/var/lib/foundra-mesh-source` | systemd creates `/var/lib/foundra-mesh-export-a` and `/var/lib/foundra-mesh-export-b` |
| Reader | `mesh-reader` | `/var/lib/foundra-mesh-reader` | `awards.sqlite` travels inside the reader directory |

Give the local service account ownership of its entire role, with mode 0700 on directories and no group or other permissions on files. Preserve keys, databases and sidecars together. The services never initialize a stream. The publisher runs without network access and writes ciphertext to its local export. Set up [independent transfers](../README.md#publish-and-transfer) separately, using these export paths. Only the export contents should reach a relay. Run the issuer's `stream.mjs send` step as `mesh-source` with the source path above.

## Validate before startup

From `/opt/foundra-mesh`, check both unit definitions. This checks systemd syntax and dependencies without starting the services.

```sh
systemd-analyze verify --instance=a deploy/systemd/foundra-mesh-publish@.service deploy/systemd/foundra-mesh-follow.service
systemd-analyze verify --instance=b deploy/systemd/foundra-mesh-publish@.service
```

Set the same tool path in each administrative shell. Run the corresponding offline check only while all processes using that role are stopped, including submissions and status checks. Verify `ready` on each newly provisioned host.

```sh
mesh_path=/opt/foundra-mesh/.mesh-bin:/usr/local/bin:/usr/bin:/bin
# Source host
runuser -u mesh-source -- /usr/bin/env PATH="$mesh_path" node /opt/foundra-mesh/doctor.mjs source /var/lib/foundra-mesh-source
# Reader host
runuser -u mesh-reader -- /usr/bin/env PATH="$mesh_path" node /opt/foundra-mesh/doctor.mjs reader /var/lib/foundra-mesh-reader
```

## Enable the publishers on the source

```sh
install -m 0644 /opt/foundra-mesh/deploy/systemd/foundra-mesh-publish@.service /etc/systemd/system/
systemctl daemon-reload
systemctl enable --now foundra-mesh-publish@a.service foundra-mesh-publish@b.service
```

The only supported instance names are `a` and `b`. Each instance can write the shared source state and its own export. Both need access to the routing key and the SQLite outbox. The service hides the frame signing keys and rotation directory from publishers.

## Enable the follower on the reader

Create `/etc/foundra-mesh/reader.env` as a root-owned file with mode 0600 under a root-owned directory. Replace both example hosts with the matching HTTPS relay addresses before starting the service. Give this file only these two settings. Use plain URLs without credentials, query strings or fragments.

```ini
MESH_ROUTE_A=https://relay-a.example
MESH_ROUTE_B=https://relay-b.example
```

For a [peer copy](../../docs/peers.md), use an absolute path such as `/srv/mesh-route-b/objects` in the corresponding slot. Make it readable by `mesh-reader` and keep it outside home and temporary directories. Use `-` for a disabled slot. Restart the follower after changing this file.

```sh
install -m 0644 /opt/foundra-mesh/deploy/systemd/foundra-mesh-follow.service /etc/systemd/system/
systemctl daemon-reload
systemctl enable --now foundra-mesh-follow.service
```

## Monitor and stop

Check live positions and free space using the same `mesh_path` value as above. If you set `MESH_MIN_FREE_BYTES` on submissions, pass the same value to the source status command. Run each block on its own host.

```sh
# Source host
runuser -u mesh-source -- /usr/bin/env PATH="$mesh_path" node /opt/foundra-mesh/status.mjs source /var/lib/foundra-mesh-source
journalctl -u foundra-mesh-publish@a.service -u foundra-mesh-publish@b.service -n 30

# Reader host
runuser -u mesh-reader -- /usr/bin/env PATH="$mesh_path" node /opt/foundra-mesh/status.mjs reader /var/lib/foundra-mesh-reader
journalctl -u foundra-mesh-follow.service -n 30
```

systemd restarts a failed process after five seconds. Workers retry many errors internally. Check for `publication_blocked` and `reader_blocked`, monitor transfers and investigate a widening gap between `queuedThrough` and `readThrough` even when units are active. For a delivery check, queue a heartbeat with `stream.mjs pulse` as the source account. Confirm the reader reports `heartbeat` at that position and [compare checkpoint tags](../../PRIVATE-STREAM.md#send-a-signed-receipt-by-hand) privately while both ends are caught up.

Before maintenance, pause submissions and transfers. Stop the local workers with the corresponding command.

```sh
# Source host
systemctl stop foundra-mesh-publish@a.service foundra-mesh-publish@b.service
# Reader host
systemctl stop foundra-mesh-follow.service
```

systemd sends SIGTERM to the worker first, allowing it to finish current work and exit. After 60 seconds it can terminate remaining processes. Wait for shutdown before offline checks or backups. After an unexpected stop preserve SQLite journals and follow the [recovery guidance](../../PRIVATE-STREAM.md#privacy-recovery-and-proof-limits). A reader reporting `retry_required` needs the same next frame available for replay. Resume with `systemctl start` on the same units.
