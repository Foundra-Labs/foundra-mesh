# Contributing to Foundra Mesh

Start with the [quickstart](README.md). Use temporary directories and freshly generated keys. A development checkout needs no hosted account, live credentials or production data.

## Before opening a pull request

1. Describe the user-visible behavior and the failure case your change addresses. For wire or on-disk changes, explain how an older reader will behave.
2. Add a small test with synthetic data. Keep logs free of receipt fields, peer identifiers and paths to private state.
3. Run these checks from the project root with the tools and OpenSSL 3 on your path. [CI](.github/workflows/ci.yml) also validates the Caddy and systemd configurations on Ubuntu.

```sh
python3 scripts/check-proofs.py
node doctor.mjs runtime
node --test
python3 scripts/mesh-demo.py
node stream-demo.mjs
node scripts/soak.mjs 32
python3 scripts/upgrade-check.py
python3 scripts/systemd-drill.py --check
```

The [upgrade check](docs/upgrade.md) needs the v0.2.0 Git history. After committing, run `python3 scripts/verify-release.py HEAD` to check the exact committed files. The live [systemd drill](docs/systemd-drill.md) runs only on disposable GitHub-hosted Ubuntu runners on trusted project pushes.

Do not commit local roles, mirrors, archives or executables. Review `git diff --cached` for unintended data before committing. For sensitive reports, follow [SECURITY.md](SECURITY.md).

## Where to make changes

- [Issuer](issuer.mjs) and [receipt codec](lib/receipt.mjs) define the signed input.
- [Frames](lib/frame.mjs), [transport](lib/mirror.mjs) and [workers](lib/workers.mjs) implement delivery.
- [Stream](lib/stream.mjs) and [ledger](lib/ledger.mjs) manage durable state. Keep the crash-retry test when changing transaction boundaries.
- [PrivateStream.lean](PrivateStream.lean) defines the stream policy. [StreamMain.lean](StreamMain.lean) is the JSON bridge. If a decision changes, update its theorems and runtime tests together. Avoid proof placeholders and new axioms.
- [ProofOfEngagement.lean](ProofOfEngagement.lean) tracks the upstream MIT package pinned in the README. Document any revision change and preserve attribution.

Contributions are welcome under the project’s [MIT license](LICENSE).
