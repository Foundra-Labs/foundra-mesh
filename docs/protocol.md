# Mesh v1 protocol

This document describes the current implementation so integrators can reproduce the bytes and test the trust assumptions. The wire format is experimental. Use matching versions at both endpoints.

## Events and receipts

The issuer accepts one UTF-8 JSON object on standard input, up to 8,192 bytes. It requires exactly these fields.

| Field | Value |
| --- | --- |
| `eventId` | Unique opaque ID for one completion, 1 to 128 ASCII letters, digits, underscores or hyphens |
| `subject` | Opaque ID stable within a campaign, under the same syntax |
| `issuedAt`, `expiresAt` | Nonnegative safe integer Unix seconds, with expiry strictly later than issuance |
| `evidenceDigest` | SHA-256 of the issuer’s evidence bytes, 64 lowercase hex digits |

Choose identifiers without embedding personal data. Use independent subject IDs across campaigns. The issuer is responsible for deciding whether completion actually happened. A hash of guessable evidence may reveal information to a reader.

The issuer adds `version` (1), `domain` (`foundra.proof-of-engagement.sdk-trial`), `issuerId`, `keyId`, `campaign`, `audience` and `policyDigest`. The last five come from the issuer configuration. The policy digest is a lowercase hex SHA-256 of the agreed policy bytes. Both endpoints pin the expected context and issuer public key through `trust.json`.

The signed receipt has exactly two fields, `payload` and `signature`. Canonicalization uses compact UTF-8 JSON with lexicographically sorted ASCII field names, Unicode strings and safe integers. Text fields must be nonempty and cannot contain NUL. The signature is Ed25519 over the canonical payload. The fingerprint is SHA-256 over the canonical signed receipt, encoded as lowercase hex. Signatures and raw issuer public keys use unpadded base64url. See [receipt code](../lib/receipt.mjs) and [canonicalization tests](../test/receipt.test.mjs).

## Frame

The input is the original signed receipt, up to 65,536 bytes. A zero-length payload represents a heartbeat. Both routes encrypt the same 65,612-byte plaintext. All integer fields are unsigned and big-endian.

| Offset | Bytes | Contents |
| --- | ---: | --- |
| 0 | 8 | One-based position, bounded by JavaScript’s safe integer range |
| 8 | 32 | Previous plaintext frame digest or the initial genesis tag |
| 40 | 32 | Random bytes, fresh per position |
| 72 | 4 | Payload length |
| 76 | 65,536 | Payload followed by zero padding |

The next digest is SHA-256 over the entire padded plaintext. The source and reader share a 32-byte random routing key. Tags are HMAC-SHA-256 of the UTF-8 string `foundra.poe.stream.v1/<purpose>/<value>` under that key.

| Purpose | Value | Use |
| --- | --- | --- |
| `genesis` | `0` | Initial previous digest |
| `a` or `b` | Decimal position | Lowercase hex filename |
| `receipt` | Hex receipt fingerprint | Local outbox deduplication |
| `checkpoint` | Decimal position, slash, lowercase hex digest | 32 raw bytes for a private comparison |

For each route, age 1.4.0 independently encrypts the padded plaintext to one native hybrid ML-KEM-768 + X25519 recipient. The signature input is the ASCII bytes of `foundra.poe.frame.v1`, one NUL byte, the 32 decoded filename bytes and the entire binary age file. The exported object is the concatenation below.

```text
Ed25519 signature (64) | ML-DSA-65 signature (3309) | age ciphertext (67287)
```

The source stores both complete objects in one transaction. Repeating `send` returns the existing position. The `mirror` and `publish` commands can re-export the same bytes for the same route until the position is retired. The reader rejects an unexpected length and checks both signatures against pinned keys before calling age. Position and previous digest must match [the admission rule](../PrivateStream.lean). Transport errors, implausible sizes and signature failures allow trying another route. A local key, cryptographic tool or policy failure stops that receive attempt.

## Decisions and recovery

- The source verifies fresh receipts under the configured context with `issuedAt ≤ now < expiresAt`. A known fingerprint returns its existing position. A new heartbeat always takes a new position.
- The reader serializes cursor advancement. The ledger checkpoint must equal the reader checkpoint or the exact proposed successor, including its digest.
- In one SQLite writer transaction the reader checks the ledger checkpoint, evaluates the receipt and commits the award decision and next ledger checkpoint. The primary event key is `(issuerId, campaign, eventId)`. The second unique key is `(campaign, subject)`. A matching stored claim returns the prior outcome, even after expiry, assuming the same authenticated context.
- A heartbeat, retry, expired receipt or event/subject conflict can advance without adding a new award. Clock skew before issuance and authentication or context failures hold progress. A separate commit advances the reader. After a process crash between these commits, retry the same position.
- For a paired pilot, local retirement requires matching source, reader and ledger checkpoints and a positive keep window. Explicit application removes eligible ciphertext from managed exports and the outbox in bounded batches. It retains deduplication tags, old keys and award history. Other replicas are outside this control.

The source and reader both know the checkpoint key. Equal checkpoints support a private history comparison. They cannot prove a particular recipient took action. The protocol assumes a single trusted source history and one authoritative ledger. It cannot resolve a malicious source signing two histories or detect coordinated rollback of all local state without an external reference.
