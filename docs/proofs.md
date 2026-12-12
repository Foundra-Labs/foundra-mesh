# What the Mesh proofs cover

Mesh runs the Lean decision functions during delivery. Node supplies the verified inputs, selects the next transport and commits the resulting state. The most important recovery case is a crash after the award commits but before the reader saves its cursor.

## Reproduce the checks

Run from the checkout with the [pinned toolchain](../lean-toolchain). The second command also needs the [runtime dependencies](../README.md#run-a-three-peer-demo).

```sh
python3 scripts/check-proofs.py
node --test
```

The [proof checker](../scripts/check-proofs.py) runs `lake build`, then `lake env leanchecker -v` independently for each proof module. It confirms that all 26 named theorems exist in the intended modules and checks for unlisted theorems directly in the two policy namespaces. It rejects proof placeholders and compares each `#print axioms` report with that theorem's exact expected set. The only dependencies across those sets are Lean's standard `propext`, `Quot.sound` and `Classical.choice`.

A name and axiom check can pass after a theorem's statement has been weakened. Review changes to the propositions and their assumptions alongside the runtime tests. When a dependency changes, inspect the proof before revising its entry in the checker.

## From a receipt to a checkpoint

The [Node adapter](../lib/policy.mjs) sends one JSON request to the compiled `meshPolicy` executable. The [Lean entry point](../StreamMain.lean) dispatches to the following functions.

| Decision | Property and assumptions | Runtime responsibility |
| --- | --- | --- |
| `verify` | A fresh receipt needs an authenticated issuer, the configured context and a current validity window. | [Receipt parsing](../lib/receipt.mjs) validates the input, verifies Ed25519 and computes the fingerprint. [The source](../lib/stream.mjs) supplies trust and clock data. |
| `admit` | `admit_iff` requires both signature checks, the immediate successor and the matching predecessor digest. Stale frames and gaps fail. | [Frame handling](../lib/frame.mjs) checks the route-bound signatures, decrypts and hashes the frame. [The reader](../lib/stream.mjs) chooses A or B. |
| `canAdvance` | The saved ledger checkpoint must equal the reader cursor or the exact successor, including its digest. | [Reader transactions](../lib/stream.mjs) lock the cursor and recheck it before writing the ledger. |
| `classifyProgress` | A caught-up report requires identical positions and keyed tags at all three checkpoints. | The [monitoring adapter](../lib/policy.mjs) compares supplied snapshots. Their provenance and freshness depend on the caller. |
| `redeem` | An existing event or campaign subject blocks another award. A matching authenticated retry recovers the stored outcome. | [The ledger](../lib/ledger.mjs) selects matching rows, enforces both unique keys and commits each award with its outcome. |
| `retentionCutoff` | A positive cutoff requires identical source, reader and ledger heads and leaves the requested positive window intact. | [Lifecycle management](../lib/lifecycle.mjs) supplies the heads and, when explicitly enabled, removes eligible local copies. Remote retention depends on each operator. |

Seven [redemption theorems](../ProofOfEngagement.lean) cover state transitions, uniqueness, replay and row selection. The row-selection result assumes that the query returns every matching row and the ledger has a unique event match. Nineteen [stream theorems](../PrivateStream.lean) cover admission, alternate copies, checkpoint consistency, monitoring, crash recovery and cutoff arithmetic.

## Reading a progress report

The monitoring policy uses a position and a keyed checkpoint tag for each of the source, reader and award ledger. The caller passes the tag in the `digest` field. The [bridge tests](../test/progress-policy.test.mjs) exercise these cases against the compiled policy.

| Report | Required evidence |
| --- | --- |
| `caught_up` | All three positions and tags match. |
| `behind` | Reader and ledger match. The source position is higher. |
| `retry_required` | The ledger is one position ahead of the reader. The source matches the ledger or has advanced beyond it. |
| `diverged` | All other combinations, including a reader ahead of the source or equal source and ledger positions with conflicting tags. |

The three positive classifications each have an if-and-only-if theorem. Two further theorems force divergence for the conflicts above. **Lag alone cannot prove a shared history.** Tags at different positions cover different inputs. Recover the next frame and verify its predecessor before advancing. Independently sampled checkpoints may skew during delivery, so repeat a comparison against a stable head before diagnosing a fork.

## A crash between commits

1. The reader verifies position 8 from A. Its cursor is still at 7. The award and ledger checkpoint at 8 commit together.
2. The process exits before the reader checkpoint commits. On restart B supplies the same underlying frame with different ciphertext. Its position and digest match the ledger at 8.
3. `checkpoint_retry_allowed` permits that exact successor. `crash_retry` composes the modeled fallback with `committed_exact_replay`. For the same authenticated receipt, fingerprint and committed ledger, retry returns the stored outcome even after expiry. The CLI reports `retry`.
4. Once the reader saves position 8, repeating that frame fails admission. The [process-kill test](../test/stream.test.mjs) checks recovery from disk and compares the stored row before and after the retry.

The fallback proof models rejected candidates followed by a valid copy. It assumes that a valid copy arrives. A source can withhold updates or sign two histories. The model also trusts the binding between frame and receipt, cryptographic operations, clocks, issuer observations and durable storage. A coordinated rollback of both reader databases needs an independent reference to detect. External effects such as payments require their own idempotency controls. See the [protocol](protocol.md) and [operator recovery guide](../PRIVATE-STREAM.md#privacy-recovery-and-proof-limits).
