const { spawn } = require('node:child_process');
const path = require('node:path');
const { createInterface } = require('node:readline');
const { workerEnvironment } = require('./sampler-env.cjs');

const RESTART_DELAY_MS = 30_000;

// One PowerShell process for all captures and OCR: compiling the helper types once instead of per request
// is what keeps observation light (a cold start costs about a second of CPU).
function createObserveWorker({ platform = process.platform, spawnProcess = spawn, now = Date.now } = {}) {
    let child = null;
    let ready = null;
    let nextId = 0;
    let failedAt = -Infinity;
    const pending = new Map();

    function failAll() {
        for (const { resolve, timer } of pending.values()) {
            clearTimeout(timer);
            resolve(null);
        }
        pending.clear();
    }

    function start() {
        if (child) return ready;
        if (platform !== 'win32' || now() - failedAt < RESTART_DELAY_MS) return null;
        let proc;
        try {
            proc = spawnProcess('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
                '-File', path.join(__dirname, 'worker.ps1')], {
                windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'], env: workerEnvironment(),
            });
        } catch {
            failedAt = now();
            return null;
        }
        child = proc;
        const lines = createInterface({ input: proc.stdout, crlfDelay: Infinity });
        ready = new Promise(resolve => {
            lines.on('line', line => {
                let message;
                try { message = JSON.parse(line); } catch { return; }
                if (message?.ready === true) return resolve(true);
                const entry = pending.get(message?.id);
                if (!entry) return;
                pending.delete(message.id);
                clearTimeout(entry.timer);
                entry.resolve(message);
            });
            const gone = () => {
                if (child !== proc) return;
                child = null;
                ready = null;
                failedAt = now();
                lines.close();
                resolve(false);
                failAll();
            };
            proc.on('error', gone);
            proc.once('close', gone);
            proc.stdin.on('error', gone);
        });
        return ready;
    }

    function waitForStartup(started, signal) {
        if (!signal) return started;
        // A cold worker may still be loading its Windows types when the look expires.
        return new Promise(resolve => {
            const abort = () => resolve(false);
            signal.addEventListener('abort', abort, { once: true });
            started.then(ready => {
                signal.removeEventListener('abort', abort);
                resolve(ready);
            });
        });
    }

    async function request(op, data, { signal, timeoutMs = 8000 } = {}) {
        if (signal?.aborted) return null;
        const started = start();
        if (!started || !await waitForStartup(started, signal) || !child || signal?.aborted) return null;
        const id = String(++nextId);
        return new Promise(resolve => {
            const finish = value => {
                if (!pending.delete(id)) return;
                clearTimeout(timer);
                signal?.removeEventListener('abort', abort);
                resolve(value);
            };
            const abort = () => finish(null);
            // A late answer is dropped; the worker keeps serving the next request.
            const timer = setTimeout(() => finish(null), timeoutMs);
            pending.set(id, { resolve: value => { signal?.removeEventListener('abort', abort); resolve(value); }, timer });
            signal?.addEventListener('abort', abort, { once: true });
            try {
                child.stdin.write(JSON.stringify({ id, op, ...data }) + '\n');
            } catch {
                finish(null);
            }
        });
    }

    function stop() {
        const proc = child;
        child = null;
        ready = null;
        failAll();
        proc?.kill();
    }

    return { request, stop, get running() { return Boolean(child); } };
}

module.exports = { createObserveWorker };
