#!/usr/bin/python3
"""Native messaging host for the TermTabs extension.

Runs the user's login shell on a pty and relays bytes to and from the browser
tab. One host process per tab: the browser starts it when the page calls
connectNative and closes stdin when the tab goes away. The options page also
starts it with sendNativeMessage for one-off requests.

A tab with a session name keeps its shell in a session process of its own
instead, which outlives the tab, the browser and add-on updates. The host then
only relays bytes between the browser and that process's Unix socket. A later
tab with the same name reattaches and is sent the recent output again.

Messages, JSON framed by a 4-byte native-endian length:
  browser -> host: {"type": "spawn", "cols": N, "rows": N, "cwd": "...", "session": "termtabs-...", "expireDays": N}
                   {"type": "input", "data": "<base64>"}
                   {"type": "resize", "cols": N, "rows": N}
                   {"type": "ack", "bytes": N}
                   {"type": "cwd"}
                   {"type": "sessions"}
                   {"type": "kill_session", "name": "termtabs-..."}
  host -> browser: {"type": "output", "data": "<base64>"}
                   {"type": "replay", "value": true}  output until "replay" false is a reattached session's past
                   {"type": "busy", "value": true}
                   {"type": "cwd", "path": "..."}
                   {"type": "sessions", "sessions": [{"name": "...", "attached": N, "created": N}], "error": "..."}
                   {"type": "exit", "code": N}
                   {"type": "error", "message": "..."}

A session's socket uses the same framing. The first message on a connection is
"spawn" to attach a tab, or "info" or "kill" for the host's own requests.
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
import resource
import select
import signal
import socket
import stat
import struct
import sys
import termios
import time
import traceback

# Keeps each base64 output message far below the 1 MB host-to-browser limit
MAX_OUTPUT_CHUNK = 65536

# Past this much output the page hasn't drawn yet, stop reading the pty so a flood like 'yes' can't swamp the tab
MAX_UNACKED_OUTPUT = 1 << 20

BUSY_POLL_SECONDS = 1.0

SESSION_NAME = re.compile(r"^termtabs-[A-Za-z0-9]+$")

# How much recent output a session keeps to send a reattaching tab
REPLAY_BYTES = 2 << 20

# A session started by an older host can outlive an upgrade, so its info reply says which messages it knows
SESSION_PROTOCOL_VERSION = 1

# A tab that stops reading for this long is let go, so it can't hold up the session or a new attach
CLIENT_TIMEOUT_SECONDS = 10

# How long a killed session's shell gets to exit after the hangup before it is killed outright
KILL_GRACE_SECONDS = 3

# Cleaners of /tmp remove files nobody has touched for days, so sessions touch their sockets
SOCKET_TOUCH_SECONDS = 3600

# DEC private modes a replay has to restore, besides the alternate screen, with what an untouched terminal has
RESTORED_MODES = {1: False, 25: True, 1000: False, 1002: False, 1003: False, 1004: False, 1005: False, 1006: False,
                  1015: False, 2004: False}
ALTERNATE_SCREEN_MODES = {47, 1047, 1049}

# Variables describing whichever terminal launched the browser, which would mislead shell integrations here
FOREIGN_TERMINAL_VARIABLES = ("TMUX", "TMUX_PANE", "TERM_PROGRAM_VERSION", "TERM_SESSION_ID", "VTE_VERSION", "COLORFGBG")
FOREIGN_TERMINAL_PREFIXES = ("ITERM_", "LC_TERMINAL", "KITTY_", "WEZTERM_", "GHOSTTY_", "ALACRITTY_")

PROC_PIDVNODEPATHINFO = 9


class SessionError(Exception):
    pass


def frame(message):
    data = json.dumps(message).encode()
    return struct.pack("@I", len(data)) + data


def take_message(buffer):
    """Splits the first whole message off the front of a buffer, or returns None and the buffer untouched."""
    if len(buffer) < 4:
        return None, buffer
    (length,) = struct.unpack("@I", buffer[:4])
    if len(buffer) < 4 + length:
        return None, buffer
    return json.loads(buffer[4 : 4 + length]), buffer[4 + length :]


def write_all(fd, data):
    view = memoryview(data)
    while view:
        written = os.write(fd, view)
        view = view[written:]


def send(message):
    write_all(1, frame(message))


def output_message(data):
    return {"type": "output", "data": base64.b64encode(data).decode("ascii")}


def set_window_size(fd, rows, cols):
    fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, 0, 0))


def get_window_size(fd):
    rows, cols, _, _ = struct.unpack("HHHH", fcntl.ioctl(fd, termios.TIOCGWINSZ, bytes(8)))
    return rows, cols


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


def spawn_terminal(rows, cols, cwd):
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

        # A leading dash in argv[0] makes it a login shell, which loads the usual profile and PATH
        os.execv(shell, ["-" + os.path.basename(shell)])
    except BaseException:
        traceback.print_exc()
    os._exit(127)


class Terminal:
    """A login shell on a pty, with the flow control and busy state of the tab showing it."""

    def __init__(self, rows, cols, cwd):
        self.pid, self.master = spawn_terminal(rows, cols, cwd)

        # Non-blocking so a large paste can't deadlock against a shell that is busy writing output
        os.set_blocking(self.master, False)
        self.pending_input = bytearray()
        self.unacked_output = 0
        self.busy = False

    def handle(self, message, reply):
        kind = message.get("type")
        if kind == "input":
            self.pending_input += base64.b64decode(message["data"])
        elif kind == "resize":
            set_window_size(self.master, message["rows"], message["cols"])
        elif kind == "ack":
            self.unacked_output = max(0, self.unacked_output - message["bytes"])
        elif kind == "cwd":
            reply({"type": "cwd", "path": process_cwd(self.pid)})

    def check_busy(self):
        """Updates the busy flag and returns whether it changed."""
        # A foreground job other than the shell means closing the tab would kill something
        try:
            busy = os.tcgetpgrp(self.master) != self.pid
        except OSError:
            busy = False
        changed = busy != self.busy
        self.busy = busy
        return changed

    def write_input(self):
        try:
            written = os.write(self.master, self.pending_input)
            del self.pending_input[:written]
        except BlockingIOError:
            pass

    def read_output(self):
        """Returns new output, b"" once the shell has gone, or None when nothing was ready after all."""
        try:
            return os.read(self.master, MAX_OUTPUT_CHUNK)
        except BlockingIOError:
            return None
        except OSError as error:
            if error.errno != errno.EIO:
                raise
            return b""

    def wait(self):
        _, status = os.waitpid(self.pid, 0)
        return os.waitstatus_to_exitcode(status)

    def hang_up(self):
        os.close(self.master)

        # macOS answers EPERM instead of ESRCH once the close has already hung up the group
        try:
            os.killpg(self.pid, signal.SIGHUP)
        except (ProcessLookupError, PermissionError):
            pass


class ModeTracker:
    """Follows the terminal modes and window title that a stream of output sets."""

    def __init__(self):
        self.modes = {}
        self.alternate_screen = False
        self.application_keypad = False
        self.title = None

        # The kitty keyboard protocol keeps a stack of flags for each screen, which programs push on start
        self.kitty_flags = {False: [], True: []}
        self.state = "ground"
        self.sequence = bytearray()

    def copy(self):
        tracker = ModeTracker()
        tracker.__dict__.update(self.__dict__)
        tracker.modes = dict(self.modes)
        tracker.kitty_flags = {screen: list(stack) for screen, stack in self.kitty_flags.items()}
        tracker.sequence = bytearray(self.sequence)
        return tracker

    # Output arrives in chunks that can split a sequence, so this keeps its place between calls
    def feed(self, data):
        index = 0
        while index < len(data):
            if self.state == "ground":
                index = data.find(b"\x1b", index)
                if index < 0:
                    return
                self.state = "escape"
                index += 1
                continue

            byte = data[index]
            index += 1
            if self.state == "escape":
                self.sequence.clear()
                if byte == 0x5B:
                    self.state = "csi"
                elif byte == 0x5D:
                    self.state = "osc"
                elif byte != 0x1B:
                    if byte == 0x3D:
                        self.application_keypad = True
                    elif byte == 0x3E:
                        self.application_keypad = False
                    elif byte == 0x63:
                        self.modes.clear()
                        self.alternate_screen = False
                        self.application_keypad = False
                        self.kitty_flags = {False: [], True: []}
                    self.state = "ground"
            elif self.state == "csi":
                if 0x40 <= byte <= 0x7E:
                    self.finish_csi(byte)
                    self.state = "ground"
                elif byte == 0x1B:
                    self.state = "escape"
                elif len(self.sequence) < 64:
                    self.sequence.append(byte)
                else:
                    self.state = "ground"
            elif self.state == "osc":
                if byte == 0x07:
                    self.finish_osc()
                    self.state = "ground"
                elif byte == 0x1B:
                    self.state = "osc_escape"
                elif len(self.sequence) < 4096:
                    self.sequence.append(byte)
                else:
                    self.state = "ground"
            elif self.state == "osc_escape":
                if byte == 0x5C:
                    self.finish_osc()
                    self.state = "ground"
                else:
                    # Not a string terminator, so this escape starts a new sequence
                    self.state = "escape"
                    index -= 1

    def finish_csi(self, final):
        if final == 0x75:
            self.finish_kitty_keyboard()
            return
        if final not in (0x68, 0x6C) or not self.sequence.startswith(b"?"):
            return
        enabled = final == 0x68
        for parameter in self.sequence[1:].split(b";"):
            if not parameter.isdigit():
                continue
            mode = int(parameter)
            if mode in ALTERNATE_SCREEN_MODES:
                if enabled and not self.alternate_screen:
                    self.kitty_flags[True] = []
                self.alternate_screen = enabled
            elif mode in RESTORED_MODES:
                self.modes[mode] = enabled

    def finish_kitty_keyboard(self):
        stack = self.kitty_flags[self.alternate_screen]
        prefix = self.sequence[:1]
        numbers = [int(parameter) if parameter.isdigit() else None for parameter in self.sequence[1:].split(b";")]
        if prefix == b">":
            stack.append(numbers[0] or 0)
            del stack[:-16]
        elif prefix == b"<":
            del stack[max(0, len(stack) - (numbers[0] or 1)) :]
        elif prefix == b"=":
            flags = numbers[0] or 0
            mode = numbers[1] if len(numbers) > 1 and numbers[1] else 1
            current = stack[-1] if stack else 0
            flags = {1: flags, 2: current | flags, 3: current & ~flags}.get(mode, current)
            if stack:
                stack[-1] = flags
            else:
                stack.append(flags)

    def finish_osc(self):
        kind, _, value = bytes(self.sequence).decode("utf-8", "replace").partition(";")
        if kind in ("0", "2"):
            self.title = value

    def restoring_sequence(self):
        parts = []
        main_flags, alternate_flags = self.kitty_flags[False], self.kitty_flags[True]
        if main_flags and main_flags[-1]:
            parts.append(f"\x1b[>{main_flags[-1]}u")
        if self.alternate_screen:
            parts.append("\x1b[?1049h")
            if alternate_flags and alternate_flags[-1]:
                parts.append(f"\x1b[>{alternate_flags[-1]}u")
        for mode, enabled in sorted(self.modes.items()):
            if enabled != RESTORED_MODES[mode]:
                parts.append(f"\x1b[?{mode}{'h' if enabled else 'l'}")
        if self.application_keypad:
            parts.append("\x1b=")
        if self.title is not None:
            parts.append(f"\x1b]0;{self.title}\x07")
        return "".join(parts).encode()


class ReplayBuffer:
    """A session's latest output, and the terminal modes in force where it begins."""

    def __init__(self, size=REPLAY_BYTES):
        self.size = size
        self.data = bytearray()
        self.modes_at_start = ModeTracker()
        self.trimmed = False

    def append(self, chunk):
        self.data += chunk
        excess = len(self.data) - self.size
        if excess > 0:
            self.modes_at_start.feed(self.data[:excess])
            del self.data[:excess]
            self.trimmed = True

    def contents(self):
        """Returns the bytes to replay and whether a full-screen program has the alternate screen now."""
        data = bytes(self.data)
        start = 0
        if self.trimmed:
            # The oldest byte kept may be in the middle of a character or a sequence, so start at a line
            start = data.find(b"\n") + 1
        modes = self.modes_at_start.copy()
        modes.feed(data[:start])
        restore = modes.restoring_sequence()
        modes.feed(data[start:])
        return restore + data[start:], modes.alternate_screen


