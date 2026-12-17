// Keeps the sessions that end-to-end checks start out of the real session folder

import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

export const hostPath = path.resolve(import.meta.dirname, "..", "host", "termtabs_host.py");

// Socket paths are limited to about 100 bytes, so the folder name is short
export function makeSessionDir() {
    return mkdtempSync(path.join(tmpdir(), "tt"));
}

// Asks the host to end each session in the folder, as the settings page's Kill does, then removes the folder
export function endSessions(directory) {
    for (const name of readdirSync(directory).filter((entry) => /^termtabs-[A-Za-z0-9]+$/.test(entry))) {
        const body = Buffer.from(JSON.stringify({ type: "kill_session", name }));
        const length = Buffer.alloc(4);
        length.writeUInt32LE(body.length);
        spawnSync(hostPath, { input: Buffer.concat([length, body]), env: { ...process.env, TERMTABS_SESSION_DIR: directory } });
    }
    rmSync(directory, { recursive: true, force: true });
}
