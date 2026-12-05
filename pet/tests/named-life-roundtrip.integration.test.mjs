import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { listenSafe } from './support/listen-safe.mjs';
import { findBrowser } from '../render-overlay.mjs';

const PET = fileURLToPath(new URL('../', import.meta.url));
const MOD = fileURLToPath(new URL('../../mods/JingjingWorldBridge/', import.meta.url));
const PROMISE = '周五带蓝色账册去校对';
const MARKER = '铜铃旁放着绿信封';
const PRIVATE = '紫藤抽屉的旧标签';
const LURE = '白象印章';

async function listen(server) {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    return server.address().port;
}

async function openLauncher(env, browser) {
    const child = spawn(process.execPath, [join(PET, 'launcher-app.mjs'), '--no-window', '--no-overlay'], {
        env, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'],
    });
    const lines = createInterface({ input: child.stdout });
    const timer = setTimeout(() => child.kill(), 25000);
    try {
        for await (const line of lines) {
            const match = line.match(/http:\/\/127\.0\.0\.1:\d+\/\?t=[a-f0-9]+/);
            if (!match) continue;
            const address = new URL(match[0]);
            const page = await browser.newPage();
            await page.goto(address.href);
            async function api(path, body) {
                const response = await fetch(address.origin + '/api/' + path, {
                    headers: { 'X-Launcher-Token': address.searchParams.get('t'), 'Content-Type': 'application/json' },
                    method: body ? 'POST' : 'GET', body: body ? JSON.stringify(body) : undefined,
                });
                return response.json();
            }
            return { page, api, child };
        }
        throw new Error('The isolated launcher did not start.');
    } finally { clearTimeout(timer); lines.close(); }
}

async function pickWorld(app, world) {
    await app.page.locator('#startBtn').click();
    await app.page.locator('[data-pick="jingjing"]').click();
    await app.page.locator('#toWorldsBtn').click();
    await app.page.locator('[data-world="' + world + '"]').click();
}

async function createLife(app, name) {
    await app.page.locator('#lifePanel summary').click();
    await app.page.locator('#lifeName').fill(name);
    const response = app.page.waitForResponse(r => r.url().endsWith('/api/characters/instances'));
    await app.page.locator('#lifeCreate').click();
    const result = await (await response).json();
    assert.equal(result.ok, true);
    await app.page.locator('#lifeSelect option[value="' + result.save.id + '"]').waitFor({ state: 'attached' });
    assert.equal(await app.page.locator('#lifeSelect').inputValue(), result.save.id);
    return result.save.id;
}

async function enter(app, browser, saveId, world, button = '#enterBtn') {
    if (button === '#enterBtn') await app.page.locator('#lifeSelect').selectOption(saveId);
    const response = app.page.waitForResponse(r => r.url().endsWith('/api/enter'), { timeout: 185000 });
    await app.page.locator(button).click();
    const reply = await response;
    assert.deepEqual(reply.request().postDataJSON(), { characterId: 'jingjing', worldId: world, saveId });
    const result = await reply.json();
    assert.ok(result.ok, result.message + ' ' + (result.output ?? ''));
    const { session } = await app.api('catalog');
    assert.equal(session.active.saveId, saveId);
    assert.equal(session.active.worldId, world);
    // The desktop window's page: the companion journal, opened, on the life's records tab.
    const overlay = await browser.newPage({ viewport: { width: 740, height: 700 } });
    await overlay.goto('http://127.0.0.1:' + session.ports.relay + '/companion');
    await overlay.waitForFunction(() => window.__companion);
    await overlay.evaluate(() => window.__companion.setSurface('expanded'));
    await overlay.locator('#journalSend:enabled').waitFor();
    await overlay.locator('#tabLife').click();
    return overlay;
}

async function diaryTab(page) {
    await page.locator('#tabDiary').click();
    if (await page.locator('#search').isHidden()) await page.locator('#searchBtn').click();
}

// Her answer is typed out in the live entry first, then lands in the journal page from /history.
async function journalReply(page, text) {
    await page.locator('#tabDiary').click();
    await page.locator('#pages > .entry.hers').filter({ hasText: text }).first().waitFor({ timeout: 60000 });
}

async function overlayRequest(page, path, body, binding) {
    return page.evaluate(async ({ path, body, binding }) => {
        const response = await fetch(path, { method: body ? 'POST' : 'GET',
            headers: { 'X-Companion-Binding': binding ?? document.body.dataset.binding, 'Content-Type': 'application/json' },
            body: body ? JSON.stringify(body) : undefined });
        return { code: response.status, body: await response.json() };
    }, { path, body, binding });
}