def session_dir():
    path = os.environ.get("TERMTABS_SESSION_DIR") or f"/tmp/termtabs-{os.getuid()}"
    try:
        os.mkdir(path, 0o700)
    except FileExistsError:
        pass

    # Whoever can write here could pose as a session, so it must be a real directory that only this user can use
    info = os.lstat(path)
    if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077:
        raise SessionError(f"{path} must be a directory that only you can use")
    return path


def remove_stale_socket(path):
    try:
        os.unlink(path)
    except FileNotFoundError:
        pass


def request_session(path, message, timeout=2):
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as connection:
        connection.settimeout(timeout)
        connection.connect(path)
        connection.sendall(frame(message))
        buffer = b""
        while True:
            reply, buffer = take_message(buffer)
            if reply is not None:
                return reply
            chunk = connection.recv(65536)
            if not chunk:
                return None
            buffer += chunk


def list_sessions():
    try:
        directory = session_dir()
    except (OSError, SessionError) as error:
        return {"type": "sessions", "sessions": [], "error": str(error)}

    sessions = []
    for name in sorted(os.listdir(directory)):
        if not SESSION_NAME.match(name):
            continue
        path = os.path.join(directory, name)
        try:
            info = request_session(path, {"type": "info"})
        except ConnectionRefusedError:
            # The session's process died and left its socket behind
            remove_stale_socket(path)
            continue
        except OSError:
            continue
        if info and info.get("type") == "info":
            sessions.append({"name": name, "attached": info["attached"], "created": info["created"]})
    return {"type": "sessions", "sessions": sessions}


