import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { chromium } from 'playwright-core';
import { createTestCleanup } from './support/cleanup.mjs';
import { startService } from './support/services.mjs';
import { closeHttpServer, listenSafe } from './support/listen-safe.mjs';
import { loadCharacterCore } from '../launcher/character-core.mjs';
import { findBrowser } from '../render-overlay.mjs';

const DESKTOP_KERNEL_READY = /Desktop character \S+ ready at http:\/\/127\.0\.0\.1:(\d+)\.$/;
const PET = fileURLToPath(new URL('..', import.meta.url));
const MESSAGE = '我们说好周三一起浇花。';
const LEGACY = '鲸鲸的旧前端记录';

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
    assert.equal((await chat('jingjing', MESSAGE)).status, 409);
    assert.equal((await history(null)).status, 409);
    assert.equal((await history('jingjing')).status, 409);
    assert.equal((await fetch(base + '/api/game/state')).status, 404);
    assert.equal((await fetch(base + '/demo')).status, 404);
    assert.deepEqual((await (await history(a)).json()).conversations, []);
    if (process.platform === 'win32' || process.env.JINGJING_CHROMIUM) {
        const browser = await chromium.launch({ executablePath: findBrowser(), headless: true });
        try {
            const page = await browser.newPage({ viewport: { width: 340, height: 320 } });
            await page.goto(base + '/overlay');
            assert.equal(await page.getByRole('heading').textContent(), '小青 <花房>');
            await page.waitForFunction(() => !document.getElementById('send').disabled);
            const input = page.getByRole('textbox', { name: '消息' });
            await input.fill(MESSAGE);
            await input.press('Enter');
            await page.getByText('记下了。', { exact: false }).waitFor();
            assert.equal(await input.inputValue(), '');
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
    const beta = await pack('beta', '小洛', 1);
    await startKernel(beta);
    assert.equal((await chat(a, '错绑时不应送出')).status, 502);
    assert.equal(calls.length, 1);
    await relay.stop();
    await kernel.stop();
    const b = await start(beta);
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
    assert.equal((await history(a2)).status, 409);
    assert.equal((await chat(a2, MESSAGE)).status, 409);
    const previous = (await (await history(null)).json()).conversations;
    assert.equal(previous.length, 1);
    assert.equal(previous[0].userText, LEGACY);
    assert.equal((await (await fetch(base + '/api/status')).json()).relayPid, relay.child.pid);
});
