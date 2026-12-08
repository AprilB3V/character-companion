import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createServer } from 'node:http';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { jingjingPackDirectory, loadCharacterCore, loadOwnerConsole } from '../launcher/character-core.mjs';
import { readSourceMemories, startMemoryBridge, syncMemories } from '../memory-bridge.mjs';

const core = await loadCharacterCore();
const { createConsoleServer } = await loadOwnerConsole();
const TOKEN = 'unit-test-console-token';
const template = core.loadCharacterPack(jingjingPackDirectory()).template;
const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const OWNER_QQ = '123456';
const OTHER_QQ = '654321';
const SUBJECT = { platform: 'sillytavern', platformUserId: 'desktop-player' };

function ownerWorkspace(runtime, platform, account) {
    const { instance } = runtime.identityService.resolveOrCreate(platform, account);
    return runtime.runtimeManager.get(instance.id).workspace;
}

function write(workspace, title, changes = {}) {
    const result = workspace.writeMemory({
        kind: 'episodic', title, content: '一起去看灯会', status: 'fact',
        origin: 'user_message', tags: [], ...changes,
    }, core.OWNER_ACTOR, 'test:original');
    assert.ok(result.written, result.verdict);
    return result.entryId;
}

async function fixture(t) {
    const directory = await mkdtemp(join(ROOT, '.tmp-memory-bridge-'));
    const dbPath = join(directory, 'qq.db');
    const targetPath = join(directory, 'desktop.db');
    const runtimes = new Set();
    let server;
    t.after(async () => {
        await server?.close();
        for (const runtime of runtimes) await runtime.close();
        await rm(directory, { recursive: true, force: true });
    });
    function open(path, worldId) {
        const runtime = core.assembleRuntime({
            dbPath: path, template, worldId, clock: new core.ManualClock(),
            provider: new core.MockProvider(), thinkProvider: null, modelSettingsPath: null,
        });
        runtimes.add(runtime);
        return runtime;
    }
    const runtime = open(dbPath, 'qq');
    server = createConsoleServer({ runtime, token: TOKEN, port: 0 });
    const { url } = await server.listen();
    function editSource(edit) {
        return edit(ownerWorkspace(runtime, 'onebot', core.anonymizeUserId(OWNER_QQ)), runtime);
    }
    const desktop = open(targetPath, 'desktop');
    const { instance } = desktop.identityService.resolveOrCreate(SUBJECT.platform, SUBJECT.platformUserId);
    const { workspace } = desktop.runtimeManager.get(instance.id);
    const getTarget = () => ({
        workspace,
        existingMemories: desktop.persistence.listMemories(instance.id, { includeDeleted: true }),
    });
    const env = {
        JINGJING_MEMORY_BRIDGE_URL: url, JINGJING_MEMORY_BRIDGE_TOKEN: TOKEN, JINGJING_MEMORY_BRIDGE_QQ: OWNER_QQ,
        JINGJING_MEMORY_BRIDGE_INTERVAL_MIN: '0',
    };
    const read = (platformUserId = OWNER_QQ) => readSourceMemories({ url, token: TOKEN, qq: platformUserId });
    const sync = async () => syncMemories({ ...getTarget(), source: await read() });
    const copies = () => getTarget().existingMemories
        .filter(entry => entry.sourceRef?.startsWith('bridge:onebot:'));
    return { directory, url, server, desktop, workspace, env, read, sync, copies, open, editSource, runtime };
}