def kill_session(name):
    if SESSION_NAME.match(name):
        try:
            request_session(os.path.join(session_dir(), name), {"type": "kill"}, timeout=KILL_GRACE_SECONDS + 2)
        except (OSError, SessionError):
            pass
    return list_sessions()


def handle_request(message):
    """Answers the options page's one-off requests, and returns whether the message was one."""
    if message.get("type") == "sessions":
        send(list_sessions())
    elif message.get("type") == "kill_session":
        send(kill_session(message["name"]))
    else:
        return False
    return True


class Session:
    """The process that keeps a session's shell, and serves the one tab attached to it at a time."""

    def __init__(self, path, listener, spawn):
        self.path = path
        self.listener = listener
        self.terminal = Terminal(spawn["rows"], spawn["cols"], spawn.get("cwd"))
        self.replay = ReplayBuffer()
        self.created = int(time.time())
        self.expire_days = spawn.get("expireDays", 0)
        self.client = None
        self.client_buffer = b""
        self.idle_since = time.monotonic()
        self.touched = time.monotonic()

    def send(self, message):
        if self.client is None:
            return
        try:
            self.client.sendall(frame(message))
        except OSError:
            self.detach()

    def detach(self):
        self.client.close()
        self.client = None
        self.client_buffer = b""

        # Nothing draws the output now, so keep reading it into the replay buffer however much there is
        self.terminal.unacked_output = 0

    def run(self):
        terminal = self.terminal
        while True:
            readers = [self.listener]
            if self.client is not None:
                readers.append(self.client)
            if self.client is None or terminal.unacked_output < MAX_UNACKED_OUTPUT:
                readers.append(terminal.master)
            writers = [terminal.master] if terminal.pending_input else []
            readable, writable, _ = select.select(readers, writers, [], BUSY_POLL_SECONDS)

            if self.listener in readable and self.accept():
                return
            if self.client is not None and self.client in readable:
                self.read_client()

            if terminal.check_busy():
                self.send({"type": "busy", "value": terminal.busy})
            now = time.monotonic()
            if self.client is not None or terminal.busy:
                self.idle_since = now
            elif self.expire_days and now - self.idle_since > self.expire_days * 86400:
                self.kill()
                return
            if now - self.touched > SOCKET_TOUCH_SECONDS:
                # A removed socket only makes the session unreachable, which is no reason to end its shell
                try:
                    os.utime(self.path)
                except FileNotFoundError:
                    pass
                self.touched = now

            if terminal.master in writable:
                terminal.write_input()
            if terminal.master in readable:
                data = terminal.read_output()
                if data is None:
                    continue
                if not data:
                    self.send({"type": "exit", "code": terminal.wait()})
                    self.close()
                    return
                self.replay.append(data)
                if self.client is not None:
                    terminal.unacked_output += len(data)
                    self.send(output_message(data))

    def accept(self):
        """Answers one connection, and returns True once the session has ended."""
        connection, _ = self.listener.accept()
        connection.settimeout(CLIENT_TIMEOUT_SECONDS)
        buffer = b""
        try:
            message, buffer = take_message(buffer)
            while message is None:
                chunk = connection.recv(65536)
                if not chunk:
                    raise ConnectionError("closed before sending anything")
                buffer += chunk
                message, buffer = take_message(buffer)
        except (OSError, ValueError):
            connection.close()
            return False

        kind = message.get("type")
        if kind == "spawn":
            self.attach(connection, message, buffer)
        elif kind == "info":
            attached = int(self.client is not None)
            self.reply(connection, {"type": "info", "attached": attached, "created": self.created,
                                    "version": SESSION_PROTOCOL_VERSION})
        elif kind == "kill":
            self.kill()
            self.reply(connection, {"type": "killed"})
            return True
        else:
            # A newer host may ask for something this session doesn't know, so let it go unanswered
            connection.close()
        return False

    def reply(self, connection, message):
        try:
            connection.sendall(frame(message))
        except OSError:
            pass
        connection.close()

    def attach(self, connection, spawn, buffer):
        if self.client is not None:
            self.send({"type": "error", "message": "attached in another tab"})
            if self.client is not None:
                self.detach()
        self.client = connection
        self.client_buffer = buffer
        self.expire_days = spawn.get("expireDays", self.expire_days)
        terminal = self.terminal
        terminal.unacked_output = 0

        # Size first, so what the shell draws from now on fits the new tab
        rows, cols = spawn["rows"], spawn["cols"]
        resized = get_window_size(terminal.master) != (rows, cols)
        set_window_size(terminal.master, rows, cols)

        # A tab closed right after typing is gone before the replay is sent, so take what it sent first
        self.handle_client_messages()

        replay, alternate_screen = self.replay.contents()
        self.send({"type": "replay", "value": True})
        for start in range(0, len(replay), MAX_OUTPUT_CHUNK):
            chunk = replay[start : start + MAX_OUTPUT_CHUNK]
            terminal.unacked_output += len(chunk)
            self.send(output_message(chunk))
        self.send({"type": "replay", "value": False})
        self.send({"type": "busy", "value": terminal.busy})

        # A full-screen program redraws on a size change, so nudge the size when the new tab's matched the old one
        if alternate_screen and not resized:
            set_window_size(terminal.master, rows, max(1, cols - 1))
            time.sleep(0.05)
            set_window_size(terminal.master, rows, cols)

    def read_client(self):
        try:
            chunk = self.client.recv(65536)
        except socket.timeout:
            return
        except OSError:
            chunk = b""
        if not chunk:
            self.detach()
            return
        self.client_buffer += chunk
        self.handle_client_messages()

    def handle_client_messages(self):
        while self.client is not None:
            message, self.client_buffer = take_message(self.client_buffer)
            if message is None:
                return
            self.terminal.handle(message, self.send)

    def kill(self):
        terminal = self.terminal

        # Job control puts the running command in a process group of its own, which the shell's group doesn't reach
        try:
            groups = {terminal.pid, os.tcgetpgrp(terminal.master)}
        except OSError:
            groups = {terminal.pid}
        terminal.hang_up()
        deadline = time.monotonic() + KILL_GRACE_SECONDS
        while True:
            pid, status = os.waitpid(terminal.pid, os.WNOHANG)
            if pid:
                break
            if time.monotonic() > deadline:
                # Something ignores the hangup
                for group in groups:
                    try:
                        os.killpg(group, signal.SIGKILL)
                    except (ProcessLookupError, PermissionError):
                        pass
                _, status = os.waitpid(terminal.pid, 0)
                break
            time.sleep(0.05)
        self.send({"type": "exit", "code": os.waitstatus_to_exitcode(status)})
        self.close()

    def close(self):
        if self.client is not None:
            self.client.close()
            self.client = None
        self.listener.close()
        for leftover in (f"{self.path}.log", self.path):
            remove_stale_socket(leftover)


