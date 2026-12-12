#!/usr/bin/env python3
"""Exercise a pinned Mesh v0.2.0 upgrade and binary rollback on synthetic state."""

import json
import os
from pathlib import Path
import signal
import sqlite3
import subprocess
import sys
import tempfile
import time
from contextlib import closing


CURRENT = Path(__file__).resolve().parents[1]
BASE = "283fbbe0372328b5fb2fdc1576e81faafd5934e3"


def require(condition, message):
    if not condition:
        raise SystemExit(message)


def node(checkout, *args, data=None, expected=0):
    result = subprocess.run(
        ["node", *args], cwd=checkout, input=data, capture_output=True, timeout=30,
    )
    require(result.returncode == expected, "Unexpected process exit during the compatibility check.")
    return result.stdout


def query(path, sql):
    with closing(sqlite3.connect(path.as_uri() + "?mode=ro", uri=True)) as db:
        return db.execute(sql).fetchall()


def schemas(root):
    files = ("source/stream.sqlite", "reader/stream.sqlite", "reader/awards.sqlite")
    return [
        (query(root / name, "PRAGMA user_version"),
         query(root / name, "SELECT type, name, sql FROM sqlite_schema ORDER BY type, name"))
        for name in files
    ]


def build_versions(root):
    previous = root / "previous"
    previous.mkdir()
    archive = root / "previous.tar"
    result = subprocess.run(
        ["git", "archive", "--format=tar", "-o", archive, BASE], cwd=CURRENT, capture_output=True,
    )
    require(result.returncode == 0, "Missing v0.2.0 history. Use a full Git checkout.")
    subprocess.run(["tar", "-xf", archive, "-C", previous], check=True, capture_output=True)
    for checkout in (previous, CURRENT):
        subprocess.run(["lake", "build"], cwd=checkout, check=True, timeout=300)
    return previous


def exercise(root, previous):
    issuer = root / "issuer"
    context = root / "context.json"
    context.write_text(json.dumps({
        "issuerId": "synthetic", "keyId": "first", "campaign": "upgrade",
        "audience": "local", "policyDigest": "a" * 64,
    }), encoding="utf-8")
    node(previous, "issuer.mjs", "init", issuer, context)
    stream = root / "stream"
    fresh = root / "fresh"
    node(previous, "stream.mjs", "init", stream, issuer / "trust.json")
    node(CURRENT, "stream.mjs", "init", fresh, issuer / "trust.json")
    baseline = schemas(stream)
    require(schemas(fresh) == baseline, "Fresh SQLite schemas differ.")

    source, reader = stream / "source", stream / "reader"
    a, b = root / "a", root / "b"
    ledger = reader / "awards.sqlite"
    awards = "SELECT * FROM awards ORDER BY eventId"
    cursor = "SELECT position, digest FROM cursor WHERE id = 1"
    issued = int(time.time())

    def enqueue(checkout, position):
        event = {
            "eventId": f"trial-{position}", "subject": f"subject-{position}",
            "issuedAt": issued, "expiresAt": issued + (3600 if position == 2 else 7200),
            "evidenceDigest": f"{position:064x}",
        }
        signed = node(checkout, "issuer.mjs", "sign", issuer, data=json.dumps(event).encode())
        result = node(checkout, "stream.mjs", "send", source, data=signed)
        require(json.loads(result) == {"position": position, "status": "queued"}, "Enqueue failed.")
        return signed

    def deliver(checkout, position, route, status):
        paths = (a, "-") if route == "a" else ("-", b)
        result = node(checkout, "stream.mjs", "receive", reader, *paths)
        expected = {"position": position, "route": route, "status": status}
        require(json.loads(result) == expected, "Unexpected delivery outcome.")

    first = enqueue(previous, 1)
    enqueue(previous, 2)
    enqueue(previous, 3)
    node(previous, "stream.mjs", "mirror", source, "a", a)
    deliver(previous, 1, "a", "awarded")
    saved = query(ledger, awards)
    require(len(saved) == 1, "Missing initial award.")
    # Kill just the disposable old reader between the two real SQLite commits.
    node(previous, "--input-type=module", "-e", """
        import { receive } from './lib/stream.mjs';
        await receive(process.argv[1], process.argv[2], '-', {
            afterRedemption: () => process.kill(process.pid, 'SIGKILL'),
        });
    """, reader, a, expected=-signal.SIGKILL)
    committed = query(ledger, awards)
    require(len(committed) == 2 and committed[:1] == saved, "Unexpected award history after interruption.")
    require(query(ledger, cursor)[0][0] == 2 and query(reader / "stream.sqlite", cursor)[0][0] == 1,
            "Expected the interrupted ledger to lead by one slot.")

    # The upgraded source reconstructs B from the original outbox. The replay
    # uses the service's clock hook so the drill never waits for real expiry.
    duplicate = node(CURRENT, "stream.mjs", "send", source, data=first)
    require(json.loads(duplicate) == {"position": 1, "status": "already_queued"}, "Lost retry identity.")
    node(CURRENT, "stream.mjs", "mirror", source, "b", b)
    response = node(CURRENT, "--input-type=module", "-e", """
        import { receive } from './lib/stream.mjs';
        const result = await receive(process.argv[1], '-', process.argv[2], {
            now: () => Number(process.argv[3]),
        });
        console.log(JSON.stringify(result));
    """, reader, b, str(issued + 3601))
    require(json.loads(response) == {"position": 2, "route": "b", "status": "retry"},
            "Failed to replay the committed claim after expiry.")
    require(query(ledger, awards) == committed, "Replay changed a saved award.")
    deliver(CURRENT, 3, "b", "awarded")
    upgraded = query(ledger, awards)
    require(len(upgraded) == 3 and upgraded[:2] == committed, "Backlog recovery changed award history.")

    enqueue(CURRENT, 4)
    node(CURRENT, "stream.mjs", "mirror", source, "b", b)
    deliver(previous, 4, "b", "awarded")
    final = query(ledger, awards)
    require(len(final) == 4 and final[:3] == upgraded, "Rollback changed award history.")
    require(schemas(stream) == baseline, "The existing SQLite schemas changed.")
    head = node(CURRENT, "stream.mjs", "checkpoint", source)
    require(len(head) == 32 and head == node(previous, "stream.mjs", "checkpoint", reader),
            "Checkpoints differ after rollback.")
    require(query(ledger, cursor) == query(reader / "stream.sqlite", cursor),
            "The ledger and reader diverged after rollback.")


if __name__ == "__main__":
    os.umask(0o077)
    try:
        with tempfile.TemporaryDirectory(prefix="mesh-upgrade-") as directory:
            root = Path(directory).resolve()
            exercise(root, build_versions(root))
    except (OSError, subprocess.SubprocessError, sqlite3.Error, ValueError, IndexError):
        sys.exit("Upgrade check failed. Check the local build, prerequisites and available space.")
    print("v0.2.0 upgrade and reader rollback passed. Four awards, one retry, matching checkpoints and schemas.")
