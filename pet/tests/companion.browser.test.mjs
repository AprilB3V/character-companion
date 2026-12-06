import assert from 'node:assert/strict';
import test from 'node:test';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { chromium } from 'playwright-core';
import { closeHttpServer, listenSafe } from './support/listen-safe.mjs';
import { findBrowser } from '../render-overlay.mjs';
import { servePresentation } from '../presentation-http.mjs';

const PET = new URL('../', import.meta.url);

// Minimal stand-in for the relay: the real page and modules, the shared presentation files,
// and controllable /events, /history, /api/chat and /api/status.
async function startFakeRelay() {
    const clients = new Set();
    const state = { history: [], chats: [], failChat: false, nextId: 1 };
    const server = createServer(async (req, res) => {
        const path = new URL(req.url, 'http://127.0.0.1').pathname;
        if (await servePresentation(req, res)) return;
        if (path === '/companion') { res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); return res.end(await readFile(new URL('companion.html', PET))); }
        if (/^\/companion\/(app|model|stage)\.mjs$/.test(path)) { res.writeHead(200, { 'Content-Type': 'text/javascript' }); return res.end(await readFile(new URL(path.slice(1), PET))); }
        if (path === '/assets/jingjing-avatar.png') { res.writeHead(200, { 'Content-Type': 'image/png' }); return res.end(await readFile(new URL('assets/jingjing-avatar.png', PET))); }
        if (path === '/events') {
            res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
            res.write('retry: 2000\n\n');
            clients.add(res);
            req.on('close', () => clients.delete(res));
            return;
        }
        if (path === '/history') { res.writeHead(200, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ conversations: state.history })); }
        if (path === '/api/status') { res.writeHead(200, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ cl: { connected: true }, model: { mode: 'demo', ready: true } })); }
        if (path === '/api/chat' && req.method === 'POST') {
            let body = '';
            for await (const chunk of req) body += chunk;
            state.chats.push({ body: JSON.parse(body), binding: req.headers['x-companion-binding'] });
            res.writeHead(state.failChat ? 503 : 200, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify(state.failChat ? { error: '模型暂时不可用' } : { queued: true }));
        }
        res.writeHead(404); res.end();
    });
    const port = await listenSafe(server);
    const emit = event => {
        const frame = `id: ${state.nextId++}\ndata: ${JSON.stringify({ at: Date.now(), ...event })}\n\n`;
        for (const client of clients) client.write(frame);
    };
    return { url: `http://127.0.0.1:${port}`, state, emit, clients, close: async () => {
        for (const client of clients) client.end();
        await closeHttpServer(server);
    } };
}

// Records what the page asks of the Electron shell and lets the test push shell state/requests back.
const FAKE_SHELL = () => {
    const listeners = { state: [], request: [] };
    window.__shellLog = [];
    window.jingjingShell = {
        send: (command, value) => window.__shellLog.push([command, value]),
        onState: callback => listeners.state.push(callback),
        onRequest: callback => listeners.request.push(callback),
    };
    window.__shellPush = (kind, value) => listeners[kind].forEach(callback => callback(value));
};

