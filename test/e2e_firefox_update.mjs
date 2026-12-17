#!/usr/bin/env node
// Checks that an add-on update waits while a terminal is open, instead of reloading the extension and ending the
// terminal's shell. Release Firefox only installs signed add-ons permanently, so set FIREFOX to Firefox Developer
// Edition or Nightly. Run install.sh first so Firefox can find the native host.

import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Bidi } from "./bidi.mjs";

const repo = path.resolve(import.meta.dirname, "..");
const firefoxPath = process.env.FIREFOX;
if (!firefoxPath) {
    console.error("Set FIREFOX to the binary of Firefox Developer Edition or Nightly");
    process.exit(2);
}
const debuggingPort = 9335;
const extensionId = "termtabs@bywatersolutions.com";
const extensionUuid = "6b1d3c2a-9e4f-4a7b-8c5d-0f2e1a3b4c5d";
const terminalUrl = `moz-extension://${extensionUuid}/terminal.html`;
const backgroundIdleMilliseconds = 2000;
const ENTER = String.fromCharCode(0xe007);

const SCREEN_TEXT = `(() => {
    const buffer = term.buffer.active;
    const lines = [];
    for (let i = 0; i < buffer.length; i++) lines.push(buffer.getLine(i).translateToString(true));
    return lines.join("\\n");
})()`;

const sleep = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));
const results = [];

async function waitUntil(check, description, timeout = 15000) {
    const deadline = Date.now() + timeout;
    let lastError;
    while (Date.now() < deadline) {
        try {
            const value = await check();
            if (value) return value;
        } catch (error) {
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

async function run(bidi, context, command) {
    const actions = [...`${command}${ENTER}`].flatMap((value) => [
        { type: "keyDown", value },
        { type: "keyUp", value },
    ]);
    await bidi.send("input.performActions", { context, actions: [{ type: "key", id: "keyboard", actions }] });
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

const work = mkdtempSync(path.join(tmpdir(), "termtabs-e2e-update-"));

// The same extension under another version number, packed the way an update arrives
function buildXpi(version) {
    const source = path.join(work, `source-${version}`);
    cpSync(path.join(repo, "extension"), source, { recursive: true });
    const manifestPath = path.join(source, "manifest.json");
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    manifest.version = version;
    writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
    const filename = `termtabs-${version}.xpi`;
    const build = spawnSync(
        path.join(repo, "node_modules", ".bin", "web-ext"),
        ["build", "--source-dir", source, "--artifacts-dir", work, "--filename", filename, "--overwrite-dest"],
        { encoding: "utf8" },
    );
    assert.equal(build.status, 0, build.stderr);
    return path.join(work, filename);
}

const oldXpi = buildXpi("1.0.0");
const newXpi = buildXpi("1.0.1");

const profile = path.join(work, "profile");
const preferences = {
    "extensions.webextensions.uuids": JSON.stringify({ [extensionId]: extensionUuid }),
    "xpinstall.signatures.required": false,
    // Keeps Firefox from looking for real updates on addons.mozilla.org during the test
    "extensions.update.enabled": false,
    // Lets the background event page suspend during the test, the harder case for holding an update
    "extensions.background.idle.timeout": backgroundIdleMilliseconds,
    "browser.shell.checkDefaultBrowser": false,
    "browser.aboutwelcome.enabled": false,
    "datareporting.policy.dataSubmissionEnabled": false,
    "browser.startup.homepage_override.mstone": "ignore",
};
mkdirSync(profile);
writeFileSync(
    path.join(profile, "user.js"),
    Object.entries(preferences)
        .map(([name, value]) => `user_pref(${JSON.stringify(name)}, ${JSON.stringify(value)});`)
        .join("\n"),
);

const firefox = spawn(
    firefoxPath,
    ["--remote-debugging-port", String(debuggingPort), "--profile", profile, "--no-remote", "about:blank"],
    // Opening the terminal tab and reading the add-on's version needs script access to the browser window itself
    { stdio: "ignore", env: { ...process.env, MOZ_REMOTE_ALLOW_SYSTEM_ACCESS: "1" } },
);
const firefoxExited = new Promise((resolve) => firefox.on("exit", resolve));

try {
    const bidi = await waitUntil(
        () => Bidi.open(`ws://127.0.0.1:${debuggingPort}/session`),
        "Firefox's BiDi endpoint",
        30000,
    );
    await bidi.send("session.new", { capabilities: {} });
    const { contexts } = await bidi.send("browsingContext.getTree", { "moz:scope": "chrome" });
    const browserWindow = contexts.find((context) => context.url === "chrome://browser/content/browser.xhtml").context;
    const inBrowser = (expression) => evaluate(bidi, browserWindow, expression);
    const addonManager = `ChromeUtils.importESModule("resource://gre/modules/AddonManager.sys.mjs").AddonManager`;
    const installedVersion = () => inBrowser(`${addonManager}.getAddonByID("${extensionId}").then((addon) => addon?.version)`);
    let terminal;

    await check("version 1.0.0 installs permanently and opens a terminal", async () => {
        await bidi.send("webExtension.install", {
            extensionData: { type: "archivePath", path: oldXpi },
            "moz:permanent": true,
        });
        assert.equal(await installedVersion(), "1.0.0");

        await inBrowser(`gBrowser.selectedTab = gBrowser.addTrustedTab("${terminalUrl}"); true`);
        terminal = await waitUntil(async () => {
            const { contexts: tabs } = await bidi.send("browsingContext.getTree");
            return tabs.find((context) => context.url.startsWith(terminalUrl))?.context;
        }, "the terminal tab");
        await waitUntil(() => evaluate(bidi, terminal, "typeof term === 'object' && port !== null"), "the terminal to connect");
        await run(bidi, terminal, "echo before-$((1+1))");
        await waitUntil(async () => /^before-2$/m.test(await evaluate(bidi, terminal, SCREEN_TEXT)), "the first command");
    });

    await check("the background event page suspends with the terminal open", async () => {
        const backgroundState = `ChromeUtils.importESModule("resource://gre/modules/ExtensionParent.sys.mjs")
            .ExtensionParent.GlobalManager.getExtension("${extensionId}").backgroundState`;
        await waitUntil(
            async () => (await inBrowser(backgroundState)) === "stopped",
            "the background to stop",
            backgroundIdleMilliseconds * 10,
        );
    });

    await check("version 1.0.1 waits while the terminal is open", async () => {
        // A held update never finishes installing, so the reply to this command doesn't come until the reload below
        bidi.send("webExtension.install", { extensionData: { type: "archivePath", path: newXpi }, "moz:permanent": true }).catch(
            () => {},
        );
        await waitUntil(
            () => inBrowser(`${addonManager}.getAllInstalls().then((installs) =>
                installs.some((install) => install.state === ${addonManager}.STATE_POSTPONED))`),
            "the update to be postponed",
        );
        assert.equal(await installedVersion(), "1.0.0");
        await run(bidi, terminal, "echo after-$((2+2))");
        await waitUntil(async () => /^after-4$/m.test(await evaluate(bidi, terminal, SCREEN_TEXT)), "the shell to still answer");
    });

    await check("reloading the extension applies the held update", async () => {
        await evaluate(bidi, terminal, "api.runtime.reload(); true").catch(() => {});
        await waitUntil(async () => (await installedVersion()) === "1.0.1", "version 1.0.1");
    });
} finally {
    firefox.kill();
    await firefoxExited;
    rmSync(work, { recursive: true, force: true });
}

const failed = results.filter((passed) => !passed).length;
console.log(`\n${results.length - failed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
