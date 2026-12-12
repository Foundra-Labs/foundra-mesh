# Security policy

Foundra Mesh is experimental. It has no independent security audit. Use synthetic events for evaluation. Before handling sensitive data, complete the [independent review](docs/independent-review.md), resolve findings and [qualify the actual deployment](docs/operations.md#qualify-a-deployment).

## Reporting a concern

Use **Security → Report a vulnerability** on the GitHub repository when available. If the option is absent, request a private contact from a maintainer in a public issue without describing the issue itself. Keep sensitive details in the private channel.

Include the affected commit, operating system, tool versions and minimum synthetic reproduction. Never provide real receipts, keys, database files, peer IDs, private URLs or production logs.

## Trust assumptions

- The issuer vouches for completion and signs with Ed25519. The transport adds hybrid encryption and dual signatures. The issuer’s own signature remains classical. Mesh makes no end-to-end post-quantum authentication claim for the underlying event.
- Source and reader hosts, provisioning, software and clocks must be trusted. Both endpoints see signed plaintext. The reader stores identifiers and award history in SQLite. Use dedicated accounts, encrypted storage and protected backups. Keep trust files and routing keys off relays.
- Rotation in the paired pilot keeps older keys for backlog recovery. It does not revoke copies or provide forward secrecy. If a key is exposed, stop affected workers, assess the exposed history and provision a new stream with fresh credentials through a trusted channel. Preserve the authoritative ledger when reconciling awards across streams.
- A relay can observe traffic timing, volume and request patterns. Peers learn connection metadata. Identical copies within a route can be correlated. Padding does not guarantee anonymity. Independent paths improve availability only while at least one can deliver the next valid frame.
- A compromised endpoint can alter future behavior or roll back state. Keep one authoritative reader and compare checkpoints over an independent authenticated channel. A checkpoint does not attest to an award. Never copy a live SQLite database by itself or combine role directories from unrelated snapshots.
- The Lean checks cover decision rules under explicit assumptions. Cryptographic implementations, JSON decoding, operating system isolation, storage durability, transport and liveness are outside those proofs.
- [Progress messages](docs/progress.md) reveal time and positions. They authenticate possession of the shared routing key. Any holder, including a publisher with access to that key, can produce a reply. Challenge expiry limits the time window. Reusing the same challenge allows replay inside it. Never automate retirement or payments from a progress report.

Read the [protocol](docs/protocol.md) and [operator guide](PRIVATE-STREAM.md) before deployment.
