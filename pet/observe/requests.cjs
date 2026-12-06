const { createInterface } = require('node:readline');
const { Readable } = require('node:stream');
const { setTimeout: delay } = require('node:timers/promises');
const { localOrigin } = require('./pipeline.cjs');

function watchLookRequests({ origin, token, lookNow, fetchImpl = fetch, reconnectMs = 1000 }) {
    const controller = new AbortController();
    const { signal } = controller;
    const relay = localOrigin(origin);

    async function subscribe() {
        const response = await fetchImpl(relay + '/api/observe/requests', {
            headers: { Authorization: 'Bearer ' + token, Accept: 'text/event-stream' }, redirect: 'error', signal,
        });
        if (!response.ok || !response.headers.get('content-type')?.startsWith('text/event-stream')) {
            await response.body?.cancel();
            return;
        }
        const lines = createInterface({ input: Readable.fromWeb(response.body), crlfDelay: Infinity });
        let data = [];
        for await (const line of lines) {
            if (signal.aborted) return;
            if (line.startsWith('data:')) data.push(line.slice(5).trimStart());
            if (line !== '' || !data.length) continue;
            const json = data.join('\n');
            data = [];
            let ticket;
            try { ticket = JSON.parse(json)?.ticket; } catch { continue; }
            if (typeof ticket === 'string' && ticket.trim() && [...ticket].length <= 64 && ticket !== 'hotkey') {
                lookNow(ticket);
            }
        }
    }

    async function listen() {
        while (relay && token && !signal.aborted) {
            try { await subscribe(); } catch { /* Reconnect after transport failures or a relay restart. */ }
            if (!signal.aborted) await delay(reconnectMs, null, { signal }).catch(() => {});
        }
    }
    void listen();
    return () => controller.abort();
}

module.exports = { watchLookRequests };
