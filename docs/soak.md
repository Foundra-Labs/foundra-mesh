# Local delivery soak

This exercise measures a sequential batch workload on one host. It uses the Mesh issuer, outbox, age, both frame signatures, Lean policies, two local mirror directories and the SQLite award ledger. It needs Node 24.22.3 and the pinned Lean and age tools from the [quickstart](../README.md). Once built, it runs offline.

```sh
lake build
node scripts/soak.mjs 100
```

The default is 100 events. Choose an integer from 8 through 1000. Allow roughly 300 MiB of temporary space at 1000 events, plus SQLite journal space. Each run creates fresh keys and temporary state. The script removes that directory on success or a caught failure. A hard process kill can leave temporary files.

## Failure schedule

The script divides the events into eight batches of approximately equal size. Each event gets its own signed receipt. A second submission of the same bytes must return the existing position. Mesh rotates the frame keys every `floor(count / 4)` events.

| Batches | Available for updates | What the script checks |
| --- | --- | --- |
| 1 | A and B | Interrupt the first delivery after the award commits and before the reader checkpoint commits. Advance the synthetic clock past that receipt’s expiry. Recover the saved award through B. |
| 2–3 | B | Poll A’s stale directory first and deliver through B. |
| 4–5 | Neither | Continue signing and queuing across a key change. Poll both stale directories after each batch. The reader and ledger must hold their positions. |
| 6 | B | Publish the missing objects on B and drain the backlog in order. |
| 7–8 | A and B | Catch A up and resume delivery through A. Both mirrors must reach the source position. |

After each batch the script checks the source, reader and ledger positions, the award count and whether checkpoints agree. A final poll must find no additional frame. Success prints aggregate JSON. A failed check exits with status 1 and a usage error exits with status 2.

## Reading the measurements

- `maxHeldBacklog` counts queued events still waiting after a poll with both mirrors stale. `deliveries` counts the route that completed each reader update, including the recovered retry.
- `deliveryMs` measures from just before signing each event through the reader’s successful return. It includes batch queueing, mirror outages and catch-up. The median and 95th percentile use nearest ranks.
- `awardsPerSecond` divides distinct committed awards by elapsed wall time across all eight batches, including duplicate submissions, interrupted delivery, rotation and checks. Setup and cleanup are excluded. Advancing the synthetic receipt clock adds no wall time.

For one 100-event run on Linux x64 with Node 24.22.3, SQLite 3.54.1, age 1.4.0 and Lean 4.36.0, the reader completed 36 events on A and 64 on B. It caught up from 25 held events across three total rotations. All 100 duplicate submissions reused their positions, and the ledger held 100 awards with matching checkpoints. The run took 16.33 seconds, or 6.12 awards per second. Median delivery took 1.36 seconds and the 95th percentile took 3.90 seconds.

These timings depend on local storage, CPU load and batch size. The exercise uses local file reads and simulated publication pauses. Measuring wide-area delivery and host failure recovery requires independent hosts.
