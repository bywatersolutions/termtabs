#!/usr/bin/env node
// End-to-end checks of the extension in a Chromium browser, driven over the DevTools protocol with trusted
// keyboard and mouse input. Needs a browser that still honors --load-extension: Brave, Chromium or Chrome for
// Testing (branded Chrome ignores it). Set BROWSER to its binary; screenshots go to SCREENSHOT_DIR when set.

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { endSessions, hostPath, makeSessionDir } from "./sessions.mjs";

const repo = path.resolve(import.meta.dirname, "..");
const isMac = process.platform === "darwin";
const browserPath =
    process.env.BROWSER ?? (isMac ? "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser" : "brave-browser");
const screenshotDir = process.env.SCREENSHOT_DIR;
const debuggingPort = 9333;
const extensionId = "bbcnjlhfcooaheameeeielbgodgdokbb";
const terminalUrl = `chrome-extension://${extensionId}/terminal.html`;
const optionsUrl = `chrome-extension://${extensionId}/options.html`;

// DevTools protocol modifier bits
const ALT = 1;
const CTRL = 2;
const META = 4;
const SHIFT = 8;

const SCREEN_TEXT = `(() => {
    const buffer = term.buffer.active;
    const lines = [];
    for (let i = 0; i < buffer.length; i++) lines.push(buffer.getLine(i).translateToString(true));
    return lines.join("\\n");
})()`;

const sleep = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));
const pageErrors = [];
const results = [];

class Connection {
    static async open(url) {
        const socket = new WebSocket(url);
        await new Promise((resolve, reject) => {
            socket.onopen = resolve;
            socket.onerror = reject;
        });
        return new Connection(socket);
    }

    constructor(socket) {
        this.socket = socket;
        this.nextId = 1;
        this.pending = new Map();
        this.listeners = [];
        socket.onmessage = ({ data }) => {
            const message = JSON.parse(data);
            if (message.id) {
                const { resolve, reject } = this.pending.get(message.id);
                this.pending.delete(message.id);
                if (message.error) reject(new Error(message.error.message));
                else resolve(message.result);
            } else {
                for (const listener of this.listeners) listener(message);
            }
        };
    }

    send(method, params = {}) {
        const id = this.nextId++;
        this.socket.send(JSON.stringify({ id, method, params }));
        return new Promise((resolve, reject) => this.pending.set(id, { resolve, reject }));
    }

    on(method, callback) {
        this.listeners.push((message) => message.method === method && callback(message.params));
    }
}

async function listTargets() {
    return (await fetch(`http://127.0.0.1:${debuggingPort}/json/list`)).json();
}

async function waitUntil(check, description, timeout = 15000) {
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
        try {
            const value = await check();
            if (value) return value;
        } catch {
            // Not ready yet, such as a page whose scripts haven't run
        }
        await sleep(100);
    }
    throw new Error(`timed out waiting for ${description}`);
}

async function evaluate(page, expression) {
    const { result, exceptionDetails } = await page.send("Runtime.evaluate", {
        expression,
        awaitPromise: true,
        returnByValue: true,
    });
    if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
    return result.value;
}

async function attach(target) {
    const page = await Connection.open(target.webSocketDebuggerUrl);
    page.targetId = target.id;
    await page.send("Runtime.enable");
    if (target.type === "page") await page.send("Page.enable");
    page.on("Runtime.exceptionThrown", ({ exceptionDetails }) =>
        pageErrors.push(`${target.url}: ${exceptionDetails.exception?.description ?? exceptionDetails.text}`),
    );
    return page;
}

async function openPage(browser, url) {
    const { targetId } = await browser.send("Target.createTarget", { url });
    return attach(await waitUntil(async () => (await listTargets()).find((t) => t.id === targetId), `tab for ${url}`));
}

async function openTerminal(browser, url = terminalUrl) {
    const page = await openPage(browser, url);
    await waitUntil(() => evaluate(page, "typeof term === 'object' && port !== null"), "terminal page to connect");
    return page;
}

async function key(page, { key, code, keyCode, modifiers = 0, text }) {
    await page.send("Input.dispatchKeyEvent", { type: "keyDown", key, code, windowsVirtualKeyCode: keyCode, modifiers, text });
    await page.send("Input.dispatchKeyEvent", { type: "keyUp", key, code, windowsVirtualKeyCode: keyCode, modifiers });
}

