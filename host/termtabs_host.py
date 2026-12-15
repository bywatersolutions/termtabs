#!/usr/bin/python3
"""Native messaging host for the TermTabs extension.

Runs the user's login shell, or a tmux client, on a pty and relays bytes to
and from the browser tab. One host process per tab: the browser starts it
when the page calls connectNative and closes stdin when the tab goes away.
The options page also starts it with sendNativeMessage for one-off requests.

Messages, JSON framed by a 4-byte native-endian length:
  browser -> host: {"type": "spawn", "cols": N, "rows": N, "cwd": "...", "session": "termtabs-..."}
                   {"type": "input", "data": "<base64>"}
                   {"type": "resize", "cols": N, "rows": N}
                   {"type": "ack", "bytes": N}
                   {"type": "cwd"}
                   {"type": "sessions"}
                   {"type": "kill_session", "name": "termtabs-..."}
  host -> browser: {"type": "output", "data": "<base64>"}
                   {"type": "busy", "value": true}
                   {"type": "cwd", "path": "..."}
                   {"type": "sessions", "tmux": true, "sessions": [{"name": "...", "attached": N, "created": N}]}
                   {"type": "exit", "code": N}
                   {"type": "error", "message": "..."}
"""

import base64
import ctypes
import ctypes.util
import errno
import fcntl
import json
import os
import pwd
import re
import select
import shutil
import signal
import struct
import subprocess
import sys
import termios
import traceback

# Keeps each base64 output message far below the 1 MB host-to-browser limit
MAX_OUTPUT_CHUNK = 65536

# Past this much output the page hasn't drawn yet, stop reading the pty so a flood like 'yes' can't swamp the tab
MAX_UNACKED_OUTPUT = 1 << 20

BUSY_POLL_SECONDS = 1.0

SESSION_NAME = re.compile(r"^termtabs-[A-Za-z0-9]+$")

# Browsers started from the Dock or a desktop launcher get a minimal PATH, so also look where package managers put tmux
TMUX_FALLBACK_DIRS = (
    "/opt/homebrew/bin",
    "/usr/local/bin",
    "/usr/bin",
    "/bin",
    "/run/current-system/sw/bin",
    os.path.expanduser("~/.nix-profile/bin"),
    "/snap/bin",
)

# Variables describing whichever terminal launched the browser, which would mislead shell integrations here
FOREIGN_TERMINAL_VARIABLES = ("TMUX", "TMUX_PANE", "TERM_PROGRAM_VERSION", "TERM_SESSION_ID", "VTE_VERSION", "COLORFGBG")
FOREIGN_TERMINAL_PREFIXES = ("ITERM_", "LC_TERMINAL", "KITTY_", "WEZTERM_", "GHOSTTY_", "ALACRITTY_")

PROC_PIDVNODEPATHINFO = 9


def send(message):
    data = json.dumps(message).encode()
    view = memoryview(struct.pack("@I", len(data)) + data)
    while view:
        written = os.write(1, view)
        view = view[written:]


def set_window_size(fd, rows, cols):
    fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, 0, 0))


def find_tmux():
    search_path = os.pathsep.join([os.environ.get("PATH", ""), *TMUX_FALLBACK_DIRS])
    return shutil.which("tmux", path=search_path)


def run_tmux(*args):
    tmux = find_tmux()
    if tmux is None:
        return None
    try:
        return subprocess.run([tmux, *args], capture_output=True, text=True, timeout=5)
    except (OSError, subprocess.SubprocessError):
        return None


def list_sessions():
    result = run_tmux("list-sessions", "-F", "#{session_name}\t#{session_attached}\t#{session_created}")
    sessions = []

    # With no tmux server running, list-sessions fails and prints nothing, which is simply no sessions
    for line in result.stdout.splitlines() if result else []:
        name, attached, created = line.split("\t")
        if SESSION_NAME.match(name):
            sessions.append({"name": name, "attached": int(attached), "created": int(created)})
    return {"type": "sessions", "tmux": find_tmux() is not None, "sessions": sessions}


def kill_session(name):
    if SESSION_NAME.match(name):
        run_tmux("kill-session", "-t", f"={name}")
    return list_sessions()


def process_cwd(pid):
    try:
        if sys.platform == "darwin":
            libc = ctypes.CDLL(ctypes.util.find_library("c"))

            # struct proc_vnodepathinfo: the cwd path follows a 152-byte vnode_info and is MAXPATHLEN (1024) long
            info = ctypes.create_string_buffer(2352)
            if libc.proc_pidinfo(pid, PROC_PIDVNODEPATHINFO, ctypes.c_uint64(0), info, ctypes.sizeof(info)) <= 0:
                return None
            return info.raw[152:1176].split(b"\0", 1)[0].decode()
        return os.readlink(f"/proc/{pid}/cwd")
    except OSError:
        return None


def session_cwd(session):
    result = run_tmux("display-message", "-p", "-t", f"={session}:", "#{pane_current_path}")
    return (result.stdout.strip() or None) if result else None


