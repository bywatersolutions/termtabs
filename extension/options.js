const statusLine = document.getElementById("status");
const sessionsTable = document.getElementById("sessions");
const sessionsMessage = document.getElementById("sessions-message");
let statusTimer;

function showStatus(text) {
    statusLine.textContent = text;
    clearTimeout(statusTimer);
    statusTimer = setTimeout(() => (statusLine.textContent = ""), 1500);
}

function readField(input) {
    if (input.type === "checkbox") return input.checked;
    if (input.type === "number") return input.valueAsNumber;
    return input.value;
}

function writeField(input, value) {
    if (input.type === "checkbox") input.checked = value;
    else input.value = value;
}

async function loadFields() {
    const settings = await loadSettings();
    for (const key of Object.keys(DEFAULT_SETTINGS)) writeField(document.getElementById(key), settings[key]);
}

async function saveField(input) {
    const value = readField(input);

    // Ignore half-typed or out-of-range numbers instead of saving something the terminal can't use
    if (input.type === "number" && (Number.isNaN(value) || !input.checkValidity())) return;
    if (input.type === "text" && !value.trim()) return;

    await api.storage.local.set({ [input.id]: value });
    showStatus("Saved");
}

function renderSessions(reply) {
    const tbody = sessionsTable.querySelector("tbody");
    tbody.replaceChildren();
    sessionsTable.hidden = !reply.sessions.length;

    if (reply.error) sessionsMessage.textContent = `Sessions are unavailable: ${reply.error}`;
    else if (!reply.sessions.length) sessionsMessage.textContent = "No TermTabs sessions are running.";
    else sessionsMessage.textContent = "";

    for (const session of reply.sessions) {
        const row = tbody.insertRow();
        row.insertCell().textContent = session.name;
        row.insertCell().textContent = new Date(session.created * 1000).toLocaleString();
        row.insertCell().textContent = session.attached ? "Yes" : "No";

        const actions = row.insertCell();
        actions.className = "actions";

        const attach = document.createElement("button");
        attach.type = "button";
        attach.textContent = "Attach";
        attach.addEventListener("click", () => {
            const url = new URL(api.runtime.getURL("terminal.html"));
            url.searchParams.set("session", session.name);
            api.tabs.create({ url: url.href });
        });

        const kill = document.createElement("button");
        kill.type = "button";
        kill.textContent = "Kill";
        kill.addEventListener("click", () => requestSessions({ type: "kill_session", name: session.name }));

        actions.append(attach, " ", kill);
    }
}

async function requestSessions(message = { type: "sessions" }) {
    try {
        renderSessions(await api.runtime.sendNativeMessage("termtabs", message));
    } catch (error) {
        sessionsTable.hidden = true;
        sessionsMessage.textContent = `Could not reach the TermTabs host (${error.message}). Run install.sh, see the README.`;
    }
}

for (const key of Object.keys(DEFAULT_SETTINGS)) {
    const input = document.getElementById(key);
    input.addEventListener(input.type === "text" || input.type === "number" ? "input" : "change", () => saveField(input));
}

// Firefox can open its shortcut editor directly; Chromium browsers allow opening their shortcuts page in a tab
document.getElementById("shortcuts").addEventListener("click", () => {
    if (api.commands.openShortcutSettings) api.commands.openShortcutSettings();
    else api.tabs.create({ url: "chrome://extensions/shortcuts" });
});

document.getElementById("refresh").addEventListener("click", () => requestSessions());

loadFields();
requestSessions();
