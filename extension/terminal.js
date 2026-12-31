const isMac = navigator.platform.startsWith("Mac");
const container = document.getElementById("terminal");
const searchForm = document.getElementById("search");
const searchInput = document.getElementById("search-input");
const favicon = document.querySelector('link[rel="icon"]');
const params = new URLSearchParams(location.search);
const darkScheme = matchMedia("(prefers-color-scheme: dark)");
const encoder = new TextEncoder();

const THEMES = {
    dark: {
        background: "#000000",
        foreground: "#e5e5e5",
        cursor: "#e5e5e5",
        cursorAccent: "#000000",
        selectionBackground: "#4d4d4d",
    },
    light: {
        background: "#ffffff",
        foreground: "#24292f",
        cursor: "#24292f",
        cursorAccent: "#ffffff",
        selectionBackground: "#b4d5fe",
        black: "#24292f",
        red: "#cf222e",
        green: "#116329",
        yellow: "#4d2d00",
        blue: "#0969da",
        magenta: "#8250df",
        cyan: "#1b7c83",
        white: "#6e7781",
        brightBlack: "#57606a",
        brightRed: "#a40e26",
        brightGreen: "#1a7f37",
        brightYellow: "#633c01",
        brightBlue: "#218bff",
        brightMagenta: "#a475f9",
        brightCyan: "#3192aa",
        brightWhite: "#8c959f",
    },
};

let settings = DEFAULT_SETTINGS;
let term;
let fitAddon;
let searchAddon;
let port = null;
let busy = false;
let busySince = 0;
let finishedUnseen = false;
let tabId = null;
let session = params.get("session");
let replaying = false;
const cwdRequests = [];

function terminalOptions() {
    const themeName = settings.theme === "system" ? (darkScheme.matches ? "dark" : "light") : settings.theme;
    return {
        fontFamily: settings.fontFamily,
        fontSize: settings.fontSize,
        scrollback: settings.scrollback,
        macOptionIsMeta: settings.optionIsMeta,
        // Lets Option+drag select text in programs that use the mouse, as Shift+drag does off macOS
        macOptionClickForcesSelection: true,
        // Programs that ask for it, such as Claude Code, can then tell Shift+Enter from Enter; others still get Enter
        vtExtensions: { kittyKeyboard: true },
        theme: THEMES[themeName] ?? THEMES.dark,
    };
}

function applySettings() {
    Object.assign(term.options, terminalOptions());
    document.body.style.background = term.options.theme.background;
    fitAddon.fit();
}

function bytesToBase64(bytes) {
    let binary = "";
    for (let i = 0; i < bytes.length; i += 0x8000) {
        binary += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    }
    return btoa(binary);
}