def run_session(path, spawn):
    directory, name = os.path.split(path)

    # Tracebacks go to a log beside the socket, which is removed when the session ends normally
    log = os.open(f"{path}.log", os.O_WRONLY | os.O_CREAT | os.O_APPEND, 0o600)
    null = os.open(os.devnull, os.O_RDWR)
    os.dup2(null, 0)
    os.dup2(log, 1)
    os.dup2(log, 2)

    # Let go of everything inherited from the browser, its native messaging pipes included
    os.closerange(3, min(resource.getrlimit(resource.RLIMIT_NOFILE)[0], 65536))
    os.chdir("/")

    listener = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    temporary = os.path.join(directory, f".{name}.{os.getpid()}")
    listener.bind(temporary)
    listener.listen()
    try:
        # Linking fails when the name is taken, so of two tabs starting the same session at once only one does
        os.link(temporary, path)
    except FileExistsError:
        return
    finally:
        os.unlink(temporary)
    Session(path, listener, spawn).run()


def start_session(path, spawn):
    pid = os.fork()
    if pid:
        os.waitpid(pid, 0)
        return
    try:
        # The second fork leaves the session's process outside the browser's process group and session
        os.setsid()
        if os.fork() == 0:
            run_session(path, spawn)
    except BaseException:
        traceback.print_exc()
    os._exit(0)


