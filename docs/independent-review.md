# Independent security review

**Pending. Use synthetic events only.** This handoff describes the evidence needed before a sensitive deployment. The project has no independent audit. Passing CI or a deployment drill cannot establish independent review.

## Prepare a private review packet

Choose a reviewer independent of the implementation and deployment decisions. Record their identity, relevant experience and any conflicts of interest. Agree on the scope and a private reporting channel before sharing materials.

- Identify the exact candidate by its [verified full commit ID](verify-release.md), tool versions and deployment configuration revision. Include the results of the [release checks](../CONTRIBUTING.md#before-opening-a-pull-request) and list skipped checks.
- Describe the intended data, retention period and outage budget. Diagram the issuer, one trusted source, both delivery routes, one authoritative reader and backups. Label who administers each component, where plaintext and keys reside, and which failures the routes share.
- Include the [multi-host qualification results](multi-host.md#record-field-evidence) and [restore evidence](recovery.md) for this configuration. Distinguish trials on the intended hosts from local rehearsals.

Use role labels and synthetic examples. Follow the [private reporting policy](../SECURITY.md#reporting-a-concern). Omit keys, real receipts, databases, peer IDs, private URLs and production logs. Keep the completed record and report outside the public repository.

## Questions for the reviewer

| Area | What the written assessment should cover |
| --- | --- |
| [Receipt and frame protocol](protocol.md) | Issuer trust, canonical encoding, time and policy checks, route encryption, dual signatures and the limits of classical issuer authentication. |
| [Lean and runtime](proofs.md) | Which decisions the theorems cover and which assumptions depend on parsing, cryptography, clocks, SQLite transactions and durable storage. |
| [Key custody and privacy](../SECURITY.md#trust-assumptions) | Endpoint isolation, relay metadata, retained keys, backup access and how operators replace fixed keys on separate hosts. |
| [Progress](progress.md) and [recovery](recovery.md) | Shared-key trust, independent rollback records, reconciliation of awards after retries or restore, and idempotency of any external effects. |

## Record the decision

1. Obtain a dated report identifying the reviewer, candidate, deployment, scope, exclusions, assumptions, evidence and conclusion. For each finding record an ID, impact, severity, owner and resolution privately.
2. Keep sensitive use on hold while findings or material coverage gaps remain open. Record the fixing revision and independent verification of closure. Have the reviewer confirm coverage of the final candidate and repeat affected deployment checks after changes.
3. Record the operator's and data owner's dated decision against that same candidate, citing the report, remaining limitations and measured results against the agreed deployment criteria. Revisit the decision when the release, trust boundaries or workload change.
