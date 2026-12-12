# Recover a Mesh reader

Run the offline drill from the checkout with Node 24, age 1.4 and the [pinned Lean toolchain](../README.md).

```sh
lake build
node --test test/recovery.test.mjs
```

The drill creates fresh synthetic roles. It restores an award and rotated keys, rebuilds B after losing the exports, kills a reader between commits and checks that a mismatched ledger stops delivery. It also demonstrates why a matching checkpoint alone cannot establish the award count.

## Take a consistent backup

Use Bash on Linux. Set the three paths below to the pilot and two existing, private storage locations. Keep the archive encrypted offline and the checkpoint records on independently administered, authenticated storage. Use the same shell for the following blocks.

```sh
set -euo pipefail
umask 077
pilot_dir="$HOME/.local/share/foundra-pilot"
vault=/mnt/encrypted/mesh
records=/mnt/independent/mesh
```

Pause submissions, rotation and retirement. Let the reader catch up, run `node pilot.mjs stop "$pilot_dir"` and wait for the foreground process to exit. Stop any standalone writers and publishers too. The pilot can accept offline submissions even while its supervisor is stopped.

Check `node pilot.mjs status "$pilot_dir"` for `stopped`, `checkpointsMatch: true` and `rotationPending: false`. Confirm the award count against the issuer's records. Keep the roles quiescent until the archive and its verification record are complete.

```sh
snapshot=$(mktemp -d "$vault/set.XXXXXXXX")
record="$records/${snapshot##*/}"
mkdir "$record"
node pilot.mjs status "$pilot_dir" > "$record/status.json"
node stream.mjs checkpoint "$pilot_dir/stream/source" > "$record/head"
test "$(wc -c < "$record/head")" -eq 32
node stream.mjs checkpoint "$pilot_dir/stream/reader" | cmp - "$record/head"
tar -cf "$snapshot/roles.tar" -C "$pilot_dir" issuer stream
sha256sum < "$snapshot/roles.tar" > "$record/roles.sha256"
```

Store the set name and latest verified position independently. Repeat after key rotation. The archive includes the issuer, routing secrets, original keys, every epoch directory and activation file, outbox, reader cursor, award ledger and SQLite sidecars. Anyone who can open it has the role keys and plaintext award records. For separate devices, keep each complete role under its owner's custody and coordinate snapshots at the same verified position.

## Restore in isolation

Select the matching `snapshot` and `record` directories. Use a fresh, short path on private encrypted storage. Keep all network sync jobs and the old writer stopped. Never overlay a running database or combine files from different snapshots.

```sh
sha256sum < "$snapshot/roles.tar" | cmp - "$record/roles.sha256"
restored=$(mktemp -d "$HOME/.local/share/mesh.XXXXXXXX")
tar -xf "$snapshot/roles.tar" -C "$restored"
node stream.mjs checkpoint "$restored/stream/source" | cmp - "$record/head"
node stream.mjs checkpoint "$restored/stream/reader" | cmp - "$record/head"
node pilot.mjs status "$restored"
node stream.mjs mirror "$restored/stream/source" b "$restored/export-b"
```

Compare the positions, ledger, policy and award count with `status.json`. An older complete archive can pass every internal check. Compare against the latest independent source **and** award records before resuming writes. If either is newer, recover the missing state first. An older source may reuse a position and create a fork. Keep exactly one authoritative issuer, source and award writer when resuming service.

## Handle interrupted delivery

- **Crash between commits.** Once all processes exit, preserve the entire crash image before opening SQLite. Work on a copy. If the ledger is exactly one position ahead, recover the original encrypted object from a retained export or outbox. Rebuild B as above and run `node stream.mjs receive "$restored/stream/reader" - "$restored/export-b"`. The reader checks the exact successor digest. A committed award returns `retry` even after expiry. For any other ledger mismatch, stop and recover a consistent set.
- **Missing awards.** A first delivery after expiry consumes its position with `expired`. Reconcile decisions against the issuer's event records. A checkpoint authenticates a frame history and cannot recreate lost awards.
- **Lost exports.** The mirror command regenerates retained ciphertext for its route. For A use `a` and a separate export directory. A reader behind the retired prefix requires an archived copy of each missing frame with its epoch keys or a newer verified reader snapshot. Keep the original positions and route slots.
