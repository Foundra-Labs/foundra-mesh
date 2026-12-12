#!/usr/bin/env python3
"""Check the production units locally or exercise them in a disposable Actions VM."""

import argparse
from contextlib import ExitStack
import grp
import hashlib
import json
import os
from pathlib import Path
import platform
import pwd
import re
import secrets
import shutil
import signal
import subprocess
import tempfile
import time


ROOT = Path(__file__).resolve().parents[1]
PREFIX = "mesh-drill-" + secrets.token_hex(5)
APP = Path("/opt") / PREFIX
UNITS = Path("/run/systemd/system")
PUBLISH = PREFIX + "-publish@"
FOLLOW = PREFIX + "-follow.service"
WORKERS = [PUBLISH + "a.service", PUBLISH + "b.service", FOLLOW]


def state(role):
    return Path("/var/lib") / (PREFIX + "-" + role)


def run(*command, data=b"", check=True):
    return subprocess.run(command, input=data, cwd="/", capture_output=True, check=check, timeout=90)


def admin(*command, **kwargs):
    return run("sudo", "-n", *command, **kwargs).stdout


def as_role(role, *command, data=b""):
    return admin("-u", PREFIX + "-" + role, *command, data=data)


def node(role, script, *args, data=b""):
    return as_role(role, "/usr/bin/env", f"PATH={APP}/.mesh-bin:/usr/bin:/bin",
                   "node", APP / script, *args, data=data)


def render(work, local_check):
    files = []
    for suffix in ("publish@.service", "follow.service"):
        template = ROOT / "deploy/systemd" / ("foundra-mesh-" + suffix)
        unit = template.read_text().replace("/etc/foundra-mesh", str(APP))
        unit = unit.replace("foundra-mesh", PREFIX)
        unit = re.sub(r"^(User|Group)=mesh-(source|reader)$", rf"\1={PREFIX}-\2", unit, flags=re.M)
        role = "source" if suffix.startswith("publish") else "reader"
        required = [f"User={PREFIX}-{role}", f"Group={PREFIX}-{role}",
                    f"StateDirectory={PREFIX}-{role}"]
        if not all(field in unit for field in required):
            raise RuntimeError("Worker identity or state path changed. Review the template.")
        target = work / (PREFIX + "-" + suffix)
        target.write_text(unit)
        files.append(target)
    # Verify concrete instance names, including on systemd releases without --instance.
    instances = [work / name for name in WORKERS[:2]]
    for instance in instances:
        shutil.copyfile(files[0], instance)
    command = ["systemd-analyze"]
    env = os.environ.copy()
    if local_check:
        command.append("--user")
        env["XDG_RUNTIME_DIR"] = str(work)
    subprocess.run([*command, "verify", *instances, files[1]], env=env, check=True, timeout=30)
    return files


def remove_account(user):
    admin("userdel", user)
    try:
        grp.getgrnam(user)
    except KeyError:
        return  # userdel already removed the matching group.
    admin("groupdel", user)


def prepare(work, files, cleanup):
    for role in ("source", "reader"):
        user = PREFIX + "-" + role
        admin("useradd", "--system", "--user-group", "--no-create-home",
              "--shell", "/usr/sbin/nologin", user)
        cleanup.callback(remove_account, user)
    # mkdir is exclusive. Register cleanup only after each fresh path exists.
    for directory in (APP, state("source"), state("reader"), state("export-a"), state("export-b")):
        admin("mkdir", "-m", "0755" if directory == APP else "0700", directory)
        cleanup.callback(admin, "rm", "-rf", "--", directory)
    admin("mkdir", "-m", "0755", APP / "lib")
    admin("install", "-m", "0644", "-t", APP / "lib", *(ROOT / "lib").glob("*.mjs"))
    for script in ("stream.mjs", "status.mjs", "progress.mjs", "issuer.mjs"):
        admin("install", "-m", "0644", ROOT / script, APP / script)
    for tool in ("node", "age", "age-keygen"):
        executable = shutil.which(tool)
        if not executable:
            raise RuntimeError(f"Install {tool} before starting the drill")
        admin("install", "-D", "-m", "0755", Path(executable).resolve(), APP / ".mesh-bin" / tool)
    policy = Path(".lake/build/bin/meshPolicy")
    admin("install", "-D", "-m", "0755", ROOT / policy, APP / policy)

    context = work / "context.json"
    context.write_text(json.dumps(dict(issuerId="demo", keyId="sample", campaign="trial",
                                       audience="writer", policyDigest="a" * 64)))
    run("node", ROOT / "issuer.mjs", "init", work / "issuer", context)
    run("node", ROOT / "stream.mjs", "init", work / "stream", work / "issuer/trust.json")
    for role in ("source", "reader"):
        admin("cp", "-a", str(work / "stream" / role) + "/.", state(role))
        owner = PREFIX + "-" + role
        admin("chown", "-R", owner + ":" + owner, state(role))
    routes = work / "reader.env"
    routes.write_text(f"MESH_ROUTE_A={state('reader')}/a\nMESH_ROUTE_B={state('reader')}/b\n")
    admin("install", "-m", "0600", routes, APP / routes.name)

    cleanup.callback(admin, "systemctl", "daemon-reload")
    for unit in files:
        path = UNITS / unit.name
        if os.path.lexists(path):
            raise RuntimeError("Unexpected unit name collision")
        admin("install", "-m", "0644", unit, path)
        cleanup.callback(admin, "rm", "-f", "--", path)
    admin("systemctl", "daemon-reload")
    cleanup.callback(admin, "systemctl", "stop", *WORKERS)


