// A minimal WebDriver BiDi client for the Firefox tests

export class Bidi {
    static async open(url) {
        const socket = new WebSocket(url);
        await new Promise((resolve, reject) => {
            socket.onopen = resolve;
            socket.onerror = reject;
        });
        return new Bidi(socket);
    }

    constructor(socket) {
        this.socket = socket;
        this.nextId = 1;
        this.pending = new Map();
        this.listeners = [];
        socket.onmessage = ({ data }) => {
            const message = JSON.parse(data);
            if (message.id && this.pending.has(message.id)) {
                const { resolve, reject } = this.pending.get(message.id);
                this.pending.delete(message.id);
                if (message.type === "error") reject(new Error(`${message.error}: ${message.message}`));
                else resolve(message.result);
            } else if (message.type === "event") {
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
