import assert from 'node:assert/strict';
import test from 'node:test';
import { createServer } from 'node:http';
import { connect } from 'node:net';
import { readFile } from 'node:fs/promises';
import { chromium } from 'playwright-core';
import { findBrowser } from '../render-overlay.mjs';
import { companionPage } from '../desktop-relay.mjs';

const PET = new URL('../', import.meta.url);
const KEY = 'alpha/template_alpha/1/hash/save-a/desktop';
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==', 'base64');

// Stand-in for desktop-relay.mjs: the real page (with the real body attributes), the binding check,
// blocking /api/chat, /history and the named-life routes.
async function startDeskRelay(t, { name = '小青 <花房>', entry = '', portrait = true, namedLife = false } = {}) {
    const state = { chats: [], history: [], lifeCalls: [], switched: false, replyDelay: 400, nextId: 1, items: [], game: null };
    const streams = new Set();
    state.observations = [];
    state.dreams = [];
    state.interests = [];
    state.feedback = [];
    state.deletions = [];
    const html = companionPage(await readFile(new URL('companion.html', PET), 'utf8'), {
        name, bindingKey: KEY, entry, entryName: entry === 'probably-stolen' ? '深空当铺' : '桌面闲聊', figure: 'card', portrait,
    });
    const json = (res, code, body) => { res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' }); res.end(JSON.stringify(body)); };
    const server = createServer(async (req, res) => {
        const url = new URL(req.url, 'http://127.0.0.1');
        const path = url.pathname;
        if (req.method === 'GET' && path === '/companion') { res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); return res.end(html); }
        if (/^\/companion\/(app|model|stage|observation-journal)\.mjs$/.test(path)) { res.writeHead(200, { 'Content-Type': 'text/javascript' }); return res.end(await readFile(new URL(path.slice(1), PET))); }
        if (path === '/portrait' && portrait) { res.writeHead(200, { 'Content-Type': 'image/png' }); return res.end(PNG); }
        const supplied = req.headers['x-companion-binding'];
        if (path === '/events') {
            if (url.searchParams.get('binding') !== KEY || state.switched) return json(res, 409, { code: 'binding-switched' });
            res.writeHead(200, { 'Content-Type': 'text/event-stream' });
            res.write(': connected\n\n');
            streams.add(res);
            res.on('close', () => streams.delete(res));
            return;
        }
        if (state.switched ? supplied !== undefined : (supplied !== undefined && supplied !== KEY)) return json(res, 409, { code: 'binding-switched', error: '当前角色已切换，请重新打开浮窗。' });
        if (path === '/api/status') return json(res, 200, { binding: {}, cl: { connected: true, memories: state.items.length, namedLife }, model: { mode: 'model', ready: true } });
        if (path === '/history') {
            const q = url.searchParams.get('q') ?? '';
            return json(res, 200, { conversations: state.history.filter(row => !q || row.userText.includes(q) || row.assistantText.includes(q)).slice().reverse() });
        }
        let body = {};
        if (req.method === 'POST') { let raw = ''; for await (const chunk of req) raw += chunk; body = JSON.parse(raw); }
        if (path.startsWith('/api/observe/')) {
            if (supplied !== KEY) return json(res, 403, {});
            if (path.endsWith('/feedback') && req.method === 'POST') {
                state.feedback.push(body);
                return json(res, 200, { ok: true });
            }
            if (path.endsWith('/log') && req.method === 'DELETE') {
                const { all, id, day } = Object.fromEntries(url.searchParams);
                state.deletions.push(Object.fromEntries(url.searchParams));
                state.observations = state.observations.filter(item => !all && item.id !== id && item.at.slice(0, 10) !== day);
                state.dreams = state.dreams.filter(item => !all && item.id !== id);
                state.interests = state.interests.filter(item => !all && 'interest:' + item.tag !== id);
                return json(res, 200, { ok: true });
            }
            if (path.endsWith('/log')) return json(res, 200, { entries: state.observations.filter(item => item.at.startsWith(url.searchParams.get('day'))) });
            if (path.endsWith('/dream')) return json(res, 200, { entries: state.dreams });
            if (path.endsWith('/interests')) return json(res, 200, { interests: state.interests, counts: { images: 1, thinks: 3 } });
        }
        if (path === '/api/chat' && req.method === 'POST') {
            state.chats.push({ body, binding: supplied });
            await new Promise(done => setTimeout(done, state.replyDelay));
            const reply = `${name}记下了：${body.text}`;
            state.history.push({ id: String(state.nextId++), userText: body.text, assistantText: reply, status: 'complete', createdAt: Date.now() });
            const sharedItem = body.shareAs ? { id: 'item-' + state.nextId, kind: body.shareAs } : undefined;
            if (sharedItem) state.items.push({ id: sharedItem.id, kind: body.shareAs, sourceWorld: entry, shared: true, text: body.text });
            return json(res, 200, { reply, ...(sharedItem && { sharedItem }) });
        }
        if (path.startsWith('/api/life')) {
            if (!namedLife) return json(res, 404, { error: '没有此接口。' });
            state.lifeCalls.push({ path, body });
            if (path === '/api/life' && req.method === 'GET') return json(res, 200, { items: state.items, ...(state.game && { game: state.game }) });
            if (path === '/api/life/bind') {
                if (body.runId !== state.game.runId) return json(res, 409, { error: '当铺运行已改变或现场已过期，请重新查看。' });
                state.game = { ...state.game, bound: true, ready: true, canBind: true };
                return json(res, 200, { game: state.game });
            }
            if (path === '/api/life/receipt') {
                const event = state.game.events.find(row => row.eventId === body.eventId);
                state.items.push({ id: 'receipt-1', kind: 'receipt', sourceWorld: entry, shared: false, text: '成交：' + event.summary });
                return json(res, 200, { item: { id: 'receipt-1' } });
            }
        }
        return json(res, 404, { error: '没有此接口。' });
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise(resolve => {
        server.close(resolve);
        server.closeAllConnections();
    }));
    const emit = event => {
        assert.ok(streams.size, 'the bound event stream is connected');
        for (const stream of streams) stream.write('data: ' + JSON.stringify({ at: Date.now(), ...event }) + '\n\n');
    };
    return { url: `http://127.0.0.1:${server.address().port}`, state, emit };
}

const FAKE_SHELL = () => {
    window.__shellLog = [];
    window.jingjingShell = {
        send: (command, value) => window.__shellLog.push([command, value]),
        onState(callback) { window.__shellState = callback; },
        onRequest(callback) { window.__shellRequest = callback; },
    };
};

async function open(t, relay) {
    const browser = await chromium.launch({ executablePath: findBrowser(), headless: true });
    t.after(() => browser.close());
    // Expanded shell window: the scene (740x700) plus the ring gutter beside and below her.
    const page = await browser.newPage({ viewport: { width: 892, height: 780 } });
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.addInitScript(FAKE_SHELL);
    await page.goto(relay.url + '/companion?shell=1');
    await page.waitForFunction(() => window.__companion && !document.getElementById('card').hidden);
    await page.waitForFunction(() => !document.querySelector('#journalForm .send').disabled);
    return { page, errors };
}

test('custom character companion: portrait card, blocking turns, journal, search and a switched binding', { timeout: 90000 }, async t => {
    const relay = await startDeskRelay(t);
    const { page, errors } = await open(t, relay);
    // The relay told the page who it is: no Jingjing text or sprites, the pack's name and portrait on a card.
    assert.equal(await page.title(), '小青 <花房> · 桌面闲聊');
    assert.equal(await page.locator('body').getAttribute('data-binding'), KEY);
    assert.equal(await page.locator('#cardName').textContent(), '小青 <花房>');
    assert.equal(await page.locator('#cardImg').getAttribute('src'), '/portrait');
    await page.waitForFunction(() => document.getElementById('cardImg').naturalWidth > 0);
    assert.equal(await page.locator('#stage').isHidden(), true);
    assert.equal(await page.locator('#tabs').isHidden(), true);
    assert.equal(await page.locator('#shareToggle').isHidden(), true);
    assert.doesNotMatch(await page.locator('body').innerText(), /鲸鲸/);

    // Pointer over the card counts as a hit for per-pixel click-through; empty corners do not.
    const box = await page.locator('#card').boundingBox();
    await page.mouse.move(5, 5);
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    assert.deepEqual((await page.evaluate(() => window.__shellLog)).filter(([command]) => command === 'hit').map(([, value]) => value).slice(-2), [false, true]);

    // Click the card, type, send: the echo and the thinking dots show at once, the reply is typed out after the POST.
    await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
    await page.locator('#composer:not(.closed) #input').waitFor();
    await page.locator('#input').fill('今天花房的风有点大');
    await page.locator('#input').press('Enter');
    await page.locator('.bubble .echo', { hasText: '今天花房的风有点大' }).waitFor();
    await page.locator('.bubble .dots').waitFor();
    assert.equal(await page.locator('#input').inputValue(), '');
    await page.locator('.bubble.latest .more').waitFor({ timeout: 20000 });
    assert.match(await page.locator('.bubble.latest').innerText(), /小青 <花房>记下了：今天花房的风有点大/);
    assert.deepEqual(relay.state.chats.map(row => [row.binding, row.body]), [[KEY, { text: '今天花房的风有点大' }]]);

    // The journal reads the bound /history; search filters it.
    await page.locator('.bubble.latest .more').click();
    await page.locator('#pages .entry.mine', { hasText: '今天花房的风有点大' }).waitFor();
    assert.match(await page.locator('#pages .hers').first().innerText(), /小青 <花房>/);
    await page.locator('#journalInput').fill('第二句');
    await page.locator('#journalInput').press('Enter');
    // Wait for the saved entry, since the live echo appears before /api/chat has finished.
    await page.locator('#pages > .entry.mine', { hasText: '第二句' }).waitFor({ timeout: 20000 });
    await page.locator('#searchBtn').click();
    await page.locator('#search').fill('第二');
    await page.waitForFunction(() => {
        const results = document.querySelectorAll('#pages .entry.mine');
        return results.length === 1 && results[0].textContent.includes('第二句');
    });
    assert.match(await page.locator('#pages').innerText(), /第二句/);

    // Another character took the port: the page stops sending and says so.
    relay.state.switched = true;
    await page.locator('#journalInput').fill('不应送出');
    await page.locator('#journalInput').press('Enter');
    await page.locator('#jnotice', { hasText: '当前角色已切换' }).waitFor();
    assert.equal(await page.locator('#journalForm .send').isDisabled(), true);
    assert.equal(await page.locator('#journalInput').inputValue(), '不应送出');
    assert.equal(relay.state.chats.length, 2);
    assert.deepEqual(errors, []);
});

test('custom character without a portrait stands as an initial card', { timeout: 60000 }, async t => {
    const relay = await startDeskRelay(t, { name: '小洛', portrait: false });
    const { page, errors } = await open(t, relay);
    assert.equal(await page.locator('#cardImg').isHidden(), true);
    assert.equal(await page.locator('#cardInitial').textContent(), '小');
    assert.deepEqual(errors, []);
});

test('screen observation: explicit consent, eye state, bound proactive bubbles and feedback', { timeout: 60000 }, async t => {
    const relay = await startDeskRelay(t, { entry: 'desktop', namedLife: true });
    const { page, errors } = await open(t, relay);
    const state = observe => page.evaluate(observe => window.__shellState({ observe }), observe);
    const requestConsent = () => page.evaluate(() => window.__shellRequest('observeConsent'));
    const eye = page.locator('#buddyEye');
    await state({ enabled: true, consented: false });
    assert.equal(await eye.isHidden(), true);
    await page.evaluate(() => window.__shellState({ surface: 'mini' }));
    await requestConsent();
    const card = page.getByRole('dialog', { name: '可以看看你的屏幕吗？' });
    await card.waitFor();
    assert.match(await card.innerText(), /默认也不会发送/);
    assert.match(await card.innerText(), /Ctrl\+Alt\+O/);
    await card.getByRole('button', { name: '算了' }).click();
    await page.locator('#miniWhale').waitFor();
    await requestConsent();
    await card.getByRole('button', { name: '同意' }).click();
    assert.deepEqual(await page.evaluate(() => window.__shellLog.filter(([key]) => key === 'observeConsent')), [
        ['observeConsent', false], ['observeConsent', true],
    ]);
    await state({ enabled: true, consented: true, paused: false, looking: true });
    await page.locator('#miniEye.looking[aria-label="正在看一眼屏幕"]').waitFor();
    await state({ enabled: true, consented: true, paused: true, looking: false });
    await page.locator('#miniEye.paused[aria-label="观察已暂停"]').waitFor();
    await page.evaluate(() => window.__shellState({ surface: 'compact' }));
    await eye.waitFor();
    assert.equal(await eye.getAttribute('aria-label'), '观察已暂停');
    await state({ enabled: true, consented: true, paused: false, looking: false });
    assert.equal(await eye.getAttribute('aria-label'), '正在观察屏幕');

    const emit = (turn, text) => {
        relay.emit({ type: 'start', turn, proactive: true });
        relay.emit({ type: 'end', turn, proactive: true, text });
    };
    for (const [turn, text, label] of [['obs-a', '要歇一会儿吗？', '嗯'], ['obs-b', '看起来是新游戏。', '先别说']]) {
        emit(turn, text);
        const bubble = page.locator('#stack .latest.proactive');
        await bubble.locator('.more').waitFor();
        assert.match(await bubble.innerText(), /她先开口/);
        assert.equal(await bubble.getByText(text, { exact: true }).count(), 1);
        await bubble.getByRole('button', { name: label, exact: true }).click();
        await bubble.locator('.feedback button').first().waitFor({ state: 'detached' });
    }
    await page.evaluate(() => window.__shellState({ surface: 'mini' }));
    emit('obs-c', '花开啦。');
    await page.locator('#miniBubble.proactive').click();
    await page.locator('#stack .latest .feedback', { hasText: '你应了一声' }).waitFor();
    assert.deepEqual(relay.state.feedback, [
        { turn: 'obs-a', value: 'ok' }, { turn: 'obs-b', value: 'hush' }, { turn: 'obs-c', value: 'ok' },
    ]);
    await state({ enabled: false, consented: true });
    assert.equal(await eye.isHidden(), true);
    assert.deepEqual(errors, []);
});

test('observation journal shows local-day entries newest first and confirms deletions', { timeout: 60000 }, async t => {
    const relay = await startDeskRelay(t, { entry: 'desktop', namedLife: true });
    const day = '2025-01-12';
    relay.state.observations.push(
        { id: 'first', at: day + 'T10:00:00', category: 'coding', summary: '正在写设计文档' },
        { id: 'second', at: day + 'T11:00:00', category: 'private', skipped: '密码窗口', requested: 'hotkey' },
    );
    relay.state.dreams.push({ id: 'dream', at: '2025-01-01T12:00:00', category: 'office', summary: '整理了画册' });
    relay.state.interests.push({ tag: '手绘', weight: 2 });
    const { page, errors } = await open(t, relay);
    await page.evaluate(() => window.__shellRequest('expand'));
    await page.getByRole('tab', { name: '她看到的' }).click();
    await page.locator('#observeDay').fill(day);
    const log = page.locator('#observeLog');
    await log.getByText('正在写设计文档', { exact: false }).waitFor();
    assert.match(await log.locator('li').first().innerText(), /跳过：密码窗口/);
    assert.match(await log.locator('li').first().innerText(), /主动看/);
    assert.doesNotMatch(await log.locator('li').last().innerText(), /主动看/);
    const dream = page.locator('#observeDream');
    const tags = page.locator('#observeTags');
    assert.match(await dream.innerText(), /整理了画册/);
    assert.match(await tags.innerText(), /手绘/);
    assert.equal(await page.locator('#observeCounts').innerText(), '今天看图 1 次 / 思考 3 次');
    await log.getByRole('button', { name: '删除这条观察' }).first().click();
    await page.getByRole('button', { name: '取消', exact: true }).click();
    assert.deepEqual(relay.state.deletions, []);
    await log.getByRole('button', { name: '删除这条观察' }).first().click();
    const confirm = page.getByRole('button', { name: '确认删除' });
    await confirm.click();
    await page.waitForFunction(() => document.querySelectorAll('#observeLog li').length === 1);
    assert.match(await log.innerText(), /正在写设计文档/);
    await page.getByRole('button', { name: '清空当天' }).click();
    await confirm.click();
    await log.locator('.empty').waitFor();
    for (const section of [tags, dream]) {
        await section.getByRole('button').click();
        await confirm.click();
        await section.locator('.empty').waitFor();
    }
    await page.getByRole('button', { name: '清空全部' }).click();
    assert.match(await page.locator('#deleteDetail').innerText(), /所有日期.*梦境和兴趣标签/);
    await Promise.all([
        page.waitForResponse(response => response.url().includes('/api/observe/log?all=1') && response.request().method() === 'DELETE'),
        confirm.click(),
    ]);
    assert.deepEqual(relay.state.deletions, [{ id: 'second' }, { day }, { id: 'interest:手绘' }, { id: 'dream' }, { all: '1' }]);
    assert.deepEqual(errors, []);
});

test('named life: records tab, carried-over chips, marker registration and search', { timeout: 60000 }, async t => {
    const relay = await startDeskRelay(t, { entry: 'desktop', namedLife: true });
    relay.state.items.push(
        { id: 'p1', kind: 'promise', sourceWorld: 'probably-stolen', shared: true, text: '周五把台灯送回柜台' },
        { id: 'm1', kind: 'memory', sourceWorld: 'desktop', shared: false, text: '桌面上聊过的花房' },
    );
    const { page, errors } = await open(t, relay);
    await page.locator('#shareToggle').waitFor();
    assert.equal(await page.locator('#shareToggle').getAttribute('aria-label'), '把这条消息登记为可跨入口读取的标记');
    // Hold the POST until the pending label has been inspected.
    const chatRequest = Promise.withResolvers();
    await page.route('**/api/chat', route => chatRequest.resolve(route), { times: 1 });
    await page.evaluate(() => document.getElementById('openJournal').closest('form').classList.remove('closed'));
    await page.locator('#shareToggle').click();
    await page.locator('#input').fill('蓝色回形针是记号');
    await page.locator('#input').press('Enter');
    const request = await chatRequest.promise;
    const echo = page.locator('.bubble.latest .echo');
    const label = element => getComputedStyle(element, '::before').content;
    assert.match(await echo.evaluate(label), /待登记/);
    assert.doesNotMatch(await echo.evaluate(label), /已登记/);
    await request.continue();
    await page.locator('.bubble.latest .more').waitFor({ timeout: 20000 });
    assert.match(await echo.evaluate(label), /已登记/);
    assert.deepEqual(relay.state.chats.at(-1).body, { text: '蓝色回形针是记号', shareAs: 'marker' });
    assert.equal(await page.locator('#shareToggle').getAttribute('aria-pressed'), 'false');

    await page.evaluate(() => window.__companion.setSurface('expanded'));
    await page.locator('#tabs').waitFor();
    await page.locator('#tabLife').click();
    await page.locator('#lifeItems li', { hasText: '周五把台灯送回柜台' }).waitFor();
    const promise = page.locator('#lifeItems li', { hasText: '周五把台灯送回柜台' });
    assert.equal(await promise.locator('.chip.promise').textContent(), '约定');
    assert.equal(await promise.locator('.chip.origin').textContent(), '从当铺带回');
    assert.equal(await page.locator('#lifeItems li', { hasText: '蓝色回形针是记号' }).locator('.chip.marker').textContent(), '标记');
    assert.equal(await page.locator('#lifeItems li', { hasText: '花房' }).locator('.chip.origin').count(), 0);
    assert.equal(await page.locator('#gameControls').isHidden(), true);
    await page.locator('#searchBtn').click();
    await page.locator('#search').fill('台灯');
    await page.waitForFunction(() => document.querySelectorAll('#lifeItems li').length === 1);
    await page.locator('#search').fill('没有的词');
    await page.locator('#lifeItems li.empty').waitFor();
    await page.locator('#tabDiary').click();
    // The same search box now queries the diary.
    await page.locator('#pages .empty', { hasText: '没有找到这句话' }).waitFor();
    assert.equal(await page.locator('#lifePage').isHidden(), true);
    // The journal checkbox and the compact toggle are one setting.
    await page.locator('#shareNext').check();
    assert.equal(await page.locator('#shareToggle').getAttribute('aria-pressed'), 'true');
    assert.deepEqual(errors, []);
});

test('named life: a rejected chat or a reply without a shared item clears the marker', async t => {
    const relay = await startDeskRelay(t, { entry: 'desktop', namedLife: true });
    const { page } = await open(t, relay);
    await page.evaluate(() => document.querySelector('#composer').classList.remove('closed'));
    await page.locator('#shareToggle').click();
    await page.route('**/api/chat', route => route.fulfill({ status: 503, json: { error: '模型暂时不可用' } }), { times: 1 });
    await page.locator('#input').fill('这条先别登记');
    await page.locator('#input').press('Enter');
    await page.locator('.bubble.error .echo').waitFor();
    const label = () => page.locator('.bubble.latest .echo').evaluate(element => getComputedStyle(element, '::before').content);
    assert.doesNotMatch(await label(), /待登记|已登记/);
    assert.equal(await page.locator('#input').inputValue(), '这条先别登记');

    await page.route('**/api/chat', route => route.fulfill({ json: { reply: '听见了' } }), { times: 1 });
    await page.locator('#input').press('Enter');
    await page.locator('.bubble.latest .more').waitFor();
    assert.doesNotMatch(await label(), /待登记|已登记/);
});

test('shop life: an expired run refreshes the scene and still accepts chat', async t => {
    const relay = await startDeskRelay(t, { entry: 'probably-stolen', namedLife: true });
    relay.state.game = { runId: 'old-run', saveSlot: 1, canBind: true };
    const { page } = await open(t, relay);
    await page.evaluate(() => window.__companion.setSurface('expanded'));
    await page.locator('#tabLife').click();
    await page.locator('#gameScene', { hasText: '可关联存档位 1' }).waitFor();
    relay.state.game = { runId: 'fresh-run', saveSlot: 2, canBind: true };
    await page.locator('#bindRun').click();
    await page.locator('#jnotice').waitFor();
    assert.match(await page.locator('#jnotice').textContent(), /现场已过期/);
    await page.locator('#gameScene', { hasText: '可关联存档位 2' }).waitFor({ timeout: 5000 });
    assert.equal(await page.locator('#journalSend').isEnabled(), true);
    await page.locator('#tabDiary').click();
    await page.locator('#journalInput').fill('游戏稍后再关联');
    await page.locator('#journalInput').press('Enter');
    await page.locator('#pages .hers', { hasText: '记下了：游戏稍后再关联' }).first().waitFor();
    assert.deepEqual(relay.state.chats.at(-1).body, { text: '游戏稍后再关联' });
});

test('switched binding discards late history and life responses and blocks game controls', async t => {
    const relay = await startDeskRelay(t, { entry: 'probably-stolen', namedLife: true });
    relay.state.history.push({ id: 'old', userText: '旧日记', status: 'complete', createdAt: Date.now() });
    relay.state.items.push({ id: 'old', text: '旧人生记录', kind: 'marker', sourceWorld: 'probably-stolen' });
    relay.state.game = { runId: 'old-run', saveSlot: 1, canBind: true };
    const { page } = await open(t, relay);
    await page.evaluate(() => window.__companion.setSurface('expanded'));
    await page.locator('#tabLife').click();
    await page.locator('#gameScene', { hasText: '可关联存档位 1' }).waitFor();
    await page.evaluate(() => {
        // Hold successful responses at JSON delivery, after the relay has served the old binding.
        const fetch = window.fetch.bind(window);
        let release;
        const gate = new Promise(resolve => { release = resolve; });
        window.releaseReads = release;
        window.heldReads = [];
        window.requests = [];
        window.fetch = async (path, options) => {
            const pathname = new URL(path, location.href).pathname;
            window.requests.push(pathname);
            const response = await fetch(path, options);
            if (response.ok && ['/history', '/api/life', '/api/chat'].includes(pathname)) {
                const data = await response.json();
                response.json = async () => {
                    window.heldReads.push(pathname);
                    await gate;
                    return data;
                };
            }
            return response;
        };
        window.__companion.setTab('diary');
        window.__companion.setTab('life');
        window.oldChat = window.__companion.send('切换前发出的话');
    });
    await page.waitForFunction(() => ['/history', '/api/life', '/api/chat'].every(path => window.heldReads.includes(path)));
    relay.state.switched = true;
    await page.locator('#bindRun').click();
    await page.locator('#jnotice', { hasText: '当前角色已切换' }).waitFor();
    await page.evaluate(async () => {
        window.releaseReads();
        await window.oldChat;
        await new Promise(requestAnimationFrame);
    });
    assert.match(await page.locator('#pages').textContent(), /当前角色已切换/);
    assert.match(await page.locator('#lifeItems').textContent(), /当前角色已切换/);
    assert.equal(await page.locator('#gameControls').isHidden(), true);
    const unsolicited = await page.evaluate(() => {
        window.requests.length = 0;
        for (const id of ['bindRun', 'carryReceipt']) document.getElementById(id).dispatchEvent(new Event('click'));
        window.__companion.setTab('life');
        return window.requests;
    });
    assert.deepEqual(unsolicited, []);
    // A chat sent under the old binding cannot publish a late reply in the compact bubble either.
    await page.evaluate(() => window.__companion.setSurface('compact'));
    await page.locator('.bubble.latest.error', { hasText: '当前角色已切换' }).waitFor();
    assert.doesNotMatch(await page.locator('.bubble.latest').textContent(), /记下了/);
});

test('desk relay closes even when browser startup fails', async t => {
    let url;
    await t.test('startup fails after the relay starts listening', async child => {
        const relay = await startDeskRelay(child);
        url = relay.url + '/companion';
        assert.equal((await fetch(url)).status, 200);
        child.mock.method(chromium, 'launch', async () => { throw new Error('browser launch failed'); });
        await assert.rejects(open(child, relay), /browser launch failed/);
    });
    const { hostname, port } = new URL(url);
    await assert.rejects(new Promise((resolve, reject) => {
        const socket = connect({ host: hostname, port }, () => {
            socket.destroy();
            resolve();
        });
        socket.once('error', reject);
    }), { code: 'ECONNREFUSED' });
});

test('shop life: bind the running game and carry a confirmed receipt to the desktop', { timeout: 60000 }, async t => {
    const relay = await startDeskRelay(t, { name: '鲸鲸', entry: 'probably-stolen', namedLife: true });
    relay.state.game = { runId: 'run-7', saveSlot: 2, cash: 140, ready: true, bound: false, canBind: true, events: [] };
    const { page, errors } = await open(t, relay);
    assert.equal(await page.locator('#shareLabel').textContent(), '把这条消息登记为约定，允许桌面读回');
    await page.evaluate(() => { window.__companion.setSurface('expanded'); });
    await page.locator('#tabLife').click();
    await page.locator('#gameScene', { hasText: '可关联存档位 2' }).waitFor();
    await page.locator('#bindRun').click();
    await page.locator('#gameScene', { hasText: '存档位 2 · 现金 140' }).waitFor();
    assert.equal(await page.locator('#bindRun').isHidden(), true);
    assert.deepEqual(relay.state.lifeCalls.find(row => row.path === '/api/life/bind').body, { runId: 'run-7' });
    // A trade confirmed in the game shows up on the next poll.
    relay.state.game.events = [{ eventId: 'ps-event:run-7:1', summary: '台灯 · 120' }];
    await page.locator('#receipts option').waitFor({ state: 'attached', timeout: 25000 });
    assert.equal(await page.locator('#carryReceipt').textContent(), '把选中的成交讲给桌面上的她');
    await page.locator('#carryReceipt').click();
    await page.locator('#lifeItems li', { hasText: '成交：台灯 · 120' }).locator('.chip.receipt').waitFor();
    assert.deepEqual(relay.state.lifeCalls.find(row => row.path === '/api/life/receipt').body, { eventId: 'ps-event:run-7:1' });
    assert.deepEqual(errors, []);
});
