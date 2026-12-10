// Port selection for a launcher start: the relay (overlay), CL kernel and CL console each need a loopback port.
// Defaults first; when any of them is taken (e.g. by another local service), try the next free block.
import { createServer } from 'node:net';

export const DEFAULT_PORTS = Object.freeze({ relay: 8790, cl: 8787, console: 8788 });
// Blocks of three consecutive ports. 8791 (speech) and 8795–8799 (dsh float window) are avoided.
export const FALLBACK_BASES = [8800, 8810, 8820, 8830, 8840, 8850, 8860, 8870, 8880, 8890];

export function isPortFree(port, host = '127.0.0.1') {
    return new Promise(resolvePromise => {
        const server = createServer();
        server.once('error', () => resolvePromise(false));
        server.listen({ port, host, exclusive: true }, () => server.close(() => resolvePromise(true)));
    });
}

export function candidatePorts(defaults = DEFAULT_PORTS, bases = FALLBACK_BASES) {
    return [{ ...defaults }, ...bases.map(base => ({ relay: base, cl: base + 1, console: base + 2 }))];
}

/** First candidate whose three ports are free and unreserved; null when none is. */
export async function pickPorts({ defaults = DEFAULT_PORTS, bases = FALLBACK_BASES, isFree = isPortFree, reserved = new Set() } = {}) {
    for (const ports of candidatePorts(defaults, bases)) {
        const block = [ports.relay, ports.cl, ports.console];
        if (block.some(port => reserved.has(port))) continue;
        const free = await Promise.all(block.map(port => isFree(port)));
        if (free.every(Boolean)) return ports;
    }
    return null;
}

export function validPorts(ports) {
    return Boolean(ports) && ['relay', 'cl', 'console'].every(key => Number.isInteger(ports[key]) && ports[key] > 1024 && ports[key] < 65536);
}

/** Environment variables understood by start.ps1 -Installed. */
export function portEnv(ports) {
    return { PORT: String(ports.relay), CHARACTERLIFE_PORT: String(ports.cl), CHARACTERLIFE_CONSOLE_PORT: String(ports.console) };
}
