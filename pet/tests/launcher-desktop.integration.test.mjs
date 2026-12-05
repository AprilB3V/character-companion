import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { promisify } from 'node:util';
import { listenSafe } from './support/listen-safe.mjs';
import { loadCharacterCore } from '../launcher/character-core.mjs';
import { sendFromDshWeb, shareFromDesktop } from './fixtures/dsh-web.mjs';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const LAUNCHER = fileURLToPath(new URL('../launcher-app.mjs', import.meta.url));
const PLANS = ['周三用蓝铃水壶浇花', '周五到铜叶书店还书'];
const BOUNDARIES = ['采样时请先别打扰我。', '听回声时请先别打扰我。'];
const NEW_STYLE = '用成对的回声交流';
const MARKER = '雾灯刻度校到了七格';
const RETURN = '回声针已放回木格';
const WEB_REPLY = '收到木格记录。';
const MODEL_REQUESTS = [];
const closeServer = server => new Promise(done => server.close(done));

async function listen(server) {
    await new Promise((done, reject) => server.once('error', reject).listen(0, '127.0.0.1', done));
    return server.address().port;
}

// Only answer with a plan if the real runtime put it in the model's request.
async function modelFixture(req, res) {
    let text = '';
    for await (const chunk of req) text += chunk;
    // Reachability probes reach the base URL as bodiless GETs; only chat completions carry messages.
    if (req.method !== 'POST' || !text) { res.writeHead(404); return res.end(); }
    const { messages } = JSON.parse(text);
    const context = messages.map(message => message.content).join('\n');
    MODEL_REQUESTS.push(context);
    const plans = PLANS.filter(plan => context.includes(plan));
    const said = PLANS.find(plan => messages.at(-1).content.includes(plan));
    const content = messages[0].content.includes('JSON character sheet')
        ? { name: 'Desk Author', occupation: '记录员', speechStyle: '简明。' }
        : {
            reply: messages.at(-1).content.split('【用户这条消息】').at(-1).trimStart().startsWith(RETURN) ? WEB_REPLY : (context.includes(NEW_STYLE) ? '值班记事。' : '') + (plans.join('，') || '我还没有约定。'),
            proposals: [],
            memoryWrites: said ? [{ kind: 'episodic', status: 'fact', title: '和玩家的约定', content: said, salience: 0.8, tags: ['约定'] }] : [],
        };
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(content) }, finish_reason: 'stop' }] }));
}