def spawn_terminal(rows, cols, cwd, session):
    master, slave = os.openpty()

    # Size the pty before forking so a resize arriving right after spawn can't be overwritten by the child
    set_window_size(slave, rows, cols)

    pid = os.fork()
    if pid != 0:
        os.close(slave)
        return pid, master

    try:
        os.close(master)
        os.setsid()
        fcntl.ioctl(slave, termios.TIOCSCTTY, 0)
        for fd in (0, 1, 2):
            os.dup2(slave, fd)
        os.close(slave)

        user = pwd.getpwuid(os.getuid())
        shell = user.pw_shell or "/bin/sh"

        # exec keeps ignored signals ignored, and Python ignores SIGPIPE, so
        # reset everything or pipelines like 'yes | head' print broken pipe errors
        signal.pthread_sigmask(signal.SIG_SETMASK, [])
        for signal_number in (
            signal.SIGPIPE, signal.SIGXFSZ, signal.SIGINT, signal.SIGQUIT, signal.SIGHUP,
            signal.SIGTERM, signal.SIGTSTP, signal.SIGTTIN, signal.SIGTTOU, signal.SIGCHLD,
        ):
            signal.signal(signal_number, signal.SIG_DFL)

        for name in list(os.environ):
            if name in FOREIGN_TERMINAL_VARIABLES or name.startswith(FOREIGN_TERMINAL_PREFIXES):
                del os.environ[name]

        start_directory = cwd if cwd and os.path.isdir(cwd) else user.pw_dir
        os.chdir(start_directory)
        os.environ.update(
            TERM="xterm-256color",
            COLORTERM="truecolor",
            TERM_PROGRAM="TermTabs",
            SHELL=shell,
            HOME=user.pw_dir,
            USER=user.pw_name,
            LOGNAME=user.pw_name,
            # Lets the shell show the directory as given, such as /tmp rather than /private/tmp
            PWD=start_directory,
        )
        os.environ.setdefault("LANG", "en_US.UTF-8")

        if session:
            # Attaches when the session exists and creates it otherwise; tmux starts its panes as login shells
            os.execv(find_tmux(), ["tmux", "new-session", "-A", "-s", session])

        # A leading dash in argv[0] makes it a login shell, which loads the usual profile and PATH
        os.execv(shell, ["-" + os.path.basename(shell)])
    except BaseException:
        traceback.print_exc()
    os._exit(127)


def main():
    stdin_buffer = b""
    pending_input = bytearray()
    pid = None
    master = None
    session = None
    unacked_output = 0
    busy = False

    while True:
        readers = [0]
        if master is not None and unacked_output < MAX_UNACKED_OUTPUT:
            readers.append(master)
        writers = [master] if pending_input else []
        timeout = BUSY_POLL_SECONDS if master is not None else None
        readable, writable, _ = select.select(readers, writers, [], timeout)

        if 0 in readable:
            chunk = os.read(0, 65536)
            if not chunk:
                # The tab is gone, hang up on the shell like closing a terminal window does. A tmux client
                # just detaches, and its session lives on.
                if master is not None:
                    os.close(master)
                    # macOS answers EPERM instead of ESRCH once the close has already hung up the group
                    try:
                        os.killpg(pid, signal.SIGHUP)
                    except (ProcessLookupError, PermissionError):
                        pass
                return

            stdin_buffer += chunk
            while len(stdin_buffer) >= 4:
                (length,) = struct.unpack("@I", stdin_buffer[:4])
                if len(stdin_buffer) < 4 + length:
                    break
                message = json.loads(stdin_buffer[4 : 4 + length])
                stdin_buffer = stdin_buffer[4 + length :]
                message_type = message["type"]

                if message_type == "spawn" and master is None:
                    session = message.get("session")
                    if session and not SESSION_NAME.match(session):
                        send({"type": "error", "message": f"ignoring invalid tmux session name {session!r}"})
                        session = None
                    if session and not find_tmux():
                        send({"type": "error", "message": "tmux is not installed, starting a plain shell instead"})
                        session = None
                    pid, master = spawn_terminal(message["rows"], message["cols"], message.get("cwd"), session)

                    # Non-blocking so a large paste can't deadlock against a shell that is busy writing output
                    os.set_blocking(master, False)
                elif message_type == "input" and master is not None:
                    pending_input += base64.b64decode(message["data"])
                elif message_type == "resize" and master is not None:
                    set_window_size(master, message["rows"], message["cols"])
                elif message_type == "ack":
                    unacked_output = max(0, unacked_output - message["bytes"])
                elif message_type == "cwd":
                    path = None
                    if master is not None:
                        path = session_cwd(session) if session else process_cwd(pid)
                    send({"type": "cwd", "path": path})
                elif message_type == "sessions":
                    send(list_sessions())
                elif message_type == "kill_session":
                    send(kill_session(message["name"]))

        if master is None:
            continue

        # A foreground job other than the shell means closing the tab would kill something. The tmux client
        # is always in the foreground, and closing its tab only detaches, so tmux tabs never report busy.
        if not session:
            try:
                now_busy = os.tcgetpgrp(master) != pid
            except OSError:
                now_busy = False
            if now_busy != busy:
                busy = now_busy
                send({"type": "busy", "value": busy})

        if master in writable:
            try:
                written = os.write(master, pending_input)
                del pending_input[:written]
            except BlockingIOError:
                pass

        if master in readable:
            try:
                data = os.read(master, MAX_OUTPUT_CHUNK)
            except BlockingIOError:
                continue
            except OSError as error:
                if error.errno != errno.EIO:
                    raise
                data = b""

            if not data:
                _, status = os.waitpid(pid, 0)
                send({"type": "exit", "code": os.waitstatus_to_exitcode(status)})
                return

            unacked_output += len(data)
            send({"type": "output", "data": base64.b64encode(data).decode("ascii")})


if __name__ == "__main__":
    try:
        main()
    except Exception as error:
        traceback.print_exc()
        send({"type": "error", "message": str(error)})
        sys.exit(1)
