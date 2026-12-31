#!/usr/bin/env node
// Smoke checks of the extension in Firefox, driven over WebDriver BiDi: installs it as a temporary add-on in a
// throwaway profile, which opens a terminal tab, then types into it. Run install.sh first so Firefox can find the native host. Set
// FIREFOX to the binary; screenshots go to SCREENSHOT_DIR when set.

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Bidi } from "./bidi.mjs";
import { endSessions, makeSessionDir } from "./sessions.mjs";

const repo = path.resolve(import.meta.dirname, "..");
const isMac = process.platform === "darwin";
const firefoxPath = process.env.FIREFOX ?? (isMac ? "/Applications/Firefox.app/Contents/MacOS/firefox" : "firefox");
const screenshotDir = process.env.SCREENSHOT_DIR;
const debuggingPort = 9334;
const extensionUuid = "6b1d3c2a-9e4f-4a7b-8c5d-0f2e1a3b4c5d";
const terminalUrl = `moz-extension://${extensionUuid}/terminal.html`;
const optionsUrl = `moz-extension://${extensionUuid}/options.html`;

// WebDriver key codes
// WebDriver calls the main Enter key Return; its Enter is the one on the keypad
const RETURN = String.fromCharCode(0xe006);
const ENTER = String.fromCharCode(0xe007);
const SHIFT = String.fromCharCode(0xe008);
const ALT = String.fromCharCode(0xe00a);
const CONTROL = String.fromCharCode(0xe009);
const ESCAPE = String.fromCharCode(0xe00c);
const META = String.fromCharCode(0xe03d);
const FIND = isMac ? [META] : [CONTROL, SHIFT];

const SCREEN_TEXT = `(() => {
    const buffer = term.buffer.active;
    const lines = [];
    for (let i = 0; i < buffer.length; i++) lines.push(buffer.getLine(i).translateToString(true));
    return lines.join("\\n");
})()`;

const sleep = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));
const pageErrors = [];
const results = [];

async function waitUntil(check, description, timeout = 15000) {
    const deadline = Date.now() + timeout;
    let lastError;
    while (Date.now() < deadline) {
        try {
            const value = await check();
            if (value) return value;
        } catch (error) {
            // Not ready yet, such as a page whose scripts haven't run
            lastError = error;
        }
        await sleep(100);
    }
    throw new Error(`timed out waiting for ${description}${lastError ? ` (last error: ${lastError.message})` : ""}`);
}

async function evaluate(bidi, context, expression) {
    const reply = await bidi.send("script.evaluate", { expression, target: { context }, awaitPromise: true });
    if (reply.type === "exception") throw new Error(reply.exceptionDetails.text);
    return reply.result.value;
}

async function keys(bidi, context, sequence) {
    await bidi.send("input.performActions", { context, actions: [{ type: "key", id: "keyboard", actions: sequence }] });
}

function typing(text) {
    return [...text].flatMap((value) => [
        { type: "keyDown", value },
        { type: "keyUp", value },
    ]);
}

function chord(modifiers, value) {
    return [
        ...modifiers.map((modifier) => ({ type: "keyDown", value: modifier })),
        { type: "keyDown", value },
        { type: "keyUp", value },
        ...[...modifiers].reverse().map((modifier) => ({ type: "keyUp", value: modifier })),
    ];
}

const run = (bidi, context, command) => keys(bidi, context, typing(`${command}${ENTER}`));

async function listContexts(bidi) {
    return (await bidi.send("browsingContext.getTree")).contexts;
}

// BiDi refuses to navigate to moz-extension pages, so open them the way a user would and pick up the new tab
async function waitForNewTab(bidi, before, urlPrefix) {
    const known = new Set(before.map((context) => context.context));
    return waitUntil(
        async () => (await listContexts(bidi)).find((c) => !known.has(c.context) && c.url.startsWith(urlPrefix)),
        `a new tab at ${urlPrefix}`,
    );
}

async function waitForTerminal(bidi, before) {
    const created = await waitForNewTab(bidi, before, terminalUrl);
    await waitUntil(
        () => evaluate(bidi, created.context, "typeof term === 'object' && port !== null"),
        "the terminal page to connect",
    );
    return created;
}

// Key presses sent over BiDi stay inside the page and never reach browser shortcuts, so call the background
// script's own handler, the one the shortcut and toolbar button run
async function openTerminalFrom(bidi, context) {
    const before = await listContexts(bidi);
    await evaluate(bidi, context, "api.runtime.getBackgroundPage().then((background) => background.openTerminal())");
    return waitForTerminal(bidi, before);
}

