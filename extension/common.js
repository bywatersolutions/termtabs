const api = globalThis.browser ?? globalThis.chrome;

const DEFAULT_SETTINGS = {
    fontFamily: 'Menlo, "DejaVu Sans Mono", Consolas, monospace',
    fontSize: 13,
    scrollback: 10000,
    optionIsMeta: false,
    theme: "dark",
    confirmClose: true,
    inheritDirectory: true,
    copyOnSelect: true,
    osc52Clipboard: false,
    keepSessions: false,
    sessionExpireDays: 7,
    notifyWhenDone: true,
    notifyAfterSeconds: 10,
};

function loadSettings() {
    return api.storage.local.get(DEFAULT_SETTINGS);
}
