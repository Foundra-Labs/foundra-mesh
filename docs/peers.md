# Forward encrypted receipts with Syncthing

Use three Linux devices with overlapping uptime. The origin needs to reach the middle device once. The middle device can then deliver to the reader while the origin is offline. No device needs a public web server. Direct peers still need network paths to each other.

For a disposable rehearsal, follow the [quickstart](../README.md) and run `python3 scripts/mesh-demo.py`. It uses isolated Syncthing homes, explicit addresses on loopback, no GUI, no public discovery and no public relays. The steps below are for a persistent setup.

## 1. Provision the endpoints

Build Mesh on the origin and reader. Use a trusted machine to initialize keys, with the checkout as the current directory. This example keeps the issuer with the source and uses a synthetic policy. Replace the context and policy digest before provisioning a real stream.

```sh
umask 077
base="$HOME/.local/state/foundra-mesh"
mkdir -p "$base"
node -e '
  const { hash } = require("node:crypto")
  console.log(JSON.stringify({
    issuerId: "demo-issuer", keyId: "demo-v1", campaign: "sdk-trial",
    audience: "local-ledger", policyDigest: hash("sha256", "Synthetic SDK policy v1")
  }))
' > "$base/context.json"
node issuer.mjs init "$base/issuer" "$base/context.json"
node stream.mjs init "$base/private" "$base/issuer/trust.json"
```

Use fresh directories. Do not rerun initialization to recover an existing stream.

- Keep `issuer/` with the issuer and `private/source/` with the origin.
- Move the entire newly provisioned `private/reader/` to the reader device through an authenticated, confidential channel before sending. Keep the same relative layout under `$HOME/.local/state/foundra-mesh`. Protect the provisioning machine and any backups. Use only one active reader ledger.
- Give the middle device **no Mesh role directory**. Its own Syncthing device credentials stay on that machine.

A separate issuer can deliver signed receipts to the source via a private local pipe or authenticated confidential channel. The receipt is plaintext until Mesh seals it.

## 2. Share a dedicated folder

Install Syncthing 2.2.0 on each device. Run the local Mesh and Syncthing processes as the same unprivileged OS user on each endpoint for this example. Create an empty, owner-only folder on all three devices.

```sh
umask 077
mkdir -p "$HOME/mesh-route-b"
```

In the local Syncthing GUI, pair only the neighbors below. Compare their device IDs over a separate authenticated channel. Use one new folder ID for this stream on all three devices, for example `mesh-b-trial-01`. Set the local folder path to the absolute path of `$HOME/mesh-route-b`. Share it only with the listed devices.

| Device | Folder type | Shared with |
| --- | --- | --- |
| Origin | Send Only | Middle |
| Middle | Receive Only | Origin and reader |
| Reader | Receive Only | Middle |

A receive-only folder forwards changes it received from its peers. Local edits on that device do not become new upstream content. Keep file versioning and any backup policy consistent with your retention needs. Syncthing can propagate deletions. It is not an independent backup.

Keep the GUI local. For a private network with stable addresses, give neighbors explicit addresses such as `tcp://192.0.2.10:22000` using the real peer IP. Disable global and local discovery, public relays and NAT traversal when direct connections work. Check that each pair connects. These settings may affect unrelated folders, so use a dedicated Syncthing instance if needed. See [Syncthing’s configuration guide](https://docs.syncthing.net/users/config.html) and [folder types](https://docs.syncthing.net/users/foldertypes.html).

**Only share the export parent.** Mesh writes `mesh-route-b/objects/` and Syncthing manages its own `.stfolder` marker in the parent. Never share the repository, issuer, private state, database, backups or home directory.

## 3. Send and verify one receipt

Run these commands at the origin from the project checkout. Use Bash with pipeline failure checking. The example generates random identifiers and a one-hour validity window.

```bash
set -o pipefail
base="$HOME/.local/state/foundra-mesh"
node -e '
  const { hash, randomUUID } = require("node:crypto")
  const issuedAt = Math.floor(Date.now() / 1000)
  console.log(JSON.stringify({
    eventId: randomUUID(), subject: randomUUID(), issuedAt, expiresAt: issuedAt + 3600,
    evidenceDigest: hash("sha256", "Synthetic completion")
  }))
' | node issuer.mjs sign "$base/issuer" | node stream.mjs send "$base/private/source"
node stream.mjs mirror "$base/private/source" b "$HOME/mesh-route-b/objects"
```

Wait until the middle reports an up-to-date folder. To rehearse store-and-forward, keep the reader disconnected until then, stop Syncthing on the origin, then connect the reader to the middle. On the reader, wait for sync and run the command below. The dash disables A.

```sh
base="$HOME/.local/state/foundra-mesh"
node stream.mjs receive "$base/private/reader" - "$HOME/mesh-route-b/objects"
```

A new stream should report `{"position":1,"route":"b","status":"awarded"}`. If no verified frame is available, check both folder IDs, the selected route, the object folder path and peer sync state. Retrying is safe. A valid but expired receipt consumes a slot without an award. Compare the [endpoint checkpoints](../PRIVATE-STREAM.md) privately at the same position.

## 4. Keep the stream running

Use `publish` on the origin and `follow` on the reader in separate supervised processes. They run until interrupted. Keep submitting signed events with `send`. Each command below assumes `base` is set as above on that device.

```sh
# Origin
node stream.mjs publish "$base/private/source" b "$HOME/mesh-route-b/objects"

# Reader
node stream.mjs follow "$base/private/reader" - "$HOME/mesh-route-b/objects"
```

For independent failover, publish route A from the same outbox to a [separate HTTPS mirror](../deploy/README.md) or a second folder on an independent delivery path. Replace the dash in the reader command with that endpoint. Files from B will fail authentication in the A slot. A disk copy of B can replace B directly.

This split setup keeps keys fixed and the encrypted outbox grows with each event. Plan for about 141 kB of ciphertext per event in the source database plus indexes, local exports and replicas. Monitor space. For built-in rotation and retention with both roles on one trusted host, see the [pilot](../PRIVATE-STREAM.md).
