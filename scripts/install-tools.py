#!/usr/bin/env python3
"""Install the pinned Linux x86-64 mesh tools into one directory."""

import argparse
import filecmp
import hashlib
import io
import os
import platform
import shutil
import tarfile
import tempfile
import urllib.request
from pathlib import Path


# SHA-256 digests from the upstream GitHub release assets. Extract only named files.
RELEASES = (
    (
        "FiloSottile/age/releases/download/v1.4.0/age-v1.4.0-linux-amd64.tar.gz",
        "63d2f666efd5456eff86c956449ecb322f2b6eb6c5a5af4714ebb318650867cd",
        ("age/age", "age/age-keygen"),
    ),
    (
        "caddyserver/caddy/releases/download/v2.11.9/caddy_2.11.9_linux_amd64.tar.gz",
        "5b8cb7faf8726a2028ad96a66e54e6e81e8f361bc6175e5d22bbd997cc5177fb",
        ("caddy",),
    ),
    (
        "syncthing/syncthing/releases/download/v2.2.0/syncthing-linux-amd64-v2.2.0.tar.gz",
        "7482a95771c7ac7adf1b59dd1c471ca11ab54387c35557a209d09a7b363dcda4",
        ("syncthing-linux-amd64-v2.2.0/syncthing",),
    ),
)


def stage_release(staging, path, digest, members):
    with urllib.request.urlopen("https://github.com/" + path, timeout=90) as response:
        data = response.read(64 * 1024 * 1024)
    if hashlib.sha256(data).hexdigest() != digest:
        raise SystemExit(f"SHA-256 mismatch for {path}")

    with tarfile.open(fileobj=io.BytesIO(data), mode="r:gz") as archive:
        for name in members:
            member = archive.getmember(name)
            if not member.isfile():
                raise SystemExit(f"Expected a regular file for {name}")
            binary = staging / Path(name).name
            with archive.extractfile(member) as source, binary.open("xb") as output:
                shutil.copyfileobj(source, output)
            binary.chmod(0o755)


def install(directory):
    directory.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=directory) as temp:
        staging = Path(temp)
        for release in RELEASES:
            stage_release(staging, *release)

        pending = []
        for binary in staging.iterdir():
            target = directory / binary.name
            if not os.path.lexists(target):
                pending.append((binary, target))
            elif (target.is_symlink() or not target.is_file() or not os.access(target, os.X_OK)
                  or not filecmp.cmp(binary, target, shallow=False)):
                raise SystemExit(f"Refusing to replace {target}")

        # Exclusive links also protect against a concurrent install after the checks.
        for binary, target in pending:
            os.link(binary, target)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("directory", type=Path)
    args = parser.parse_args()
    if platform.system() != "Linux" or platform.machine() != "x86_64":
        parser.error("This installer requires Linux x86-64")
    install(args.directory)
