# Upgrade from v0.2.0 and rehearse reader rollback

Run this exercise from the v0.3.0-alpha.1 checkout before changing a deployment. Use the [Linux prerequisites](../README.md), Git, tar and Python with SQLite 3.37 or newer. The local Git history must contain [v0.2.0 at 283fbbe](https://github.com/Foundra-Labs/foundra-mesh/commit/283fbbe0372328b5fb2fdc1576e81faafd5934e3). In GitHub Actions, set checkout's `fetch-depth` to `0`.

```sh
python3 scripts/upgrade-check.py
```

The [exercise](../scripts/upgrade-check.py) extracts the pinned commit with `git archive` and builds both Lean policies with `lake build`. It generates a fresh issuer, two temporary streams and synthetic completions. All deliveries use local directories. The test takes no operator state as input and removes its temporary files on exit.

| Step | Expected result |
| --- | --- |
| Fresh initialization | The source and reader databases and award ledger have identical SQLite definitions and user versions across releases. |
| v0.2.0 writes three frames | The old reader awards the first over A. A deliberate process kill after the second ledger commit leaves the reader cursor at one and the ledger at two. The third frame stays queued. |
| Current source and reader | Resubmitting the first receipt finds its original slot. The source rebuilds B from the old outbox. The reader replays the second frame over B with the clock set past expiry, returns `retry` and preserves both original rows. It awards the third frame. |
| v0.2.0 reader rollback | The current source signs and encrypts a fourth receipt. The old reader consumes it over B against the same state. All four awards remain, the ledger agrees with the reader, the checkpoints match and the schemas still equal the baseline. |

The command exits with zero and prints the following confirmation after all checks pass.

```text
v0.2.0 upgrade and reader rollback passed. Four awards, one retry, matching checkpoints and schemas.
```

## Apply the result

Pause submissions, rotation and retirement. Stop workers, preserve a [consistent backup and independent checkpoint](recovery.md), then run the [offline checks](health.md). Keep one authoritative reader and retain both builds. Start the candidate against the same role directories and compare award history and checkpoints before resuming writes.

For a reader rollback, stop the candidate and preserve the **latest** complete state. Start the v0.2.0 reader against that state only when the compatibility check passes and its checkpoints are consistent. Restoring an older snapshot can lose newly committed awards or reuse sequence numbers. If progress diverges, follow the recovery guide before resuming delivery.

This exercise covers the standalone receipt stream and local mirrors. Rehearse any additional pilot, key rotation or relay configuration used by your deployment separately.