const pressEnter = (page) => key(page, { key: "Enter", code: "Enter", keyCode: 13, text: "\r" });
const pressCtrlC = (page) => key(page, { key: "c", code: "KeyC", keyCode: 67, modifiers: CTRL });

// A trusted mouse click in the middle of the element the expression finds
async function click(page, elementExpression) {
    const point = await evaluate(
        page,
        `(() => {
            const element = ${elementExpression};
            element.scrollIntoView({ block: "center" });
            const rect = element.getBoundingClientRect();
            return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
        })()`,
    );
    for (const type of ["mousePressed", "mouseReleased"]) {
        await page.send("Input.dispatchMouseEvent", { type, ...point, button: "left", clickCount: 1 });
    }
}

const sessionRow = (name) =>
    `[...document.querySelectorAll("#sessions tbody tr")].find((row) => row.cells[0].textContent === ${JSON.stringify(name)})`;
const sessionButton = (name, label) =>
    `[...${sessionRow(name)}.querySelectorAll("button")].find((button) => button.textContent === ${JSON.stringify(label)})`;

async function run(page, command) {
    await page.send("Input.insertText", { text: command });
    await pressEnter(page);
}

async function waitForText(page, pattern, timeout) {
    let text = "";
    try {
        return await waitUntil(async () => pattern.test((text = await evaluate(page, SCREEN_TEXT))), `${pattern}`, timeout);
    } catch (error) {
        throw new Error(`${error.message}, screen ends with: ${JSON.stringify(text.trimEnd().slice(-300))}`);
    }
}

async function screenshot(page, name) {
    if (!screenshotDir) return;
    const { data } = await page.send("Page.captureScreenshot", { format: "png" });
    writeFileSync(path.join(screenshotDir, `${name}.png`), Buffer.from(data, "base64"));
}

async function check(name, body) {
    try {
        await body();
        results.push(true);
        console.log(`ok    ${name}`);
    } catch (error) {
        results.push(false);
        console.log(`FAIL  ${name}\n      ${error.message}`);
    }
}

// Chromium on Linux reads native host manifests from the profile in use. On macOS it only reads the default
// profile's folder, so run install.sh before this there.
const profile = mkdtempSync(path.join(tmpdir(), "termtabs-e2e-"));
const sessionDir = makeSessionDir();
const hostManifest = path.join(profile, "NativeMessagingHosts", "termtabs.json");
mkdirSync(path.dirname(hostManifest));
writeFileSync(
    hostManifest,
    JSON.stringify({
        name: "termtabs",
        description: "TermTabs pty host",
        path: hostPath,
        type: "stdio",
        allowed_origins: [`chrome-extension://${extensionId}/`],
    }),
);

const browserProcess = spawn(
    browserPath,
    [
        `--user-data-dir=${profile}`,
        `--remote-debugging-port=${debuggingPort}`,
        "--no-first-run",
        "--no-default-browser-check",
        "--disable-features=DisableLoadExtensionCommandLineSwitch",
        `--load-extension=${path.join(repo, "extension")}`,
        "about:blank",
    ],
    { stdio: "ignore", env: { ...process.env, TERMTABS_SESSION_DIR: sessionDir } },
);
const browserExited = new Promise((resolve) => browserProcess.on("exit", resolve));

