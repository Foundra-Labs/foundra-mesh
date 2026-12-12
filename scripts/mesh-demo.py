#!/usr/bin/env python3
"""Deliver one signed SDK receipt through a store-and-forward Syncthing peer."""

import hashlib
import json
import os
from pathlib import Path
import secrets
import shutil
import signal
import socket
import subprocess
import sys
import tempfile
import time
import xml.etree.ElementTree as ET
from contextlib import ExitStack, contextmanager, suppress


PROJECT = Path(__file__).resolve().parents[1]
# Ignore any Syncthing command-line overrides inherited from a user's live setup.
PEER_ENV = {k: v for k, v in os.environ.items() if not k.startswith("ST")}


def node(script, action, *args, data=None):
    result = subprocess.run(
        ["node", PROJECT / script, action, *args], input=data, capture_output=True, timeout=30
    )
    if result.returncode:
        raise RuntimeError(f"{script} {action} failed. Check dependencies and run lake build.")
    return result.stdout


class Peer:
    def __init__(self, root, name, ports):
        self.name = name
        self.home = root / name / "state"
        self.share = root / name / "sync"
        (self.share / ".stfolder").mkdir(parents=True)
        self.objects = self.share / "objects"

        # Reserve distinct loopback ports until all three configurations are pinned.
        listener = ports.enter_context(socket.socket())
        listener.bind(("127.0.0.1", 0))
        self.address = f"tcp://127.0.0.1:{listener.getsockname()[1]}"
        subprocess.run(
            ["syncthing", "generate", "--home", self.home, "--no-port-probing"],
            env=PEER_ENV, capture_output=True, timeout=15, check=True,
        )
        self.config = ET.parse(self.home / "config.xml")
        self.device = self.config.find("device")
        self.device.set("name", name)
        self.device.find("address").text = self.address

    def connect(self, mode, *neighbors):
        config = self.config.getroot()
        config.find("gui").set("enabled", "false")
        options = config.find("options")
        for option in (
            "globalAnnounceEnabled", "localAnnounceEnabled", "announceLANAddresses",
            "relaysEnabled", "startBrowser", "natEnabled", "crashReportingEnabled",
        ):
            options.find(option).text = "false"
        options.find("urAccepted").text = "-1"
        options.find("autoUpgradeIntervalH").text = "0"
        options.find("stunKeepaliveStartS").text = "0"
        options.find("listenAddress").text = self.address
        options.find("reconnectionIntervalS").text = "2"

        folder = ET.SubElement(
            config, "folder", id="foundra-mesh", path=str(self.share), type=mode,
            rescanIntervalS="2", fsWatcherEnabled="false",
        )
        for peer in (self, *neighbors):
            device_id = peer.device.get("id")
            ET.SubElement(folder, "device", id=device_id)
            if peer is not self:
                device = ET.SubElement(config, "device", id=device_id, name=peer.name)
                ET.SubElement(device, "address").text = peer.address
        self.config.write(self.home / "config.xml", encoding="utf-8")

    @contextmanager
    def running(self):
        process = subprocess.Popen(
            ["syncthing", "serve", "--home", self.home, "--no-browser", "--no-restart",
             "--no-upgrade", "--no-port-probing"],
            env=PEER_ENV, start_new_session=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
        )
        try:
            yield process
        finally:
            # Syncthing may start a supervisor and a separate worker.
            with suppress(ProcessLookupError):
                os.killpg(process.pid, signal.SIGTERM)
            try:
                process.wait(timeout=5)
            except subprocess.TimeoutExpired:
                with suppress(ProcessLookupError):
                    os.killpg(process.pid, signal.SIGKILL)
                process.wait()

    def wait_for(self, name, ciphertext, sender, receiver):
        deadline = time.monotonic() + 45
        target = self.objects / name
        while time.monotonic() < deadline:
            if sender.poll() is not None or receiver.poll() is not None:
                raise RuntimeError(f"A Syncthing peer exited during delivery to {self.name}.")
            if target.is_file():
                if target.read_bytes() != ciphertext:
                    raise RuntimeError(f"Ciphertext mismatch at {self.name}.")
                return
            time.sleep(0.1)
        raise RuntimeError(f"Timed out waiting for the {self.name} copy.")


def prepare(root, objects):
    issuer = root / "issuer"
    context = root / "context.json"
    context.write_text(json.dumps({
        "issuerId": "mesh-demo", "keyId": "demo-key", "campaign": "sdk-trial",
        "audience": "trial-writer", "policyDigest": hashlib.sha256(b"Demo policy").hexdigest(),
    }), encoding="utf-8")
    node("issuer.mjs", "init", issuer, context)
    stream = root / "private"
    node("stream.mjs", "init", stream, issuer / "trust.json")
    now = int(time.time())
    event = {
        "eventId": secrets.token_hex(16), "subject": secrets.token_hex(16),
        "issuedAt": now, "expiresAt": now + 3600,
        "evidenceDigest": hashlib.sha256(b"Synthetic SDK trial completion").hexdigest(),
    }
    signed = node("issuer.mjs", "sign", issuer, data=json.dumps(event).encode())
    node("stream.mjs", "send", stream / "source", data=signed)
    node("stream.mjs", "mirror", stream / "source", "b", objects)
    return stream


def rehearse(root):
    with ExitStack() as ports:
        origin = Peer(root, "origin", ports)
        relay = Peer(root, "relay", ports)
        reader = Peer(root, "reader", ports)
        origin.connect("sendonly", relay)
        relay.connect("receiveonly", origin, reader)
        reader.connect("receiveonly", relay)
        stream = prepare(root, origin.objects)
    (obj,) = origin.objects.iterdir()
    ciphertext = obj.read_bytes()
    with relay.running() as middle:
        with origin.running() as first:
            relay.wait_for(obj.name, ciphertext, first, middle)
        # The origin is offline before the reader starts. They never share a connection.
        with reader.running() as last:
            reader.wait_for(obj.name, ciphertext, middle, last)

    result = json.loads(node("stream.mjs", "receive", stream / "reader", "-", reader.objects))
    if result != {"position": 1, "route": "b", "status": "awarded"}:
        raise RuntimeError("The reader did not award the expected receipt.")
    source_tag = node("stream.mjs", "checkpoint", stream / "source")
    reader_tag = node("stream.mjs", "checkpoint", stream / "reader")
    if len(source_tag) != 32 or source_tag != reader_tag:
        raise RuntimeError("Source and reader checkpoints differ.")


def interrupt(signum, frame):
    raise KeyboardInterrupt


def main():
    if not hasattr(os, "killpg"):
        raise RuntimeError("Run the demo on a POSIX system with process groups.")
    signal.signal(signal.SIGTERM, interrupt)
    for tool in ("node", "age", "age-keygen", "syncthing"):
        if not shutil.which(tool):
            raise RuntimeError(f"Install {tool} and try again.")
    with tempfile.TemporaryDirectory(prefix="foundra-mesh-") as directory:
        rehearse(Path(directory).resolve())
    print("Three loopback peers verified identical ciphertext at both hops.")
    print("Origin offline before reader startup. One receipt awarded. Checkpoints match.")


if __name__ == "__main__":
    try:
        main()
    except KeyboardInterrupt:
        sys.exit("Demo interrupted.")
    except RuntimeError as error:
        sys.exit(str(error))
    except (OSError, subprocess.SubprocessError, ValueError, ET.ParseError, AttributeError):
        sys.exit("Demo failed. Check the Syncthing 2.2.0 installation and local build.")