test('imports only the bound OneBot account from a live console and preserves memory metadata', async t => {
    const { editSource, workspace, sync, copies, read } = await fixture(t);
    const tags = Array.from({ length: 12 }, (_, index) => '标签' + index);
    const title = '灯'.repeat(80);
    const [episodeId, preferenceId] = await editSource((owner, runtime) => {
        write(ownerWorkspace(runtime, 'onebot', core.anonymizeUserId(OTHER_QQ)), '另一位玩家');
        write(ownerWorkspace(runtime, 'sillytavern', OWNER_QQ), '其他平台同号玩家');
        return [
            write(owner, title, { tags, trust: 'untrusted', salience: 0.75, status: 'speculation' }),
            write(owner, '茶', { kind: 'user', status: 'fiction', tags: ['from:qq'] }),
        ];
    });
    const localId = write(workspace, '本地笔记');

    assert.equal((await sync()).imported, 2);
    const imported = copies();
    assert.equal(imported.length, 2);
    const episode = imported.find(entry => entry.sourceRef === 'bridge:onebot:' + episodeId);
    assert.equal(episode.title, ('（QQ）' + title).slice(0, 80));
    assert.equal(episode.content, '一起去看灯会');
    assert.equal(episode.origin, 'import');
    assert.equal(episode.trust, 'untrusted');
    assert.equal(episode.kind, 'episodic');
    assert.equal(episode.status, 'speculation');
    assert.equal(episode.salience, 0.75 * 0.8);
    assert.equal(episode.tags.length, 12);
    assert.ok(episode.tags.includes('from:qq'));
    const preference = imported.find(entry => entry.sourceRef === 'bridge:onebot:' + preferenceId);
    assert.equal(preference.kind, 'user');
    assert.equal(preference.status, 'fiction');
    assert.deepEqual(preference.tags, ['from:qq']);
    assert.equal(workspace.memory.get(localId).origin, 'user_message');
    assert.equal((await read()).memories.find(entry => entry.id === episodeId).title, title);
});

test('repeated sync leaves one copy and an evicted local tombstone prevents reimport', async t => {
    const { editSource, workspace, read, sync, copies } = await fixture(t);
    const id = await editSource(owner => write(owner, '约定'));
    await sync();
    const repeated = await sync();
    assert.equal(repeated.imported, 0);
    assert.equal(repeated.skipped, 1);
    const [copy] = copies();
    assert.ok(workspace.deleteMemory(copy.id, core.OWNER_ACTOR));
    for (let index = 0; index < 400; index++) write(workspace, '本地记录' + index, { salience: 1 });
    assert.equal(workspace.memory.get(copy.id), null);
    assert.equal((await sync()).imported, 0);
    assert.equal(copies().length, 1);
    assert.notEqual(copies()[0].deletedAtSim, null);
    assert.equal((await read()).memories.find(entry => entry.id === id).deletedAtSim, null);
});

test('soft deletion at the source removes its active copy exactly once, even at simulation time zero', async t => {
    const { editSource, sync, copies } = await fixture(t);
    const id = await editSource(owner => write(owner, '共同经历'));
    await sync();
    await editSource(owner => {
        assert.ok(owner.deleteMemory(id, core.OWNER_ACTOR));
        const neverImported = write(owner, '未同步就删除的记忆');
        assert.ok(owner.deleteMemory(neverImported, core.OWNER_ACTOR));
    });
    const result = await sync();
    assert.equal(result.deleted, 1);
    assert.equal(result.imported, 0);
    assert.equal(copies().length, 1);
    assert.notEqual(copies()[0].deletedAtSim, null);
    assert.equal((await sync()).deleted, 0);
});

test('the default batch imports the oldest 50 first and a later sync drains the backlog', async t => {
    const { editSource, sync, copies } = await fixture(t);
    const refs = [];
    await editSource((owner, runtime) => {
        for (let index = 0; index < 52; index++) {
            refs.push('bridge:onebot:' + write(owner, '记录' + index));
            runtime.clock.advance(1);
        }
    });
    assert.equal((await sync()).imported, 50);
    assert.deepEqual(new Set(copies().map(entry => entry.sourceRef)), new Set(refs.slice(0, 50)));
    assert.equal((await sync()).imported, 2);
    assert.equal(copies().length, 52);
});

test('source deletion also reaches a persisted live copy evicted from the desktop memory cache', async t => {
    const { editSource, workspace, sync, copies } = await fixture(t);
    const id = await editSource(owner => write(owner, '旧回忆'));
    await sync();
    const [copy] = copies();
    let latest;
    for (let index = 0; index < 400; index++) latest = write(workspace, '新记录' + index, { salience: 1 });
    assert.equal(workspace.memory.get(copy.id), null);
    assert.equal(copies()[0].deletedAtSim, null);
    await editSource(owner => assert.ok(owner.deleteMemory(id, core.OWNER_ACTOR)));
    assert.equal((await sync()).deleted, 1);
    assert.notEqual(copies()[0].deletedAtSim, null);
    assert.equal(workspace.memory.get(latest).deletedAtSim, null);
});

