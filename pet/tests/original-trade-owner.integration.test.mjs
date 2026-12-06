import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { watch } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { createTestCleanup } from './support/cleanup.mjs';
import { listenSafeEndpoint } from './support/listen-safe.mjs';
import { startService } from './support/services.mjs';
import { jingjingTemplate } from '../../vendor/CharacterLife-VideoCohost/examples/characters/jingjing.ts';
import { loadCharacterCore } from '../launcher/character-core.mjs';
import { createSave } from '../launcher/instance-saves.mjs';
import { writeState } from '../launcher/session.mjs';
import { createNamedLifeGame } from '../named-life-game.mjs';

const core = await loadCharacterCore();
const WORLD = 'world_jingjing_video';
const ACCOUNT = 'jingjing-video';
const TOKEN = 'local-owner-fixture';
const OTHER_TOKEN = 'local-other-fixture';
const WORLD_TOKEN = 'local-world-fixture';
const READER = 'test-reader';

async function json(url, { token, body } = {}) {
    const response = await fetch(url, {
        headers: { ...(token && { authorization: 'Bearer ' + token }), 'content-type': 'application/json' },
        method: body ? 'POST' : 'GET', body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(12000),
    });
    return { status: response.status, data: await response.json() };
}

async function serveLife(dbPath, port) {
    const runtime = core.assembleRuntime({
        dbPath, worldId: WORLD, template: jingjingTemplate, provider: new core.MockProvider(), thinkProvider: null,
        world: { enabled: true, worldIds: [WORLD], acceptObservations: true, allowedVerbs: [], allowedTargets: [] },
    });
    const api = core.createApiServer({
        runtime, port, host: '127.0.0.1', world: { token: WORLD_TOKEN }, logger: () => {},
        credentials: [{ token: TOKEN, platformUserId: ACCOUNT }, { token: OTHER_TOKEN, platformUserId: 'other-player' }],
    });
    try {
        process.send(port === 0 ? await listenSafeEndpoint(api) : await api.listen());
        await once(process, 'disconnect');
    } finally {
        if (api.server.listening) await api.close();
        await runtime.close();
    }
}

async function startLife(dbPath, port = 0) {
    const child = fork(fileURLToPath(import.meta.url), ['--life-service', dbPath, String(port)], {
        execArgv: [], windowsHide: true, stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
    });
    let stderr = '';
    child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
    // The parent disconnects this IPC fixture. On Windows it can emit exit without close.
    const exited = once(child, 'exit');
    async function close() {
        if (child.connected) child.disconnect();
        const [code] = await exited;
        assert.equal(code, 0, stderr);
    }
    try {
        const [address] = await Promise.race([once(child, 'message'), exited.then(code => {
            throw new Error('CL service exited ' + code + ' ' + stderr);
        })]);
        const session = await json(address.url + '/v1/sessions', { token: TOKEN, body: {} });
        assert.equal(session.status, 200, JSON.stringify(session.data));
        const { data: identity } = await json(address.url + '/v1/identity/me', { token: TOKEN });
        assert.equal(identity.instanceId, session.data.instanceId);
        assert.deepEqual([identity.platform, identity.platformUserId, identity.saveAuthority?.worldId,
            identity.saveAuthority?.templateId], ['sillytavern', ACCOUNT, WORLD, jingjingTemplate.id]);
        assert.ok(identity.saveAuthority.fileId);
        return { ...address, dbPath, identity, close };
    } catch (error) {
        await close();
        throw error;
    }
}

