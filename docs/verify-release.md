# Verify a Mesh source release

Use a fresh directory on Linux x86-64 with Git, Python 3.10+, Node.js 24.22.3, a C compiler and Lean 4.36.0 with Lake. Obtain the expected **full release commit ID** through an authenticated channel you trust before running any scripts. The verifier executes code from the selected commit.

## Get the source

For a public tag, fetch that tag into an empty repository.

```sh
tag=v0.3.0-alpha.1
git init foundra-mesh
cd foundra-mesh
git fetch --no-tags https://github.com/Foundra-Labs/foundra-mesh.git "refs/tags/$tag:refs/tags/$tag"
```

For an offline handoff, place a self-contained Git bundle named `foundra-mesh.bundle` in the starting directory. Compare the SHA-256 output with the sender’s authenticated bundle digest. Then import the tag.

```sh
sha256sum foundra-mesh.bundle
tag=v0.3.0-alpha.1
git init foundra-mesh
cd foundra-mesh
git bundle verify ../foundra-mesh.bundle
git fetch --no-tags ../foundra-mesh.bundle "refs/tags/$tag:refs/tags/$tag"
```

For either route, resolve the tag to its commit.

```sh
git --no-replace-objects rev-parse --verify "refs/tags/$tag^{commit}"
```

Compare the result with the independently obtained ID. Stop on a mismatch. If the publisher supplies a signed tag, use `git verify-tag "$tag"` and confirm the signing key fingerprint independently. A digest detects changed bytes. Bundle verification checks Git structure and prerequisite history. Publisher identity depends on the trusted source of the expected ID or signing key.

## Build and exercise the release

```sh
git switch --detach "refs/tags/$tag"
python3 scripts/install-tools.py "$PWD/.mesh-bin"
export PATH="$PWD/.mesh-bin:$PATH"
python3 scripts/verify-release.py HEAD
```

The installer downloads hash-pinned tools. For offline work, skip installation and put preverified age and age-keygen 1.4.0, Caddy 2.11.9 and the installed Lean toolchain on an absolute `PATH` first. Elan can attempt a download if the pinned toolchain is missing.

From an existing trusted checkout, `python3 scripts/verify-release.py` defaults to `HEAD`. Pass a local tag or full commit ID to check another revision. The target needs the proof checker and runtime doctor introduced in v0.2.0.

The verifier resolves the commit once, compares a local Git archive with every tracked blob and executable bit, and builds in a new temporary directory. Uncommitted edits, local role directories and old build products stay outside the snapshot. The printed SHA-256 identifies the local uncompressed tar stream. Bundle files and compressed release downloads have their own digests.

Success requires [proof replay](proofs.md), a [ready runtime](health.md) and three matching checkpoints. The synthetic demo reads from the first loopback relay, the second after the first stops, then a disk copy after both stop. A failed step exits nonzero. The temporary build disappears on exit. To keep a local build, run `lake build` in the verified clean checkout.
