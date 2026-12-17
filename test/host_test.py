#!/usr/bin/python3
"""Drives the native host over the same framed JSON protocol the browser uses."""

import base64
import json
import os
import re
import secrets
import select
import shutil
import signal
import socket
import struct
import subprocess
import sys
import tempfile
import time
import unittest
from unittest import mock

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
    def __init__(self, cols=80, rows=24, cwd=None, session=None, expire_days=None, auto_ack=True):
        # A process group of its own, as a browser gives it, which a test can kill without killing itself
        self.process = subprocess.Popen([HOST], stdin=subprocess.PIPE, stdout=subprocess.PIPE, start_new_session=True)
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
        if expire_days is not None:
            spawn["expireDays"] = expire_days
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
        self.assertIn("invalid session name", host.wait_for_message("error")["message"])
        host.type("echo marker-$((40+2))\n")
        host.wait_for(rb"marker-42")

    def test_sessions_request_without_spawn(self):
        reply = request({"type": "sessions"})
        self.assertEqual(reply["type"], "sessions")
        self.assertIsInstance(reply["sessions"], list)


class ModeTrackerTest(unittest.TestCase):
    def restore(self, *chunks):
        tracker = termtabs_host.ModeTracker()
        for chunk in chunks:
            tracker.feed(chunk)
        return tracker.restoring_sequence()

    def test_dec_modes_and_title(self):
        self.assertEqual(self.restore(b"\x1b[?1;2004h\x1b]0;hi\x07"), b"\x1b[?1h\x1b[?2004h\x1b]0;hi\x07")
        self.assertEqual(self.restore(b"\x1b[?2004h\x1b[?2004l\x1b[?25l"), b"\x1b[?25l")
        self.assertEqual(self.restore(b"\x1b]2;a\x1b", b"\\"), b"\x1b]0;a\x07")
        self.assertEqual(self.restore(b"\x1b=\x1b[?1049h"), b"\x1b[?1049h\x1b=")

    def test_sequences_split_across_chunks(self):
        self.assertEqual(self.restore(b"\x1b", b"[?10", b"49h"), b"\x1b[?1049h")
        self.assertEqual(self.restore(b"\x1b[", b">5", b"u"), b"\x1b[>5u")

    def test_kitty_keyboard_flags(self):
        cases = [
            (b"\x1b[>5u", b"\x1b[>5u"),
            (b"\x1b[>5u\x1b[<u", b""),
            (b"\x1b[>1u\x1b[>5u\x1b[<u", b"\x1b[>1u"),
            (b"\x1b[>1u\x1b[<9u", b""),
            (b"\x1b[=3u", b"\x1b[>3u"),
            (b"\x1b[>1u\x1b[=4;2u", b"\x1b[>5u"),
            (b"\x1b[>5u\x1b[=1;3u", b"\x1b[>4u"),
            (b"\x1b[?u\x1b[u", b""),
            (b"\x1b[>5u\x1bc", b""),
        ]
        for output, expected in cases:
            self.assertEqual(self.restore(output), expected, output)

    def test_each_screen_has_its_own_kitty_flags(self):
        self.assertEqual(self.restore(b"\x1b[>5u\x1b[?1049h\x1b[>1u"), b"\x1b[>5u\x1b[?1049h\x1b[>1u")
        self.assertEqual(self.restore(b"\x1b[>5u\x1b[?1049h\x1b[>1u\x1b[?1049l"), b"\x1b[>5u")
        self.assertEqual(self.restore(b"\x1b[?1049h\x1b[>1u\x1b[?1049l\x1b[?1049h"), b"\x1b[?1049h")