async function launch(env) {
    const child = spawn(process.execPath, [LAUNCHER, '--no-window', '--no-overlay'], {
        env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stderr = '';
    child.stderr.on('data', data => { stderr += data; });
    const lines = createInterface({ input: child.stdout });
    const timeout = setTimeout(() => child.kill(), 15000);
    try {
        for await (const line of lines) {
            const found = line.match(/http:\/\/127\.0\.0\.1:\d+\/\?t=[a-f0-9]+/);
            if (!found) continue;
            const location = new URL(found[0]);
            const headers = { 'X-Launcher-Token': location.searchParams.get('t'), 'Content-Type': 'application/json' };
            return {
                child,
                async api(path, body) {
                    const result = await fetch(location.origin + '/api/' + path, {
                        method: body === undefined ? 'GET' : 'POST', headers,
                        body: body === undefined ? undefined : JSON.stringify(body),
                    });
                    const data = await result.json();
                    assert.ok(result.ok && data.ok !== false, [path, result.status, data.message, data.output].filter(Boolean).join(' '));
                    return data;
                },
            };
        }
        throw new Error('Launcher did not open. ' + stderr);
    } finally {
        clearTimeout(timeout);
        lines.close();
    }
}

async function closeLauncher(app) {
    const exited = once(app.child, 'exit');
    await app.api('close', {});
    await exited;
}

test('two lives of one nonhuman OC keep their seed, memories and history across launcher restarts', {
    skip: process.platform !== 'win32', timeout: 480000,
}, async () => {
    const home = await mkdtemp(join(tmpdir(), 'cl-launcher-desktop-'));
    const model = createServer(modelFixture);
    const otherWindow = createServer((_req, res) => {
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ mode: 'dsh', cl: { connected: false } }));
    });
    let app, secondLauncher;
    try {
        const endpoint = await listenSafe(model);
        const configDir = join(home, 'config');
        await mkdir(configDir);
        const config = join(configDir, '.env.video.local');
        await writeFile(config, [
            'CHARACTERLIFE_API_TOKEN=launcher-integration-test', 'DEEPSEEK_API_KEY=test-local-fixture',
            'DEEPSEEK_BASE_URL=http://127.0.0.1:' + endpoint, 'DEEPSEEK_MODEL=desktop-fixture', '',
        ].join('\n'));
        const reservations = [createServer(), createServer()];
        const relayPort = await listenSafe(otherWindow);
        const [clPort, consolePort] = await Promise.all(reservations.map(listen));
        await Promise.all(reservations.map(closeServer));
        const env = { ...process.env, CHARACTER_COMPANION_HOME: home, CHARACTER_COMPANION_CONFIG: config,
            PORT: String(relayPort), CHARACTERLIFE_PORT: String(clPort), CHARACTERLIFE_CONSOLE_PORT: String(consolePort) };
        app = await launch(env);
        assert.equal((await app.api('catalog')).session.running, false);

        const draft = await app.api('characters/draft', { kind: 'blank', name: '回声雾' });
        assert.equal(draft.tuning, undefined);
        assert.equal(draft.manifest.profile.age, null);
        assert.equal(draft.manifest.profile.occupation, '');
        assert.equal(draft.manifest.profile.background, '');
        assert.deepEqual(draft.manifest.profile.goals, []);
        draft.manifest.profile.shortPersona = '一团有自我意识的雾，只借回声交流。';
        const first = await app.api('characters/save', { manifest: draft.manifest, create: true });
        const card = { spec: 'chara_card_v2', data: { name: 'Desk B', description: '书店店主', personality: '热心' } };
        const imported = await app.api('characters/draft', { kind: 'import', cardBase64: Buffer.from(JSON.stringify(card)).toString('base64') });
        const second = await app.api('characters/save', { manifest: imported.manifest, pendingId: imported.pendingId, create: true });
        const seeds = [{ preset: 'scholar', points: [0, 12, 0, 0] }, { preset: 'traveler', points: [12, 0, 0, 0] }];
        const saves = [];
        for (const [index, seed] of seeds.entries()) {
            const result = await app.api('characters/instances', { characterId: first.id, name: '雾' + index, seed });
            assert.deepEqual(result.save.seed, seed);
            saves.push(result.save);
        }
        assert.notEqual(saves[0].id, saves[1].id);
        const generated = await app.api('characters/draft', { kind: 'description', description: '一位习惯在海边灯塔记事的记录员。' });
        assert.equal(generated.manifest.name, 'Desk Author');
        const catalog = await app.api('catalog');
        assert.equal(catalog.draftModel, 'desktop-fixture');
        assert.equal(catalog.worlds.find(w => w.id === 'desktop').entryIssues[first.id], null);
        const denial = catalog.worlds.find(w => w.id === 'probably-stolen').entryIssues[first.id];
        assert.match(denial, /桌面闲聊/u);
        await assert.rejects(app.api('enter', { characterId: first.id, worldId: 'probably-stolen', saveId: saves[0].id }),
            error => error.message.includes(denial));

        async function enter(id, saveId) {
            await app.api('enter', { characterId: id, worldId: 'desktop', ...(saveId && { saveId }) });
            const { session } = await app.api('catalog');
            assert.equal(session.active.characterId, id);
            assert.equal(session.active.saveId, saveId);
            const base = 'http://127.0.0.1:' + session.ports.relay;
            const status = await (await fetch(base + '/api/status')).json();
            assert.equal(status.binding.characterId, id);
            assert.equal(status.binding.saveId, saveId);
            assert.equal(status.cl.connected, true);
            const overlay = await (await fetch(base + '/overlay')).text();
            const binding = overlay.match(/<body\b[^>]*\bdata-binding="([^"]+)"/);
            assert.ok(binding);
            return { base, headers: { 'X-Companion-Binding': binding[1] } };
        }
        async function chat(overlay, text, shareAs) {
            const response = await fetch(overlay.base + '/api/chat', {
                method: 'POST', headers: { ...overlay.headers, 'Content-Type': 'application/json' }, body: JSON.stringify({ text, shareAs }),
            });
            const data = await response.json();
            assert.equal(response.status, 200, JSON.stringify(data));
            return data.reply;
        }
        async function history(overlay) {
            const response = await fetch(overlay.base + '/history', { headers: overlay.headers });
            assert.equal(response.status, 200);
            const { conversations } = await response.json();
            return conversations.map(line => [line.userText, line.assistantText].join(' ')).join('\n');
        }

        secondLauncher = await launch(env);
        const [a] = await Promise.all([enter(first.id, saves[0].id), (async () => {
            await delay(250);
            await secondLauncher.api('world-setting', { worldId: 'probably-stolen', settingId: 'game-actions', value: true });
        })()]);
        const sharedCatalog = await secondLauncher.api('catalog');
        assert.equal(sharedCatalog.session.active.characterId, first.id);
        assert.notEqual(sharedCatalog.session.ports.relay, relayPort);
        assert.equal(sharedCatalog.worlds.find(world => world.id === 'probably-stolen').settings[0].value, true);
        await closeLauncher(secondLauncher);
        assert.ok((await chat(a, '我们约好了' + PLANS[0] + '。')).includes(PLANS[0]));
        assert.match(MODEL_REQUESTS.at(-1), /核对依据 12\/12/);
        assert.match(MODEL_REQUESTS.at(-1), /一团有自我意识的雾，只借回声交流/);
        assert.doesNotMatch(MODEL_REQUESTS.at(-1), /鲸鲸|修书|几岁|（待填写）|捏造的职业|当铺|逍遥旅者|理性学者/);
        await chat(a, BOUNDARIES[0]);
        const b = await enter(first.id, saves[1].id);
        assert.equal((await fetch(b.base + '/history')).status, 409);
        assert.equal((await fetch(b.base + '/history', { headers: a.headers })).status, 409);
        assert.equal(await history(b), '');
        assert.ok((await chat(b, '我们约好了' + PLANS[1] + '。')).includes(PLANS[1]));
        assert.match(MODEL_REQUESTS.at(-1), /新线索的好奇 12\/12/);
        assert.match(MODEL_REQUESTS.at(-1), /一团有自我意识的雾，只借回声交流/);
        assert.doesNotMatch(MODEL_REQUESTS.at(-1), /当铺|档案馆|渡船|救援|小餐桌/);
        await chat(b, BOUNDARIES[1]);
        await app.api('leave', {});
        await closeLauncher(app);
        app = await launch(env);
        assert.deepEqual((await app.api('catalog')).session.last, { characterId: first.id, worldId: 'desktop', saveId: saves[1].id });

        const again = await enter(first.id, saves[0].id);
        assert.equal(await chat(again, '之前的约定是什么？'), PLANS[0]);
        const core = await loadCharacterCore();
        const coreRoot = dirname(createRequire(new URL('../../vendor/CharacterLife-VideoCohost/package.json', import.meta.url)).resolve('characterlife/package.json'));
        const slot = id => join(home, 'data', 'characters', first.id, 'instances', id);
        const ticketPath = id => join(slot(id), 'dsh-binding.json');
        const [aId, bId] = saves.map(s => s.id);
        const aTicket = JSON.parse(await readFile(ticketPath(aId)));
        const bTicket = JSON.parse(await readFile(ticketPath(bId)));
        const templateId = core.packTemplateId(draft.manifest);
        assert.equal(aTicket.instanceId, bTicket.instanceId);
        assert.notEqual(aTicket.fileId, bTicket.fileId);
        const attach = async (id, selected = id, template = templateId) => {
            const { stdout } = await promisify(execFile)(process.execPath, ['--run', 'dsh:bound', '--', slot(id), selected, template, '--check'], { cwd: coreRoot, windowsHide: true });
            return JSON.parse(stdout);
        };
        const selected = { ...await attach(aId), token: aTicket.token };
        assert.equal(selected.modelId, core.packModelId(draft.manifest));
        await assert.rejects(attach(aId, bId));
        await assert.rejects(attach(aId, aId, templateId + '-wrong'));
        assert.throws(() => new core.CharacterDatabase(join(slot(aId), 'characterlife.db')).close(), { code: 'CL_SAVE_IN_USE' });
        const bDb = join(slot(bId), 'characterlife.db');
        await rename(bDb, bDb + '.offline');
        try { await assert.rejects(attach(bId), /ENOENT/); } finally { await rename(bDb + '.offline', bDb); }
        // Keep the B file and instance ID but direct the ticket to the actual active A process.
        await writeFile(ticketPath(bId), JSON.stringify({ ...bTicket, port: selected.port, token: selected.token }));
        try { await assert.rejects(attach(bId), /Active owner mismatch/); } finally { await writeFile(ticketPath(bId), JSON.stringify(bTicket)); }
        const auth = { Authorization: 'Bearer ' + selected.token, 'Content-Type': 'application/json' };
        const bridgeUrl = 'http://127.0.0.1:' + selected.port;
        assert.equal((await fetch(bridgeUrl + '/v1/companion/items', { headers: auth })).status, 403);
        const answer = body => fetch(bridgeUrl + '/v1/chat/completions', { method: 'POST', headers: auth, body: JSON.stringify(body) });
        assert.equal((await answer({ model: 'wrong', messages: [] })).status, 409);
        if (process.env.CL_TEST_DSH_HOME) await shareFromDesktop(again.base, MARKER);
        else await chat(again, MARKER, 'marker');
        const shared = (await (await fetch(again.base + '/api/life', { headers: again.headers })).json()).items;
        const marker = shared.find(item => item.shared && item.text === MARKER);
        assert.ok(marker?.sourceRef);
        const before = await readFile(join(home, 'characters', first.id, 'character.json'));
        const utterance = '带回桌面：' + RETURN;
        if (process.env.CL_TEST_DSH_HOME) {
            const free = createServer();
            const port = await listen(free);
            await closeServer(free);
            await sendFromDshWeb({ coreRoot, slot: slot(aId), saveId: aId, templateId,
                port, text: utterance, reply: WEB_REPLY });
        } else {
            const response = await answer({ model: selected.modelId, messages: [{ role: 'user', content: utterance }], stream: true });
            assert.equal(response.status, 200);
            assert.ok((await response.text()).includes('[DONE]'));
        }
        const request = MODEL_REQUESTS.at(-1);
        // Natural voice hides raw refs from the model; the item's own text then proves it was shown.
        for (const value of [MARKER, RETURN, '核对依据 12/12', '只借回声交流']) assert.ok(request.includes(value), value);
        assert.ok(request.includes(marker.sourceRef) || request.includes(marker.text), marker.sourceRef);
        for (const value of [...PLANS, ...BOUNDARIES, '新线索的好奇 12/12']) assert.ok(!request.includes(value), value);
        await app.api('leave', {});
        await closeLauncher(app);
        app = await launch(env);
        const recovered = await enter(first.id, aId);
        const returned = (await (await fetch(recovered.base + '/api/life', { headers: recovered.headers })).json()).items;
        const carried = returned.find(item => item.sourceWorld === 'dsh-cl' && item.text === RETURN && item.shared);
        assert.ok(carried?.sourceRef);
        assert.ok(returned.some(item => item.sourceRef === marker.sourceRef));
        await chat(recovered, '读一遍获准带回的记录。');
        assert.ok(MODEL_REQUESTS.at(-1).includes(carried.sourceRef) || MODEL_REQUESTS.at(-1).includes(carried.text));
        const resumed = JSON.parse(await readFile(ticketPath(aId)));
        assert.equal(resumed.instanceId, aTicket.instanceId);
        assert.equal(resumed.fileId, aTicket.fileId);
        assert.notEqual(resumed.token, selected.token);
        assert.equal((await fetch('http://127.0.0.1:' + resumed.port + '/v1/identity/me', { headers: auth })).status, 401);
        const isolated = await enter(first.id, bId);
        const bItems = (await (await fetch(isolated.base + '/api/life', { headers: isolated.headers })).json()).items;
        assert.ok(bItems.some(item => item.text.includes(PLANS[1])));
        assert.ok(!JSON.stringify(bItems).includes(MARKER) && !JSON.stringify(bItems).includes(RETURN));
        assert.deepEqual(await readFile(join(home, 'characters', first.id, 'character.json')), before);
        assert.deepEqual((await readdir(dirname(slot(aId)), { withFileTypes: true })).filter(row => row.isDirectory()).map(row => row.name).sort(), [aId, bId].sort());
        if (process.env.CL_TEST_DSH_HOME) {
            const free = createServer();
            const port = await listen(free);
            await closeServer(free);
            await sendFromDshWeb({ coreRoot, slot: slot(bId), saveId: bId, templateId, port,
                text: '我的新线索在哪里？', reply: '我还没有约定。' });
            const bRequest = MODEL_REQUESTS.at(-1);
            assert.ok(bRequest.includes('新线索的好奇 12/12'));
            for (const text of [MARKER, RETURN, ...PLANS, ...BOUNDARIES]) assert.ok(!bRequest.includes(text));
            for (const id of [aId, bId]) assert.ok((await readdir(join(slot(id), 'dsh-sessions'))).length > 0);
        }
        if (process.env.CL_M1_EVIDENCE) {
            const packDir = join(dirname(process.env.CL_M1_EVIDENCE), 'template', first.id);
            await mkdir(packDir, { recursive: true });
            await writeFile(join(packDir, 'character.json'), before);
            assert.equal(core.loadCharacterPack(packDir).template.contentHash, aTicket.templateHash);
            const identity = ({ characterId, templateId, templateVersion, templateHash, fileId, instanceId, saveId, platformUserId, worldId }) =>
                ({ characterId, templateId, templateVersion, templateHash, fileId, instanceId, saveId, platformUserId, worldId });
            await writeFile(process.env.CL_M1_EVIDENCE, JSON.stringify({ coreRoot, web: Boolean(process.env.CL_TEST_DSH_HOME),
                seeds, a: identity(aTicket), b: identity(bTicket), resumed: identity(resumed), desktopMarker: marker, bridgeReturn: carried,
                bItems, promptExcerpts: request.split('\n').filter(line => [marker.sourceRef, '只借回声交流', '核对依据 12/12', RETURN].some(value => line.includes(value))), checkedModelInput: { required: [MARKER, marker.sourceRef, RETURN, '核对依据 12/12', '只借回声交流'], excluded: [...PLANS, ...BOUNDARIES] },
                slots: 2, privateState: saves.map((save, i) => ({ saveId: save.id, promise: PLANS[i], boundary: BOUNDARIES[i] })),
                refusals: ['mismatched save ID', 'mismatched template', 'missing DB (ENOENT)', 'same instance ID on wrong active service',
                    'second writer (CL_SAVE_IN_USE)', 'DSH item endpoint (403)', 'wrong model (409)', 'pre-restart credential (401)'] }, null, 4));
        }
        const edit = await app.api('characters/open', { id: first.id });
        edit.manifest.profile.speechStyle = NEW_STYLE;
        const saved = await app.api('characters/save', { manifest: edit.manifest, create: false, revision: edit.revision });
        assert.equal(saved.manifest.version, 2);
        const updated = await enter(first.id, saves[0].id);
        assert.equal(await chat(updated, '再提醒我一次约定。'), '值班记事。' + PLANS[0]);
        assert.equal((await fetch(updated.base + '/history', { headers: again.headers })).status, 409);
        const firstHistory = await history(updated);
        assert.ok(firstHistory.includes(PLANS[0]) && !firstHistory.includes(PLANS[1]));
        const other = await enter(first.id, saves[1].id);
        assert.equal(await chat(other, '我们约过什么？'), '值班记事。' + PLANS[1]);
        const secondHistory = await history(other);
        assert.ok(secondHistory.includes(PLANS[1]) && !secondHistory.includes(PLANS[0]));
        const original = await enter(second.id);
        assert.equal(await history(original), '');
        assert.equal(await chat(original, '你知道雾的约定吗？'), '我还没有约定。');
        assert.doesNotMatch(MODEL_REQUESTS.at(-1), /本次人生的初始人格倾向|成对的回声/);
        const whale = await enter('jingjing');
        await chat(whale, '你是什么样的角色？');
        assert.match(MODEL_REQUESTS.at(-1), /DeepSeek 蓝鲸/);
        assert.doesNotMatch(MODEL_REQUESTS.at(-1), /店员|店主|当铺|Probably Stolen|修书|还书|浇花/);
        await app.api('leave', {});
        const templates = [];
        for (const [index, save] of saves.entries()) {
            const db = new DatabaseSync(join(home, 'data', 'characters', first.id, 'instances', save.id, 'characterlife.db'), { readOnly: true });
            try {
                const instances = db.prepare('SELECT template_id, template_version, template_hash, player_id, world_id FROM instances').all();
                assert.equal(instances.length, 1);
                const { player_id, world_id, ...template } = instances[0];
                assert.equal(player_id, 'sillytavern:desktop-player/' + save.id);
                assert.equal(world_id, 'desktop');
                assert.equal(template.template_version, 2);
                templates.push(template);
                const state = db.prepare('SELECT relationship_json FROM instance_state').get();
                const boundaries = JSON.parse(state.relationship_json).boundaries.map(boundary => boundary.statement);
                assert.deepEqual(boundaries, [BOUNDARIES[index]]);
                const memories = db.prepare('SELECT content FROM memories').all().map(row => row.content).join('\n');
                assert.ok(memories.includes(PLANS[index]));
                assert.ok(!memories.includes(PLANS[1 - index]));
            } finally { db.close(); }
        }
        assert.deepEqual(templates[0], templates[1]);
    } finally {
        if (secondLauncher && secondLauncher.child.exitCode === null) await closeLauncher(secondLauncher);
        if (app && app.child.exitCode === null) {
            try { await app.api('leave', {}); } finally { await closeLauncher(app); }
        }
        await Promise.all([closeServer(model), closeServer(otherWindow)]);
        assert.equal(dirname(resolve(home)), resolve(tmpdir()));
        assert.ok(basename(home).startsWith('cl-launcher-desktop-'));
        await rm(home, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
    }
});