if (process.argv[2] === '--life-service') {
    await serveLife(process.argv[3], Number(process.argv[4]));
} else test('live pawnshop command and receipt stay with their authorized save, service and game run', { timeout: 90000 }, async t => {
    const defer = createTestCleanup(t);
    const home = await mkdtemp(join(tmpdir(), 'cl028-real-services-'));
    defer(() => rm(home, { recursive: true, force: true }));
    const readerDir = join(home, 'reader');
    const relayDir = join(home, 'relay');
    await Promise.all([mkdir(readerDir), mkdir(relayDir)]);
    const statePath = join(readerDir, 'state.json');
    const commandPath = join(readerDir, 'command.json');
    const resultPath = join(readerDir, 'command-result.json');
    const settingsPath = join(home, 'session.json');
    // The first relay binds port 0 itself; restarts reuse its port, as the launcher does.
    let port = 0;
    let relayUrl;
    let relay;
    let lastSettings = [];
    let a;
    let b;
    let scene;
    let sequence = 0;
    let publications = 0;
    const monitor = watch(readerDir, (_event, filename) => {
        if (String(filename) === 'command.json') publications++;
    });
    defer(() => monitor.close());

    async function stopRelay() {
        await relay?.stop();
        relay = null;
    }

    async function settings(enabled, saveId) {
        lastSettings = [enabled, saveId];
        const active = { worldId: 'probably-stolen', characterId: 'jingjing', ...(saveId && { saveId }) };
        await writeState(settingsPath, { active, ports: { relay: port }, settings: { 'probably-stolen': { 'game-actions': enabled },
            ...(saveId && { ['probably-stolen/' + saveId]: { 'game-actions': enabled } }) } });
    }

    async function snapshot(runId, quote) {
        scene = { schemaVersion: 1, source: 'probably-stolen', sessionId: READER, ready: true, tradeProtocol: 2,
            scene: { id: 'store' }, saveSlot: 1, runId, eventSequence: sequence, events: [], cash: 500, capturedAt: Date.now(),
            client: { id: 'vendor', name: '来客', visitKey: 'visit-' + quote, intent: 'sell', businessComplete: false },
            items: [{ id: 'lamp', name: '台灯', owner: 'client', location: 'inner-counter', quantity: 1, offer: 120, quoteId: quote }] };
        await writeState(statePath, scene);
    }

    const tradeStatus = async () => (await json(relayUrl + '/api/game/trades')).data;
    const trades = async () => (await tradeStatus()).recent;
    const bind = offer => json(relayUrl + '/api/game/bind', { body: offer });
    const buy = () => json(relayUrl + '/api/game/action', { body: { action: 'buy', itemId: 'lamp' } });

    async function connect(life, dbPath = life.dbPath, token = TOKEN) {
        await stopRelay();
        const start = relayPort => startService('jingjing-relay.mjs', {
            env: { ...process.env,
                PORT: String(relayPort), CL_URL: life.url, CHARACTERLIFE_VIDEO_DB: dbPath, CHARACTERLIFE_API_TOKEN: token,
                CHARACTER_COMPANION_HOME: home, JINGJING_DATA_DIR: relayDir, JINGJING_GAME_STATE_PATH: statePath,
                JINGJING_WORLD_TOKEN: WORLD_TOKEN, CL_TRADE_SETTINGS_PATH: settingsPath, JINGJING_GAME_ACTIONS: '0',
                JINGJING_ALLOW_MOCK: '1', JINGJING_PROACTIVE: '0', JINGJING_TEXT_ONLY: '0', DEEPSEEK_API_KEY: '',
                FRONTEND_HISTORY_DIR: join(home, 'empty-history'), HISTORY_DB: join(relayDir, 'conversations.sqlite'),
                ASR_GLOSSARY_PATH: join(relayDir, 'glossary.json'),
            },
        });
        try {
            relay = await start(port);
        } catch (error) {
            // Another process took the released port while the relay restarted: move to a fresh one.
            if (port === 0 || error.code !== 'EADDRINUSE') throw error;
            relay = await start(0);
        }
        defer(relay.stop);
        if (relay.port !== port) {
            // The grant file names the relay port, so publish the new address before any decision.
            port = relay.port;
            relayUrl = relay.origin;
            await settings(...lastSettings);
        }
        await trades();
    }

    async function denied(status = 409) {
        const before = publications;
        const reply = await buy();
        assert.equal(reply.status, status, JSON.stringify(reply.data));
        if (status === 409) {
            assert.equal(reply.data.ok, false);
            assert.ok(['permission_changed', 'preflight_failed'].includes(reply.data.reason), JSON.stringify(reply.data));
        }
        assert.deepEqual((await readdir(readerDir)).filter(file => file.startsWith('command.json')), []);
        assert.equal(publications, before, 'a denial must never publish a Mod command');
    }

    async function accepted() {
        const before = publications;
        const pending = buy();
        let cmd;
        for (let i = 0; i < 100 && !cmd; i++) {
            try { cmd = JSON.parse(await readFile(commandPath, 'utf8')); }
            catch (error) { if (error.code !== 'ENOENT') throw error; }
            if (!cmd) {
                const early = await Promise.race([pending, delay(25)]);
                assert.equal(early, undefined, 'relay returned before Mod command: ' + JSON.stringify(early));
            }
        }
        assert.ok(cmd, 'the authorized command reached the synthetic Mod');
        assert.deepEqual([cmd.runId, cmd.visitKey, cmd.action, cmd.itemId, cmd.quoteId],
            ['1:' + scene.runId, scene.client.visitKey, 'buy', 'lamp', scene.items[0].quoteId]);
        await rm(commandPath);
        const eventId = READER + ':' + (++sequence);
        await writeState(resultPath, { id: cmd.id, action: 'buy', ok: true, runId: cmd.runId, itemId: 'lamp',
            eventId, price: 120, cashBefore: 500, cashAfter: 380 });
        const reply = await pending;
        assert.equal(reply.status, 200, JSON.stringify(reply.data));
        assert.deepEqual([reply.data.ok, reply.data.status, reply.data.commandId, reply.data.eventId,
            reply.data.runId, reply.data.cashAfter], [true, 'succeeded', cmd.id, eventId, cmd.runId, 380]);
        const now = Date.now();
        scene = { ...scene, cash: 380, capturedAt: now, eventSequence: sequence, events: [...scene.events,
            { id: eventId, at: now, type: 'item_bought', runId: cmd.runId, itemId: 'lamp', itemName: '台灯', amount: 120, commandId: cmd.id }] };
        await writeState(statePath, scene);
        const rows = await trades();
        assert.ok(rows.some(row => row.commandId === cmd.id && row.eventId === eventId && row.status === 'succeeded'));
        assert.ok(publications > before);
        return cmd.id;
    }

    a = await startLife(join(home, 'life-a.sqlite'));
    defer(a.close);
    b = await startLife(join(home, 'life-b.sqlite'));
    defer(b.close);
    assert.equal(a.identity.instanceId, b.identity.instanceId);
    assert.notEqual(a.identity.saveAuthority.fileId, b.identity.saveAuthority.fileId);
    for (const life of [a, b]) {
        assert.throws(() => new core.CharacterDatabase(life.dbPath), { code: 'CL_SAVE_IN_USE' });
    }
    const save = await createSave(home, 'jingjing', '隔离角色人生');
    const named = await createNamedLifeGame({ home, saveId: save.id, statePath });
    await settings(true);
    await snapshot('run-a', 'quote-a');
    let commandA;
    let commandB;
    await t.test('unclaimed games require explicit confirmation; changes to run, reader, permission and relay expire offers', async () => {
        await connect(a);
        const first = (await tradeStatus()).bindingOffer;
        assert.equal(first.runId, '1:run-a');
        await denied();
        await snapshot('preview', 'preview-quote');
        assert.equal((await bind(first)).status, 409);
        const preview = (await tradeStatus()).bindingOffer;
        assert.equal(preview.runId, '1:preview');
        scene = { ...scene, sessionId: 'reader-restarted', capturedAt: Date.now() };
        await writeState(statePath, scene);
        assert.equal((await bind(preview)).status, 409);
        const revoked = (await tradeStatus()).bindingOffer;
        await settings(false);
        assert.equal((await bind(revoked)).status, 403);
        assert.equal((await json(relayUrl + '/api/game/state')).data.state.runId, 'preview');
        await settings(true);
        assert.equal((await bind(revoked)).status, 409);
        const unseenRevocation = (await tradeStatus()).bindingOffer;
        await settings(false);
        await settings(true);
        assert.equal((await bind(unseenRevocation)).status, 409);
        const previous = (await tradeStatus()).bindingOffer;
        await connect(a);
        assert.equal((await bind(previous)).status, 409);
        await connect(b);
        assert.equal((await bind(previous)).status, 409);
        await denied();
        assert.equal((await named.inspect()).canBind, true);
        await snapshot('run-a', 'quote-a');
    });
    await t.test('service A recovers its grant on a new relay port; named entry cannot bind or read its receipt', async t => {
        const oldPort = port;
        await stopRelay();
        // Keep the old port occupied throughout the restart and the authorized command.
        const holder = createServer(socket => socket.destroy());
        holder.listen(oldPort, '127.0.0.1');
        await once(holder, 'listening');
        t.after(() => new Promise(resolve => holder.close(resolve)));
        await connect(a);
        assert.notEqual(relay.port, oldPort);
        assert.equal(relayUrl, relay.origin);
        const grant = JSON.parse(await readFile(settingsPath, 'utf8'));
        assert.equal(grant.ports.relay, relay.port);
        const offer = (await tradeStatus()).bindingOffer;
        for (let attempt = 0; attempt < 2; attempt++) {
            const reply = await bind(offer);
            assert.deepEqual(reply, { status: 200, data: { ok: true, bound: true, runId: '1:run-a' } });
        }
        const status = await tradeStatus();
        assert.equal(status.bound, true);
        assert.equal(status.bindingOffer, undefined);
        commandA = await accepted();
        await assert.rejects(named.bind('1:run-a'), { status: 409 });
        await assert.rejects(named.receipt('ps-event:' + READER + ':1'), { status: 409 });
    });
    await t.test('wrong occupied, closed and missing database paths refuse commands', async () => {
        await connect(a, b.dbPath);
        await denied();
        assert.equal((await tradeStatus()).bindingOffer, undefined);
        assert.deepEqual(await trades(), []);
        const closed = join(home, 'closed.sqlite');
        new core.CharacterDatabase(closed).close();
        const original = await readFile(closed);
        await connect(a, closed);
        await denied();
        assert.deepEqual(await readFile(closed), original);
        const missing = join(home, 'missing.sqlite');
        await connect(a, missing);
        await denied();
        await assert.rejects(readFile(missing), { code: 'ENOENT' });
    });
    await t.test('service B keeps its own run despite identical local instance numbers', async () => {
        await connect(b);
        await denied();
        assert.deepEqual(await trades(), []);
        assert.equal((await tradeStatus()).bindingOffer, undefined);
        await snapshot('run-b', 'quote-b');
        const { bindingOffer } = await tradeStatus();
        assert.equal(bindingOffer.runId, '1:run-b');
        await denied();
        assert.equal((await bind(bindingOffer)).status, 200);
        commandB = await accepted();
        assert.notEqual(commandB, commandA);
        assert.deepEqual((await trades()).map(row => row.commandId), [commandB]);
    });
    await t.test('disconnection refuses commands; restart on same address recovers only A’s receipts', async () => {
        await snapshot('run-a', 'quote-restart');
        await connect(a);
        const { port: oldPort, dbPath, identity } = a;
        await a.close();
        a = null;
        await denied();
        a = await startLife(dbPath, oldPort);
        defer(a.close);
        assert.deepEqual(a.identity, identity);
        await snapshot('run-a', 'quote-restart');
        const rows = await trades();
        assert.deepEqual(rows.map(row => row.commandId), [commandA]);
        await accepted();
    });
    await t.test('a game switch, revoked permission and named-save authorization each refuse the original entry', async () => {
        await snapshot('run-b', 'quote-other-run');
        await trades();
        await denied();
        await snapshot('run-a', 'quote-off');
        await settings(false);
        await denied(403);
        await settings(true, save.id);
        await denied(403);
        await snapshot('named-run', 'quote-named');
        assert.equal((await named.bind('1:named-run')).bound, true);
        await settings(true);
        await trades();
        await denied();
        assert.deepEqual(await trades(), []);
        assert.equal((await named.inspect()).bound, true);
    });
    await t.test('a valid credential for a different platform identity cannot trade on a fresh game', async () => {
        const foreignSession = await json(b.url + '/v1/sessions', { token: OTHER_TOKEN, body: {} });
        assert.equal(foreignSession.status, 200);
        const me = await json(b.url + '/v1/identity/me', { token: OTHER_TOKEN });
        assert.equal(me.data.platformUserId, 'other-player');
        await snapshot('unclaimed-run', 'quote-wrong-account');
        await connect(b, b.dbPath, OTHER_TOKEN);
        await denied();
        assert.deepEqual(await trades(), []);
    });
});
