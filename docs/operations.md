# Operating a single Mesh stream

This guide covers a single trusted source and one authoritative reader. Production readiness depends on the actual hosts, workload and recovery plan. The local demo exercises protocol behavior. It cannot measure your network, backup durability or failure domains.

## Choose the trust boundaries

1. Run the [three-peer rehearsal](../README.md#run-a-three-peer-demo) and the [backup drill](recovery.md) with synthetic events first. A single-machine pilot shares an administrator and a disk. Keep that distinction explicit in your risk assessment.
2. Provision the [issuer and two endpoints](peers.md#1-provision-the-endpoints) on trusted encrypted storage. Validate device IDs and public keys independently. Keep the private roles out of sync roots, shell histories, monitoring services and support tickets.
3. Use one [HTTPS route](../deploy/README.md) and one [Syncthing route](peers.md) with separate paths and operators, or use two independent HTTPS endpoints. Keep an offline recovery path. Establish the longest acceptable outage and make sure retention, validity windows, storage and backups cover it.
4. Install the [systemd workers](../deploy/systemd/README.md) on the appropriate hosts. Use the same release on both ends. The issuer, source and reader must agree on the campaign, policy, clock and issuer keys.

The split deployment uses fixed frame keys. The [paired pilot](../PRIVATE-STREAM.md#rotation-and-retention) can rotate keys when both directories are available to a trusted controller. Plan how to stop, reprovision, distribute new keys privately, preserve the award history and verify backlog recovery before committing to a rotation interval. Mesh does not distribute replacement keys to remote readers.

## Monitor without a central service

For separate machines, use the [authenticated progress comparison](progress.md). It checks three positions and their keyed tags while the databases and routing keys stay on their own hosts. Use a fresh challenge per sample. Treat it as a monitoring signal only.

These commands are local snapshots. Run them on the corresponding host using the worker account. SQLite may maintain normal WAL sidecars. The output contains operational counts and free space. Keep it private because counts reveal activity. There is no externally listening status endpoint.

```sh
node status.mjs source /var/lib/foundra-mesh-source
node status.mjs reader /var/lib/foundra-mesh-reader
```

| Exit | Meaning | Response |
| --- | --- | --- |
| 0 | `ok` | Local progress is readable. Compare source and reader positions to check delivery. |
| 1 | `unavailable` | Check the path, disk, account, configuration and database consistency. Preserve the complete state before repairs. |
| 2 | Usage error | Pass `source` or `reader` followed by that role directory. |
| 3 | `low_space` | Limit input, extend storage or recover space under the retention policy. Never delete SQLite files or keys to make space. |
| 3 | `rotation_due` | The next append requires a paired rotation. Confirm the pilot has both directories or complete the planned rotation on the trusted controller. |
| 3 | `ledger_ahead` | A commit may be in progress or the reader may have been interrupted. Recheck. If persistent, recover the exact position using the [restore guide](recovery.md). |

Inspect `lowSpace`, `rotationDue` and `ledgerAhead` as applicable even if another warning takes precedence. A current snapshot checks the source tail or reader and ledger position relationship. For a stopped role, run [doctor](health.md) for more extensive checks.

- **Delivery lag** is `queuedThrough - readThrough` at comparable sampling times. Alert on persistent growth or lack of progress during an expected delivery window. Compare the private checkpoint tags at an agreed head. A zero gap alone cannot detect different histories.
- **Reader outcomes** include non-awards. A delivered heartbeat, expiry or conflict advances the reader. Reconcile `awards` and decisions separately. Logging a payment outside Mesh requires an independent idempotency scheme.
- **Stalled or idle** can look identical when a relay withholds the entire tail or returns 404. At agreed intervals submit a heartbeat using `node stream.mjs pulse SOURCE`. Track its position through the reader and test each route separately. A predictable heartbeat can reveal an operational schedule.
- **Worker diagnostics** appear in local JSON output. A follower reports `route_degraded` once per problem change, with reason `unavailable` or `invalid`. It tries B first for up to 30 seconds after a failed A and still tries A immediately if B cannot deliver. A valid response or ordinary missing-object response clears the problem with `route_responsive`. Only a completed delivery confirms progress. Check `reader_blocked`, `publication_blocked` and repeated service restarts. On an idle stream a slow or unreachable endpoint can still delay a poll.

## Bound the outbox

Each new position adds 141,320 bytes of ciphertext across both routes in the outbox and 70,660 bytes per exported copy. Budget extra for SQLite pages, journals, snapshots, keys, Syncthing versions, and growing deduplication and award records. At one receipt per second the two outbox copies alone add approximately 12.2 GB per day. Size for the maximum backlog and test actual growth.

`MESH_MIN_FREE_BYTES` is an optional nonnegative integer in bytes. The default is zero. Set a floor for the processes that submit new data (`send`, `pulse`, `sample` or `submit`) and use the same value for status checks. For example, reserve a 1 GiB warning threshold in the submission shell.

```sh
export MESH_MIN_FREE_BYTES=1073741824
node status.mjs source /var/lib/foundra-mesh-source
```

Below the floor fresh submissions fail before enqueue. Resubmitting an already queued receipt still returns its position. Retain failed input securely at the issuer and retry the **same signed bytes** after recovery. The check observes current free space, so concurrent writers and transaction overhead can cross the floor. It does not allocate a disk reservation. Reader processing and re-export of existing positions remain possible. Monitor separate export disks, reader disks and quotas independently.

## Qualify a deployment

Before switching a real stream, record acceptance criteria with the operator and run this drill using isolated synthetic roles.

- Run `python3 scripts/check-proofs.py`, `node --test`, both demos and the [local workload](soak.md) on the candidate release. Review the [proof boundary](proofs.md) and [security assumptions](../SECURITY.md).
- Use the intended hosts and delivery paths. Measure sustained throughput, peak backlog, disk consumption, catch-up rate and delay relative to receipt expiry. Confirm the normal reader reaches each heartbeat within your agreed time.
- Stop A, check B delivery, then reverse. Pause both paths and confirm the reader holds. Restore just one and confirm complete catch-up and an unchanged count on retries. For two HTTPS relays, run the [multi-host drill](multi-host.md). Exercise a [restore](recovery.md) against independent records.
- Review privacy and key management with the people responsible for the data. Complete the [independent security review](independent-review.md) for sensitive workloads. Resolve findings before accepting live data.

## Provisioning and restart

Use a trusted, existing parent directory on a local filesystem. Issuer setup and paired stream setup each prepare their own private sibling staging directory, synchronize files and directories, then rename the completed tree into place. Use a new target for each operation. A failure before publication normally removes only that attempt's staging tree. A sudden process exit can leave a private `.mesh-stage-*` directory. Keep it out of exports and treat it as sensitive until an administrator reviews it. If synchronizing the parent fails after the rename, inspect the existing complete target before retrying.

Issuer setup and stream setup are separate transactions. If a first pilot startup stops after creating the issuer, preserve that directory. Never recreate missing role directories in a stream that may already have processed data. Restore from an independently verified [backup](recovery.md).

## Upgrade from v0.2.0

This alpha retains the v1 wire format and SQLite schema. Run the [upgrade and rollback exercise](upgrade.md) first. Pause submissions and stop workers. Save a consistent snapshot and the currently deployed code. Build the new checkout separately, run `node doctor.mjs runtime` and check both stopped roles. Compare checkpoints, switch the workers, then test an agreed heartbeat and both delivery paths before resuming submissions. If reverting the code, keep the latest consistent state. Restoring an older outbox or ledger on its own can lose progress or duplicate external effects.
