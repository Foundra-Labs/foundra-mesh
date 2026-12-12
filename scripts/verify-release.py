#!/usr/bin/env python3
"""Build and smoke-test a trusted local Mesh tag, full commit ID or HEAD."""

import argparse
import hashlib
import io
import json
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tarfile
import tempfile


PROJECT = Path(__file__).resolve().parents[1]


def git(*args):
    return subprocess.check_output(["git", "--no-replace-objects", *args], cwd=PROJECT)


def resolve(ref):
    if ref != "HEAD" and not re.fullmatch(r"[0-9a-fA-F]{40}|[0-9a-fA-F]{64}", ref):
        ref = "refs/tags/" + ref.removeprefix("refs/tags/")
        git("check-ref-format", ref)
    return git("rev-parse", "--verify", "--end-of-options", ref + "^{commit}").decode().strip()


def unpack(commit, root):
    # A local export-ignore attribute or a content filter can change git archive.
    # Compare every extracted file with the blob recorded in the selected tree.
    blobs = {}
    for row in git("ls-tree", "-rz", commit).split(b"\0"):
        if not row:
            continue
        metadata, name = row.decode().split("\t", 1)
        mode, kind, oid = metadata.split()
        if kind != "blob" or mode not in ("100644", "100755"):
            raise SystemExit("Expected only regular source files in the release.")
        blobs[name] = (oid, mode == "100755")
    algorithm = "sha1" if len(commit) == 40 else "sha256"
    data = git("-c", "tar.umask=0022", "archive", "--format=tar", commit)
    with tarfile.open(fileobj=io.BytesIO(data), mode="r:") as archive:
        for member in archive:
            if member.isdir():
                continue
            path = Path(member.name)
            if not member.isfile() or path.is_absolute() or ".." in path.parts:
                raise SystemExit("Invalid source archive entry.")
            if (set(path.parts) & {".git", ".lake", ".mesh-bin", "node_modules", "source", "reader", "issuer"}
                    or path.suffix in {".agekey", ".pem", ".key", ".sqlite"}):
                raise SystemExit("Unexpected build or role state in release.")
            content = archive.extractfile(member).read()
            blob = hashlib.new(algorithm, f"blob {len(content)}\0".encode() + content)
            executable = bool(member.mode & 0o111)
            if (blob.hexdigest(), executable) != blobs.pop(member.name, None):
                raise SystemExit("Archive contents differ from the selected commit.")
            target = root / path
            target.parent.mkdir(parents=True, exist_ok=True)
            with target.open("xb") as output:
                output.write(content)
            if executable:
                target.chmod(0o700)
    if blobs:
        raise SystemExit("Archive omitted tracked files.")
    print("Local tar SHA-256", hashlib.sha256(data).hexdigest(), flush=True)


def verify(root):
    if not (root / "scripts/check-proofs.py").is_file() or not (root / "doctor.mjs").is_file():
        raise SystemExit("Choose a release with proof and runtime checks (v0.2.0 or later).")
    if (root / "lean-toolchain").read_text().strip() != "leanprover/lean4:v4.36.0":
        raise SystemExit("Expected the Mesh Lean 4.36.0 pin.")
    if json.loads((root / "lake-manifest.json").read_text()).get("packages") != []:
        raise SystemExit("Expected a self-contained Lean build.")

    def output(*command):
        return subprocess.check_output(command, cwd=root, text=True).strip()

    if output("node", "--version") != "v24.22.3":
        raise SystemExit("Use Node.js 24.22.3.")
    if output("caddy", "version").split()[:1] != ["v2.11.9"]:
        raise SystemExit("Use Caddy 2.11.9.")
    if "(Lean version 4.36.0)" not in output("lake", "--version"):
        raise SystemExit("Use the Lake included with Lean 4.36.0.")
    subprocess.run([sys.executable, "scripts/check-proofs.py"], cwd=root, check=True)
    subprocess.run(["node", "doctor.mjs", "runtime"], cwd=root, check=True)
    demo = json.loads(output("node", "stream-demo.mjs"))
    if demo.get("awards") != 3 or demo.get("matchingCheckpoints") != 3:
        raise SystemExit("Expected three awards and three matching checkpoints.")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("ref", nargs="?", default="HEAD")
    args = parser.parse_args()
    if sys.version_info < (3, 10):
        parser.error("Use Python 3.10 or newer.")
    required = ["git", "node", "lake", "cc", "age", "age-keygen", "caddy"]
    missing = [tool for tool in required if not shutil.which(tool)]
    if missing:
        parser.error("Missing tools on PATH: " + ", ".join(missing))
    commit = resolve(args.ref)
    print("Mesh commit", commit, flush=True)
    with tempfile.TemporaryDirectory(prefix="mesh-release-") as directory:
        root = Path(directory)
        unpack(commit, root)
        verify(root)
    print("Passed clean build, proof replay, runtime checks and three checkpoint comparisons.")


if __name__ == "__main__":
    try:
        main()
    except subprocess.CalledProcessError as error:
        sys.exit(f"Failed command: {' '.join(error.cmd)}")
    except (OSError, ValueError, tarfile.TarError) as error:
        sys.exit(f"Release verification failed: {error}")