class SessionTest(unittest.TestCase):
    def setUp(self):
        # A short private directory, since Unix socket paths are limited to about 100 bytes
        self.directory = tempfile.mkdtemp(prefix="tt")
        environment = mock.patch.dict(os.environ, {"TERMTABS_SESSION_DIR": self.directory})
        environment.start()
        self.addCleanup(environment.stop)
        self.addCleanup(self.end_all_sessions)
        self.session = "termtabs-test" + secrets.token_hex(4)

    def end_all_sessions(self):
        for name in os.listdir(self.directory):
            if termtabs_host.SESSION_NAME.match(name):
                termtabs_host.kill_session(name)
        shutil.rmtree(self.directory, ignore_errors=True)

    def start_host(self, **options):
        host = Host(session=self.session, **options)
        self.addCleanup(host.close)
        return host

    def detach(self, host):
        host.process.stdin.close()
        self.assertEqual(host.process.wait(timeout=TIMEOUT), 0)

    def sessions(self):
        return {session["name"]: session for session in request({"type": "sessions"})["sessions"]}

    def wait_until(self, check, description, timeout=TIMEOUT):
        deadline = time.time() + timeout
        while time.time() < deadline:
            if check():
                return
            time.sleep(0.1)
        self.fail(f"timed out waiting for {description}")

    def test_session_survives_closing_the_tab_and_replays_output(self):
        first = self.start_host()
        first.type("export TERMTABS_MARK=survived; echo marker-$((40+2))\n")
        first.wait_for(rb"marker-42")

        # This prints after the tab has gone, so only the replay can show it
        first.type("sleep 1; echo detached-$((6*7))\n")
        self.detach(first)
        self.wait_until(lambda: self.sessions().get(self.session, {}).get("attached") == 0, "the session to detach")
        time.sleep(1.5)

        second = self.start_host()
        second.wait_for_message("replay", lambda message: message["value"] is True)
        second.wait_for(rb"detached-42")
        second.wait_for_message("replay", lambda message: message["value"] is False)
        second.type('echo "mark=$TERMTABS_MARK;"\n')
        second.wait_for(rb"mark=survived;")

    def test_session_survives_the_browser_killing_the_host(self):
        first = self.start_host()
        first.type("export TERMTABS_MARK=survived; echo marker-$((40+2))\n")
        first.wait_for(rb"marker-42")
        os.killpg(first.process.pid, signal.SIGKILL)
        first.process.wait(timeout=TIMEOUT)

        second = self.start_host()
        second.type('echo "mark=$TERMTABS_MARK;"\n')
        second.wait_for(rb"mark=survived;")

    def test_attach_sizes_the_terminal_for_the_new_tab(self):
        self.detach(self.start_host(cols=80, rows=24))
        host = self.start_host(cols=100, rows=30)
        host.type("stty size; echo size-$((6*7))\n")
        host.wait_for(rb"30 100\r\n")
        host.wait_for(rb"size-42")

    def test_busy_and_cwd_in_a_session(self):
        directory = os.path.realpath(tempfile.mkdtemp())
        self.addCleanup(os.rmdir, directory)
        host = self.start_host()
        host.type(f"cd '{directory}' && echo marker-$((40+2))\n")
        host.wait_for(rb"marker-42")
        host.send({"type": "cwd"})
        self.assertEqual(host.wait_for_message("cwd")["path"], directory)

        host.wait_for_quiet(1.5)
        host.messages.clear()
        host.type("sleep 3\n")
        host.wait_for_message("busy", lambda message: message["value"] is True)
        host.wait_for_message("busy", lambda message: message["value"] is False)

    def test_sessions_lists_whether_a_tab_is_attached(self):
        host = self.start_host()
        host.type("echo marker-$((40+2))\n")
        host.wait_for(rb"marker-42")
        self.assertEqual(self.sessions()[self.session]["attached"], 1)
        self.detach(host)
        self.wait_until(lambda: self.sessions()[self.session]["attached"] == 0, "the session to detach")

    def test_kill_session(self):
        host = self.start_host()
        host.type("echo marker-$((40+2))\n")
        host.wait_for(rb"marker-42")
        self.detach(host)

        reply = request({"type": "kill_session", "name": self.session})
        self.assertNotIn(self.session, [session["name"] for session in reply["sessions"]])
        self.assertFalse(os.path.exists(os.path.join(self.directory, self.session)))

    def test_kill_session_ends_a_shell_that_ignores_the_hangup(self):
        host = self.start_host()
        host.type("trap '' HUP; echo marker-$((40+2)); sleep 8\n")
        host.wait_for(rb"marker-42")
        self.detach(host)

        started = time.time()
        reply = request({"type": "kill_session", "name": self.session})
        self.assertNotIn(self.session, [session["name"] for session in reply["sessions"]])
        self.assertLess(time.time() - started, 7)

    def test_kill_session_ignores_other_names(self):
        reply = request({"type": "kill_session", "name": "not-ours"})
        self.assertEqual(reply["type"], "sessions")

    def test_shell_exit_ends_the_session(self):
        host = self.start_host()
        host.type("exit 4\n")
        self.assertEqual(host.wait_for_exit(), 4)
        self.assertEqual(host.process.wait(timeout=TIMEOUT), 0)
        self.wait_until(lambda: not os.path.exists(os.path.join(self.directory, self.session)), "the socket to go")
        self.assertEqual(os.listdir(self.directory), [])

    def test_stale_socket_is_cleaned_up(self):
        path = os.path.join(self.directory, self.session)
        with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as dead:
            dead.bind(path)
        self.assertNotIn(self.session, self.sessions())
        self.assertFalse(os.path.exists(path))

        with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as dead:
            dead.bind(path)
        host = self.start_host()
        host.type("echo marker-$((40+2))\n")
        host.wait_for(rb"marker-42")

    def test_second_tab_takes_over(self):
        first = self.start_host()
        first.type("echo marker-$((40+2))\n")
        first.wait_for(rb"marker-42")

        second = self.start_host()
        self.assertEqual(first.wait_for_message("error")["message"], "attached in another tab")
        self.assertEqual(first.process.wait(timeout=TIMEOUT), 0)
        second.type("echo second-$((6*7))\n")
        second.wait_for(rb"second-42")

    def test_output_while_detached_does_not_stall_the_shell(self):
        finished = os.path.join(self.directory, "finished")
        host = self.start_host()
        host.type(f"seq 1 2000000; touch '{finished}'\n")
        self.detach(host)
        self.wait_until(lambda: os.path.exists(finished), "the command to finish while detached")

    def test_replay_restores_the_modes_in_force_where_it_starts(self):
        host = self.start_host()
        host.type("printf '\\033[>5u\\033[?1049h\\033[>1u'; seq 1 400000; echo end-$((6*7))\n")
        host.wait_for(rb"end-42")
        self.detach(host)

        # The modes were set long before the replay buffer's oldest byte, so the replay has to set them again
        second = self.start_host()
        second.wait_for_message("replay", lambda message: message["value"] is False)
        self.assertTrue(bytes(second.output).startswith(b"\x1b[>5u\x1b[?1049h\x1b[>1u"), bytes(second.output[:40]))
        self.assertLess(len(second.output), termtabs_host.REPLAY_BYTES + 4096)

    def test_idle_session_expires_but_a_busy_one_waits(self):
        # Expiry is in days, so a few seconds is a tiny fraction of one
        host = self.start_host(expire_days=3 / 86400)
        host.type("echo marker-$((40+2)); sleep 6\n")
        host.wait_for(rb"marker-42")
        self.detach(host)
        time.sleep(4)
        self.assertIn(self.session, self.sessions())
        self.wait_until(lambda: self.session not in self.sessions(), "the session to expire")

    def test_session_directory_must_be_private(self):
        os.chmod(self.directory, 0o755)
        self.addCleanup(os.chmod, self.directory, 0o700)
        self.assertIn("only you can use", request({"type": "sessions"})["error"])

        host = self.start_host()
        self.assertIn("plain shell", host.wait_for_message("error")["message"])
        host.type("echo marker-$((40+2))\n")
        host.wait_for(rb"marker-42")

    def test_symlinked_session_directory_is_refused(self):
        link = self.directory + "-link"
        os.symlink(self.directory, link)
        self.addCleanup(os.unlink, link)
        with mock.patch.dict(os.environ, {"TERMTABS_SESSION_DIR": link}):
            self.assertIn("only you can use", request({"type": "sessions"})["error"])

    def test_unknown_request_is_ignored(self):
        host = self.start_host()
        host.type("echo marker-$((40+2))\n")
        host.wait_for(rb"marker-42")

        with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as connection:
            connection.settimeout(TIMEOUT)
            connection.connect(os.path.join(self.directory, self.session))
            connection.sendall(frame({"type": "something-newer"}))
            self.assertEqual(connection.recv(100), b"")
        host.type("echo still-$((6*7))\n")
        host.wait_for(rb"still-42")


if __name__ == "__main__":
    unittest.main(verbosity=2)
