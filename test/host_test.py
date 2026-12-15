#!/usr/bin/python3
"""Drives the native host over the same framed JSON protocol the browser uses."""

import base64
import json
import os
import re
import secrets
import select
import struct
import subprocess
import sys
import tempfile
import time
import unittest

HOST_DIR = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "host")
HOST = os.path.join(HOST_DIR, "termtabs_host.py")
TIMEOUT = 15

sys.path.insert(0, HOST_DIR)
import termtabs_host  # noqa: E402


def frame(message):
    data = json.dumps(message).encode()
    return struct.pack("@I", len(data)) + data


def request(message):
    """Sends one message the way the options page's sendNativeMessage does and returns the reply."""
    stdout = subprocess.run([HOST], input=frame(message), capture_output=True, timeout=TIMEOUT).stdout
    (length,) = struct.unpack("@I", stdout[:4])
    return json.loads(stdout[4 : 4 + length])


class Host:
    def __init__(self, cols=80, rows=24, cwd=None, session=None, auto_ack=True):
        self.process = subprocess.Popen([HOST], stdin=subprocess.PIPE, stdout=subprocess.PIPE)
        self.buffer = b""
        self.output = bytearray()
        self.received_bytes = 0
        self.messages = []
        self.exit_code = None
        self.auto_ack = auto_ack

        spawn = {"type": "spawn", "cols": cols, "rows": rows}
        if cwd:
            spawn["cwd"] = cwd
        if session:
            spawn["session"] = session
        self.send(spawn)

    def send(self, message):
        self.process.stdin.write(frame(message))
        self.process.stdin.flush()

    def type(self, text):
        self.send({"type": "input", "data": base64.b64encode(text.encode()).decode()})

    def close(self):
        if self.process.poll() is None:
            self.process.kill()
        self.process.wait()
        self.process.stdin.close()
        self.process.stdout.close()

    def read_messages(self, deadline):
        fd = self.process.stdout.fileno()
        while time.time() < deadline:
            readable, _, _ = select.select([fd], [], [], max(0, deadline - time.time()))
            if not readable:
                return
            chunk = os.read(fd, 65536)
            if not chunk:
                return
            self.buffer += chunk
            while len(self.buffer) >= 4:
                (length,) = struct.unpack("@I", self.buffer[:4])
                if len(self.buffer) < 4 + length:
                    break
                message = json.loads(self.buffer[4 : 4 + length])
                self.buffer = self.buffer[4 + length :]
                if message["type"] == "output":
                    data = base64.b64decode(message["data"])
                    self.output += data
                    self.received_bytes += len(data)
                    if self.auto_ack:
                        self.send({"type": "ack", "bytes": len(data)})
                else:
                    self.messages.append(message)
                    if message["type"] == "exit":
                        self.exit_code = message["code"]
            return

    # Returns the match and the output before it, scanning only new bytes so large output stays linear
    def wait_for(self, pattern):
        regex = re.compile(pattern)
        deadline = time.time() + TIMEOUT
        start = 0
        while time.time() < deadline:
            match = regex.search(self.output, start)
            if match:
                # Re-match on a copy, the match object reads from the buffer that is trimmed next
                consumed = bytes(self.output[: match.end()])
                del self.output[: match.end()]
                match = regex.search(consumed, match.start())
                return match, consumed[: match.start()]
            start = max(0, len(self.output) - 256)
            self.read_messages(deadline)
        raise AssertionError(f"timed out waiting for {pattern!r}, last output: {self.output[-500:]!r}")

    def wait_for_message(self, message_type, predicate=lambda message: True):
        deadline = time.time() + TIMEOUT
        while time.time() < deadline:
            for index, message in enumerate(self.messages):
                if message["type"] == message_type and predicate(message):
                    return self.messages.pop(index)
            self.read_messages(deadline)
        raise AssertionError(f"timed out waiting for a {message_type!r} message, got {self.messages!r}")

    def wait_for_exit(self):
        deadline = time.time() + TIMEOUT
        while self.exit_code is None and time.time() < deadline:
            self.read_messages(deadline)
        return self.exit_code

    def wait_for_quiet(self, seconds):
        quiet_since = time.time()
        while time.time() - quiet_since < seconds:
            received_before = self.received_bytes
            self.read_messages(time.time() + 0.5)
            if self.received_bytes != received_before:
                quiet_since = time.time()


