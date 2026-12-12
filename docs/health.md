# Check an offline Mesh role

Use the same Linux account and trusted tool path as the role. Run the runtime check from a built checkout. Before inspecting a directory, stop its workers and pause submissions, rotation and retirement. Keep the files still for the whole check. For a running service, use [live status](operations.md#monitor-without-a-central-service).

```sh
node doctor.mjs runtime
pilot_dir="$HOME/.local/share/foundra-pilot"
node doctor.mjs source "$pilot_dir/stream/source"
node doctor.mjs reader "$pilot_dir/stream/reader"
```

For standalone roles, supply the source or reader directory created by `stream.mjs init`. Each invocation writes one JSON object to stdout. Check names and results are fixed strings. Dependent checks may be absent when a prerequisite fails.

| Exit | Status | Operator action |
| --- | --- | --- |
| 0 | `ready` | Local checks passed. Compare independent checkpoints and award records before resuming a restore. |
| 1 | `blocked` | Resolve the indicated check before using the role. |
| 2 | `usage` | Check the command and argument count. |
| 3 | `retry_required` | The award ledger leads the reader by one frame. Preserve the state and recover the exact next object using the [recovery guide](recovery.md). Only a normal receive can authenticate that frame and confirm its digest. |

## Reading the checks

- `native`, `age`, `age-keygen` and `policy` exercise Node SQLite and ML-DSA-65, check age 1.4.0 and run sample admission, rejection, progress and retention decisions through the built Lean executable. Run `lake build` if the policy binary is missing. The role checks also run these probes.
- `permissions` requires owner-only directories and regular files owned by the current account. The check rejects links and unexpected subdirectories. `trust` checks the issuer registry. `routing` checks the local routing secret. `material` checks the signing or verification keys and hybrid age recipient for the source's active epoch or reader's next position. It performs a local test encryption of empty input.
- `storage: journal_pending` indicates a nonempty WAL or rollback journal. Preserve the complete directory, including sidecars, and follow the recovery guide on a copy. Deleting a journal can discard committed data. The doctor uses immutable, read-only SQLite connections and skips database inspection when a journal needs attention.
- `stream` and `ledger` run SQLite `quick_check` and validate checkpoints. The source checks outbox continuity, frame lengths and retirement state. The reader checks ledger structure, uniqueness indexes and award count. `progress` compares the two reader checkpoints. `rotation: due` means paired key provisioning must complete before another frame can be sealed.

Checks run locally. They cannot establish that two endpoints hold matching keys, that a relay will deliver the next object, or that a consistent snapshot is the newest one.