def connect_session(spawn):
    path = os.path.join(session_dir(), spawn["session"])
    started = False
    deadline = time.monotonic() + 5
    while True:
        connection = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        try:
            connection.connect(path)
            return connection
        except ConnectionRefusedError:
            connection.close()
            # The session's process died and left its socket behind
            remove_stale_socket(path)
        except FileNotFoundError:
            connection.close()
        if not started:
            start_session(path, spawn)
            started = True
        if time.monotonic() > deadline:
            raise SessionError("the session did not start")
        time.sleep(0.05)


def relay(connection, spawn, buffer):
    """Copies bytes between the browser and a session until either one goes away."""
    connection.setblocking(False)
    os.set_blocking(1, False)
    to_session = bytearray(frame(spawn) + buffer)
    to_browser = bytearray()
    while True:
        writers = ([connection] if to_session else []) + ([1] if to_browser else [])
        readable, writable, _ = select.select([0, connection], writers, [])

        if 0 in readable:
            chunk = os.read(0, 65536)
            if not chunk:
                # The tab is gone. Closing the connection only detaches, and the session lives on, so pass on what
                # was typed last.
                connection.setblocking(True)
                connection.sendall(to_session)
                return
            to_session += chunk

        if connection in readable:
            try:
                data = connection.recv(65536)
            except BlockingIOError:
                data = None
            except ConnectionResetError:
                data = b""
            if data == b"":
                os.set_blocking(1, True)
                write_all(1, to_browser)
                return
            if data:
                to_browser += data

        if connection in writable:
            try:
                del to_session[: connection.send(to_session)]
            except BlockingIOError:
                pass
        if 1 in writable:
            try:
                del to_browser[: os.write(1, to_browser)]
            except BlockingIOError:
                pass


