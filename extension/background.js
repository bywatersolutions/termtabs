// Firefox loads common.js through the manifest's background scripts, a Chromium service worker imports it here
if (typeof importScripts === "function") importScripts("common.js");

// Resolves to null when the tab isn't a terminal: no page answers, or none is open and sendMessage rejects
async function askForCwd(tabId) {
    try {
        return await Promise.race([
            api.runtime.sendMessage({ type: "get-cwd", tabId }),
            new Promise((resolve) => setTimeout(() => resolve(null), 1000)),
        ]);
    } catch {
        return null;
    }
}

async function openTerminal(tab) {
    const settings = await loadSettings();
    const url = new URL(api.runtime.getURL("terminal.html"));

    if (settings.inheritDirectory) {
        const [activeTab] = tab ? [tab] : await api.tabs.query({ active: true, currentWindow: true });
        const cwd = activeTab && (await askForCwd(activeTab.id));
        if (cwd) url.searchParams.set("cwd", cwd);
    }

    api.tabs.create({ url: url.href });
}

api.action.onClicked.addListener((tab) => openTerminal(tab));

api.commands.onCommand.addListener((command, tab) => {
    if (command === "open-terminal") openTerminal(tab);
});

// Terminal pages name their notifications "finished-<tab id>-<random>"
api.notifications.onClicked.addListener(async (notificationId) => {
    api.notifications.clear(notificationId);
    const tabId = Number(notificationId.split("-")[1]);
    try {
        const tab = await api.tabs.update(tabId, { active: true });
        await api.windows.update(tab.windowId, { focused: true });
    } catch {
        // The tab was closed after the notification was shown
    }
});

// Listening makes Firefox hold an add-on update until the browser restarts, rather than reloading the extension
// right away, which would end every open terminal
api.runtime.onUpdateAvailable.addListener(() => {});

api.runtime.onInstalled.addListener(async ({ reason, temporary }) => {
    if (reason !== "install") return;

    // Firefox's temporary installs (about:debugging, web-ext run, test runs) open a terminal right away to try it
    if (temporary) openTerminal();

    // Chromium refuses to load a manifest with Command+Alt, so only Firefox, which has commands.update, gets it
    if (!api.commands.update) return;
    const { os } = await api.runtime.getPlatformInfo();
    if (os === "mac") await api.commands.update({ name: "open-terminal", shortcut: "Command+Alt+T" });
});