test('companion page: bubbles from live events, journal from history, shell contract, failed send keeps text', { timeout: 90000 }, async t => {
    const relay = await startFakeRelay();
    t.after(relay.close);
    const browser = await chromium.launch({ executablePath: findBrowser(), headless: true });
    try {
        const page = await browser.newPage({ viewport: { width: 792, height: 640 } });
        const errors = [];
        page.on('pageerror', error => errors.push(error.message));
        await page.addInitScript(FAKE_SHELL);
        await page.goto(relay.url + '/companion?shell=1');
        await page.waitForFunction(() => document.getElementById('loading').hidden, null, { timeout: 30000 });
        await page.waitForFunction(() => window.__companion);
        const opening = await page.evaluate(() => window.__shellLog);
        assert.deepEqual(opening.find(([command]) => command === 'surface'), ['surface', { mode: 'compact', width: 792, height: 640, characterWidth: 270, gutterX: 152, gutterY: 80 }]);
        assert.ok(opening.some(([command]) => command === 'state'));

        // A replayed (old) turn stays out of the bubbles; a live turn streams in with an echo of what was said.
        relay.emit({ type: 'user', turn: 1, text: '很久以前的话', at: Date.now() - 60000 });
        relay.emit({ type: 'end', turn: 1, text: '旧回复', at: Date.now() - 60000 });
        relay.emit({ type: 'user', turn: 2, text: '今天有点累' });
        relay.emit({ type: 'start', turn: 2, emotion: 'worried' });
        relay.emit({ type: 'delta', turn: 2, text: '又熬夜了吧？' });
        relay.emit({ type: 'end', turn: 2, text: '又熬夜了吧？早点睡。' });
        await page.waitForFunction(() => document.querySelector('.bubble.latest')?.textContent.includes('早点睡。'), null, { timeout: 10000 });
        const bubbles = await page.locator('.bubble').allTextContents();
        assert.equal(bubbles.length, 1);
        assert.match(bubbles[0], /今天有点累/);
        assert.doesNotMatch(bubbles.join(''), /旧回复/);
        assert.equal(await page.locator('#mood').textContent(), '担心');
        assert.equal(await page.locator('#offline').isHidden(), false, 'demo mode is labelled on the name tag');

        // Per-pixel click-through: empty corner -> pass through; bubble -> take the click.
        await page.mouse.move(5, 5);
        await page.mouse.move(8, 8);
        const box = await page.locator('.bubble.latest').boundingBox();
        await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
        const hits = await page.evaluate(() => window.__shellLog.filter(([command]) => command === 'hit').map(([, value]) => value));
        assert.deepEqual(hits.slice(-2), [false, true]);

        // Right-click ring: with the shell present all four buttons show, none overlap, all inside the window.
        const stageBox = await page.locator('#stage').boundingBox();
        // She stands in the scene's outer corner, but the shell gutter leaves room: even a click near her outer edge
        // must open the ring centred on the cursor.
        assert.equal(Math.round(792 - (stageBox.x + stageBox.width)), 152, 'gutter beside her');
        const click = { x: Math.round(stageBox.x + stageBox.width - 12), y: Math.round(stageBox.y + stageBox.height * 0.45) };
        await page.mouse.click(click.x, click.y, { button: 'right' });
        // Measure after the pop-in animation (it starts at 60% scale and would hide overlaps).
        await page.waitForFunction(() => [...document.querySelectorAll('#radial button')].every(button => button.getAnimations().every(animation => animation.playState === 'finished')));
        const ring = await page.locator('#radial button').evaluateAll(buttons => buttons.map(button => {
            const rect = button.getBoundingClientRect();
            return { label: button.textContent, left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom };
        }));
        assert.deepEqual(ring.map(item => item.label), ['说话', '摊开日记', '更多…', '藏起来']);
        const ringBox = { left: Math.min(...ring.map(item => item.left)), right: Math.max(...ring.map(item => item.right)), top: Math.min(...ring.map(item => item.top)), bottom: Math.max(...ring.map(item => item.bottom)) };
        assert.ok(Math.abs((ringBox.left + ringBox.right) / 2 - click.x) <= 1.5 && Math.abs((ringBox.top + ringBox.bottom) / 2 - click.y) <= 1.5, `ring centred on the cursor: ${JSON.stringify({ ringBox, click })}`);
        for (const [index, a] of ring.entries()) {
            assert.ok(a.left >= 0 && a.top >= 0 && a.right <= 792 && a.bottom <= 640, `${a.label} stays inside the window`);
            for (const b of ring.slice(index + 1)) {
                assert.ok(a.right <= b.left || b.right <= a.left || a.bottom <= b.top || b.bottom <= a.top, `${a.label} and ${b.label} overlap`);
            }
        }
        await page.keyboard.press('Escape');
        assert.equal(await page.locator('#radial').isHidden(), true);

        // Opening the journal asks the shell for the expanded size and renders history by day.
        relay.state.history = [
            { id: 'a', userText: '今天有点累', assistantText: '又熬夜了吧？早点睡。', status: 'complete', createdAt: Date.now() - 1000, source: 'relay' },
            { id: 'b', userText: '', assistantText: '外面降温了。', status: 'complete', createdAt: Date.now() - 86400000, source: 'relay' },
        ];
        await page.locator('.bubble.latest .more').click();
        await page.waitForFunction(() => document.querySelectorAll('#pages .entry').length >= 3);
        assert.deepEqual(await page.evaluate(() => window.__shellLog.filter(([command]) => command === 'surface').at(-1)), ['surface', { mode: 'expanded', width: 892, height: 780, characterWidth: 270, gutterX: 152, gutterY: 80 }]);
        const days = await page.locator('#pages .day').allTextContents();
        assert.equal(days.length, 2);
        assert.match(days[1], /今天/);
        assert.match(await page.locator('#pages').textContent(), /她先写的/);

        // A failed send shows a notice and keeps the text so nothing the player wrote is lost.
        relay.state.failChat = true;
        await page.locator('#journalInput').fill('这句不能丢');
        await page.locator('#journalInput').press('Enter');
        await page.waitForFunction(() => !document.getElementById('jnotice').hidden);
        assert.equal(await page.locator('#journalInput').inputValue(), '这句不能丢');
        assert.match(await page.locator('#jnotice').textContent(), /模型暂时不可用/);
        relay.state.failChat = false;
        await page.locator('#journalInput').press('Enter');
        await page.waitForFunction(() => document.getElementById('journalInput').value === '');
        assert.deepEqual(relay.state.chats.at(-1), { body: { text: '这句不能丢', stream: true }, binding: 'jingjing' });

        // The shell can flip her to the left edge and close the journal from the tray.
        await page.evaluate(() => window.__shellPush('state', { side: 'left', surface: 'expanded' }));
        assert.equal(await page.evaluate(() => document.body.classList.contains('side-left')), true);
        await page.evaluate(() => window.__shellPush('request', 'collapse'));
        assert.equal(await page.evaluate(() => document.body.classList.contains('expanded')), false);
        assert.deepEqual(errors, []);
    } finally {
        await browser.close();
    }
});