test('an unknown QQ has an empty result with a reason and creates no binding', async t => {
    const { editSource, read } = await fixture(t);
    const before = await editSource((owner, runtime) => runtime.persistence.listInstances());
    const missing = await read(OTHER_QQ);
    assert.deepEqual(missing.memories, []);
    assert.equal(missing.reason, 'unbound');
    assert.deepEqual(await editSource((owner, runtime) => runtime.persistence.listInstances()), before);
});

test('a refused write records its verdict once and allows later records in the batch', async t => {
    const { editSource, workspace, sync } = await fixture(t);
    const deniedId = await editSource((owner, runtime) => {
        const id = write(owner, '拒绝样本');
        runtime.clock.advance(1);
        write(owner, '允许样本');
        return id;
    });
    const writeMemory = workspace.writeMemory.bind(workspace);
    const spy = t.mock.method(workspace, 'writeMemory', (input, actor, ref) => {
        if (ref === 'bridge:onebot:' + deniedId) return { written: false, entryId: null, verdict: 'fixture_denied' };
        return writeMemory(input, actor, ref);
    });
    const result = await sync();
    assert.equal(result.rejected, 1);
    assert.equal(result.verdicts.fixture_denied, 1);
    assert.equal(result.imported, 1);
    assert.equal(spy.mock.callCount(), 2);
});

test('incomplete config and demo never sync; remote and self URLs are refused', async t => {
    const { editSource, desktop, env, open, copies, url } = await fixture(t);
    editSource(owner => write(owner, '不应同步'));
    async function run(config, runtime = desktop, selfUrls = []) {
        const lines = [];
        const stop = await startMemoryBridge({ runtime, subject: SUBJECT, env: config, selfUrls, log: line => lines.push(line) });
        await stop();
        return lines;
    }
    for (const config of [{}, { ...env, JINGJING_MEMORY_BRIDGE_TOKEN: '' }, { ...env, JINGJING_MEMORY_BRIDGE_QQ: '' }]) {
        assert.deepEqual(await run(config), []);
    }
    assert.deepEqual(await run(env, open(':memory:', 'demo')), []);
    assert.match((await run({ ...env, JINGJING_MEMORY_BRIDGE_QQ: '12a' }))[0], /纯数字/);
    for (const remote of ['http://example.test', 'https://localhost', 'http://127.0.0.1@example.test']) {
        assert.match((await run({ ...env, JINGJING_MEMORY_BRIDGE_URL: remote }))[0], /本机/);
    }
    assert.match((await run(env, desktop, [url.replace('127.0.0.1', 'localhost')]))[0], /桌宠/);
    assert.deepEqual(copies(), []);
});

test('raw QQ binding, wrong token, offline console, and unbound owner have distinct outcomes', async t => {
    const { desktop, runtime, server, env, copies } = await fixture(t);
    write(ownerWorkspace(runtime, 'onebot', OWNER_QQ), '私密标题');
    async function run(config) {
        const lines = [];
        const stop = await startMemoryBridge({ runtime: desktop, subject: SUBJECT, env: config, log: line => lines.push(line) });
        await stop();
        assert.equal(lines.length, 1);
        assert.doesNotMatch(lines[0], /unit-test-console-token|secret-invalid|私密标题/);
        return lines[0];
    }
    assert.match(await run({ ...env, JINGJING_MEMORY_BRIDGE_TOKEN: 'secret-invalid' }), /令牌错误/);
    assert.match(await run({ ...env, JINGJING_MEMORY_BRIDGE_QQ: OTHER_QQ }), /未找到主人 QQ/);
    assert.equal(copies().length, 0);
    assert.match(await run(env), /导入 1/);
    await server.close();
    assert.match(await run(env), /QQ 服务未运行/);
});

