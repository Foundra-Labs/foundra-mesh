# Compare a source and reader on different machines

A relay may serve older files while appearing healthy. Ask the reader for its current position and award-ledger position using a fresh challenge. The source compares the reply with its current outbox head. This needs no shared database, network listener, hosted account or public chain.

The commands run on already provisioned roles under the corresponding service accounts. The example uses Bash and a private, authenticated SSH connection with a previously verified host key. Change the host and paths for your installation. You can also move the two JSON messages over another private channel.

## Run one comparison

On the source machine, in the built checkout, create a fresh work directory on private storage. The example reader host has Node and the required tools on its noninteractive shell path.

```bash
set -euo pipefail
umask 077
source_dir=/var/lib/foundra-mesh-source
exchange=$(mktemp -d)
node progress.mjs challenge "$source_dir" > "$exchange/mesh-challenge.json"
ssh -o BatchMode=yes -o StrictHostKeyChecking=yes mesh-reader@reader.example \
  'cd /opt/foundra-mesh && node progress.mjs answer /var/lib/foundra-mesh-reader' \
  < "$exchange/mesh-challenge.json" > "$exchange/mesh-answer.json"
node progress.mjs compare "$source_dir" "$exchange/mesh-challenge.json" \
  < "$exchange/mesh-answer.json"
```

The example assumes an authorized remote command path. The [systemd service accounts](../deploy/systemd/README.md) have interactive login disabled. Keep that restriction. In that setup, transfer the challenge using an existing operations channel and run the answer locally as the reader account. Return only the response and keep the original challenge file on the source.

```sh
node progress.mjs answer /var/lib/foundra-mesh-reader < mesh-challenge.json > mesh-answer.json
```

On a single-host pilot, use these commands instead.

```sh
umask 077
stream="$HOME/.local/share/foundra-pilot/stream"
exchange=$(mktemp -d)
node progress.mjs challenge "$stream/source" > "$exchange/mesh-challenge.json"
node progress.mjs answer "$stream/reader" < "$exchange/mesh-challenge.json" > "$exchange/mesh-answer.json"
node progress.mjs compare "$stream/source" "$exchange/mesh-challenge.json" < "$exchange/mesh-answer.json"
```

The result includes `queuedThrough`, `readThrough`, `ledgerThrough` and `sampleWindowSeconds`. Treat the messages as private telemetry. Remove them after use. Keep observations for long-term rollback detection separately from both endpoints.

| Exit | Result | Interpretation |
| --- | --- | --- |
| 0 | `caught_up` | All three positions and keyed checkpoint tags matched for these samples. |
| 3 | `behind` | The ledger and reader match at a lower position. Inspect both paths and measure how fast the gap closes. |
| 3 | `retry_required` | The ledger is one position ahead of the reader. Retry the original frame if the gap persists. The normal reader still checks the digest. |
| 4 | `diverged` | The samples cannot be reconciled by normal progress. Repeat with a fresh challenge at a stable head and preserve state for [recovery](recovery.md) if the result persists. |
| 1 | Check failed | Check the clocks, files, roles and toolchain. No progress conclusion is available. |
| 2 | Usage error | Check arguments. |

## What the exchange proves

The requester generates 32 fresh random bytes and a Unix timestamp. Both endpoints authenticate the challenge using the stream routing key. The reader computes fresh tags for its two checkpoints and authenticates both positions and tags together with the original challenge authenticator. All tags use HMAC-SHA-256 with separate purpose strings in [the implementation](../lib/progress.mjs). Each digest field in the reply is a challenge-specific tag. Raw chain digests, event IDs, award details and key bytes stay local.

The challenge expires after 300 seconds. The reader tolerates a source clock up to 30 seconds ahead. The source rejects a timestamp in its own future. Generate a **new challenge for every observation**. The exchange is stateless and a previously valid response to the same challenge can be replayed within that window. A new challenge makes that response unusable. The positions and time remain visible to anyone who sees the messages.

The [Lean classification](proofs.md#reading-a-progress-report) assumes the captured inputs are genuine. A holder of the shared routing key, including a trusted publisher with key access, can authenticate messages. These checks do not establish independent reader identity, prove an award occurred, or detect every rollback. Unequal positions do not establish common history. Never retire ciphertext, release funds or overwrite a ledger based on these reports. No command here makes those changes.
