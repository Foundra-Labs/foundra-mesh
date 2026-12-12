# Deploy ciphertext relays

A Mesh route can use an ordinary HTTPS file server. This guide deploys both A and B that way. To use a [Syncthing peer](../docs/peers.md) for B, follow only the A deployment steps and give the reader its local peer directory in the B slot.

The [operator guide](../PRIVATE-STREAM.md) covers provisioning and recovery. Run Mesh commands from a built checkout. The examples use `/private/source` and `/private/reader` on their respective machines. Replace every `.example` host with a DNS name you control. Use distinct hosting, DNS administration and upload identities for independent recovery.

## Prepare each HTTPS host

Install Caddy 2.11.9, OpenSSH and rsync. Configure each hostname's DNS A record and allow TCP 80 and 443 for certificate issuance and HTTPS. Allow the source to reach SSH. The [uploader](push.mjs) expects an existing restricted `poe` account on port 22. Give it write access to the dedicated object directory. Caddy needs group read access. On a fresh host with a `caddy` service group, run these commands as administrator.

```sh
install -d -o root -g root -m 0755 /srv/poe
install -d -o poe -g caddy -m 2750 /srv/poe/objects
```

Copy [Caddyfile](Caddyfile) to `/etc/caddy/Caddyfile` on the dedicated host. Set `RELAY_HOST` in the service environment to the bare DNS name, for example `relay-a.example` on A and `relay-b.example` on B. Validate using that same name. On a systemd host with the Caddy service installed, start or restart the configured service.

```sh
RELAY_HOST=relay-a.example caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile
systemctl restart caddy
```

The template binds IPv4 and uses automatic HTTPS. It disables the admin API and HTTP redirects. Only GET and HEAD for a single 64-character lowercase hexadecimal filename reach the file server. The root path returns 404. Directory browsing and request logging are off. Limit write access to the trusted upload job because Caddy can follow symlinks. Relays can observe client addresses, timing, names and object counts. They need only the exported ciphertext files. Keep trust files, role directories, databases and signing keys on the endpoints.

## Publish and transfer

Start a separate long-running publisher per route on the source. Each publisher materializes files on a local filesystem supporting hard links. Use new, dedicated directories writable only by the publisher. Run the two commands in separate terminals or services.

```sh
node stream.mjs publish /private/source a /private/export-a
node stream.mjs publish /private/source b /private/export-b
```

For a single pass replace `publish` with `mirror`. Watch for `publication_blocked`. Publishers recreate missing files from retained outbox rows and stop on a conflicting file until it is reviewed.

Install Node.js 24, rsync and OpenSSH on the source. For each job provide a separate `known_hosts` file containing the destination's host key verified through its operator on an independent channel. Use simple absolute paths. Run each job with its own noninteractive SSH identity, for example through a dedicated local agent with that identity loaded. The uploader ignores SSH config files and global host pins, disables agent forwarding and rejects unrecognized or changed host keys.

```sh
node deploy/push.mjs /private/export-a relay-a.example /private/pins-a
node deploy/push.mjs /private/export-b relay-b.example /private/pins-b
```

Run each as a separate timer after a successful initial transfer. For example, schedule the next run 60 seconds after the previous run finishes. A broken A transfer should leave the B job running. Each pass takes a snapshot of local names, copies missing objects with mode 0640 and checks that snapshot by rsync checksum and permissions. The remote setgid directory passes the Caddy group to uploaded files. Existing differences produce an error for review. `verified` counts the snapshot entries checked by the remote rsync peer. Authenticity and delivery are checked at the reader.

## Verify the secondary path

With both publishers running, queue a heartbeat on the source and wait for the upload jobs. Use a reader already caught up to the preceding position. Pause any existing reader worker for this single-step drill.

```sh
node stream.mjs pulse /private/source
```

On the reader, disable A with a dash. Check that the result reports `route` equal to `b`, the expected position and `status` equal to `heartbeat`. Then start the normal follower with the original route order.

```sh
node stream.mjs receive /private/reader - https://relay-b.example
node stream.mjs follow /private/reader https://relay-a.example https://relay-b.example
```

Compare [source and reader checkpoint tags](../PRIVATE-STREAM.md#send-a-signed-receipt-by-hand) over a separate authenticated channel when both are at the same position. If no verified frame arrives, inspect the publisher and transfer status on each route. An empty export can produce a successful upload report with a count of zero.

## Retention and recovery

The uploader only adds missing objects. Agree on how long to keep objects and backups with each operator. Cover the maximum offline period and time needed to restore the reader. Active publishers can repopulate deleted objects from retained outbox rows. Coordinate source retirement and remote cleanup separately, and verify the authoritative reader's progress before removing its recovery path. The optional local pilot's acknowledgement describes its own reader.
