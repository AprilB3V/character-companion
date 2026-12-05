// Start local services for integration tests without pre-reserving ports.
// Reserving a port with listen(0) and closing it before a child binds leaves a gap that
// parallel test files can fill, so requests then reach another test's relay. Services
// here bind port 0 themselves and the test reads the real address from their ready line.
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { isFetchPortAllowed, MAX_BAD_PORT_RETRIES } from './listen-safe.mjs';

const PET_DIR = fileURLToPath(new URL('../../', import.meta.url));

// Both relays print their desktop URL once the HTTP server is listening.
export const RELAY_READY = /http:\/\/127\.0\.0\.1:(\d+)\/(?:overlay|companion)\s*$/;
// The video cohost kernel prints its API address once listening.
export const KERNEL_READY = /Video cohost API: http:\/\/127\.0\.0\.1:(\d+)/;
const START_TIMEOUT_MS = 20000;

export class ServiceStartError extends Error {
    constructor(message, { code, output } = {}) {
        super(message);
        this.code = code;
        this.output = output;
    }
}

/**
 * Spawn a pet script and resolve once its ready line reports the listening port.
 * Pass env with the port variable set to '0' (or a fixed port that must be honoured).
 * A service that lands on a port fetch() refuses is restarted on another one.
 * Resolves { child, port, origin, output(), stop() }.
 */
export async function startService(script, options = {}) {
    const env = options.spawnOptions?.env ?? options.env ?? process.env;
    const portKey = script === 'kernel-server.mjs' ? 'CHARACTERLIFE_PORT' : 'PORT';
    const fixedPort = options.expectPort !== undefined || Number(env[portKey] ?? 0) !== 0;
    for (let attempt = 0; ; attempt++) {
        const service = await startOnce(script, options);
        if (isFetchPortAllowed(service.port)) return service;
        await service.stop();
        if (fixedPort || attempt >= MAX_BAD_PORT_RETRIES) {
            const reason = fixedPort ? 'a fixed port was requested' : `exhausted ${attempt + 1} attempts`;
            const output = service.output();
            throw new ServiceStartError(`${script} reported unusable port ${service.port} (${reason}).\n${output}`,
                { code: 'BAD_PORT', output });
        }
    }
}

async function startOnce(script, {
    env, ready = RELAY_READY, expectPort, execArgv = [], args = [], timeoutMs = START_TIMEOUT_MS, spawnOptions = {},
} = {}) {
    const child = spawn(process.execPath, [...execArgv, PET_DIR + script, ...args], {
        env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], ...spawnOptions,
    });
    let stdout = '';
    let stderr = '';
    child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
    const output = () => `stdout:\n${stdout}\nstderr:\n${stderr}`;
    const lines = createInterface({ input: child.stdout });
    const closed = new Promise(resolve => child.once('close', resolve));
    const stop = async () => {
        if (child.pid !== undefined && child.exitCode === null && child.signalCode === null && !child.killed) {
            child.kill();
        }
        await closed;
    };
    let timer;
    try {
        const port = await new Promise((resolve, reject) => {
            lines.on('line', line => {
                stdout += line + '\n';
                const match = ready.exec(line);
                if (match) resolve(Number(match[1]));
            });
            child.once('error', reject);
            closed.then(code => {
                const reason = /EADDRINUSE/.test(stderr) ? 'EADDRINUSE' : 'EXIT';
                reject(new ServiceStartError(`${script} exited ${code} before it was ready.\n${output()}`, { code: reason, output: output() }));
            });
            timer = setTimeout(() => reject(new ServiceStartError(`${script} was not ready within ${timeoutMs} ms.\n${output()}`,
                { code: 'TIMEOUT', output: output() })), timeoutMs);
        });
        if (expectPort !== undefined && port !== Number(expectPort)) {
            throw new ServiceStartError(`${script} listens on ${port}, expected ${expectPort}.\n${output()}`, { code: 'PORT_MISMATCH' });
        }
        return { child, port, origin: 'http://127.0.0.1:' + port, output, stop };
    } catch (error) {
        await stop();
        throw error;
    } finally {
        clearTimeout(timer);
    }
}
