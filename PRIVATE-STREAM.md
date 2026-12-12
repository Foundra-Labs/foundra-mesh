# Operating Foundra Mesh

A developer completes an SDK trial. The issuer signs a receipt and the source encrypts two copies. A single reader can redeem the receipt from either route. Only this reader writes awards. The operator can change the transport without changing the issuer, the reader's keys or the award database.

```mermaid
flowchart LR
  subgraph trusted["Issuer and source"]
    I["Sign an observed completion"] --> S["Verify, pad, encrypt and sign each copy"]
    S --> O[("SQLite outbox")]
  end
  O -->|A| A["HTTPS relay"]
  O -->|B| B["Syncthing peer or second HTTPS relay"]
  O -->|export B| D["Removable media"]
  subgraph reader["Reader"]
    R["Verify both signatures and decrypt"] --> L["Lean admission and redemption"]
    L --> W[("Award ledger and ledger checkpoint")]
    W --> C[("Reader cursor")]
  end
  A --> R
  B --> R
  D --> R
```

For continuous operation, see [live monitoring and rollout](docs/operations.md), [offline health checks](docs/health.md), [systemd services](deploy/systemd/README.md) and [restore instructions](docs/recovery.md).

## Build and rehearse

Run the examples in Bash from the repository root. Start with the [build prerequisites](README.md#run-a-three-peer-demo). The core uses Node.js 24.22.3 with OpenSSL 3.5 and built-in SQLite, Lean 4.36.0 with Lake, and age and age-keygen 1.4.0. The pilot and two-relay demo use Caddy 2.11.9. The peer demo uses Python 3.10+ and Syncthing 2.2.0.

On Linux x86-64 the optional installer checks pinned release hashes and installs age, age-keygen, Caddy and Syncthing in a dedicated directory. Add the same directory to `PATH` in each terminal you use.

```sh
python3 scripts/install-tools.py "$PWD/.mesh-bin"
export PATH="$PWD/.mesh-bin:$PATH"
```

Build the single `meshPolicy` executable, replay the proofs and run the local checks. The HTTPS test uses OpenSSL 3 and a temporary certificate.

```sh
python3 scripts/check-proofs.py
node doctor.mjs runtime
node --test
node stream-demo.mjs
python3 scripts/mesh-demo.py
```

The two-relay demo stops A, then B. Look for three awards and three matching checkpoints after primary, secondary and offline delivery. In the peer demo the origin goes offline before the reader starts. The intermediate Syncthing peer carries ciphertext between them. Both exercises use temporary state on one machine. For independently operated paths, see [HTTPS relays](deploy/README.md) and [persistent peers](docs/peers.md).

## Send a signed receipt by hand

Use one Bash session for these blocks. This rehearsal creates a new issuer and a stream with fresh keys under a temporary directory. The context and event files are synthetic. For a live integration, use encrypted storage and pass events directly from the issuer process.

```sh
umask 077
set -o pipefail
mesh_dir=$(mktemp -d)
mesh_source="$mesh_dir/stream/source"
mesh_reader="$mesh_dir/stream/reader"
node --input-type=module > "$mesh_dir/context.json" <<'NODE'
import { hash } from 'node:crypto';
console.log(JSON.stringify({
  issuerId: 'demo-issuer', keyId: 'demo-key', campaign: 'sdk-trial',
  audience: 'trial-writer', policyDigest: hash('sha256', 'Demo policy v1')
}));
NODE
node issuer.mjs init "$mesh_dir/issuer" "$mesh_dir/context.json"
node stream.mjs init "$mesh_dir/stream" "$mesh_dir/issuer/trust.json"
```

Use a lowercase SHA-256 hex digest of the agreed policy bytes for `policyDigest`. Authenticate the generated `trust.json` independently when provisioning a different machine. The issuer keeps `issuer.pem`. The source needs the public trust configuration, a public hybrid age recipient, frame signing keys and the routing secret. The reader holds the age identity, pinned frame verification keys, routing secret, issuer trust and SQLite state.

Create one event representing the issuer's observation. Keep the same event ID, subject, timestamps and evidence digest on retries. Each identifier accepts 1–128 ASCII letters, digits, underscores or hyphens. Use campaign-specific opaque subjects. The evidence digest covers the issuer's observation, and the validity window uses Unix seconds.

```sh
node --input-type=module > "$mesh_dir/event.json" <<'NODE'
import { hash, randomUUID } from 'node:crypto';
const issuedAt = Math.floor(Date.now() / 1000);
console.log(JSON.stringify({
  eventId: randomUUID(), subject: randomUUID(),
  evidenceDigest: hash('sha256', 'Synthetic SDK trial completion'),
  issuedAt, expiresAt: issuedAt + 3600
}));
NODE
node issuer.mjs sign "$mesh_dir/issuer" < "$mesh_dir/event.json" |
  node stream.mjs send "$mesh_source"
node stream.mjs mirror "$mesh_source" a "$mesh_dir/export-a"
node stream.mjs mirror "$mesh_source" b "$mesh_dir/export-b"
```

`queued` means the source committed both ciphertexts, the keyed deduplication tag and its cursor to SQLite. Each `mirror` writes that route's retained objects into its own local export. An exact retry of the signed envelope returns `already_queued` and its original position. Confirm replication separately.

Read position 1 via A. Then publish a heartbeat at position 2 and give the reader a missing A directory. It should report `route` equal to `b` and `status` equal to `heartbeat`. The final `cmp` exits successfully and prints nothing when both checkpoints agree.

```sh
node stream.mjs receive "$mesh_reader" "$mesh_dir/export-a" "$mesh_dir/export-b"
node stream.mjs pulse "$mesh_source"
node stream.mjs mirror "$mesh_source" b "$mesh_dir/export-b"
node stream.mjs receive "$mesh_reader" "$mesh_dir/missing-a" "$mesh_dir/export-b"
node stream.mjs checkpoint "$mesh_source" > "$mesh_dir/source.bin"
node stream.mjs checkpoint "$mesh_reader" > "$mesh_dir/reader.bin"
cmp "$mesh_dir/source.bin" "$mesh_dir/reader.bin"
```

The rehearsal leaves the keys and synthetic files under `$mesh_dir`. Treat any retained copies of that directory as private.

## Operate separate endpoints

Provision the roles on a trusted machine, then transfer each directory securely to its owner. Keep the source beside the issuer when receipt plaintext must stay on that device. Run a publisher for each route, then transfer each local export through its own transport. For example, use [Caddy for A](deploy/README.md) and [Syncthing for B](docs/peers.md). Give intermediaries only the export for their route. Use separate operators, administration and network paths where feasible.

On the reader, supply A and B in their original slots. Each `receive` consumes at most one position. `follow` repeats until SIGINT or SIGTERM. For example, with a deployed A and a local copy of B on the reader, use the following command with your own endpoint and path.

```sh
node stream.mjs follow /private/reader https://relay-a.example "$HOME/mesh-route-b/objects"
```

Each HTTP attempt has a three-second timeout. Use HTTPS or loopback HTTP for testing. Redirects and content encoding are rejected. If A is missing, slow or fails signature verification, the reader tries B for the same position. A local key, ledger or policy error requires attention at the endpoint. If the network is unavailable, carry a copy of the B export to the reader. Disable A with `-` and read one pending slot at a time.

```sh
node stream.mjs receive /private/reader - /mnt/carrier/export-b
```

| Observation | Interpretation and response |
| --- | --- |
| `awarded` or `retry` | A new claim committed, or an authenticated exact retry matched an existing award. Count the local ledger row once. |
| `expired`, `event_already_awarded` or `subject_already_awarded` | The reader consumed the slot and declined a new award. Inspect issuer timing and identifiers. |
| `heartbeat` | The empty slot advanced the reader. Heartbeats can support a regular cadence when scheduled by the issuer. |
| `No verified next frame. Cursor held.` | Check whether the source has advanced. Compare the correct export and route, and look for a missing position. An idle source and a withheld tail can look identical. |
| `reader_blocked` or a ledger mismatch | Check clock, keys, trust and the paired reader databases. Resolve the local failure before retrying. |
| `route_degraded` or `route_responsive` | Inspect the transport. While A is degraded a continuous follower prefers B for up to 30 seconds, with immediate fallback to A when B has no verified frame. |
| `publication_blocked` | Check the export and disk. Recover missing copies from the retained outbox. Review conflicting files before retrying. |

## Optional continuous pilot

For a local trial on Linux, start a supervisor in the foreground. Use a fresh, short path on encrypted storage with an existing parent. The first run provisions keys. Later starts reopen the same private state. The pilot uses a local control socket, two loopback Caddy instances, independent publishers and one reader, all under one account.

```sh
mkdir -p "$HOME/.local/share"
node pilot.mjs start "$HOME/.local/share/foundra-pilot"
```

From a second terminal in the repository, queue a synthetic event and check status after the publishers have run.

```sh
pilot_dir="$HOME/.local/share/foundra-pilot"
node pilot.mjs sample "$pilot_dir"
node pilot.mjs status "$pilot_dir"
```

Compare `queuedThrough`, `readThrough`, `ledgerThrough` and both routes' `publishedThrough`. Look for `checkpointsMatch` and inspect `lastDelivery` and `awards` to distinguish redemption from delivery. `node pilot.mjs submit "$pilot_dir" < event.json` accepts the five event fields shown above. Restrict signer access to authorized issuer software. The pilot can queue submissions while stopped.

### Rotation and retention

The pilot rotates by default after 1,000 frames and previews retention of the latest 1,000 frames. Heartbeats count. Use these commands from the second terminal to prepare fresh frame keys and change the schedule.

```sh
node pilot.mjs rotate "$pilot_dir"
node pilot.mjs configure "$pilot_dir" --rotate-every 500 --keep 2000 --retention preview
node pilot.mjs retention "$pilot_dir"
```

Rotation installs a new hybrid recipient, age identity and both frame signing key pairs. The issuer key and routing secret persist. Prior keys remain available for the backlog. If activation fails, new writes pause until paired provisioning completes. Repair storage and rerun `rotate` on the same state. A standalone `stream.mjs init` starts with manual provisioning. Scheduled rotation requires both role directories on a trusted controller and secure distribution of updated keys to separated endpoints.

The retention preview gives an inclusive cutoff. It is zero unless source, reader and ledger agree on both position and digest and the keep window is positive. The pilot can acknowledge only its own reader. For a remote reader keep automated local retirement disabled.

**Enabling deletion is irreversible from the local outbox.** To opt in after reviewing backups, set `node pilot.mjs configure "$pilot_dir" --keep 2000 --retention apply`. Every five seconds the running supervisor can retire up to 32 positions. It checks and removes matching local export files and clears ciphertext in the outbox. A conflict interrupts the batch. Monitor `retentionBlocked` and `policy.retiredThrough`. Set `--retention preview` to pause deletion. Deduplication tags, positions, keys, award records, snapshots and remote copies have separate lifetimes.

Stop with Ctrl-C in the first terminal or run `node pilot.mjs stop "$pilot_dir"` in the second.

## Privacy, recovery and proof limits

Each padded frame holds a position, predecessor digest, 32 random bytes, length and up to 64 KiB of receipt data. SHA-256 over that frame gives its private chain digest. The source encrypts it independently for each route with age hybrid X25519 and ML-KEM-768. Both Ed25519 and ML-DSA-65 signatures cover the domain tag, route-specific object name and ciphertext. HMAC-SHA-256 derives the names from a shared secret, route and position. Under the pinned versions each exported object is 70,660 bytes. The inner issuer signature remains classical Ed25519.

Operators can observe addresses, timing, object counts and retries. Matching traffic patterns may link the routes. The reader stores plaintext award identifiers. Compromise of a reader key can expose retained frames from its generation. Keep endpoint data and backups encrypted, minimize logs and protect the issuer's event-to-subject mapping.

Compare 32-byte checkpoint tags over a separate authenticated channel at the same position. Each endpoint can compute the HMAC over the position and private chain digest. Agreement checks history under the hash and endpoint trust assumptions. An award outcome requires separate confirmation. A malicious source can sign divergent histories. If every path withholds an update, delivery can stall indefinitely.

Keep one authoritative award writer. Back up quiescent role directories together, including key generations, the reader cursor, award database and SQLite sidecars. The ledger commits its checkpoint with each terminal decision, then the reader saves its own cursor. A crash between commits can leave the ledger one exact frame ahead. Retry the same frame through either path, even after expiry, to recover an existing award. A mismatched ledger blocks progress. After restoring an older snapshot compare an independently retained checkpoint before accepting new writes. A retired prefix requires a backup current enough to resume.

[PrivateStream.lean](PrivateStream.lean) proves admission, recovery from failed candidates, safe checkpoint transitions and retention arithmetic. [ProofOfEngagement.lean](ProofOfEngagement.lean) covers redemption, uniqueness rules and authenticated exact replay. The executable uses signature results and decrypted receipt data supplied by Node. Proofs assume correct cryptography, a faithful link between frame and receipt, a trusted clock and context, and a durable, consistent ledger. They establish model properties. [Runtime tests](test/stream.test.mjs) exercise SIGKILL recovery, withheld or corrupted copies, ledger replacement and concurrent reads. An issuer's signature authenticates its assertion. Correct observation of a real completion remains the issuer's responsibility.

### Optional local Receipt Anchor check

Build [Foundra Receipt Anchor at 52e7287](https://github.com/Foundra-Labs/receipt_anchor/tree/52e7287808c29b991e78164862a55f814262e755) in a sibling checkout with `npm ci --ignore-scripts` and `npm run build`. From Mesh, run the following check.

```sh
node stream-demo.mjs --anchor ../receipt_anchor
```

LiteSVM runs the program locally and checks the sealed hash of the final opaque checkpoint. Public anchoring would expose the publisher, timing and commitment. Delivery, offline recovery and redemption run independently of the chain.
