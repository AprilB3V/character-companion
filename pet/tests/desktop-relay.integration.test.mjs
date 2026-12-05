import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { chromium } from 'playwright-core';
import { companionPage } from '../desktop-relay.mjs';
import { loadCharacterCore } from '../launcher/character-core.mjs';
import { findBrowser } from '../render-overlay.mjs';

const PET = fileURLToPath(new URL('..', import.meta.url));
const MESSAGE = '我们说好周三一起浇花。';
const LEGACY = '鲸鲸的旧前端记录';

async function listen(server) {
    await new Promise((done, reject) => server.once('error', reject).listen(0, '127.0.0.1', done));
    return server.address().port;
}

async function close(server) {
    server.closeAllConnections();
    await new Promise(done => server.close(done));
}

function launch(file, env) {
    const child = spawn(process.execPath, [join(PET, file)], { cwd: PET, env, windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
    let errors = '';
    child.stderr.on('data', chunk => { errors += chunk; });
    return {
        child,
        async ready(url) {
            for (let i = 0; i < 120; i++) {
                if (child.exitCode !== null || child.signalCode !== null) throw new Error(errors);
                try { if ((await fetch(url, { signal: AbortSignal.timeout(300) })).ok) return; } catch {}
                await delay(50);
            }
            throw new Error('Local fixture did not start. ' + errors);
        },
        async stop() {
            if (child.exitCode !== null || child.signalCode !== null) return;
            const stopped = once(child, 'exit');
            child.kill();
            await stopped;
        },
    };
}

test('companion title and body data-name preserve literal dollar signs', () => {
    const html = companionPage('<title>桌面伙伴</title><body></body>', {
        name: 'A$$B', bindingKey: 'test', entryName: '桌面闲聊', figure: 'card',
    });
    assert.equal(html.match(/<title>([^<]*)<\/title>/)?.[1], 'A$$B · 桌面闲聊');
    assert.equal(html.match(/<body\b[^>]*\bdata-name="([^"]*)"/)?.[1], 'A$$B');
});

test('desktop overlays bind private history and chat to the current pack and version', { timeout: 50000 }, async () => {
    const home = await mkdtemp(join(tmpdir(), 'desktop-relay-fixture-'));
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
    let kernel;
    let relay;
    try {
        const modelPort = await listen(gateway);
        const reservations = [createServer(), createServer()];
        const [kernelPort, relayPort] = await Promise.all(reservations.map(listen));
        await Promise.all(reservations.map(close));
        const legacy = join(home, 'legacy');
        await mkdir(legacy);
        await writeFile(join(legacy, 'history.json'), JSON.stringify([{ role: 'human', content: LEGACY }, { role: 'ai', content: '旧回复' }]));
        const cl = 'http://127.0.0.1:' + kernelPort;
        const base = 'http://127.0.0.1:' + relayPort;
        // No user credentials or configuration files are inherited.
        const env = {
            Path: process.env.Path ?? process.env.PATH, SystemRoot: process.env.SystemRoot ?? '',
            HOME: home, USERPROFILE: home, LOCALAPPDATA: home, CHARACTER_COMPANION_HOME: home,
            CHARACTERLIFE_API_TOKEN: 'local-chat-test-token', CHARACTERLIFE_PORT: String(kernelPort),
            JINGJING_ALLOW_MOCK: '0', DEEPSEEK_API_KEY: 'local-model-test-key',
            DEEPSEEK_MODEL: 'desktop-test', DEEPSEEK_BASE_URL: 'http://127.0.0.1:' + modelPort,
            CL_URL: cl, PORT: String(relayPort), JINGJING_TEXT_ONLY: '1',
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
        async function start(env) {
            kernel = launch('kernel-server.mjs', env);
            await kernel.ready(cl + '/healthz');
            relay = launch('relay.mjs', env);
            await relay.ready(base + '/overlay');
            const page = await (await fetch(base + '/overlay')).text();
            assert.doesNotMatch(page, /鲸鲸|Probably Stolen|开启麦克风/);
            assert.match(page, /textarea[^>]+id="message"/);
            const key = page.match(/<body data-binding="([^"]+)"/)?.[1];
            assert.ok(key);
            // The desktop window loads the shared companion page, told the same binding; no Jingjing sprites for other packs.
            const companion = await (await fetch(base + '/companion')).text();
            assert.doesNotMatch(companion, /鲸鲸|Probably Stolen|开启麦克风/);
            assert.equal(companion.match(/<body\b[^>]*\bdata-binding="([^"]+)"/)?.[1], key);
            assert.match(companion, /<body\b[^>]*\bdata-desk="1"[^>]*\bdata-figure="card"[^>]*\bdata-portrait="0"/);
            assert.equal((await fetch(base + '/companion/app.mjs')).status, 200);
            for (const path of ['/assets/jingjing/index.json', '/presentation-painter.mjs', '/presentation']) {
                assert.equal((await fetch(base + path)).status, 404, path);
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
        kernel = launch('kernel-server.mjs', beta);
        await kernel.ready(cl + '/healthz');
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
        relay = launch('relay.mjs', { ...env, JINGJING_ALLOW_MOCK: '1', JINGJING_GAME_ACTIONS: '0', JINGJING_PROACTIVE: '0' });
        await relay.ready(base + '/overlay');
        const previousBinding = await history(a2);
        assert.equal(previousBinding.status, 409);
        assert.equal((await previousBinding.json()).code, 'binding-switched');
        assert.equal((await chat(a2, MESSAGE)).status, 409);
        const previous = (await (await history(null)).json()).conversations;
        assert.equal(previous.length, 1);
        assert.equal(previous[0].userText, LEGACY);
        assert.equal((await (await fetch(base + '/api/status')).json()).relayPid, relay.child.pid);
    } finally {
        await relay?.stop();
        await kernel?.stop();
        await close(gateway);
        assert.equal(dirname(resolve(home)), resolve(tmpdir()));
        assert.ok(basename(home).startsWith('desktop-relay-fixture-'));
        await rm(home, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
    }
});