try {
    const version = await waitUntil(
        async () => (await fetch(`http://127.0.0.1:${debuggingPort}/json/version`)).json(),
        "the browser's DevTools endpoint",
        30000,
    );
    const browser = await Connection.open(version.webSocketDebuggerUrl);
    const worker = await attach(
        await waitUntil(
            async () =>
                (await listTargets()).find(
                    (t) => t.type === "service_worker" && t.url.startsWith(`chrome-extension://${extensionId}/`),
                ),
            "the extension's service worker",
        ),
    );

    let main;
    let second;

    await check("terminal starts a login shell", async () => {
        main = await openTerminal(browser);
        await run(main, "echo ready-$((1+1))");
        await waitForText(main, /^ready-2$/m);
        await screenshot(main, "terminal");
    });

    await check("large output completes", async () => {
        await run(main, "seq 1 300000; echo done-$((2+2))");
        await waitForText(main, /^done-4$/m, 60000);
    });

    await check("Ctrl+C stops a flood promptly", async () => {
        await run(main, "yes");
        await sleep(2000);
        await pressCtrlC(main);
        await run(main, "echo after-$((3+3))");
        await waitForText(main, /^after-6$/m, 10000);
    });

    await check("busy flag follows a running command", async () => {
        await run(main, "sleep 30");
        await waitUntil(() => evaluate(main, "busy"), "busy to turn on", 5000);
    });

    await check("closing a busy tab asks first", async () => {
        const dialog = new Promise((resolve) => main.on("Page.javascriptDialogOpening", resolve));
        main.send("Page.close").catch(() => {});
        const { type } = await Promise.race([dialog, sleep(5000).then(() => ({ type: "no dialog" }))]);
        assert.equal(type, "beforeunload");
        await main.send("Page.handleJavaScriptDialog", { accept: false });
        await pressCtrlC(main);
        await waitUntil(async () => !(await evaluate(main, "busy")), "busy to turn off", 5000);
    });

    await check("a long command that finishes out of view notifies", async () => {
        const favicon = () => evaluate(main, "favicon.getAttribute('href')");
        const waitForBusy = (value) =>
            waitUntil(async () => (await evaluate(main, "busy")) === value, `busy to be ${value}`, 10000);
        let other;
        await evaluate(worker, "api.storage.local.set({ notifyAfterSeconds: 4 })");

        // Record notifications instead of showing them on the desktop
        await evaluate(
            main,
            `window.notified = [];
            api.notifications.create = (id, options) => {
                notified.push({ id, ...options });
                return Promise.resolve(id);
            }`,
        );
        try {
            // Focus emulation lets the tab count as focused when another app has the focus. It also keeps the page
            // visible, so it is only on while the command finishes in view.
            await main.send("Emulation.setFocusEmulationEnabled", { enabled: true });
            await run(main, "sleep 6");
            await waitForBusy(true);
            assert.equal(await favicon(), "icons/icon-busy.svg");
            await waitForBusy(false);
            await main.send("Emulation.setFocusEmulationEnabled", { enabled: false });
            assert.equal(await favicon(), "icons/icon.svg");
            assert.equal(await evaluate(main, "notified.length"), 0, "notified about a command that finished in view");

            await run(main, "sleep 6");
            await waitForBusy(true);
            other = await openPage(browser, "about:blank");
            await waitForBusy(false);
            await waitUntil(() => evaluate(main, "notified.length === 1"), "a notification", 3000);
            const notification = await evaluate(main, "notified[0]");
            assert.match(notification.id, new RegExp(`^finished-${await evaluate(main, "tabId")}-`));
            assert.equal(notification.title, "Command finished");
            assert.match(notification.message, /after \d+ s$/);
            assert.equal(await favicon(), "icons/icon-done.svg");

            await browser.send("Target.activateTarget", { targetId: main.targetId });
            await waitUntil(async () => (await favicon()) === "icons/icon.svg", "the green dot to clear", 3000);

            await run(main, "sleep 2");
            await waitForBusy(true);
            await browser.send("Target.activateTarget", { targetId: other.targetId });
            await waitForBusy(false);
            assert.equal(await favicon(), "icons/icon-done.svg");
            await sleep(500);
            assert.equal(await evaluate(main, "notified.length"), 1, "notified about a short command");
        } finally {
            if (other) await browser.send("Target.closeTarget", { targetId: other.targetId });
            await browser.send("Target.activateTarget", { targetId: main.targetId });
            await evaluate(worker, "api.storage.local.clear()");
        }
    });

    await check("Find searches the scrollback", async () => {
        await key(main, { key: "f", code: "KeyF", keyCode: 70, modifiers: isMac ? META : CTRL | SHIFT });
        await waitUntil(
            () => evaluate(main, "!searchForm.hidden && document.activeElement === searchInput"),
            "the search bar to open",
            3000,
        );
        try {
            await main.send("Input.insertText", { text: "after-6" });
            await waitUntil(async () => (await evaluate(main, "term.getSelection()")) === "after-6", "the match", 3000);
        } finally {
            await key(main, { key: "Escape", code: "Escape", keyCode: 27 });
        }
        await waitUntil(() => evaluate(main, "searchForm.hidden"), "the search bar to close", 3000);
    });

    if (isMac) {
        await check("Cmd+K clears the screen and scrollback, but not a full-screen program", async () => {
            const pressClear = () => key(main, { key: "k", code: "KeyK", keyCode: 75, modifiers: META });
            await run(main, "seq 1 200; echo clear-$((3+4))-me");
            await waitForText(main, /^clear-7-me$/m);
            await pressClear();
            await waitUntil(async () => !(await evaluate(main, SCREEN_TEXT)).includes("clear-7-me"), "the screen to clear", 3000);
            assert.equal(await evaluate(main, "term.buffer.active.baseY"), 0, "scrollback was left");

            await run(main, "printf '\\e[?1049h\\e[Hfull-%s\\n\\n' screen; read; printf '\\e[?1049l'");
            await waitForText(main, /^full-screen/m);
            await pressClear();
            await sleep(300);
            assert.match(await evaluate(main, SCREEN_TEXT), /^full-screen/m);
            await run(main, "");
            await waitUntil(() => evaluate(main, "term.buffer.active.type === 'normal'"), "the normal screen", 3000);
        });
    }

    await check("selecting text with the mouse copies it", async () => {
        await run(main, "clear; echo copy-$((3+4))-me");
        await waitForText(main, /^copy-7-me$/m);
        const { x, y, cellWidth } = await evaluate(
            main,
            `(() => {
                const buffer = term.buffer.active;
                const screen = document.querySelector(".xterm-screen").getBoundingClientRect();
                const cellWidth = screen.width / term.cols;
                for (let row = 0; row < term.rows; row++) {
                    if (buffer.getLine(buffer.viewportY + row).translateToString(true) === "copy-7-me") {
                        return { x: screen.left + cellWidth / 4, y: screen.top + (screen.height / term.rows) * (row + 0.5), cellWidth };
                    }
                }
            })()`,
        );

        // Records what the page copies and whether the browser allowed it, still writing to the real clipboard
        await evaluate(
            main,
            `(() => {
                window.copied = [];
                const writeText = navigator.clipboard.writeText.bind(navigator.clipboard);
                navigator.clipboard.writeText = (text) =>
                    writeText(text).then(
                        () => copied.push({ text, ok: true }),
                        (error) => copied.push({ text, error: error.message }),
                    );
            })()`,
        );

        // Chromium only lets a focused page write to the clipboard
        await main.send("Emulation.setFocusEmulationEnabled", { enabled: true });
        try {
            const end = { x: x + cellWidth * 12, y };
            await main.send("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", buttons: 1, clickCount: 1 });
            await main.send("Input.dispatchMouseEvent", { type: "mouseMoved", ...end, button: "left", buttons: 1 });
            await main.send("Input.dispatchMouseEvent", { type: "mouseReleased", ...end, button: "left", clickCount: 1 });
            assert.deepEqual(await waitUntil(() => evaluate(main, "copied[0]"), "the copy", 3000), { text: "copy-7-me", ok: true });
        } finally {
            await main.send("Emulation.setFocusEmulationEnabled", { enabled: false });
            await evaluate(main, "term.clearSelection()");
        }
    });

    await check(`${isMac ? "Option" : "Shift"}+drag selects in a program that uses the mouse`, async () => {
        await run(main, "clear; printf '\\e[?1000h'; echo drag-$((4+4))-me");
        await waitForText(main, /^drag-8-me$/m);
        assert.notEqual(await evaluate(main, "term.modes.mouseTrackingMode"), "none");
        const { x, y, cellWidth } = await evaluate(
            main,
            `(() => {
                const buffer = term.buffer.active;
                const screen = document.querySelector(".xterm-screen").getBoundingClientRect();
                const cellWidth = screen.width / term.cols;
                for (let row = 0; row < term.rows; row++) {
                    if (buffer.getLine(buffer.viewportY + row).translateToString(true) === "drag-8-me") {
                        return { x: screen.left + cellWidth / 4, y: screen.top + (screen.height / term.rows) * (row + 0.5), cellWidth };
                    }
                }
            })()`,
        );
        await evaluate(main, "copied.length = 0");
        await main.send("Emulation.setFocusEmulationEnabled", { enabled: true });
        try {
            const modifiers = isMac ? ALT : SHIFT;
            const end = { x: x + cellWidth * 12, y };
            await main.send("Input.dispatchMouseEvent", { type: "mousePressed", x, y, modifiers, button: "left", buttons: 1, clickCount: 1 });
            await main.send("Input.dispatchMouseEvent", { type: "mouseMoved", ...end, modifiers, button: "left", buttons: 1 });
            await main.send("Input.dispatchMouseEvent", { type: "mouseReleased", ...end, modifiers, button: "left", clickCount: 1 });
            assert.deepEqual(await waitUntil(() => evaluate(main, "copied[0]"), "the copy", 3000), { text: "drag-8-me", ok: true });
        } finally {
            await main.send("Emulation.setFocusEmulationEnabled", { enabled: false });
            await evaluate(main, "term.clearSelection()");
            await run(main, "printf '\\e[?1000l'");
        }
    });

    await check("Shift+Enter reaches programs that ask for the kitty keyboard protocol", async () => {
        const pressShiftEnter = () => key(main, { key: "Enter", code: "Enter", keyCode: 13, modifiers: SHIFT, text: "\r" });
        await run(main, 'clear; read -r line; echo "got-$((1+1))=[$line]"');
        await sleep(500);
        await pressShiftEnter();
        await waitForText(main, /^got-2=\[\]$/m);

        // A program that pushes kitty keyboard flags gets Shift+Enter as its own key, read here as raw bytes
        await run(main, "printf '\\033[>1u'; stty raw -echo; head -c 7 | od -An -tx1; stty sane; printf '\\033[<u'");
        await waitUntil(() => evaluate(main, "busy"), "head to start", 5000);
        await pressShiftEnter();
        await waitForText(main, /1b +5b +31 +33 +3b +32 +75/);
    });

    if (isMac) {
        await check("Cmd shortcuts reach the browser while a program uses the kitty keyboard protocol", async () => {
            // Whatever is on the clipboard must not get into the shell
            await evaluate(main, "addEventListener('paste', (e) => { e.preventDefault(); e.stopImmediatePropagation(); }, true)");
            await evaluate(main, "window.metaKeys = []; addEventListener('keydown', (e) => e.metaKey && e.key.length === 1 && metaKeys.push(e), true)");
            await run(main, "clear; stty raw -echo; printf '\\033[>1uready-%s' 8; head -c 1 | od -An -tx1; stty sane; printf '\\033[<u'");
            await waitForText(main, /^ready-8/m);
            await key(main, { key: "v", code: "KeyV", keyCode: 86, modifiers: META });
            await key(main, { key: "†", code: "KeyT", keyCode: 84, modifiers: META | ALT });
            await key(main, { key: "a", code: "KeyA", keyCode: 65, modifiers: META });
            await waitUntil(() => evaluate(main, "metaKeys.length === 3"), "the shortcuts", 3000);
            const cancelled = "metaKeys.filter((e) => e.defaultPrevented).map((e) => e.key).join()";
            assert.equal(await evaluate(main, cancelled), "");
            assert.equal(await evaluate(main, "term.hasSelection()"), true, "Cmd+A selected nothing");
            await evaluate(main, "term.clearSelection()");

            // The program's first byte is the x, so the shortcuts sent it nothing
            await key(main, { key: "x", code: "KeyX", keyCode: 88, text: "x" });
            await waitForText(main, /^ready-8 +78 *$/m);
        });
    }

    await check("OSC 52 copies only with the setting on", async () => {
        const copy = (word) => run(main, `printf '\\e]52;c;%s\\a' "$(printf ${word}-%s 52 | base64)"; echo sent-$((2*3))`);
        await evaluate(main, "copied.length = 0");
        await main.send("Emulation.setFocusEmulationEnabled", { enabled: true });
        try {
            await run(main, "clear");
            await copy("off");
            await waitForText(main, /^sent-6$/m);
            await sleep(500);
            assert.deepEqual(await evaluate(main, "copied"), []);

            await evaluate(main, "api.storage.local.set({ osc52Clipboard: true })");
            await waitUntil(() => evaluate(main, "settings.osc52Clipboard"), "the setting to apply", 3000);
            await copy("osc");
            assert.deepEqual(await waitUntil(() => evaluate(main, "copied[0]"), "the copy", 3000), { text: "osc-52", ok: true });
        } finally {
            await main.send("Emulation.setFocusEmulationEnabled", { enabled: false });
            await evaluate(main, "api.storage.local.remove('osc52Clipboard')");
        }
    });

    await check("settings apply to open terminals", async () => {
        await evaluate(main, `api.storage.local.set({ fontSize: 17, theme: "light" })`);
        await waitUntil(
            () => evaluate(main, `term.options.fontSize === 17 && term.options.theme.background === "#ffffff"`),
            "the new font size and light theme",
            3000,
        );
        await screenshot(main, "terminal-light");
        await evaluate(main, "api.storage.local.clear()");
        await waitUntil(
            () => evaluate(main, `term.options.fontSize === 13 && term.options.theme.background === "#000000"`),
            "the default settings",
            3000,
        );
    });

    await check("a new terminal starts in the current terminal's directory", async () => {
        await run(main, "cd /tmp");
        await sleep(500);
        await browser.send("Target.activateTarget", { targetId: main.targetId });
        const before = new Set((await listTargets()).map((t) => t.id));
        await evaluate(worker, "openTerminal()");
        const target = await waitUntil(
            async () => (await listTargets()).find((t) => !before.has(t.id) && t.url.startsWith(terminalUrl)),
            "the new terminal tab",
        );
        assert.match(new URL(target.url).searchParams.get("cwd") ?? "", /^(\/private)?\/tmp$/);
        second = await attach(target);
        await waitUntil(() => evaluate(second, "port !== null"), "the new terminal to connect");
        await run(second, 'echo "pwd=$PWD;"');
        await waitForText(second, /pwd=(\/private)?\/tmp;/);
    });

    await check("Enter after exit starts a new shell", async () => {
        await run(second, "exit");
        await waitForText(second, /press Enter to start a new shell/);
        await pressEnter(second);
        await run(second, "echo again-$((4+4))");
        await waitForText(second, /^again-8$/m);
    });

    await check(`${isMac ? "Cmd" : "Ctrl"}+click opens a link`, async () => {
        const url = "https://example.com/termtabs-10";
        await run(second, "clear; echo https://example.com/termtabs-$((5+5))");
        await waitForText(second, /^https:\/\/example\.com\/termtabs-10$/m);
        const point = await evaluate(
            second,
            `(() => {
                const buffer = term.buffer.active;
                const screen = document.querySelector(".xterm-screen").getBoundingClientRect();
                for (let row = 0; row < term.rows; row++) {
                    if (buffer.getLine(buffer.viewportY + row).translateToString(true) === "${url}") {
                        return { x: screen.left + (screen.width / term.cols) * 5.5, y: screen.top + (screen.height / term.rows) * (row + 0.5) };
                    }
                }
            })()`,
        );
        const before = new Set((await listTargets()).map((t) => t.id));
        const modifiers = isMac ? META : CTRL;
        await second.send("Input.dispatchMouseEvent", { type: "mouseMoved", ...point, modifiers });
        await sleep(300);
        for (const type of ["mousePressed", "mouseReleased"]) {
            await second.send("Input.dispatchMouseEvent", { type, ...point, modifiers, button: "left", clickCount: 1 });
        }
        const linkTab = await waitUntil(
            async () => (await listTargets()).find((t) => !before.has(t.id) && t.url.startsWith(url)),
            "the link's tab",
            5000,
        );
        await browser.send("Target.closeTarget", { targetId: linkTab.id });
    });

    await check("a host that won't start explains how to install it", async () => {
        const page = await openTerminal(browser);
        await run(page, "exit");
        await waitForText(page, /press Enter to start a new shell/);

        // The page always connects to "termtabs", so point its next connect at a host name nobody registered
        await evaluate(
            page,
            `(() => {
                const connectNative = api.runtime.connectNative.bind(api.runtime);
                api.runtime.connectNative = () => connectNative("termtabs.not.installed");
            })()`,
        );
        await pressEnter(page);
        await waitForText(page, /Could not start the TermTabs host/);
        await waitForText(page, /running install\.sh/);
        await browser.send("Target.closeTarget", { targetId: page.targetId });
    });

    await check("session tabs reattach with their output and no replayed answers", async () => {
        await evaluate(worker, "api.storage.local.set({ keepSessions: true })");
        let search;
        try {
            const page = await openTerminal(browser);
            search = await waitUntil(async () => {
                const value = await evaluate(page, "location.search");
                return /session=termtabs-[0-9a-f]+/.test(value) && value;
            }, "a session name in the URL");
            await run(page, "export TERMTABS_MARK=kept; echo kept-$((2+3))");
            await waitForText(page, /^kept-5$/m);

            // The cursor position query is answered now. Answered again on reattach, the reply would reach 'head'.
            await run(page, "printf '\\e[6n'; read -rs -d R; stty raw -echo; head -c 1 | od -An -tx1; stty sane");
            await waitUntil(() => evaluate(page, "busy"), "head to start", 5000);

            // Closing only detaches, so even a running command doesn't make the tab ask
            let asked = false;
            page.on("Page.javascriptDialogOpening", () => (asked = true));
            page.send("Page.close").catch(() => {});
            await waitUntil(async () => !(await listTargets()).some((t) => t.id === page.targetId), "the tab to close", 5000);
            assert.equal(asked, false);
        } finally {
            await evaluate(worker, "api.storage.local.clear()");
        }

        const reopened = await openTerminal(browser, `${terminalUrl}${search}`);
        await waitForText(reopened, /^kept-5$/m);
        await waitUntil(() => evaluate(reopened, "busy"), "the busy state of the running command", 5000);
        await sleep(1000);
        await reopened.send("Input.insertText", { text: "x" });
        await waitForText(reopened, /^ *78 *$/m);
        await run(reopened, 'echo "mark=$TERMTABS_MARK;"');
        await waitForText(reopened, /mark=kept;/);
        await run(reopened, "exit");
        await waitForText(reopened, /press Enter to reattach/);
        await browser.send("Target.closeTarget", { targetId: reopened.targetId });
    });

    await check("the settings page attaches to and kills sessions", async () => {
        let name;
        await evaluate(worker, "api.storage.local.set({ keepSessions: true })");
        try {
            const page = await openTerminal(browser);
            name = await waitUntil(
                async () => new URL(await evaluate(page, "location.href")).searchParams.get("session"),
                "a session name in the URL",
            );
            await run(page, "export TERMTABS_MARK=listed");
            await sleep(1000);
            await browser.send("Target.closeTarget", { targetId: page.targetId });
        } finally {
            await evaluate(worker, "api.storage.local.clear()");
        }

        const options = await openPage(browser, optionsUrl);
        await waitUntil(async () => {
            await click(options, "document.getElementById('refresh')");
            await sleep(300);
            return evaluate(options, `${sessionRow(name)}?.cells[2].textContent === "No"`);
        }, "the closed tab's session to be listed as detached");

        const before = new Set((await listTargets()).map((t) => t.id));
        await click(options, sessionButton(name, "Attach"));
        const attachedTab = await waitUntil(
            async () => (await listTargets()).find((t) => !before.has(t.id) && t.url.includes(`session=${name}`)),
            "the attached tab",
        );
        const attached = await attach(attachedTab);
        await waitUntil(() => evaluate(attached, "typeof term === 'object' && port !== null"), "terminal page to connect");
        await run(attached, 'echo "mark=$TERMTABS_MARK;"');
        await waitForText(attached, /mark=listed;/);
        await browser.send("Target.closeTarget", { targetId: attached.targetId });

        await waitUntil(async () => {
            await click(options, "document.getElementById('refresh')");
            await sleep(300);
            return evaluate(options, `${sessionRow(name)}?.cells[2].textContent === "No"`);
        }, "the session to be detached again");
        await click(options, sessionButton(name, "Kill"));
        await waitUntil(() => evaluate(options, `${sessionRow(name)} === undefined`), "the session to leave the list");
        assert.equal(existsSync(path.join(sessionDir, name)), false);
        await browser.send("Target.closeTarget", { targetId: options.targetId });
    });

    await check("options page reaches the host", async () => {
        const page = await openPage(browser, optionsUrl);
        // A session left by an earlier check shows the table instead of a message
        await waitUntil(
            () => evaluate(page, "!document.getElementById('sessions').hidden || document.getElementById('sessions-message').textContent"),
            "the sessions list",
        );
        assert.doesNotMatch(await evaluate(page, "document.getElementById('sessions-message').textContent"), /Could not reach|unavailable/);
        await screenshot(page, "options");
        await browser.send("Target.closeTarget", { targetId: page.targetId });
    });

    await check("closing an idle tab does not ask", async () => {
        let asked = false;
        second.on("Page.javascriptDialogOpening", () => (asked = true));
        second.send("Page.close").catch(() => {});
        await waitUntil(async () => !(await listTargets()).some((t) => t.id === second.targetId), "the tab to close", 5000);
        assert.equal(asked, false);
    });

    await check("no script errors in extension pages", async () => {
        assert.deepEqual(pageErrors, []);
    });
} finally {
    browserProcess.kill();
    await browserExited;
    rmSync(profile, { recursive: true, force: true });
    endSessions(sessionDir);
}

const failed = results.filter((passed) => !passed).length;
console.log(`\n${results.length - failed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
