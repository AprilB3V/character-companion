import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createTestCleanup } from './support/cleanup.mjs';
import { startService } from './support/services.mjs';

function relayEnv(directory, port) {
    return { ...process.env, PORT: String(port), JINGJING_PROACTIVE: '0', CL_URL: 'http://127.0.0.1:9',
        CHARACTERLIFE_API_TOKEN: 'test-only-token', JINGJING_WORLD_TOKEN: '', CHARACTER_COMPANION_HOME: directory,
        JINGJING_DATA_DIR: directory, HISTORY_DB: join(directory, 'history.sqlite'), FRONTEND_HISTORY_DIR: join(directory, 'empty'),
        JINGJING_GAME_STATE_PATH: join(directory, 'missing.json'), MIC_SETTINGS_PATH: join(directory, 'microphone.json') };
}

async function startTestService(defer, script, options) {
    const service = await startService(script, options);
    defer(() => service.stop());
    return service;
}

test('a relay started on port 0 reports the port it actually serves', { timeout: 20000 }, async t => {
    const defer = createTestCleanup(t);
    const directory = await mkdtemp(join(tmpdir(), 'relay-port-zero-'));
    defer(() => rm(directory, { recursive: true, force: true }));
    const relay = await startTestService(defer, 'relay.mjs', { env: relayEnv(directory, 0) });
    assert.ok(relay.port > 0);
    const status = await (await fetch(relay.origin + '/api/status')).json();
    assert.equal(status.relayPid, relay.child.pid);
});

test('a relay whose port is taken fails to start instead of looking ready', { timeout: 20000 }, async t => {
    const defer = createTestCleanup(t);
    const directory = await mkdtemp(join(tmpdir(), 'relay-port-taken-'));
    defer(() => rm(directory, { recursive: true, force: true }));
    const holder = http.createServer((request, response) => response.end('someone else'));
    await new Promise((resolve, reject) => holder.once('error', reject).listen(0, '127.0.0.1', resolve));
    defer(() => new Promise(resolve => holder.close(resolve)));
    await assert.rejects(startTestService(defer, 'relay.mjs', { env: relayEnv(directory, holder.address().port) }),
        error => error.code === 'EADDRINUSE');
});

// The candidate ports come from the test so no particular OS port allocation is required.
const FAKE_RELAY = `
    const { appendFileSync, readFileSync } = require('node:fs');
    const [journal, ...ports] = process.argv.slice(2);
    const attempt = readFileSync(journal, 'utf8').split('\\n').length - 1;
    appendFileSync(journal, process.pid + '\\n');
    if (attempt >= ports.length) throw new Error('unexpected extra relay start');
    const readyPath = attempt === 0 ? '/overlay' : '/companion';
    console.log('http://127.0.0.1:' + ports[attempt] + readyPath);
    setTimeout(() => {}, 60000);
`;

async function fakeRelay(t, ports) {
    const defer = createTestCleanup(t);
    const directory = await mkdtemp(join(tmpdir(), 'test-relay-ports-'));
    defer(() => rm(directory, { recursive: true, force: true }));
    const journal = join(directory, 'pids');
    await writeFile(journal, '');
    return {
        start({ port = 0, expectPort } = {}) {
            return startTestService(defer, 'fake-relay.mjs', {
                execArgv: ['--eval', FAKE_RELAY],
                args: [journal, ...ports.map(String)],
                env: { ...process.env, PORT: String(port) },
                expectPort,
            });
        },
        async pids() {
            const entries = await readFile(journal, 'utf8');
            return entries.trim().split('\n').filter(Boolean).map(Number);
        },
    };
}

function assertExited(pid) {
    assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' }, `process ${pid} should have exited`);
}

test('a dynamic relay retries a bad port and stops the discarded child', async t => {
    const relay = await fakeRelay(t, [6000, 43210]);
    const service = await relay.start();
    assert.equal(service.port, 43210);
    const pids = await relay.pids();
    assert.equal(pids.length, 2);
    assertExited(pids[0]);
    assert.equal(service.child.pid, pids[1]);
});

test('exhausting the dynamic port retries stops every child', async t => {
    const relay = await fakeRelay(t, Array(6).fill(6000));
    await assert.rejects(relay.start(), { code: 'BAD_PORT' });
    const pids = await relay.pids();
    assert.equal(pids.length, 6);
    pids.forEach(assertExited);
});

for (const [source, options] of [['PORT', { port: 6000 }], ['expectPort', { expectPort: 6000 }]]) {
    test(`a bad port fixed by ${source} fails after stopping the first child`, async t => {
        const relay = await fakeRelay(t, [6000]);
        await assert.rejects(relay.start(options), { code: 'BAD_PORT' });
        const pids = await relay.pids();
        assert.equal(pids.length, 1);
        assertExited(pids[0]);
    });
}
