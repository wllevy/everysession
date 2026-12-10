"""Read agy's status-line JSON in a temporary terminal without submitting a prompt."""

import fcntl
import json
import os
from pathlib import Path
import pty
import select
import shlex
import signal
import struct
import subprocess
import sys
import tempfile
import termios
import time


def capture(path):
    state = json.load(sys.stdin)
    if state.get("agent_state") != "idle" or not state.get("quota"):
        return
    snapshot = {"quota": state["quota"], "plan_tier": state.get("plan_tier")}
    # The hook can run again while the collector is reading the last snapshot.
    with tempfile.NamedTemporaryFile(mode="w", dir=path.parent, delete=False) as output:
        json.dump(snapshot, output)
    os.replace(output.name, path)


def collect(command, directory):
    path = directory / "quota.json"
    hook = shlex.join([sys.executable, str(Path(__file__).resolve()), "--capture", str(path)])
    settings = json.dumps({"statusLine": {"type": "command", "command": hook, "enabled": True}})
    master, slave = pty.openpty()
    try:
        fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", 40, 120, 0, 0))
        process = subprocess.Popen(
            [*command, "--settings", settings, "--log-file", str(directory / "agy.log")],
            stdin=slave, stdout=slave, stderr=slave, start_new_session=True,
            env={**os.environ, "TERM": "xterm-256color"},
        )
    except BaseException:
        os.close(master)
        raise
    finally:
        os.close(slave)

    try:
        deadline = time.monotonic() + 11
        first = None
        snapshot = None
        while time.monotonic() < deadline and process.poll() is None:
            if select.select([master], [], [], 0.15)[0]:
                try:
                    os.read(master, 65536)
                except OSError:
                    break
            if path.exists():
                snapshot = json.loads(path.read_text())
                first = first or time.monotonic()
                if snapshot.get("plan_tier") or time.monotonic() - first >= 4:
                    break
        return snapshot
    finally:
        os.close(master)
        if process.poll() is None:
            process.terminate()
            try:
                process.wait(timeout=1)
            except subprocess.TimeoutExpired:
                process.kill()
                process.wait()


if __name__ == "__main__":
    if sys.argv[1] == "--capture":
        capture(Path(sys.argv[2]))
    else:
        def stop(_signal, _frame):
            sys.exit(1)

        signal.signal(signal.SIGTERM, stop)
        with tempfile.TemporaryDirectory(prefix="everysession-quota-") as directory:
            data = collect(sys.argv[1:], Path(directory))
            if not data:
                sys.exit(1)
            print(json.dumps(data))