function base64ToBytes(base64) {
    const binary = atob(base64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return bytes;
}

function randomId() {
    return Array.from(crypto.getRandomValues(new Uint8Array(6)), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function send(message) {
    if (port) port.postMessage(message);
}

function updateFavicon() {
    const state = busy ? "-busy" : finishedUnseen ? "-done" : "";
    favicon.href = `icons/icon${state}.svg`;
}

function isWatched() {
    return !document.hidden && document.hasFocus();
}

function formatDuration(seconds) {
    if (seconds < 60) return `${Math.round(seconds)} s`;
    return `${Math.floor(seconds / 60)} min ${Math.round(seconds % 60)} s`;
}

function setBusy(value) {
    if (value === busy) return;
    busy = value;
    if (busy) {
        busySince = Date.now();
    } else if (!isWatched()) {
        finishedUnseen = true;
        const seconds = (Date.now() - busySince) / 1000;
        if (settings.notifyWhenDone && seconds >= settings.notifyAfterSeconds) {
            // The background script reads the tab id back out of the notification id when it is clicked
            api.notifications.create(`finished-${tabId}-${randomId()}`, {
                type: "basic",
                iconUrl: api.runtime.getURL("icons/icon-128.png"),
                title: "Command finished",
                message: `${document.title}, after ${formatDuration(seconds)}`,
            });
        }
    }
    updateFavicon();
}

function seen() {
    if (!finishedUnseen) return;
    finishedUnseen = false;
    updateFavicon();
}

function stop(reason) {
    port = null;
    busy = false;
    replaying = false;
    updateFavicon();
    for (const reply of cwdRequests.splice(0)) reply(null);
    const next = session ? "reattach" : "start a new shell";
    term.write(`\r\n[${reason}, press Enter to ${next}]\r\n`);
}

// The page owns the port, so the shell lives exactly as long as this tab
function connect() {
    const thisPort = api.runtime.connectNative("termtabs");
    let heardFromHost = false;
    port = thisPort;
    busy = false;

    thisPort.onMessage.addListener((message) => {
        heardFromHost = true;
        if (message.type === "output") {
            const bytes = base64ToBytes(message.data);

            // Acknowledging once xterm has processed the bytes lets the host pause a flood the tab can't keep up with
            term.write(bytes, () => {
                if (port === thisPort) thisPort.postMessage({ type: "ack", bytes: bytes.length });
            });
        } else if (message.type === "replay") {
            // A reattached session sends its recent output again. Queries in it, such as for the cursor position,
            // were answered the first time, so the answers xterm.js gives until the replay is drawn are dropped.
            if (message.value) {
                replaying = true;
                term.reset();
            } else {
                term.write("", () => (replaying = false));
            }
        } else if (message.type === "busy") {
            setBusy(message.value);
        } else if (message.type === "cwd") {
            cwdRequests.shift()?.(message.path);
        } else if (message.type === "exit") {
            stop(`process exited with code ${message.code}`);
            thisPort.disconnect();
        } else if (message.type === "error") {
            term.write(`\r\n[${message.message}]\r\n`);
        }
    });

    thisPort.onDisconnect.addListener((disconnectedPort) => {
        // Chrome reports the reason in runtime.lastError, Firefox on the port
        const error = disconnectedPort.error ?? api.runtime.lastError;
        if (port !== thisPort) return;
        if (!heardFromHost) {
            term.write(
                `\r\n[Could not start the TermTabs host${error ? `: ${error.message}` : ""}]\r\n` +
                    "[Install it by running install.sh from the TermTabs folder, see the README]\r\n",
            );
        }
        stop(error ? `disconnected: ${error.message}` : "disconnected");
    });

    const spawn = { type: "spawn", cols: term.cols, rows: term.rows };
    if (params.get("cwd")) spawn.cwd = params.get("cwd");
    if (session) {
        spawn.session = session;
        spawn.expireDays = settings.sessionExpireDays;
    }
    send(spawn);
}

function openSearch() {
    searchForm.hidden = false;
    searchInput.select();
    searchInput.focus();
}

function closeSearch() {
    searchForm.hidden = true;
    searchInput.classList.remove("no-match");
    term.clearSelection();
    term.focus();
}

function find(backwards, incremental = false) {
    const query = searchInput.value;
    if (!query) {
        searchInput.classList.remove("no-match");
        return;
    }
    const found = backwards ? searchAddon.findPrevious(query) : searchAddon.findNext(query, { incremental });
    searchInput.classList.toggle("no-match", !found);
}

// Cmd+F on macOS; elsewhere Ctrl+F belongs to the shell, so Ctrl+Shift+F
function isFindShortcut(event) {
    if (event.key.toLowerCase() !== "f" || event.altKey) return false;
    return isMac ? event.metaKey && !event.ctrlKey && !event.shiftKey : event.ctrlKey && event.shiftKey && !event.metaKey;
}

// Only on macOS, as Ctrl+K belongs to the shell and Ctrl+Shift+K opens Firefox's console
function isClearShortcut(event) {
    return isMac && event.key.toLowerCase() === "k" && event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey;
}

async function start() {
    settings = await loadSettings();

    if (!session && settings.keepSessions) {
        // Keeping the session name in the URL lets a reopened or restored tab reattach to the same session
        session = `termtabs-${randomId()}`;
        params.set("session", session);
        history.replaceState(null, "", `?${params}`);
    }

    term = new Terminal(terminalOptions());
    fitAddon = new FitAddon.FitAddon();
    searchAddon = new SearchAddon.SearchAddon();
    term.loadAddon(fitAddon);
    term.loadAddon(searchAddon);
    term.loadAddon(
        new WebLinksAddon.WebLinksAddon((event, uri) => {
            if (isMac ? event.metaKey : event.ctrlKey) window.open(uri, "_blank", "noopener");
        }),
    );
    // Under the kitty keyboard protocol xterm.js sends Cmd shortcuts to the program and cancels them, so Cmd+V wouldn't
    // paste and Cmd+Option+T wouldn't open a terminal. Keys with longer names, such as arrows, still go to the program.
    term.attachCustomKeyEventHandler((event) => {
        if (!isMac || !event.metaKey || event.key.length !== 1) return true;
        // xterm.js selects everything itself, but only without the protocol
        if (event.type === "keydown" && event.key === "a" && !event.altKey && !event.ctrlKey) term.selectAll();
        return false;
    });
    term.open(container);
    applySettings();
    term.focus();

    term.onData((data) => {
        if (replaying) return;
        if (port) {
            send({ type: "input", data: bytesToBase64(encoder.encode(data)) });
        } else if (data.includes("\r")) {
            term.write("\r\n");
            connect();
        }
    });
    term.onBinary((data) => {
        if (!replaying) send({ type: "input", data: btoa(data) });
    });
    term.onResize(({ cols, rows }) => send({ type: "resize", cols, rows }));
    term.onTitleChange((title) => {
        document.title = title || "Terminal";
    });
    new ResizeObserver(() => fitAddon.fit()).observe(container);

    // OSC 52 lets a program set the clipboard, even from the far end of ssh. Reading the clipboard is never allowed.
    term.parser.registerOscHandler(52, (data) => {
        const text = data.slice(data.indexOf(";") + 1);
        if (settings.osc52Clipboard && !replaying && text !== "?") {
            // Any output can carry the sequence, so text that isn't base64 is ignored rather than failing the write
            try {
                navigator.clipboard.writeText(new TextDecoder().decode(base64ToBytes(text)));
            } catch {}
        }
        return true;
    });

    // Copying when the button is released, not on every change, keeps a drag from filling clipboard managers with
    // partial selections. Only mouse selections started in the terminal count, so Find's matches aren't copied.
    let selecting = false;
    container.addEventListener("mousedown", () => (selecting = true), true);
    document.addEventListener(
        "mouseup",
        () => {
            if (selecting && settings.copyOnSelect && term.hasSelection()) {
                navigator.clipboard.writeText(term.getSelection());
            }
            selecting = false;
        },
        true,
    );

    connect();
}

api.storage.onChanged.addListener((changes, area) => {
    if (area !== "local" || !term) return;
    for (const [key, { newValue }] of Object.entries(changes)) settings[key] = newValue ?? DEFAULT_SETTINGS[key];
    applySettings();
});

// Bringing the tab to the front, or focusing its window, counts as having seen a finished command
document.addEventListener("visibilitychange", () => {
    if (!document.hidden) seen();
});
addEventListener("focus", seen);

darkScheme.addEventListener("change", () => {
    if (term) applySettings();
});

api.tabs.getCurrent().then((tab) => {
    tabId = tab?.id ?? null;
});

// The background script asks the active tab for its directory so a new terminal can start there
api.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (message.type !== "get-cwd" || message.tabId !== tabId) return false;
    if (!port) {
        sendResponse(null);
        return false;
    }
    cwdRequests.push(sendResponse);
    send({ type: "cwd" });
    return true;
});

// Closing a session's tab only detaches, so nothing is lost
addEventListener("beforeunload", (event) => {
    if (settings.confirmClose && busy && port && !session) {
        event.preventDefault();
        event.returnValue = "";
    }
});

window.addEventListener(
    "keydown",
    (event) => {
        if (!isFindShortcut(event) && !isClearShortcut(event)) return;
        event.preventDefault();
        event.stopPropagation();
        if (isFindShortcut(event)) {
            openSearch();
        } else if (term.buffer.active.type === "normal") {
            // Full-screen programs such as vim wouldn't know to redraw
            term.clear();
        }
    },
    true,
);

searchForm.addEventListener("submit", (event) => event.preventDefault());
searchInput.addEventListener("input", () => find(false, true));
searchInput.addEventListener("keydown", (event) => {
    if (event.key === "Enter") {
        event.preventDefault();
        find(event.shiftKey);
    } else if (event.key === "Escape") {
        event.preventDefault();
        closeSearch();
    }
});
document.getElementById("search-previous").addEventListener("click", () => find(true));
document.getElementById("search-next").addEventListener("click", () => find(false));
document.getElementById("search-close").addEventListener("click", closeSearch);

start();
