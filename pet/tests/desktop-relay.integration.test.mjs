import assert from 'node:assert/strict';
import { createHmac, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { chromium } from 'playwright-core';
import { readNativeReply } from '../native-stream.mjs';
import { companionPage } from '../desktop-relay.mjs';
import { createTestCleanup } from './support/cleanup.mjs';
import { startService } from './support/services.mjs';
import { closeHttpServer, listenSafe, listenSafeEndpoint } from './support/listen-safe.mjs';
import { jingjingPackDirectory, loadCharacterCore } from '../launcher/character-core.mjs';
import { createSave } from '../launcher/instance-saves.mjs';
import { createNamedLifeHost } from '../named-life-host.mjs';
import { setTimeout as delay } from 'node:timers/promises';
import { findBrowser } from '../render-overlay.mjs';

const DESKTOP_KERNEL_READY = /Desktop character \S+ ready at http:\/\/127\.0\.0\.1:(\d+)\.$/;
const PET = fileURLToPath(new URL('..', import.meta.url));
const MESSAGE = '我们说好周三一起浇花。';
const LEGACY = '鲸鲸的旧前端记录';

const TEST_FRAME = 'data:image/jpeg;base64,' + Buffer.from([
    255, 216, 255, 192, 0, 11, 8, 0, 1, 0, 1, 1, 1, 17, 0,
    255, 218, 0, 8, 1, 1, 0, 0, 63, 0, 63, 255, 217,
]).toString('base64');

function windowObservation() {
    return { v: 1, id: randomUUID(), at: new Date().toISOString(), app: 'Paint.exe', title: '绘画·画布',
        tier: 'ocr', ocr: '画布', category: 'other', change: 0.67, dwellSec: 24, visionAllowed: true,
        quiet: { fullscreen: false, meeting: false, game: false } };
}

async function observationHost(t, provider, thinkProvider) {
    const defer = createTestCleanup(t);
    const home = await mkdtemp(join(tmpdir(), 'observe-relay-test-'));
    defer(() => rm(home, { recursive: true, force: true }));
    const core = await loadCharacterCore();
    const pack = core.loadCharacterPack(jingjingPackDirectory());
    const save = await createSave(home, 'jingjing', '观察日记');
    const key = ['jingjing', pack.template.id, pack.template.version, pack.template.contentHash, save.id, 'desktop'].join('/');
    const token = randomUUID();
    const observeToken = randomUUID();
    const runtime = core.assembleRuntime({ dbPath: ':memory:', template: pack.template, worldId: 'desktop', provider,
        modelSettingsPath: null, thinkProvider, webSearch: null, social: false, auditFile: null });
    defer(() => runtime.close());
    let host;
    const { url } = await listenSafeEndpoint({
        listen() {
            host = createNamedLifeHost({ core, runtime, pack, port: 0,
                binding: { entry: 'desktop', saveId: save.id, characterId: 'jingjing' },
                relayToken: createHmac('sha256', token).update('desktop-relay/' + key).digest('hex') });
            return host.listen();
        },
        close: () => host.close(),
    });
    defer(() => host.close());
    const env = {
        Path: process.env.Path ?? process.env.PATH, SystemRoot: process.env.SystemRoot ?? '',
        HOME: home, USERPROFILE: home, LOCALAPPDATA: home, CHARACTER_COMPANION_HOME: home,
        CHARACTERLIFE_API_TOKEN: token, CL_COMPANION_PACK: pack.dir, CL_COMPANION_CHARACTER_ID: 'jingjing',
        CL_COMPANION_TEMPLATE_ID: pack.template.id, CL_COMPANION_SAVE_ID: save.id, CL_COMPANION_ENTRY: 'desktop',
        CL_URL: url, PORT: '0', JINGJING_ELECTRON_DATA: home,
    };
    return { defer, env, key, observeToken };
}

async function connectObservationRelay({ defer, env, key, observeToken }) {
    const relay = await startService('relay.mjs', { env: { ...env, JINGJING_OBSERVE_TOKEN: observeToken } });
    defer(relay.stop);
    const bound = { 'X-Companion-Binding': key, 'Content-Type': 'application/json' };
    const auth = { Authorization: 'Bearer ' + observeToken, 'Content-Type': 'application/json' };
    const post = (path, body, headers = auth) => fetch(relay.origin + '/api/observe' + path, {
        method: 'POST', headers, body: JSON.stringify(body),
    });
    const get = async (path, headers = bound) => (await fetch(relay.origin + path, { headers })).json();
    return { relay, bound, auth, post, get };
}

for (const decision of ['silent', 'reply']) {
    test('screen observation reaches the named thinker and bound journal: ' + decision, { timeout: 40000 }, async t => {
        const replies = [];
        const thoughts = [];
        const caption = '正在给画布上的橙猫上色。';
        const utterance = '橙猫的耳朵也染上晚霞了。';
        const provider = {
            name: 'test', model: 'vision', acceptsImageInput: true,
            async complete(input) {
                const vision = Boolean(input.messages[0].imageDataUrls);
                replies.push(vision ? 'image' : 'reply');
                return { text: vision ? caption : JSON.stringify({ reply: utterance, proposals: [], memoryWrites: [] }), usage: null, latencyMs: 1 };
            },
        };
        const thinkProvider = { name: 'test', model: 'think', async complete(input) {
            thoughts.push(input);
            return { text: JSON.stringify({ decision, turn: 'done', heard: '画画', meant: '在画猫', meantConf: 0.95, matchedInterest: '绘画' }), usage: null, latencyMs: 1 };
        } };
        const fixture = await observationHost(t, provider, thinkProvider);
        const { env, key, defer } = fixture;
        if (decision === 'silent') {
            const disabled = await startService('relay.mjs', { env });
            try {
                for (const path of ['/api/observe', '/api/observe/frame', '/api/observe/log', '/api/observe/requests']) {
                    assert.equal((await fetch(disabled.origin + path)).status, 404);
                }
            } finally { await disabled.stop(); }
        }
        const { relay, post, get, bound, auth } = await connectObservationRelay(fixture);
        const observation = windowObservation();
        assert.equal((await post('', observation, { ...auth, Authorization: 'Bearer wrong' })).status, 401);
        assert.equal((await post('', observation, { ...auth, Origin: relay.origin })).status, 403);
        const requests = relay.origin + '/api/observe/requests';
        assert.equal((await fetch(requests, { headers: bound })).status, 401);
        assert.equal((await fetch(requests, { headers: { Authorization: 'Bearer wrong' } })).status, 401);
        assert.equal((await fetch(requests, { headers: { ...auth, Origin: relay.origin } })).status, 403);
        assert.equal((await post('/frame', { id: observation.id })).status, 409);
        assert.equal((await post('/frame', { image: 'x'.repeat(1024 * 1024) })).status, 413);
        assert.equal((await post('', { ...observation, title: 'x'.repeat(16 * 1024) })).status, 413);
        assert.equal((await fetch(relay.origin + '/api/observe/log')).status, 409);
        assert.equal((await fetch(relay.origin + '/events?binding=wrong')).status, 409);
        const abort = new AbortController();
        const events = await fetch(relay.origin + '/events?binding=' + encodeURIComponent(key), { signal: abort.signal });
        assert.equal(events.headers.get('content-type'), 'text/event-stream');
        const reader = events.body.getReader();
        let stream = '';
        const consume = (async () => {
            const decode = new TextDecoder();
            try {
                for (;;) {
                    const { done, value } = await reader.read();
                    if (done) break;
                    stream += decode.decode(value, { stream: true });
                }
            } catch (error) { if (!abort.signal.aborted) throw error; }
        })();
        defer(async () => { abort.abort(); await consume; });
        assert.deepEqual(await (await post('', observation)).json(), { ok: true, wantImage: true });
        assert.deepEqual(await (await post('/frame', { v: 1, id: observation.id, image: TEST_FRAME })).json(), { ok: true });
        let row;
        for (let attempt = 0; attempt < 120; attempt++) {
            [row] = (await get('/api/observe/log')).entries;
            if (row.summary === caption && stream.includes('"type":"end"')) break;
            await delay(40);
        }
        assert.equal(row.summary, caption);
        assert.equal(row.sentToModel, true);
        assert.equal(row.tier, 'vision');
        assert.equal(thoughts.length, 1);
        assert.ok(!JSON.stringify(thoughts[0]).includes(TEST_FRAME));
        const { conversations } = await get('/history');
        // The first look of a relay session always gets one line, even when the thinker chose silence.
        // Later silent looks are covered by the host test.
        {
            assert.deepEqual(replies, ['image', 'reply']);
            assert.equal(row.decision, 'spoke');
            assert.equal(row.utterance, utterance);
            assert.equal(conversations[0].source, 'proactive');
            assert.equal(conversations[0].assistantText, utterance);
            const packets = stream.split('\n').filter(line => line.startsWith('data: ')).map(line => JSON.parse(line.slice(6)));
            assert.deepEqual(packets.map(item => [item.type, item.proactive, item.turn]), [['start', true, row.id], ['end', true, row.id]]);
            assert.equal((await post('/feedback', { turn: row.id, value: 'hush' }, bound)).status, 200);
            assert.equal((await get('/api/observe/log')).entries[0].feedback, 'hush');
        }
        assert.deepEqual((await get('/api/observe/interests')).counts, { images: 1, thinks: 1 });
        assert.equal((await fetch(relay.origin + '/api/observe/log?id=' + row.id, { method: 'DELETE', headers: bound })).status, 200);
        assert.deepEqual((await get('/api/observe/log')).entries, []);
    });
}

for (const stream of [false, true]) {
    test('desktop chat looks once and answers with the fresh frame (' + (stream ? 'SSE' : 'JSON') + ')', { timeout: 30000 }, async t => {
        const caption = '画布中央有只橙猫在撑绿伞';
        const answer = '看见了，橙猫撑着绿伞。';
        const calls = [];
        const provider = { name: 'test', model: 'vision', acceptsImageInput: true, async complete(input) {
            if (input.messages[0].imageDataUrls) {
                calls.push('vision');
                assert.equal(input.messages[0].imageDataUrls.length, 1);
                return { text: caption };
            }
            calls.push('reply');
            const seesCaption = JSON.stringify(input.messages).includes(caption) || input.system?.includes(caption);
            return { text: JSON.stringify({ reply: seesCaption ? answer : '没有看到。', proposals: [], memoryWrites: [] }) };
        } };
        const thinkProvider = { name: 'test', model: 'think', async complete() {
            calls.push('think');
            return { text: JSON.stringify({ decision: 'reply', tool: 'look-screen', heard: '画布', meant: '想看画布上的东西', meantConf: 0.95, turn: 'done' }) };
        } };
        const fixture = await observationHost(t, provider, thinkProvider);
        await writeFile(join(fixture.env.JINGJING_ELECTRON_DATA, 'observe-settings.json'),
            JSON.stringify({ enabled: true, consented: true, vision: true }));
        const { relay, post, get, auth, bound } = await connectObservationRelay(fixture);
        const controller = new AbortController();
        fixture.defer(() => controller.abort());
        const requests = await fetch(relay.origin + '/api/observe/requests', {
            headers: auth, signal: AbortSignal.any([controller.signal, AbortSignal.timeout(10000)]),
        });
        assert.equal(requests.headers.get('content-type'), 'text/event-stream');
        const chat = fetch(relay.origin + '/api/chat', {
            method: 'POST', headers: { ...bound, Accept: stream ? 'text/event-stream' : 'application/json' },
            body: JSON.stringify({ text: '画布上有什么？', observing: true, stream }),
        });
        const reader = requests.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';
        while (!buffer.match(/^data: .*\n/m)) {
            const { done, value } = await reader.read();
            assert.equal(done, false);
            buffer += decoder.decode(value, { stream: true });
        }
        const { ticket } = JSON.parse(buffer.match(/^data: (.*)\n/m)[1]);
        assert.ok(ticket && ticket.length <= 64);
        const observed = { ...windowObservation(), requested: ticket };
        assert.deepEqual(await (await post('', observed)).json(), { ok: true, wantImage: true });
        assert.deepEqual(await (await post('/frame', { v: 1, id: observed.id, image: TEST_FRAME })).json(), { ok: true });
        const response = await chat;
        assert.equal(response.status, 200);
        assert.match(response.headers.get('content-type'), stream ? /event-stream/ : /application\/json/);
        const result = await readNativeReply(response, () => {});
        assert.equal(result.reply, answer);
        assert.deepEqual(calls, ['think', 'vision', 'reply']);
        const { conversations } = await get('/history');
        assert.equal(conversations.length, 1);
        assert.equal(conversations[0].assistantText, answer);
        const { entries } = await get('/api/observe/log');
        assert.equal(entries.length, 1);
        assert.equal(entries[0].requested, ticket);
        assert.ok(!JSON.stringify([entries, conversations, result]).includes(TEST_FRAME));
        assert.deepEqual((await get('/api/observe/interests')).counts, { images: 0, thinks: 0 });
    });
}

test('desktop chat keeps its single JSON response when the tool is unavailable', async t => {
    const thinks = [];
    const thinkProvider = { name: 'test', model: 'think', async complete(input) {
        thinks.push(JSON.stringify(input));
        return { text: JSON.stringify({ decision: 'reply', tool: 'look-screen', turn: 'done', heard: '画布', meant: '聊天', meantConf: 0.95 }) };
    } };
    const provider = { name: 'test', model: 'vision', acceptsImageInput: true, async complete() {
        return { text: JSON.stringify({ reply: '我在呢。', proposals: [], memoryWrites: [] }) };
    } };
    const fixture = await observationHost(t, provider, thinkProvider);
    const { relay, bound } = await connectObservationRelay(fixture);
    for (const [observing, vision] of [[false, true], [true, false]]) {
        await writeFile(join(fixture.env.JINGJING_ELECTRON_DATA, 'observe-settings.json'),
            JSON.stringify({ enabled: true, consented: true, vision }));
        const response = await fetch(relay.origin + '/api/chat', {
            method: 'POST', headers: { ...bound, Accept: 'text/event-stream' },
            body: JSON.stringify({ text: '聊聊画布好吗？', observing, stream: true }),
        });
        assert.match(response.headers.get('content-type'), /application\/json/);
        assert.equal((await response.json()).reply, '我在呢。');
    }
    assert.equal(thinks.length, 2);
    assert.ok(thinks.every(prompt => !prompt.includes('look-screen')));
});

test('companion title and body data-name preserve literal dollar signs', () => {
    const html = companionPage('<title>桌面伙伴</title><body></body>', {
        name: 'A$$B', bindingKey: 'test', entryName: '桌面闲聊', figure: 'card',
    });
    assert.equal(html.match(/<title>([^<]*)<\/title>/)?.[1], 'A$$B · 桌面闲聊');
    assert.equal(html.match(/<body\b[^>]*\bdata-name="([^"]*)"/)?.[1], 'A$$B');
});

test('desktop overlays bind private history and chat to the current pack and version', { timeout: 50000 }, async t => {
    const defer = createTestCleanup(t);
    const home = await mkdtemp(join(tmpdir(), 'desktop-relay-fixture-'));
    defer(async () => {
        assert.equal(dirname(resolve(home)), resolve(tmpdir()));
        assert.ok(basename(home).startsWith('desktop-relay-fixture-'));
        await rm(home, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
    });
    const calls = [];
    const gateway = createServer(async (req, res) => {
        let raw = '';
        for await (const chunk of req) raw += chunk;
        // Reachability probes reach the base URL as bodiless GETs; only chat completions carry a body.
        if (req.method !== 'POST' || !raw) { res.writeHead(404); return res.end(); }
        calls.push(JSON.parse(raw));
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify({
            reply: '记下了。', proposals: [], memoryWrites: [],
        }) }, finish_reason: 'stop' }] }));
    });
    const modelPort = await listenSafe(gateway);
    defer(() => closeHttpServer(gateway));
    const legacy = join(home, 'legacy');
    await mkdir(legacy);
    await writeFile(join(legacy, 'history.json'), JSON.stringify([{ role: 'human', content: LEGACY }, { role: 'ai', content: '旧回复' }]));
    // No user credentials or configuration files are inherited.
    const env = {
        Path: process.env.Path ?? process.env.PATH, SystemRoot: process.env.SystemRoot ?? '',
        HOME: home, USERPROFILE: home, LOCALAPPDATA: home, CHARACTER_COMPANION_HOME: home,
        CHARACTERLIFE_API_TOKEN: 'local-chat-test-token',
        JINGJING_ALLOW_MOCK: '0', DEEPSEEK_API_KEY: 'local-model-test-key',
        DEEPSEEK_MODEL: 'desktop-test', DEEPSEEK_BASE_URL: 'http://127.0.0.1:' + modelPort,
        JINGJING_TEXT_ONLY: '1',
        JINGJING_GAME_ACTIONS: '1', JINGJING_PROACTIVE: '1', JINGJING_THINKING: '1',
        JINGJING_DATA_DIR: join(home, 'data'), JINGJING_OVERLAY_DIR: home,
        JINGJING_GAME_STATE_PATH: join(home, 'no-game'), FRONTEND_HISTORY_DIR: legacy,
    };
    const core = await loadCharacterCore();
    async function pack(id, name, version) {
        const dir = join(home, 'characters', id);
        await mkdir(dir, { recursive: true });
        const { manifest } = core.blankPack(name, 'zh-CN');
        Object.assign(manifest, { id, version, templateId: 'template_' + id });
        manifest.profile.speechStyle = '回答以“花房手记”开头。';
        await writeFile(join(dir, 'character.json'), JSON.stringify(manifest));
        return { ...env, CL_COMPANION_PACK: dir, CL_COMPANION_CHARACTER_ID: id, CL_COMPANION_TEMPLATE_ID: manifest.templateId };
    }
    let kernel, relay;
    // Restarts keep both origins so stale clients reach the replacement service.
    async function startKernel(settings) {
        const expectPort = kernel?.port;
        kernel = await startService('kernel-server.mjs', {
            env: { ...settings, CHARACTERLIFE_PORT: String(expectPort ?? 0) },
            ready: DESKTOP_KERNEL_READY, expectPort, spawnOptions: { cwd: PET },
        });
        defer(kernel.stop);
        assert.ok((await fetch(kernel.origin + '/healthz')).ok);
    }
    async function startRelay(settings) {
        const expectPort = relay?.port;
        relay = await startService('relay.mjs', {
            env: { ...settings, CL_URL: kernel.origin, PORT: String(expectPort ?? 0) },
            expectPort, spawnOptions: { cwd: PET },
        });
        defer(relay.stop);
    }
    async function start(settings) {
        await startKernel(settings);
        await startRelay(settings);
        const page = await (await fetch(relay.origin + '/overlay')).text();
        assert.doesNotMatch(page, /鲸鲸|Probably Stolen|开启麦克风/);
        assert.match(page, /textarea[^>]+id="message"/);
        const key = page.match(/<body data-binding="([^"]+)"/)?.[1];
        assert.ok(key);
        // The desktop window loads the shared companion page, told the same binding; no Jingjing sprites for other packs.
        const companion = await (await fetch(relay.origin + '/companion')).text();
        assert.doesNotMatch(companion, /鲸鲸|Probably Stolen|开启麦克风/);
        assert.equal(companion.match(/<body\b[^>]*\bdata-binding="([^"]+)"/)?.[1], key);
        assert.match(companion, /<body\b[^>]*\bdata-desk="1"[^>]*\bdata-figure="card"[^>]*\bdata-portrait="0"/);
        assert.equal((await fetch(relay.origin + '/companion/app.mjs')).status, 200);
        for (const path of ['/assets/jingjing/index.json', '/presentation-painter.mjs', '/presentation']) {
            assert.equal((await fetch(relay.origin + path)).status, 404, path);
        }
        return key;
    }
    async function chat(key, text) {
        return await fetch(base + '/api/chat', { method: 'POST', headers: {
            'Content-Type': 'application/json', ...(key ? { 'X-Companion-Binding': key } : {}),
        }, body: JSON.stringify({ text }) });
    }
    const history = key => fetch(base + '/history', { headers: key ? { 'X-Companion-Binding': key } : {} });
    const alpha = await pack('alpha', '小青 <花房>', 1);
    const a = await start(alpha);
    const base = relay.origin;
    const publicStatus = await (await fetch(base + '/api/status')).json();
    assert.equal(publicStatus.relayPid, relay.child.pid);
    assert.deepEqual(publicStatus.cl, { connected: true, character: { id: 'template_alpha', name: '小青 <花房>' } });
    assert.equal((await chat(null, MESSAGE)).status, 409);
    const wrongBinding = await chat('jingjing', MESSAGE);
    assert.equal(wrongBinding.status, 409);
    assert.equal((await wrongBinding.json()).code, 'binding-switched');
    assert.equal((await history(null)).status, 409);
    assert.equal((await history('jingjing')).status, 409);
    assert.equal((await fetch(base + '/api/game/state')).status, 404);
    assert.equal((await fetch(base + '/demo')).status, 404);
    assert.deepEqual((await (await history(a)).json()).conversations, []);
    if (process.platform === 'win32' || process.env.JINGJING_CHROMIUM) {
        const browser = await chromium.launch({ executablePath: findBrowser(), headless: true });
        try {
            const page = await browser.newPage({ viewport: { width: 740, height: 700 } });
            const errors = [];
            page.on('pageerror', error => errors.push(error.message));
            await page.goto(base + '/companion');
            assert.equal(await page.title(), '小青 <花房> · 桌面闲聊');
            assert.equal(await page.locator('#cardName').textContent(), '小青 <花房>');
            assert.equal(await page.locator('#cardInitial').textContent(), '小');
            await page.locator('#card').dblclick();
            await page.waitForFunction(() => !document.getElementById('journalSend').disabled);
            const input = page.getByRole('textbox', { name: '消息' });
            await input.fill(MESSAGE);
            await input.press('Enter');
            await page.locator('#pages > .entry.hers', { hasText: '记下了。' }).waitFor({ timeout: 20000 });
            assert.equal(await input.inputValue(), '');
            assert.deepEqual(errors, []);
        } finally { await browser.close(); }
    } else {
        assert.equal((await chat(a, MESSAGE)).status, 200);
    }
    assert.equal(calls.length, 1);
    const prompt = JSON.stringify(calls[0]);
    assert.match(prompt, /花房手记/);
    assert.doesNotMatch(prompt, /鲸鲸|深空当铺|Probably Stolen|world_jingjing_video|沈知微/);
    const records = (await (await history(a)).json()).conversations;
    assert.equal(records.length, 1);
    assert.equal(records[0].userText, MESSAGE);

    // Keep A's relay alive while the kernel behind it is replaced by B.
    await kernel.stop();
    const beta = await pack('beta', 'A$$B', 1);
    await startKernel(beta);
    assert.equal((await chat(a, '错绑时不应送出')).status, 502);
    assert.equal(calls.length, 1);
    await relay.stop();
    await kernel.stop();
    const b = await start(beta);
    const legacyOverlay = await (await fetch(base + '/overlay')).text();
    assert.equal(legacyOverlay.match(/<title>([^<]*)<\/title>/)?.[1], 'A$$B · 桌面闲聊');
    assert.equal((await history(a)).status, 409);
    assert.equal((await chat(a, MESSAGE)).status, 409);
    assert.deepEqual((await (await history(b)).json()).conversations, []);
    await relay.stop();
    await kernel.stop();

    const alpha2 = await pack('alpha', '小青 <花房>', 2);
    const a2 = await start(alpha2);
    assert.notEqual(a, a2);
    assert.equal((await history(a)).status, 409);
    assert.equal((await (await history(a2)).json()).conversations.filter(row => row.status === 'complete')[0].userText, MESSAGE);
    await relay.stop();
    await kernel.stop();

    // The built-in relay alone imports the old frontend and accepts its original clients.
    await startRelay({ ...env, JINGJING_ALLOW_MOCK: '1', JINGJING_GAME_ACTIONS: '0', JINGJING_PROACTIVE: '0' });
    const previousBinding = await history(a2);
    assert.equal(previousBinding.status, 409);
    assert.equal((await previousBinding.json()).code, 'binding-switched');
    assert.equal((await chat(a2, MESSAGE)).status, 409);
    const previous = (await (await history(null)).json()).conversations;
    assert.equal(previous.length, 1);
    assert.equal(previous[0].userText, LEGACY);
    assert.equal((await (await fetch(base + '/api/status')).json()).relayPid, relay.child.pid);
});
