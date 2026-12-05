import { once } from 'node:events';

export const MAX_BAD_PORT_RETRIES = 5;
// Ports blocked by the Fetch standard, including fixed ports below the dynamic range.
const FETCH_BAD_PORTS = new Set([
    1, 7, 9, 11, 13, 15, 17, 19, 20, 21, 22, 23, 25, 37, 42, 43, 53, 69, 77, 79, 87, 95, 101, 102, 103,
    104, 109, 110, 111, 113, 115, 117, 119, 123, 135, 137, 139, 143, 161, 179, 389, 427, 465, 512, 513,
    514, 515, 526, 530, 531, 532, 540, 548, 554, 556, 563, 587, 601, 636, 989, 990, 993, 995, 1719, 1720,
    1723, 2049, 3659, 4045, 4190, 5060, 5061, 6000, 6566, 6665, 6666, 6667, 6668, 6669, 6679, 6697, 10080,
]);

export function isFetchPortAllowed(port) {
    return Number.isInteger(port) && port > 0 && port <= 65535 && !FETCH_BAD_PORTS.has(port);
}

export function closeHttpServer(server) {
    return new Promise((resolve, reject) => {
        server.close(error => error ? reject(error) : resolve());
        server.closeAllConnections();
    });
}

// The endpoint owns its socket and requests port 0 on every listen().
export async function listenSafeEndpoint(endpoint) {
    for (let attempt = 0; ; attempt++) {
        const address = await endpoint.listen();
        const port = address.port ?? Number(new URL(address.url).port || 80);
        if (isFetchPortAllowed(port)) return address;
        await endpoint.close();
        if (attempt >= MAX_BAD_PORT_RETRIES) {
            throw new Error(`Could not bind a fetchable port after ${attempt + 1} attempts (last port: ${port}).`);
        }
    }
}

export async function listenSafe(server) {
    const address = await listenSafeEndpoint({
        async listen() {
            server.listen(0, '127.0.0.1');
            await once(server, 'listening');
            return server.address();
        },
        close: () => closeHttpServer(server),
    });
    return address.port;
}