class HostTest(unittest.TestCase):
    def setUp(self):
        self.host = self.start_host()

    def start_host(self, **options):
        host = Host(**options)
        self.addCleanup(host.close)
        return host

    # Markers use shell arithmetic so the echoed command line never matches the pattern
    def test_runs_commands_and_reports_window_size(self):
        self.host.type("stty size; echo marker-$((40+2))\n")
        self.host.wait_for(rb"24 80\r\n")
        self.host.wait_for(rb"marker-42")

    def test_resize(self):
        self.host.send({"type": "resize", "cols": 132, "rows": 40})
        self.host.type("stty size; echo marker-$((40+2))\n")
        self.host.wait_for(rb"40 132\r\n")
        self.host.wait_for(rb"marker-42")

    def test_environment(self):
        self.host.type('echo "term=$TERM;"; echo marker-$((40+2))\n')
        self.host.wait_for(rb"term=xterm-256color;")
        self.host.wait_for(rb"marker-42")

    def test_sigpipe_is_not_ignored(self):
        self.host.type("yes | head -n 1 >/dev/null; echo marker-$((40+2))\n")
        _, before = self.host.wait_for(rb"marker-42")
        self.assertNotIn(b"Broken pipe", before)

    def test_large_output(self):
        self.host.type("seq 1 300000; echo marker-$((40+2))\n")
        _, before = self.host.wait_for(rb"marker-42")
        self.assertIn(b"\r\n300000\r\n", before)

    # Far more than the pty input queue holds, so the host has to wait for the reader instead of blocking
    def test_large_input(self):
        self.host.type("wc -c\n" + ("x" * 100 + "\n") * 3000 + "\x04")
        self.host.wait_for(rb"\b303000\b")

    def test_exit_reports_code(self):
        self.host.type("exit 3\n")
        self.assertEqual(self.host.wait_for_exit(), 3)
        self.assertEqual(self.host.process.wait(timeout=TIMEOUT), 0)

    def test_closing_stdin_ends_shell(self):
        self.host.type("echo pid-$$-$((40+2))\n")
        match, _ = self.host.wait_for(rb"pid-(\d+)-42")
        shell_pid = int(match.group(1))
        self.host.process.stdin.close()
        self.assertEqual(self.host.process.wait(timeout=TIMEOUT), 0)

        deadline = time.time() + TIMEOUT
        while time.time() < deadline:
            try:
                os.kill(shell_pid, 0)
            except ProcessLookupError:
                return
            time.sleep(0.1)
        self.fail(f"shell {shell_pid} still running after the host exited")

    def test_output_pauses_until_acknowledged(self):
        host = self.start_host(auto_ack=False)
        host.type("seq 1 400000; echo marker-$((40+2))\n")
        host.wait_for_quiet(2)
        self.assertGreater(host.received_bytes, termtabs_host.MAX_UNACKED_OUTPUT // 2)
        self.assertLessEqual(
            host.received_bytes, termtabs_host.MAX_UNACKED_OUTPUT + termtabs_host.MAX_OUTPUT_CHUNK
        )
        self.assertNotIn(b"marker-42", host.output)

        host.auto_ack = True
        host.send({"type": "ack", "bytes": host.received_bytes})
        host.wait_for(rb"marker-42")

    def test_busy_tracks_foreground_job(self):
        self.host.type("echo marker-$((40+2))\n")
        self.host.wait_for(rb"marker-42")

        # Let prompt rendering finish so its helper processes can't count as the job under test
        self.host.wait_for_quiet(1.5)
        self.host.messages.clear()

        self.host.type("sleep 3\n")
        self.host.wait_for_message("busy", lambda message: message["value"] is True)
        self.host.wait_for_message("busy", lambda message: message["value"] is False)

    def test_cwd_follows_cd(self):
        directory = os.path.realpath(tempfile.mkdtemp())
        self.addCleanup(os.rmdir, directory)
        self.host.type(f"cd '{directory}' && echo marker-$((40+2))\n")
        self.host.wait_for(rb"marker-42")
        self.host.send({"type": "cwd"})
        self.assertEqual(self.host.wait_for_message("cwd")["path"], directory)

    def test_spawn_starts_in_cwd(self):
        directory = tempfile.mkdtemp()
        self.addCleanup(os.rmdir, directory)
        host = self.start_host(cwd=directory)
        host.type('echo "pwd=$PWD;"; echo marker-$((40+2))\n')
        host.wait_for(re.escape(f"pwd={directory};".encode()))
        host.wait_for(rb"marker-42")

    def test_spawn_with_missing_cwd_starts_at_home(self):
        host = self.start_host(cwd="/nonexistent/termtabs")
        host.type('echo "pwd=$PWD;"; echo marker-$((40+2))\n')
        host.wait_for(re.escape(f"pwd={os.path.expanduser('~')};".encode()))
        host.wait_for(rb"marker-42")

    def test_invalid_session_name_falls_back_to_shell(self):
        host = self.start_host(session="termtabs-x; touch /tmp/oops")
        self.assertIn("invalid tmux session name", host.wait_for_message("error")["message"])
        host.type("echo marker-$((40+2))\n")
        host.wait_for(rb"marker-42")

    def test_sessions_request_without_spawn(self):
        reply = request({"type": "sessions"})
        self.assertEqual(reply["type"], "sessions")
        self.assertEqual(reply["tmux"], termtabs_host.find_tmux() is not None)


@unittest.skipUnless(termtabs_host.find_tmux(), "tmux is not installed")
class TmuxTest(unittest.TestCase):
    def setUp(self):
        self.session = "termtabs-test" + secrets.token_hex(4)
        tmux = termtabs_host.find_tmux()
        self.addCleanup(subprocess.run, [tmux, "kill-session", "-t", f"={self.session}"], capture_output=True)

    def start_host(self, **options):
        host = Host(session=self.session, **options)
        self.addCleanup(host.close)
        return host

    def session_names(self):
        return [session["name"] for session in request({"type": "sessions"})["sessions"]]

    def test_session_survives_closing_the_tab(self):
        first = self.start_host()
        first.type("export TERMTABS_MARK=survived; echo marker-$((40+2))\n")
        first.wait_for(rb"marker-42")
        first.process.stdin.close()
        self.assertEqual(first.process.wait(timeout=TIMEOUT), 0)
        self.assertIn(self.session, self.session_names())

        second = self.start_host()
        second.type('echo "mark=$TERMTABS_MARK;"\n')
        second.wait_for(rb"mark=survived;")

    def test_cwd_reports_the_pane_directory(self):
        directory = os.path.realpath(tempfile.mkdtemp())
        self.addCleanup(os.rmdir, directory)
        host = self.start_host()
        host.type(f"cd '{directory}' && echo marker-$((40+2))\n")
        host.wait_for(rb"marker-42")
        host.send({"type": "cwd"})
        self.assertEqual(host.wait_for_message("cwd")["path"], directory)

    def test_kill_session(self):
        host = self.start_host()
        host.type("echo marker-$((40+2))\n")
        host.wait_for(rb"marker-42")
        host.process.stdin.close()
        host.process.wait(timeout=TIMEOUT)

        reply = request({"type": "kill_session", "name": self.session})
        self.assertNotIn(self.session, [session["name"] for session in reply["sessions"]])

    def test_kill_session_ignores_other_names(self):
        reply = request({"type": "kill_session", "name": "not-ours"})
        self.assertEqual(reply["type"], "sessions")


if __name__ == "__main__":
    unittest.main(verbosity=2)
