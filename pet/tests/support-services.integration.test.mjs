import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { startService } from './support/services.mjs';

function relayEnv(directory, port) {
    return { ...process.env, PORT: String(port), JINGJING_PROACTIVE: '0', CL_URL: 'http://127.0.0.1:9',
        CHARACTERLIFE_API_TOKEN: 'test-only-token', JINGJING_WORLD_TOKEN: '', CHARACTER_COMPANION_HOME: directory,
        JINGJING_DATA_DIR: directory, HISTORY_DB: join(directory, 'history.sqlite'), FRONTEND_HISTORY_DIR: join(directory, 'empty'),
        JINGJING_GAME_STATE_PATH: join(directory, 'missing.json'), MIC_SETTINGS_PATH: join(directory, 'microphone.json') };
}

test('a relay started on port 0 reports the port it actually serves', { timeout: 20000 }, async () => {
    const directory = await mkdtemp(join(tmpdir(), 'relay-port-zero-'));
    const relay = await startService('relay.mjs', { env: relayEnv(directory, 0) });
    try {
        assert.ok(relay.port > 0);
        const status = await (await fetch(relay.origin + '/api/status')).json();
        assert.equal(status.relayPid, relay.child.pid);
    } finally {
        await relay.stop();
        await rm(directory, { recursive: true, force: true });
    }
});

test('a relay whose port is taken fails to start instead of looking ready', { timeout: 20000 }, async () => {
    const directory = await mkdtemp(join(tmpdir(), 'relay-port-taken-'));
    const holder = http.createServer((request, response) => response.end('someone else'));
    await new Promise(resolve => holder.listen(0, '127.0.0.1', resolve));
    try {
        await assert.rejects(startService('relay.mjs', { env: relayEnv(directory, holder.address().port) }),
            error => error.code === 'EADDRINUSE');
    } finally {
        await new Promise(resolve => holder.close(resolve));
        await rm(directory, { recursive: true, force: true });
    }
});