def serve_plain(spawn, buffer):
    terminal = Terminal(spawn["rows"], spawn["cols"], spawn.get("cwd"))
    while True:
        readers = [0]
        if terminal.unacked_output < MAX_UNACKED_OUTPUT:
            readers.append(terminal.master)
        writers = [terminal.master] if terminal.pending_input else []
        readable, writable, _ = select.select(readers, writers, [], BUSY_POLL_SECONDS)

        if 0 in readable:
            chunk = os.read(0, 65536)
            if not chunk:
                # The tab is gone, hang up on the shell like closing a terminal window does
                terminal.hang_up()
                return
            buffer += chunk
        while True:
            message, buffer = take_message(buffer)
            if message is None:
                break
            if not handle_request(message):
                terminal.handle(message, send)

        if terminal.check_busy():
            send({"type": "busy", "value": terminal.busy})

        if terminal.master in writable:
            terminal.write_input()

        if terminal.master in readable:
            data = terminal.read_output()
            if data is None:
                continue
            if not data:
                send({"type": "exit", "code": terminal.wait()})
                return
            terminal.unacked_output += len(data)
            send(output_message(data))


def main():
    buffer = b""
    while True:
        message, buffer = take_message(buffer)
        if message is None:
            chunk = os.read(0, 65536)
            if not chunk:
                return
            buffer += chunk
            continue

        if handle_request(message):
            continue
        if message.get("type") == "cwd":
            send({"type": "cwd", "path": None})
            continue
        if message.get("type") != "spawn":
            continue

        session = message.get("session")
        if session and not SESSION_NAME.match(session):
            send({"type": "error", "message": f"ignoring invalid session name {session!r}"})
            session = None
        if session:
            try:
                connection = connect_session(message)
            except (OSError, SessionError) as error:
                send({"type": "error", "message": f"could not keep a session ({error}), starting a plain shell instead"})
            else:
                relay(connection, message, buffer)
                return
        serve_plain(message, buffer)
        return


if __name__ == "__main__":
    try:
        main()
    except Exception as error:
        traceback.print_exc()
        send({"type": "error", "message": str(error)})
        sys.exit(1)