def submit(work, position):
    now = int(time.time())
    event = dict(eventId=f"event-{position}", subject=f"subject-{position}",
                 evidenceDigest=hashlib.sha256(str(position).encode()).hexdigest(),
                 issuedAt=now, expiresAt=now + 3600)
    signed = run("node", ROOT / "issuer.mjs", "sign", work / "issuer",
                 data=json.dumps(event).encode()).stdout
    result = node("source", "stream.mjs", "send", state("source"), data=signed)
    if json.loads(result) != {"status": "queued", "position": position}:
        raise RuntimeError("Unexpected queue position")


def wait_for(check, description):
    deadline = time.monotonic() + 30
    while time.monotonic() < deadline:
        if check():
            return
        time.sleep(0.25)
    raise RuntimeError("Timed out waiting for " + description)


def deliver(route, position):
    # Model a local courier. Only complete route objects cross the account boundary.
    export = state("export-" + route)
    inbox = state("reader") / route

    def objects():
        names = as_role("source", "ls", "-1", export).decode().splitlines()
        return [name for name in names if re.fullmatch("[0-9a-f]{64}", name)]

    wait_for(lambda: len(objects()) == position, f"publisher {route}")
    as_role("reader", "mkdir", inbox)
    for name in objects():
        frame = as_role("source", "cat", export / name)
        if len(frame) != 70660:
            raise RuntimeError("Unexpected frame size")
        as_role("reader", "tee", inbox / ".pending", data=frame)
        as_role("reader", "mv", inbox / ".pending", inbox / name)

    def caught_up():
        try:
            result = json.loads(node("reader", "status.mjs", "reader", state("reader")))
        except subprocess.CalledProcessError as error:
            if error.returncode == 3:
                return False  # The ledger can briefly lead its cursor by one slot.
            raise
        return result["awards"] == result["readThrough"] == result["ledgerThrough"] == position

    wait_for(caught_up, f"reader at position {position}")
    source = json.loads(node("source", "status.mjs", "source", state("source")))
    tags = [node(role, "stream.mjs", "checkpoint", state(role)) for role in ("source", "reader")]
    if source["queuedThrough"] != position or len(tags[0]) != 32 or tags[0] != tags[1]:
        raise RuntimeError("Source and reader disagree")
    request = node("source", "progress.mjs", "challenge", state("source"))
    reply = node("reader", "progress.mjs", "answer", state("reader"), data=request)
    challenge = state("source") / "mesh-challenge.json"
    as_role("source", "tee", challenge, data=request)
    report = node("source", "progress.mjs", "compare", state("source"), challenge, data=reply)
    if json.loads(report)["status"] != "caught_up":
        raise RuntimeError("Reader progress was not confirmed")
    print(f"Route {route.upper()} through position {position}. Awards and authenticated progress agree.")


def exercise(work):
    admin("systemctl", "start", *WORKERS)
    submit(work, 1)
    deliver("a", 1)
    admin("systemctl", "stop", WORKERS[0])
    as_role("reader", "mv", state("reader") / "a", state("reader") / "offline")
    submit(work, 2)
    submit(work, 3)
    deliver("b", 3)
    admin("systemctl", "restart", FOLLOW)
    admin("systemctl", "start", WORKERS[0])
    submit(work, 4)
    deliver("a", 4)
    for unit in WORKERS:
        admin("systemctl", "is-active", "--quiet", unit)


def require_runner():
    system = platform.freedesktop_os_release()
    if not (os.getenv("GITHUB_ACTIONS") == "true" and os.getenv("MESH_RUNNER_ENVIRONMENT") == "github-hosted"
            and system["ID"] == "ubuntu" and system["VERSION_ID"] == "24.04"
            and os.getuid() != 0 and pwd.getpwuid(os.getuid()).pw_name == "runner"
            and Path("/proc/1/comm").read_text().strip() == "systemd"):
        raise SystemExit("The live drill requires a disposable GitHub-hosted Ubuntu 24.04 runner.")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    modes = parser.add_mutually_exclusive_group(required=True)
    modes.add_argument("--check", action="store_true", help="verify temporary unit files only")
    modes.add_argument("--github-hosted", action="store_true", help="exercise temporary system services")
    args = parser.parse_args()
    if args.github_hosted:
        require_runner()
    signal.signal(signal.SIGTERM, lambda *_: sys.exit(143))
    with tempfile.TemporaryDirectory() as tmp, ExitStack() as cleanup:
        work = Path(tmp)
        files = render(work, args.check)
        if args.check:
            print("Isolated publisher instances and follower passed systemd-analyze verify.")
            return
        prepare(work, files, cleanup)
        try:
            exercise(work)
        except Exception:
            for name, unit in zip(("A", "B", "reader"), WORKERS):
                fields = "ActiveState,SubState,Result,ExecMainStatus,NRestarts"
                details = admin("systemctl", "show", unit, "-p", fields, check=False)
                print(name, *details.decode().splitlines(), file=sys.stderr)
            raise
    print("Four awards survived route loss and follower restart. Temporary units and state removed.")


if __name__ == "__main__":
    main()
