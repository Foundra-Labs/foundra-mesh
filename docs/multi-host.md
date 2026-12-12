# Qualify delivery across two HTTPS relays

**Use synthetic data only.** Run this drill on an isolated source with an issuer, an authoritative reader on another machine and two independently operated HTTPS relays. The script creates fresh roles, queues signed receipts, exports both copies and checks delivery. Operators control the hosts, transfers and outages. The script cannot establish that two URLs use independent infrastructure.

For a local rehearsal, run `node --test test/https.test.mjs` after the [build](../README.md#run-a-three-peer-demo). That test uses two Caddy processes on loopback. Record single-host rehearsals separately from field results.

## Prepare the hosts

1. Agree on the [acceptance criteria](operations.md#qualify-a-deployment) before the run. Record the candidate commit and deployment configuration. Build the same revision containing `scripts/multi-host.mjs` on both endpoints. Check `node doctor.mjs runtime` and synchronize the clocks.
2. Prepare two dedicated [HTTPS relays and upload jobs](../deploy/README.md) with separate object roots and verified host keys. Use working TLS certificates trusted by the reader. Keep the same two HTTPS origins, in the same order, throughout. Confirm you can interrupt each test service without affecting anyone else.
3. Keep workers, scheduled submissions and external effects off these roles. Run the commands from the checkout under dedicated accounts. Use a fresh private path outside the checkout on each endpoint.

On the source, create a new directory under an existing trusted parent.

```sh
umask 077
drill="$HOME/mesh-drill-01"
node scripts/multi-host.mjs init "$drill"
source_dir="$drill/stream/source"
```

Move the complete `$drill/stream/reader` directory, including `drill.json`, to the reader through an authenticated confidential channel. Keep the issuer and source on the source host. Verify the reader copy before removing the provisioning copy. Never upload the drill tree to a relay.

On the reader, set the destination and both origins. Replace the examples with the dedicated test endpoints.

```sh
umask 077
reader="$HOME/mesh-drill-01/stream/reader"
a=https://relay-a.example
b=https://relay-b.example
```

## Run the stages in order

Run one row at a time. Set `stage` to the row name in **both** shells. Arrange the indicated availability for the reader. Actually stop the corresponding test services or hosts and independently record that change. Keep both addresses configured. A paused uploader or a 404 response cannot demonstrate an outage.

| Stage | Available for reads | Source head | Reader and ledger | Awards | Expected behavior |
| --- | --- | ---: | ---: | ---: | --- |
| `baseline` | A and B | 2 | 2 | 2 | Read one receipt through each relay. |
| `a-down` | B | 3 | 3 | 3 | Try A first and deliver on B. |
| `b-down` | A | 4 | 4 | 4 | Try B first and deliver on A. |
| `both-down` | Neither | 12 | 4 | 4 | Queue eight more. Both attempts report unavailable. The reader holds. |
| `recover` | B | 12 | 12 | 12 | Skip queueing. Deliver the eight outstanding positions in order on B. |
| `restored` | A and B | 13 | 13 | 12 | Accept one heartbeat on A. Both relays return 404 for the next position. |

On the **source**, queue the row once. Skip this command for `recover`. Each receipt has a one-hour validity window. A second submission of its exact bytes must reuse the original position.

```sh
stage=baseline
node scripts/multi-host.mjs queue "$drill" "$stage"
```

Each queue step refreshes both local ciphertext exports. **Upload to each available route before reading**, including B on `recover`. Catch up an offline host as soon as it returns. Use the corresponding dedicated upload identity and pin file for each command. The `verified` count on each available route must equal the source head.

```sh
node deploy/push.mjs "$drill/exports/a" relay-a.example /private/pins-a
node deploy/push.mjs "$drill/exports/b" relay-b.example /private/pins-b
```

On the **reader**, use the same stage name and the original URLs.

```sh
stage=baseline
node scripts/multi-host.mjs read "$reader" "$stage" "$a" "$b"
```

The reader checks the route attempts, positions, ledger checkpoint and exact synthetic event and subject pairs. It records the next stage and a hash of the two origins in `drill.json`. The drill exits 0 for the expected result, 1 for a failed check and 2 for usage errors. Stop on failure. Individual frames can commit before a later check fails. Preserve the evidence and start with fresh roles for a new attempt.

After each row run a **fresh [authenticated progress comparison](progress.md#run-one-comparison)** between `$source_dir` and `$reader`. Require the three positions in the table. Expect `behind` (exit 3) only for `both-down` and `caught_up` (exit 0) everywhere else. The comparison supplies the source position that the reader alone cannot check. Independently verify awards with `node status.mjs reader "$reader"`.

After `recover`, pause for a [backup and restore](recovery.md) on the intended storage. Keep the original reader stopped. Check the complete restored role in isolation against separately held source and award records. Repeat the progress comparison at 12. Run `restored` using only the restored reader. Retire disposable roles, exports, private messages and backups according to the test plan.

## Record field evidence

Keep the completed record private. Include the date, operator, commit, tool versions, host roles, shared dependencies, actual interruption and restart times, synthetic workload, agreed limits and observed results. Save the aggregate JSON and independent progress results for each row. Omit credentials, identifiers, host addresses and private state. Mark missing evidence as pending.

- Report the peak backlog and time from restoring B to confirmed catch-up. The reader's `elapsedMs` covers its polls, including failed attempts. The source timer covers signing, retries and local export. Both exclude operator time and uploads.
- `sourceBytes` and `readerBytes` sample logical SQLite and sidecar sizes. Measure peak allocated space, export growth, backups and relay storage separately.
- Record the snapshot position, restore duration, integrity check and reconciliation with independent records. Capture the final heartbeat delay from submission to verification.
- Repeat with normal workers, intended upload schedules, sustained and peak synthetic traffic and the planned outage duration. Measure throughput, latency, expiry margin, catch-up rate and storage against the agreed limits. This short drill uses single-step reads and fixed keys. Qualify other transports and shared failures separately.

Only accept a deployment after the [operational checks](operations.md#qualify-a-deployment) and [independent security review](independent-review.md) cover the same candidate and environment.