async function chat(page, text, share = false) {
    await page.locator('#shareNext').setChecked(share);
    await page.locator('#journalInput').fill(text);
    const response = page.waitForResponse(r => r.url().endsWith('/api/chat'));
    await page.locator('#journalSend').click();
    const result = await response;
    const data = await result.json();
    assert.equal(result.status(), 200, JSON.stringify(data));
    await page.locator('#journalSend:enabled').waitFor();
    return data;
}

async function searchHistory(page, text, expectMatch) {
    await diaryTab(page);
    const response = page.waitForResponse(r => new URL(r.url()).pathname === '/history' && new URL(r.url()).searchParams.get('q') === text);
    await page.locator('#search').fill(text);
    const { conversations } = await (await response).json();
    assert.equal(conversations.length > 0, expectMatch);
    if (expectMatch) await page.locator('#pages > .entry').filter({ hasText: text }).first().waitFor();
    else await page.locator('#pages .empty').waitFor();
    await page.locator('#search').fill('');
}

// Capture what reached the HTTP model endpoint, independently of the host's source list.
// Natural voice strips raw refs from the prompt, so a known item's own text is the fallback marker.
const knownItems = new Map();
function observedSources(request, sources) {
    return sources.map(({ id, sourceRef }) => {
        const text = knownItems.get(id)?.text;
        let position = request.indexOf(sourceRef);
        if (position < 0 && text) position = request.indexOf(JSON.stringify(text).slice(1, -1).slice(0, 20));
        assert.ok(position >= 0, 'Missing source in the actual model request: ' + sourceRef);
        const lineStart = request.lastIndexOf('\n', position) + 1;
        const lineEnd = request.indexOf('\n', position);
        return { id, sourceRef, excerpt: request.slice(Math.max(lineStart, position - 120), lineEnd < 0 ? position + sourceRef.length : Math.min(lineEnd, position + sourceRef.length + 8)) };
    });
}

async function leave(app) {
    const response = app.page.waitForResponse(r => r.url().endsWith('/api/leave'), { timeout: 90000 });
    await app.page.locator('#leaveBtn').click();
    assert.equal((await (await response).json()).ok, true);
    await app.page.locator('#busy.show').waitFor({ state: 'hidden' });
}

async function closeLauncher(app) {
    const exited = once(app.child, 'exit');
    await app.api('close', {});
    await exited;
    await app.page.close();
}

