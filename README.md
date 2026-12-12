# Foundra Mesh

**v0.3.0-alpha.1** · [Release checks](docs/verify-release.md) · [Upgrade and rollback](docs/upgrade.md) · [Operations](docs/operations.md) · [Lean proofs](docs/proofs.md)

**Deliver signed receipts even when the sender and reader are never online together.** A source encrypts each receipt before it leaves the device. An intermediate peer stores and forwards the encrypted file without a Mesh decryption key. The reader verifies the next frame and records the result locally.

The first supported stream is a Foundra Proof of Engagement SDK trial completion. Mesh can operate without a hosted broker, cloud account, public blockchain or AI service. This [MIT-licensed](LICENSE) alpha targets controlled deployments with a single trusted source and one authoritative reader. Start with synthetic data. Review the [deployment qualification checklist](docs/operations.md#qualify-a-deployment) before using sensitive receipts.

**Sensitive deployments remain on hold.** Complete the [independent security review](docs/independent-review.md) and [multi-host qualification](docs/multi-host.md) for the intended release and environment first.

## Run a three-peer demo

On Linux x86-64, start with Git, [Node.js 24.22.3](https://nodejs.org/dist/v24.22.3/), Python 3.10+, [Elan](https://github.com/leanprover/elan) and a C toolchain. Elan reads the pinned Lean 4.36.0 toolchain. No npm packages or Python packages are required.

```sh
git clone --branch v0.3.0-alpha.1 https://github.com/Foundra-Labs/foundra-mesh.git
cd foundra-mesh
python3 scripts/install-tools.py "$PWD/.mesh-bin"
export PATH="$PWD/.mesh-bin:$PATH"
lake build
python3 scripts/mesh-demo.py
```

The installer checks SHA-256 hashes before installing age 1.4.0, Syncthing 2.2.0 and Caddy 2.11.9. Skip it if those versions are already on your path. Caddy is only needed for the HTTP demo, pilot and full test suite. Downloads require a network connection. Both demos run on loopback after setup.

```text
Three loopback peers verified identical ciphertext at both hops.
Origin offline before reader startup. One receipt awarded. Checkpoints match.
```

The demo creates fresh issuer, transport and device keys in a temporary directory. It waits for the middle peer to store the object, stops the origin, starts the reader and checks the delivery and both 32-byte checkpoints. It removes the temporary state on normal exit. The three processes run on one machine for this rehearsal.

## How a receipt travels

```text
issuer ──signed receipt──► source ──► SQLite outbox of encrypted frames
                                         ├─ A ─► HTTPS mirror ───────────┐
                                         └─ B ─► Syncthing peer or disk ┤
                                                                        ▼
                                                        reader ──► local award ledger
```

1. The issuer signs an event with Ed25519. The source checks the pinned issuer, signature, campaign, audience, policy and validity window using the executable Lean policy.
2. The source adds a sequence number, previous digest and random salt, then pads the frame. Each route gets a distinct opaque name, independent hybrid ML-KEM-768 + X25519 encryption and **both** Ed25519 and ML-DSA-65 frame signatures. Every exported file is 70,660 bytes with the pinned age version.
3. The reader tries A and then B for the next position. It checks both signatures before decryption and verifies the chain and receipt before recording an award. If both copies are unavailable or invalid, it holds its position.
4. The award and its ledger checkpoint commit together. If the process stops before the separate reader checkpoint commits, it can replay the same authenticated receipt through either route without awarding it twice.

An award is a local database record. External payments and other effects need their own idempotency guarantees.

## Choose a setup

| Goal | Starting point |
| --- | --- |
| Forward ciphertext between devices you control | [Persistent Syncthing peers](docs/peers.md) |
| Stop two HTTP relays and finish from a disk copy | `node stream-demo.mjs` |
| Run a local service with rotation, submit an event or check the award count | [Operator guide](PRIVATE-STREAM.md) |
| Serve ciphertext from independent HTTPS hosts | [Caddy and rsync deployment](deploy/README.md) |
| Run the publisher and reader on Linux | [systemd services](deploy/systemd/README.md) |
| Monitor lag, disk usage and key rotation | [Operations guide](docs/operations.md) |
| Compare two hosts without moving keys or databases | [Authenticated progress comparison](docs/progress.md) |
| Check HTTPS failover and recovery on separate machines | [Multi-host drill](docs/multi-host.md) |
| Rehearse a service interruption | [systemd drill](docs/systemd-drill.md) |
| Check offline state or recover a reader | [Health checks](docs/health.md) and [backup drill](docs/recovery.md) |
| Integrate an issuer or check the binary format | [Protocol and trust boundaries](docs/protocol.md) |

**Privacy limits.** Timing, traffic volume, device addresses and peer relationships can still be observed. An operator can delay delivery by withholding the next object. Use independent routes and compare checkpoints over a separately authenticated channel. Compromised endpoints can expose plaintext. The issuer signature is classical, and retained keys do not provide forward secrecy. Read [SECURITY.md](SECURITY.md) before using real data.

## Verify the implementation

Use OpenSSL 3 for the local HTTPS certificate test. The [proof checker](docs/proofs.md) rebuilds the policy, replays both Lean modules and checks the exact axiom set of each public theorem. The [soak exercise](docs/soak.md) tests catch-up across outages, retries and key changes.

```sh
python3 scripts/check-proofs.py
node doctor.mjs runtime
node --test
python3 scripts/mesh-demo.py
node stream-demo.mjs
node scripts/soak.mjs 100
python3 scripts/upgrade-check.py
python3 scripts/verify-release.py HEAD
```

The last two commands require a Git checkout with history. [ProofOfEngagement.lean](ProofOfEngagement.lean) contains seven public theorems about receipt redemption. [PrivateStream.lean](PrivateStream.lean) adds nineteen covering frame admission, failover, crash recovery, checkpoint comparison and retention. The running service calls these decision functions through [StreamMain.lean](StreamMain.lean). The proofs assume correct inputs from cryptography, clocks and storage. The tests exercise these boundaries, including a real process kill between commits.

For Solana applications, an [optional LiteSVM example](PRIVATE-STREAM.md#optional-local-receipt-anchor-check) uses [Foundra Receipt Anchor](https://github.com/Foundra-Labs/receipt_anchor) to seal the hash of a final checkpoint. The receipts stay off-chain. Mesh makes no claim about a live deployment of that program.

## Contribute

See [CONTRIBUTING.md](CONTRIBUTING.md) for the development workflow and [SECURITY.md](SECURITY.md) for private reporting. The redemption policy is reproduced unchanged from [Foundra Labs’ public Lean package at fd54984](https://github.com/Foundra-Labs/proof-of-engagement-proofs/tree/fd54984f85475709408ebe2c953e68a1d19479ba) under MIT. External tools retain their own licenses.