async function waitForText(bidi, context, pattern, timeout) {
    let text = "";
    try {
        return await waitUntil(
            async () => pattern.test((text = await evaluate(bidi, context, SCREEN_TEXT))),
            `${pattern}`,
            timeout,
        );
    } catch (error) {
        throw new Error(`${error.message}, screen ends with: ${JSON.stringify(text.trimEnd().slice(-300))}`);
    }
}

async function screenshot(bidi, context, name) {
    if (!screenshotDir) return;
    const { data } = await bidi.send("browsingContext.captureScreenshot", { context });
    writeFileSync(path.join(screenshotDir, `firefox-${name}.png`), Buffer.from(data, "base64"));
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

const profile = mkdtempSync(path.join(tmpdir(), "termtabs-e2e-firefox-"));
const sessionDir = makeSessionDir();
const preferences = {
    // Pins the extension's moz-extension UUID so the test knows its page URLs
    "extensions.webextensions.uuids": JSON.stringify({ "termtabs@bywatersolutions.com": extensionUuid }),
    "browser.shell.checkDefaultBrowser": false,
    "browser.aboutwelcome.enabled": false,
    "datareporting.policy.dataSubmissionEnabled": false,
    "browser.startup.homepage_override.mstone": "ignore",
};
writeFileSync(
    path.join(profile, "user.js"),
    Object.entries(preferences)
        .map(([name, value]) => `user_pref(${JSON.stringify(name)}, ${JSON.stringify(value)});`)
        .join("\n"),
);

const firefox = spawn(
    firefoxPath,
    ["--remote-debugging-port", String(debuggingPort), "--profile", profile, "--no-remote", "about:blank"],
    // BiDi only evaluates script in extension pages when Firefox is started with system access allowed
    { stdio: "ignore", env: { ...process.env, MOZ_REMOTE_ALLOW_SYSTEM_ACCESS: "1", TERMTABS_SESSION_DIR: sessionDir } },
);
const firefoxExited = new Promise((resolve) => firefox.on("exit", resolve));

try {
    const bidi = await waitUntil(
        () => Bidi.open(`ws://127.0.0.1:${debuggingPort}/session`),
        "Firefox's BiDi endpoint",
        30000,
    );
    await bidi.send("session.new", { capabilities: {} });
    await bidi.send("session.subscribe", { events: ["log.entryAdded"] });
    bidi.on("log.entryAdded", (entry) => {
        if (entry.type === "javascript" && entry.level === "error") pageErrors.push(entry.text);
    });
    const beforeInstall = await listContexts(bidi);
    await bidi.send("webExtension.install", { extensionData: { type: "path", path: path.join(repo, "extension") } });
    let main;

    await check("a temporary install opens a terminal tab with a login shell", async () => {
        main = (await waitForTerminal(bidi, beforeInstall)).context;
        await run(bidi, main, "echo ready-$((1+1))");
        await waitForText(bidi, main, /^ready-2$/m);
        await screenshot(bidi, main, "terminal");
    });

    if (isMac) {
        await check("the shortcut is Cmd+Option+T on macOS", async () => {
            const commands = JSON.parse(await evaluate(bidi, main, "api.commands.getAll().then(JSON.stringify)"));
            const { shortcut } = commands.find((command) => command.name === "open-terminal");
            assert.deepEqual(shortcut.split("+").sort(), ["Alt", "Command", "T"]);
        });
    }

    await check("Find searches the scrollback", async () => {
        await keys(bidi, main, chord(FIND, "f"));
        await waitUntil(
            () => evaluate(bidi, main, "!searchForm.hidden && document.activeElement === searchInput"),
            "the search bar to open",
            3000,
        );
        try {
            await keys(bidi, main, typing("ready-2"));
            await waitUntil(async () => (await evaluate(bidi, main, "term.getSelection()")) === "ready-2", "the match", 3000);
        } finally {
            await keys(bidi, main, typing(ESCAPE));
        }
        await waitUntil(() => evaluate(bidi, main, "searchForm.hidden"), "the search bar to close", 3000);
    });

    if (isMac) {
        await check("Cmd+K clears the screen and scrollback", async () => {
            await run(bidi, main, "echo clear-$((3+4))-me");
            await waitForText(bidi, main, /^clear-7-me$/m);
            await keys(bidi, main, chord([META], "k"));
            await waitUntil(
                async () => !(await evaluate(bidi, main, SCREEN_TEXT)).includes("clear-7-me"),
                "the screen to clear",
                3000,
            );
        });
    }

    await check("selecting text with the mouse copies it", async () => {
        await run(bidi, main, "clear; echo copy-$((3+4))-me");
        await waitForText(bidi, main, /^copy-7-me$/m);
        const { x, y, cellWidth } = JSON.parse(
            await evaluate(
                bidi,
                main,
                `(() => {
                    const buffer = term.buffer.active;
                    const screen = document.querySelector(".xterm-screen").getBoundingClientRect();
                    const cellWidth = screen.width / term.cols;
                    for (let row = 0; row < term.rows; row++) {
                        if (buffer.getLine(buffer.viewportY + row).translateToString(true) === "copy-7-me") {
                            const y = screen.top + (screen.height / term.rows) * (row + 0.5);
                            return JSON.stringify({ x: screen.left + cellWidth / 4, y, cellWidth });
                        }
                    }
                })()`,
            ),
        );

        // Records what the page copies and whether the browser allowed it, still writing to the real clipboard
        await evaluate(
            bidi,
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
        try {
            await bidi.send("input.performActions", {
                context: main,
                actions: [
                    {
                        type: "pointer",
                        id: "mouse",
                        parameters: { pointerType: "mouse" },
                        actions: [
                            { type: "pointerMove", x: Math.round(x), y: Math.round(y) },
                            { type: "pointerDown", button: 0 },
                            { type: "pointerMove", x: Math.round(x + cellWidth * 12), y: Math.round(y) },
                            { type: "pointerUp", button: 0 },
                        ],
                    },
                ],
            });
            const copied = await waitUntil(() => evaluate(bidi, main, "copied.length && JSON.stringify(copied[0])"), "the copy", 3000);
            assert.deepEqual(JSON.parse(copied), { text: "copy-7-me", ok: true });
        } finally {
            await evaluate(bidi, main, "term.clearSelection()");
        }
    });

    await check(`${isMac ? "Option" : "Shift"}+drag selects in a program that uses the mouse`, async () => {
        await run(bidi, main, "clear; printf '\\e[?1000h'; echo drag-$((4+4))-me");
        await waitForText(bidi, main, /^drag-8-me$/m);
        assert.notEqual(await evaluate(bidi, main, "term.modes.mouseTrackingMode"), "none");
        const { x, y, cellWidth } = JSON.parse(
            await evaluate(
                bidi,
                main,
                `(() => {
                    const buffer = term.buffer.active;
                    const screen = document.querySelector(".xterm-screen").getBoundingClientRect();
                    const cellWidth = screen.width / term.cols;
                    for (let row = 0; row < term.rows; row++) {
                        if (buffer.getLine(buffer.viewportY + row).translateToString(true) === "drag-8-me") {
                            const y = screen.top + (screen.height / term.rows) * (row + 0.5);
                            return JSON.stringify({ x: screen.left + cellWidth / 4, y, cellWidth });
                        }
                    }
                })()`,
            ),
        );
        await evaluate(bidi, main, "copied.length = 0");
        const modifier = isMac ? ALT : SHIFT;
        try {
            // The key source holds the modifier down for the whole drag, one action per tick alongside the pointer's
            await bidi.send("input.performActions", {
                context: main,
                actions: [
                    {
                        type: "key",
                        id: "modifier",
                        actions: [
                            { type: "keyDown", value: modifier },
                            { type: "pause" },
                            { type: "pause" },
                            { type: "pause" },
                            { type: "keyUp", value: modifier },
                        ],
                    },
                    {
                        type: "pointer",
                        id: "mouse",
                        parameters: { pointerType: "mouse" },
                        actions: [
                            { type: "pointerMove", x: Math.round(x), y: Math.round(y) },
                            { type: "pointerDown", button: 0 },
                            { type: "pointerMove", x: Math.round(x + cellWidth * 12), y: Math.round(y) },
                            { type: "pointerUp", button: 0 },
                            { type: "pause" },
                        ],
                    },
                ],
            });
            const copied = await waitUntil(() => evaluate(bidi, main, "copied.length && JSON.stringify(copied[0])"), "the copy", 3000);
            assert.deepEqual(JSON.parse(copied), { text: "drag-8-me", ok: true });
        } finally {
            await evaluate(bidi, main, "term.clearSelection()");
            await run(bidi, main, "printf '\\e[?1000l'");
        }
    });

    await check("Shift+Enter reaches programs that ask for the kitty keyboard protocol", async () => {
        await run(bidi, main, 'clear; read -r line; echo "got-$((1+1))=[$line]"');
        await sleep(500);
        await keys(bidi, main, chord([SHIFT], RETURN));
        await waitForText(bidi, main, /^got-2=\[\]$/m);

        // A program that pushes kitty keyboard flags gets Shift+Enter as its own key, read here as raw bytes
        await run(bidi, main, "printf '\\033[>1u'; stty raw -echo; head -c 7 | od -An -tx1; stty sane; printf '\\033[<u'");
        await waitUntil(() => evaluate(bidi, main, "busy"), "head to start", 5000);
        await keys(bidi, main, chord([SHIFT], RETURN));
        await waitForText(bidi, main, /1b +5b +31 +33 +3b +32 +75/);
    });

    if (isMac) {
        await check("Cmd shortcuts reach the browser while a program uses the kitty keyboard protocol", async () => {
            // Whatever is on the clipboard must not get into the shell
            await evaluate(bidi, main, "addEventListener('paste', (e) => { e.preventDefault(); e.stopImmediatePropagation(); }, true)");
            await evaluate(bidi, main, "window.metaKeys = []; addEventListener('keydown', (e) => e.metaKey && e.key.length === 1 && metaKeys.push(e), true)");
            await run(bidi, main, "clear; stty raw -echo; printf '\\033[>1uready-%s' 8; head -c 1 | od -An -tx1; stty sane; printf '\\033[<u'");
            await waitForText(bidi, main, /^ready-8/m);
            await keys(bidi, main, chord([META], "v"));
            await keys(bidi, main, chord([META, ALT], "t"));
            await keys(bidi, main, chord([META], "a"));
            await waitUntil(() => evaluate(bidi, main, "metaKeys.length === 3"), "the shortcuts", 3000);
            const cancelled = "metaKeys.filter((e) => e.defaultPrevented).map((e) => e.key).join()";
            assert.equal(await evaluate(bidi, main, cancelled), "");
            assert.equal(await evaluate(bidi, main, "term.hasSelection()"), true, "Cmd+A selected nothing");
            await evaluate(bidi, main, "term.clearSelection()");

            // The program's first byte is the x, so the shortcuts sent it nothing
            await keys(bidi, main, typing("x"));
            await waitForText(bidi, main, /^ready-8 +78 *$/m);
        });
    }

    await check("OSC 52 copies only with the setting on", async () => {
        const copy = (word) => run(bidi, main, `printf '\\e]52;c;%s\\a' "$(printf ${word}-%s 52 | base64)"; echo sent-$((2*3))`);
        await evaluate(bidi, main, "copied.length = 0");
        try {
            await run(bidi, main, "clear");
            await copy("off");
            await waitForText(bidi, main, /^sent-6$/m);
            await sleep(500);
            assert.equal(await evaluate(bidi, main, "copied.length"), 0);

            await evaluate(bidi, main, "api.storage.local.set({ osc52Clipboard: true })");
            await waitUntil(() => evaluate(bidi, main, "settings.osc52Clipboard"), "the setting to apply", 3000);
            await copy("osc");
            const copied = await waitUntil(() => evaluate(bidi, main, "copied.length && JSON.stringify(copied[0])"), "the copy", 3000);
            assert.deepEqual(JSON.parse(copied), { text: "osc-52", ok: true });
        } finally {
            await evaluate(bidi, main, "api.storage.local.remove('osc52Clipboard')");
        }
    });

    await check("a long command that finishes out of view notifies", async () => {
        const favicon = () => evaluate(bidi, main, "favicon.getAttribute('href')");
        const waitForBusy = (value) =>
            waitUntil(async () => (await evaluate(bidi, main, "busy")) === value, `busy to be ${value}`, 10000);
        let other;
        await evaluate(bidi, main, "api.storage.local.set({ notifyAfterSeconds: 2 })");

        // Record notifications instead of showing them on the desktop. BiDi can't activate extension pages, so the page
        // brings its own tab forward the way a click on the notification would.
        await evaluate(
            bidi,
            main,
            `window.notified = [];
            api.notifications.create = (id, options) => {
                notified.push({ id, ...options });
                return Promise.resolve(id);
            }`,
        );
        try {
            await run(bidi, main, "sleep 4");
            await waitForBusy(true);
            assert.equal(await favicon(), "icons/icon-busy.svg");
            ({ context: other } = await bidi.send("browsingContext.create", { type: "tab" }));
            await waitForBusy(false);
            await waitUntil(() => evaluate(bidi, main, "notified.length === 1"), "a notification", 3000);
            assert.equal(await evaluate(bidi, main, "notified[0].title"), "Command finished");
            assert.equal(await favicon(), "icons/icon-done.svg");

            await evaluate(bidi, main, "api.tabs.update(tabId, { active: true }).then(() => true)");
            await waitUntil(async () => (await favicon()) === "icons/icon.svg", "the green dot to clear", 3000);
        } finally {
            if (other) await bidi.send("browsingContext.close", { context: other });
            await evaluate(bidi, main, "api.tabs.update(tabId, { active: true }).then(() => true)");
            await evaluate(bidi, main, "api.storage.local.remove('notifyAfterSeconds')");
        }
    });

    await check("a terminal opened from a terminal starts in its directory", async () => {
        await run(bidi, main, "cd /tmp");
        await sleep(500);
        const created = await openTerminalFrom(bidi, main);
        assert.match(new URL(created.url).searchParams.get("cwd") ?? "", /^(\/private)?\/tmp$/);
        await run(bidi, created.context, 'echo "pwd=$PWD;"');
        await waitForText(bidi, created.context, /pwd=(\/private)?\/tmp;/);
    });

    await check("a host that won't start explains how to install it", async () => {
        const { context } = await openTerminalFrom(bidi, main);
        await run(bidi, context, "exit");
        await waitForText(bidi, context, /press Enter to start a new shell/);

        // The page always connects to "termtabs", so point its next connect at a host name nobody registered
        await evaluate(
            bidi,
            context,
            `(() => {
                const connectNative = api.runtime.connectNative.bind(api.runtime);
                api.runtime.connectNative = () => connectNative("termtabs.not.installed");
            })()`,
        );
        await keys(bidi, context, typing(ENTER));
        await waitForText(bidi, context, /Could not start the TermTabs host: .+/);
    });

    await check("session tabs reattach with their output and no replayed answers", async () => {
        await evaluate(bidi, main, "api.storage.local.set({ keepSessions: true })");
        let url;
        try {
            const created = await openTerminalFrom(bidi, main);
            url = await waitUntil(async () => {
                const href = await evaluate(bidi, created.context, "location.href");
                return /session=termtabs-[0-9a-f]+/.test(href) && href;
            }, "a session name in the URL");
            await run(bidi, created.context, "export TERMTABS_MARK=kept; echo kept-$((2+3))");
            await waitForText(bidi, created.context, /^kept-5$/m);

            // The cursor position query is answered now. Answered again on reattach, the reply would reach 'head'.
            await run(bidi, created.context, "printf '\\e[6n'; read -rs -d R; stty raw -echo; head -c 1 | od -An -tx1; stty sane");
            await waitUntil(() => evaluate(bidi, created.context, "busy"), "head to start", 5000);
            await bidi.send("browsingContext.close", { context: created.context });
        } finally {
            await evaluate(bidi, main, "api.storage.local.remove('keepSessions')");
        }

        const before = await listContexts(bidi);
        await evaluate(bidi, main, `api.tabs.create({ url: ${JSON.stringify(url)} }).then(() => true)`);
        const reopened = (await waitForTerminal(bidi, before)).context;
        await waitForText(bidi, reopened, /^kept-5$/m);
        await waitUntil(() => evaluate(bidi, reopened, "busy"), "the busy state of the running command", 5000);
        await sleep(1000);
        await keys(bidi, reopened, typing("x"));
        await waitForText(bidi, reopened, /^ *78 *$/m);
        await run(bidi, reopened, 'echo "mark=$TERMTABS_MARK;"');
        await waitForText(bidi, reopened, /mark=kept;/);
        await run(bidi, reopened, "exit");
        await waitForText(bidi, reopened, /press Enter to reattach/);
        await bidi.send("browsingContext.close", { context: reopened });
    });

    await check("options page reaches the host", async () => {
        const before = await listContexts(bidi);
        await evaluate(bidi, main, "api.runtime.openOptionsPage()");
        const { context } = await waitForNewTab(bidi, before, optionsUrl);
        // A session left by an earlier check shows the table instead of a message
        await waitUntil(
            () =>
                evaluate(
                    bidi,
                    context,
                    "!document.getElementById('sessions').hidden || document.getElementById('sessions-message').textContent",
                ),
            "the sessions list",
        );
        const message = await evaluate(bidi, context, "document.getElementById('sessions-message').textContent");
        assert.doesNotMatch(message, /Could not reach|unavailable/);
        await screenshot(bidi, context, "options");
    });

    await check("no script errors in extension pages", async () => {
        assert.deepEqual(pageErrors, []);
    });
} finally {
    firefox.kill();
    await firefoxExited;
    rmSync(profile, { recursive: true, force: true });
    endSessions(sessionDir);
}

const failed = results.filter((passed) => !passed).length;
console.log(`\n${results.length - failed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