test('redirects are not followed and failed rounds are retried after the default interval', async t => {
    const { desktop, env } = await fixture(t);
    const calls = [];
    const server = createServer((request, response) => {
        calls.push([request.method, request.url]);
        response.writeHead(calls.length === 1 ? 302 : 200, { location: '/elsewhere' }).end('[]');
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise(resolve => server.close(resolve)));
    t.mock.timers.enable({ apis: ['setInterval'] });
    const lines = [];
    const retry = Promise.withResolvers();
    const stop = await startMemoryBridge({ runtime: desktop, subject: SUBJECT,
        env: { ...env, JINGJING_MEMORY_BRIDGE_URL: 'http://127.0.0.1:' + server.address().port,
            JINGJING_MEMORY_BRIDGE_INTERVAL_MIN: undefined },
        log(line) {
            lines.push(line);
            if (lines.length === 2) retry.resolve();
        },
    });
    try {
        assert.match(lines[0], /HTTP 302/);
        t.mock.timers.tick(600_000);
        await retry.promise;
        assert.match(lines[1], /未找到主人 QQ/);
    } finally {
        await stop();
    }
    t.mock.timers.tick(600_000);
    assert.deepEqual(calls, [['GET', '/api/instances'], ['GET', '/api/instances']]);
});

test('reads and trims the token file again after rotation', { timeout: 5000 }, async t => {
    const { desktop, env, directory } = await fixture(t);
    const tokenFile = join(directory, 'rotating token.txt');
    await writeFile(tokenFile, '  first-token\r\n');
    const calls = [];
    const server = createServer((request, response) => {
        calls.push(request.headers.authorization);
        response.end('[]');
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise(resolve => server.close(resolve)));
    t.mock.timers.enable({ apis: ['setInterval'] });
    const log = [];
    const retry = Promise.withResolvers();
    const stop = await startMemoryBridge({ runtime: desktop, subject: SUBJECT, env: {
        ...env,
        JINGJING_MEMORY_BRIDGE_URL: 'http://127.0.0.1:' + server.address().port,
        JINGJING_MEMORY_BRIDGE_TOKEN: undefined,
        JINGJING_MEMORY_BRIDGE_TOKEN_FILE: tokenFile,
        JINGJING_MEMORY_BRIDGE_INTERVAL_MIN: '1',
    }, log(line) {
        log.push(line);
        if (log.length === 2) retry.resolve();
    } });
    try {
        assert.deepEqual(calls, ['Bearer first-token']);
        await writeFile(tokenFile, '\r\nsecond-token  ');
        t.mock.timers.tick(60_000);
        await retry.promise;
        assert.deepEqual(calls, ['Bearer first-token', 'Bearer second-token']);
    } finally {
        await stop();
    }
});

test('logs a missing token file and retries when it becomes available', { timeout: 5000 }, async t => {
    const { desktop, env, directory, editSource, copies } = await fixture(t);
    editSource(owner => write(owner, '恢复后导入'));
    const tokenFile = join(directory, 'not present yet.txt');
    t.mock.timers.enable({ apis: ['setInterval'] });
    const lines = [];
    const retry = Promise.withResolvers();
    const stop = await startMemoryBridge({ runtime: desktop, subject: SUBJECT, env: {
        ...env,
        JINGJING_MEMORY_BRIDGE_TOKEN: '',
        JINGJING_MEMORY_BRIDGE_TOKEN_FILE: tokenFile,
        JINGJING_MEMORY_BRIDGE_INTERVAL_MIN: '1',
    }, log(line) {
        lines.push(line);
        if (lines.length === 2) retry.resolve();
    } });
    try {
        assert.match(lines[0], /同步失败.*令牌/);
        assert.equal(copies().length, 0);
        await writeFile(tokenFile, TOKEN);
        t.mock.timers.tick(60_000);
        await retry.promise;
        assert.equal(copies().length, 1);
    } finally {
        await stop();
    }
});

test('a blank or unreadable token file skips the round and a direct token takes precedence', async t => {
    const { desktop, env, directory, editSource, copies } = await fixture(t);
    editSource(owner => write(owner, '直接令牌导入'));
    const tokenFile = join(directory, 'empty token.txt');
    await writeFile(tokenFile, '\r\n ');
    const lines = [];
    const run = config => startMemoryBridge({ runtime: desktop, subject: SUBJECT, env: { ...env, ...config },
        log: line => lines.push(line) });
    await run({ JINGJING_MEMORY_BRIDGE_TOKEN: '', JINGJING_MEMORY_BRIDGE_TOKEN_FILE: tokenFile });
    await run({ JINGJING_MEMORY_BRIDGE_TOKEN: '', JINGJING_MEMORY_BRIDGE_TOKEN_FILE: directory });
    assert.equal(lines.length, 2);
    for (const line of lines) assert.match(line, /同步失败.*令牌/);
    assert.equal(copies().length, 0);
    await writeFile(tokenFile, 'wrong-file-token');
    await run({ JINGJING_MEMORY_BRIDGE_TOKEN_FILE: tokenFile });
    assert.equal(copies().length, 1);
});