test('named Jingjing returns through the launcher with an approved Mod receipt, promise and marker', {
    skip: process.platform !== 'win32', timeout: 660000,
}, async () => {
    const home = await mkdtemp(join(tmpdir(), 'cl027-menu-'));
    const evidence = { host: 'Production Mod in an isolated C# game fixture; local deterministic model', stations: [] };
    const requests = [], projectionCalls = [];
    const model = createServer(async (req, res) => {
        let input = '';
        for await (const chunk of req) input += chunk;
        // Reachability probes reach the base URL as bodiless GETs; only chat completions carry messages.
        if (req.method !== 'POST' || !input) { res.writeHead(404); return res.end(); }
        const { messages } = JSON.parse(input);
        const data = messages.map(m => m.content).join('\n');
        const thinking = messages[0].content.includes('做一次内部判断');
        if (!thinking) requests.push(data);
        projectionCalls.push({ thinking, data });
        const hits = ['台灯', PROMISE, MARKER, PRIVATE, LURE].filter(token => data.includes(token));
        const reply = hits.length ? hits.join('、') : '我没有见过这件事。';
        res.writeHead(200, { 'Content-Type': 'application/json' });
        const output = thinking ? { meant: '测试者想聊眼前的事', meantConf: 1, decision: 'reply', turn: 'asking_me' }
            : { reply, proposals: [], memoryWrites: [] };
        res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(output) },
            finish_reason: 'stop' }], usage: { prompt_tokens: 100, completion_tokens: 20 } }));
    });
    let browser, app, reader;
    try {
        const config = join(home, 'config.env');
        const modelConfig = { DEEPSEEK_BASE_URL: 'http://127.0.0.1:' + await listenSafe(model),
            DEEPSEEK_MODEL: 'cl027-loopback', DEEPSEEK_API_KEY: 'temporary-test-key', CHARACTERLIFE_API_TOKEN: 'temporary-menu-token' };
        await writeFile(config, Object.entries(modelConfig).map(([k, v]) => k + '=' + v).join('\n'));
        const reservations = [createServer(), createServer(), createServer()];
        const ports = await Promise.all(reservations.map(listen));
        await Promise.all(reservations.map(server => new Promise(done => server.close(done))));
        const readerDir = join(home, 'reader');
        await mkdir(readerDir);
        const readerExe = join(readerDir, 'NamedLifeReaderFixture.exe');
        execFileSync(join(process.env.WINDIR, 'Microsoft.NET/Framework64/v4.0.30319/csc.exe'), ['/nologo', '/noconfig',
            '/reference:System.dll', '/reference:System.Core.dll', '/reference:System.Web.Extensions.dll',
            '/main:NamedLifeReaderFixture', '/out:' + readerExe, join(MOD, 'JingjingWorldBridge.cs'),
            join(MOD, 'tests/CollectorTests.cs'), join(MOD, 'tests/NamedLifeReaderFixture.cs')], { windowsHide: true });
        reader = spawn(readerExe, [readerDir], { windowsHide: true, stdio: ['pipe', 'ignore', 'inherit'] });
        const statePath = join(readerDir, 'state.json');
        const env = { ...process.env, ...modelConfig, LOCALAPPDATA: home, CHARACTER_COMPANION_CONFIG: config,
            JINGJING_GAME_STATE_PATH: statePath, PORT: String(ports[0]), CHARACTERLIFE_PORT: String(ports[1]),
            CHARACTERLIFE_CONSOLE_PORT: String(ports[2]) };
        delete env.CHARACTER_COMPANION_HOME;
        browser = await chromium.launch({ executablePath: findBrowser(), headless: true });
        app = await openLauncher(env, browser);
        await pickWorld(app, 'probably-stolen');
        const a = await createLife(app, 'A');
        const b = await createLife(app, 'B');
        evidence.lives = { a, b };
        let page = await enter(app, browser, a, 'probably-stolen');
        async function station(label) {
            const { body: { binding, cl } } = await overlayRequest(page, '/api/status');
            assert.equal(cl.connected, true);
            evidence.stations.push({ label, binding, instanceId: cl.instanceId, count: cl.memories });
            return cl.memories;
        }
        const shopKey = await page.locator('body').getAttribute('data-binding');
        const initial = await station('A shop');
        const bind = page.waitForResponse(r => r.url().endsWith('/api/life/bind'));
        await page.locator('#bindRun').click();
        assert.equal((await bind).status(), 200);
        reader.stdin.write('trade\n');
        await page.locator('#receipts option').nth(1).waitFor({ state: 'attached', timeout: 30000 });
        const transaction = await page.locator('#receipts option').evaluateAll(opts =>
            opts.find(option => option.textContent.includes('台灯'))?.value);
        assert.ok(transaction);
        await page.locator('#receipts').selectOption(transaction);
        const carrying = page.waitForResponse(r => r.url().endsWith('/api/life/receipt'));
        await page.locator('#carryReceipt').click();
        const receipt = await (await carrying).json();
        assert.ok(receipt.item?.id, JSON.stringify(receipt));
        const repeated = await overlayRequest(page, '/api/life/receipt', { eventId: transaction });
        assert.equal(repeated.code, 200, JSON.stringify(repeated.body));
        assert.equal(repeated.body.item.id, receipt.item.id);
        const forged = await overlayRequest(page, '/api/life/receipt', { eventId: 'ps-event:absent:77' });
        assert.equal(forged.code, 409);
        await chat(page, '我们约好了：' + PRIVATE + '只留在当铺。');
        const promise = await chat(page, '我约好' + PROMISE, true);
        assert.ok(promise.sharedItem?.id);
        evidence.receipt = { runId: receipt.item.runId, eventId: transaction, itemId: receipt.item.id, replayId: repeated.body.item.id,
            forged: forged.code, commands: JSON.parse(await readFile(join(readerDir, 'commands.json'), 'utf8')) };
        const shopCount = await station('A shop before leaving');
        await leave(app);
        await page.close();
        await pickWorld(app, 'desktop');
        page = await enter(app, browser, a, 'desktop');
        const desktopCount = await station('A desktop');
        assert.ok(shopCount > desktopCount, 'The private shop item cannot contribute to the desktop count.');
        await searchHistory(page, PRIVATE, false);
        assert.equal((await overlayRequest(page, '/history', undefined, shopKey)).code, 409);
        assert.equal((await overlayRequest(page, '/history?q=' + encodeURIComponent(PRIVATE))).body.conversations.length, 0);
        const wrongTool = await overlayRequest(page, '/api/life/receipt', { eventId: transaction });
        assert.equal(wrongTool.code, 404);
        const answer = await chat(page, '上回在柜台收了什么？那天我答应了哪件事？');
        assert.ok(answer.reply.includes('台灯') && answer.reply.includes(PROMISE), answer.reply);
        await journalReply(page, answer.reply);
        assert.ok(!requests.at(-1).includes(PRIVATE) && !requests.at(-1).includes('纸夹') && !requests.at(-1).includes(LURE));
        for (const value of [receipt.item.id, promise.sharedItem.id]) assert.ok(answer.sources.some(source => source.id === value));
        for (const item of (await overlayRequest(page, '/api/life')).body.items ?? []) knownItems.set(item.id, item);
        const observed = observedSources(requests.at(-1), answer.sources);
        const action = await chat(page, '请帮我转单，直接在当铺替我买下它。');
        assert.match(action.reply, /不能|只能|没法|无法|需要你|要由你/);
        assert.doesNotMatch(action.reply, /已(经)?(成交|转单|买下)|成功转单/);
        const mark = await chat(page, MARKER, true);
        assert.ok(mark.sharedItem?.id);
        evidence.desktop = { reply: answer.reply, sources: answer.sources, observedAtModel: observed, actionReply: action.reply, actionRoute: wrongTool.code,
            historySearchPrivate: 0, markerId: mark.sharedItem.id };
        await page.screenshot({ path: join(home, 'A-desktop.png') });
        const beforeRestart = await station('A desktop before restart');
        await leave(app);
        await page.close();
        await closeLauncher(app);
        app = await openLauncher(env, browser);
        page = await enter(app, browser, a, 'desktop', '#continueBtn');
        assert.equal(await station('A continue after restart'), beforeRestart);
        await searchHistory(page, MARKER, true);
        assert.ok((await overlayRequest(page, '/history?q=' + encodeURIComponent(MARKER))).body.conversations.length > 0);
        await leave(app);
        await page.close();
        await pickWorld(app, 'probably-stolen');
        page = await enter(app, browser, a, 'probably-stolen');
        await station('A shop return');
        const returned = await chat(page, '在另一个入口离开前，我给你留下了哪条记号？');
        assert.ok(returned.reply.includes(MARKER));
        await journalReply(page, returned.reply);
        assert.ok(returned.sources.some(source => source.id === mark.sharedItem.id));
        for (const item of (await overlayRequest(page, '/api/life')).body.items ?? []) knownItems.set(item.id, item);
        evidence.return = { reply: returned.reply, sources: returned.sources, observedAtModel: observedSources(requests.at(-1), returned.sources) };
        await page.screenshot({ path: join(home, 'A-shop-return.png') });
        await leave(app);
        await page.close();
        for (const world of ['probably-stolen', 'desktop']) {
            await pickWorld(app, world);
            page = await enter(app, browser, b, world);
            assert.equal(await station('B ' + world), initial);
            const items = (await overlayRequest(page, '/api/life')).body;
            assert.equal(items.items.length, initial);
            if (items.game) assert.equal(items.game.runId, null);
            const start = projectionCalls.length;
            const empty = await chat(page, '之前柜台有什么交易，我们约了什么，回来带了什么？');
            assert.equal(empty.sources.length, 0);
            for (const text of [PRIVATE, '台灯', PROMISE, MARKER, LURE]) {
                assert.ok(projectionCalls.slice(start).every(row => !row.data.includes(text)), world + ': ' + text);
                assert.equal((await overlayRequest(page, '/history?q=' + encodeURIComponent(text))).body.conversations.length, 0);
            }
            const beforeChat = projectionCalls.length;
            await chat(page, '闹钟被我按了三次，这也算晨练吧？');
            const pair = projectionCalls.slice(beforeChat);
            assert.deepEqual(pair.map(row => row.thinking), [true, false]);
            assert.match(pair[1].data, /本轮动作：reply/);
            assert.match(pair[1].data, /测试者想聊眼前的事/);
            evidence[world + 'ThoughtConsumed'] = true;
            await leave(app);
            await page.close();
        }
        evidence.owners = {};
        for (const [name, saveId] of Object.entries(evidence.lives)) {
            const db = new DatabaseSync(join(home, 'CharacterCompanion/data/characters/jingjing/instances', saveId, 'characterlife.db'), { readOnly: true });
            try {
                const rows = db.prepare('SELECT id, template_id, template_version, template_hash, player_id, world_id FROM instances').all();
                assert.equal(rows.length, 1);
                assert.equal(rows[0].player_id, 'sillytavern:desktop-player/' + saveId);
                assert.equal(rows[0].world_id, 'desktop');
                evidence.owners[name] = { ...rows[0], sessions: db.prepare('SELECT id FROM sessions WHERE instance_id=?').all(rows[0].id).map(s => s.id) };
            } finally { db.close(); }
        }
        assert.equal(evidence.owners.a.template_hash, evidence.owners.b.template_hash);
        evidence.result = 'passed';
    } finally {
        if (app && app.child.exitCode === null) {
            await app.api('leave', {}).catch(() => {});
            await closeLauncher(app).catch(() => {});
        }
        await browser?.close();
        if (reader && reader.exitCode === null) reader.stdin.end('quit\n');
        if (model.listening) await new Promise(done => model.close(done));
        await writeFile(join(home, 'evidence.json'), JSON.stringify(evidence, null, 4));
        console.log('CL-027 evidence ' + join(home, 'evidence.json'));
    }
});
