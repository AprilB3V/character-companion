import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';
import { setImmediate as flush } from 'node:timers/promises';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import captureTools from '../observe/capture.cjs';
import pipeline from '../observe/pipeline.cjs';
import settingsTools from '../observe/settings.cjs';
import workerTools from '../observe/worker.cjs';

const { createCapture, difference, grayscale, encodeJpeg } = captureTools;
const { createObservePipeline } = pipeline;
const { createObserveWorker } = workerTools;
const monitor = { left: -1920, top: 0, right: 0, bottom: 1080 };

function fakeImage(pixel = 0, width = 1920, height = 1080, sizeLog = []) {
    return {
        getSize: () => ({ width, height }),
        isEmpty: () => false,
        resize(size) {
            sizeLog.push(size);
            return fakeImage(pixel, size.width, size.height, sizeLog);
        },
        toBitmap: () => Buffer.alloc(width * height * 4, pixel),
        toPNG: () => Buffer.from([pixel]),
        toJPEG: quality => Buffer.alloc(quality >= 62 ? 620 * 1024 : 12, pixel)
    };
}

function harness(options = {}) {
    const state = {
        now: 0, token: 'test-token', pixel: 12,
        settings: { ...settingsTools.defaultSettings(), enabled: true, consented: true, vision: true },
        raw: { processId: 9001, processName: 'Code.exe', title: 'Notes', isPassword: false,
            className: 'Editor', windowId: '123', monitor, bounds: monitor, fullscreen: false }
    };
    const requests = [];
    const captures = [];
    const looking = [];
    const observe = createObservePipeline({
        relayOrigin: 'http://127.0.0.1:8790', getSettings: () => state.settings,
        getToken: () => state.token, now: () => state.now, onLooking: value => looking.push(value),
        capture: async (_target, small) => {
            captures.push(small ? 'small' : 'large');
            return fakeImage(state.pixel);
        },
        recognize: async () => 'Notes from example@example.org',
        fetchImpl: async (url, init) => {
            const body = JSON.parse(init.body);
            requests.push({ url, init, body });
            return { ok: true, json: async () => ({ ok: true, wantImage: url.endsWith('/observe') }) };
        },
        ...options
    });
    async function tick(at, patch) {
        state.now = at;
        Object.assign(state.raw, patch);
        await observe.sample(state.raw);
    }
    return { state, requests, captures, looking, observe, tick };
}

test('uses 64 by 36 grayscale pixels and a changed-pixel fraction', () => {
    const gray = grayscale(fakeImage(123));
    assert.equal(gray.length, 64 * 36);
    assert.equal(gray[0], 123);
    assert.equal(difference(null, gray), 0);
    assert.equal(difference([0, 0, 2, 2], [255, 15, 2, 2]), 0.25);
});

test('fits portrait JPEGs within both the dimensions and byte limit', () => {
    const sizes = [];
    const jpeg = encodeJpeg(fakeImage(0, 1000, 2000, sizes));
    assert.deepEqual(sizes, [{ width: 640, height: 1280 }]);
    assert.equal(jpeg.length, 12);
});

test('captures through the shared worker with the physical monitor rectangle', async () => {
    const calls = [];
    const image = fakeImage();
    const replies = [{ png: 'AQ==' }, { png: 'AQ==' }, { reason: 'password' }, { reason: 'moved' }, null];
    const worker = { request: async (op, data) => { calls.push([op, data]); return replies.shift(); } };
    const capture = createCapture({ worker, nativeImage: { createFromBuffer: () => image } });
    const signal = new AbortController().signal;
    const target = { monitor, windowId: '123' };
    assert.equal(await capture(target, false, signal), image);
    assert.deepEqual(calls[0], ['capture', { windowId: '123', ...monitor, width: 1920, height: 1080 }]);
    assert.equal(await capture(target, true, signal), image);
    assert.deepEqual(calls[1][1], { windowId: '123', ...monitor, width: 64, height: 36 });
    assert.deepEqual(await capture(target, false, signal), { password: true });
    assert.equal(await capture(target, false, signal), null);
    assert.equal(await capture(target, false, signal), null);
    assert.equal(await createCapture({ nativeImage: {} })(target, false, signal), null);
});

test('the observe worker starts once, matches replies by id, and survives timeouts and crashes', async () => {
    let spawns = 0;
    let child;
    let time = 0;
    const spawnProcess = () => {
        spawns++;
        child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), kill() { this.emit('close'); } });
        const current = child;
        current.stdin.on('data', chunk => {
            for (const line of chunk.toString().split('\n').filter(Boolean)) {
                const request = JSON.parse(line);
                if (request.op === 'ocr') current.stdout.write(JSON.stringify({ id: request.id, text: 'hi' }) + '\n');
            }
        });
        setImmediate(() => current.stdout.write('{"ready":true}\n'));
        return current;
    };
    const worker = createObserveWorker({ platform: 'win32', spawnProcess, now: () => time });
    assert.deepEqual(await worker.request('ocr', { png: 'AA==' }), { id: '1', text: 'hi' });
    assert.equal((await worker.request('ocr', {})).text, 'hi');
    assert.equal(spawns, 1);
    assert.equal(await worker.request('capture', {}, { timeoutMs: 20 }), null);
    child.emit('close');
    assert.equal(await worker.request('ocr', {}), null);
    time = 31_000;
    assert.equal((await worker.request('ocr', {})).text, 'hi');
    assert.equal(spawns, 2);
    worker.stop();
    assert.equal(worker.running, false);
    assert.equal(await createObserveWorker({ platform: 'linux', spawnProcess: assert.fail }).request('ocr', {}), null);
});

test('requires consent, a token and a loopback relay before capturing or reporting', async () => {
    const h = harness();
    h.state.settings.consented = false;
    await h.tick(0);
    h.state.settings.consented = true;
    h.state.token = '';
    await h.tick(2000);
    assert.deepEqual(h.captures, []);
    const remote = harness({ relayOrigin: 'http://127.0.0.1@example.org' });
    await remote.tick(0);
    assert.deepEqual(remote.captures, []);
    assert.deepEqual(remote.requests, []);
});

test('private runs are deduplicated, contain no title or OCR, and have their own rate limit', async () => {
    const h = harness();
    await h.tick(0, { processName: 'QQ.exe', title: 'Private conversation' });
    await h.tick(12_000);
    await h.tick(24_000);
    await h.tick(26_000, { processName: 'msedge.exe', title: 'InPrivate' });
    await h.tick(28_000, { processName: 'Discord.exe' });
    assert.equal(h.requests.length, 2);
    await h.tick(31_000);
    assert.equal(h.requests.length, 3);
    assert.deepEqual(h.captures, []);
    for (const { body } of h.requests) {
        assert.deepEqual(Object.keys(body).sort(), ['app', 'at', 'category', 'id', 'skipped', 'v']);
    }
});

test('the loopback relay receives authenticated JSON and a bounded JPEG without Origin', { timeout: 8000 }, async t => {
    const received = [];
    const server = http.createServer(async (request, response) => {
        const chunks = [];
        for await (const chunk of request) chunks.push(chunk);
        const bytes = Buffer.concat(chunks);
        received.push({ route: request.url, headers: request.headers, body: JSON.parse(bytes), length: bytes.length });
        response.writeHead(200, { 'Content-Type': 'application/json' });
        response.end(JSON.stringify({ ok: true, wantImage: request.url === '/api/observe' }));
    });
    await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
    t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
    let markFrame;
    const frameReady = new Promise(resolve => { markFrame = resolve; });
    let large = 0;
    const h = harness({
        relayOrigin: 'http://127.0.0.1:' + server.address().port, fetchImpl: globalThis.fetch,
        capture: async (_target, small) => {
            if (!small && ++large === 2) markFrame();
            return fakeImage(42);
        }
    });
    t.after(h.observe.reset);
    await h.tick(0);
    const task = h.tick(10_000);
    await flush();
    await h.tick(12_000);
    await frameReady;
    await flush();
    await h.tick(14_000);
    await task;
    assert.deepEqual(received.map(it => it.route), ['/api/observe', '/api/observe/frame']);
    for (const packet of received) {
        assert.equal(packet.headers.origin, undefined);
        assert.equal(packet.headers.authorization, 'Bearer test-token');
        assert.equal(packet.headers['content-type'], 'application/json');
    }
    assert.ok(received[0].length <= 16 * 1024);
    assert.ok(received[1].length <= 1024 * 1024);
    assert.equal(received[1].body.id, received[0].body.id);
});

test('a 10-second dwell triggers one OCR glance, a two-phase request and the looking indicator', async t => {
    const h = harness();
    t.after(h.observe.reset);
    await h.tick(0);
    await h.tick(9_999);
    assert.deepEqual(h.captures, []);
    const task = h.tick(10_000);
    await flush();
    await h.tick(12_000);
    await flush();
    assert.deepEqual(h.captures, ['large', 'large']);
    assert.equal(h.requests.length, 1);
    await h.tick(14_000);
    await task;
    assert.equal(h.requests.length, 2);
    const [record, frame] = h.requests;
    assert.ok(record.url.endsWith('/api/observe'));
    assert.equal(record.init.redirect, 'error');
    assert.deepEqual(record.init.headers, { Authorization: 'Bearer test-token', 'Content-Type': 'application/json' });
    assert.equal(record.body.tier, 'ocr');
    assert.equal(record.body.dwellSec, 12);
    assert.equal(record.body.ocr.includes('@'), false);
    assert.equal(record.body.visionAllowed, true);
    assert.ok(frame.url.endsWith('/api/observe/frame'));
    assert.equal(frame.body.id, record.body.id);
    assert.match(frame.body.image, /^data:image\/jpeg;base64,/);
    // One blink for the local glance, one for the frame sent to the model.
    assert.deepEqual(h.looking, [true, false, true]);
    await new Promise(resolve => setTimeout(resolve, 1550));
    assert.deepEqual(h.looking, [true, false, true, false]);
});

test('a short private run keeps its original timestamp through the cooldown', async () => {
    const h = harness();
    await h.tick(0, { processName: 'Discord.exe' });
    await h.tick(2000, { processName: 'msedge.exe', title: 'InPrivate' });
    await h.tick(4000, { title: 'Notes' });
    await h.tick(9_000);
    assert.equal(h.requests.length, 2);
    assert.equal(h.requests[1].body.category, 'private');
    assert.equal(h.requests[1].body.at, new Date(2000).toISOString());
});

test('switching chats preserves the in-flight category-only skip report', async () => {
    let finish;
    let signal;
    const h = harness({ fetchImpl: async (_url, request) => {
        signal = request.signal;
        return new Promise(resolve => { finish = () => resolve({ ok: true, json: async () => ({ ok: true }) }); });
    } });
    const task = h.tick(0, { processName: 'QQ.exe', title: 'First chat' });
    await flush();
    await h.tick(2000, { windowId: '321', title: 'Another chat' });
    assert.equal(signal.aborted, false);
    finish();
    await task;
    assert.deepEqual(h.captures, []);
});

test('a late confirmation cannot upload a requested frame beyond its 10 second deadline', async () => {
    const h = harness();
    await h.tick(0);
    const task = h.tick(10_000);
    await flush();
    await h.tick(12_000);
    await flush();
    await h.tick(22_000);
    await task;
    h.observe.reset();
    assert.equal(h.requests.length, 1);
    assert.deepEqual(h.looking, [true, false]);
});

test('disabling vision while OCR is pending discards the old observation', async () => {
    let release;
    const h = harness({ recognize: () => new Promise(resolve => { release = resolve; }) });
    await h.tick(0);
    const task = h.tick(10_000);
    await flush();
    await h.tick(12_000);
    await flush();
    h.state.settings.vision = false;
    release('Notes');
    await task;
    h.observe.reset();
    assert.deepEqual(h.requests, []);
    assert.deepEqual(h.looking, [true, false]);
});

test('a sensitive newly captured frame is checked again before sending', async () => {
    const h = harness({ recognize: async png => png[0] === 88 ? '余额' : 'Notes' });
    await h.tick(0);
    const task = h.tick(10_000);
    await flush();
    h.state.pixel = 88;
    await h.tick(12_000);
    await flush();
    await h.tick(14_000);
    await task;
    h.observe.reset();
    assert.equal(h.requests.length, 1);
    assert.equal(h.requests[0].body.visionAllowed, true);
    assert.deepEqual(h.looking, [true, false]);
});

test('a password field gaining focus cancels a captured frame awaiting confirmation', async () => {
    const h = harness();
    await h.tick(0);
    const task = h.tick(10_000);
    await flush();
    await h.tick(12_000);
    await flush();
    assert.deepEqual(h.captures, ['large', 'large']);
    await h.tick(14_000, { isPassword: true });
    await task;
    h.observe.reset();
    // The frame is dropped; the password field is logged as a category-only skip instead.
    assert.deepEqual(h.requests.map(request => request.url.split('/').at(-1)), ['observe', 'observe']);
    assert.equal(h.requests[1].body.skipped, '密码输入框');
    assert.deepEqual(h.looking, [true, false]);
});

test('after the first glance, L1 thumbnails run once a minute and a big change triggers the next report', async () => {
    const h = harness({ recognize: async () => null });
    h.state.settings.vision = false;
    await h.tick(0);
    const first = h.tick(10_000);
    await flush();
    await h.tick(12_000);
    await first;
    assert.deepEqual(h.captures, ['large']);
    await h.tick(71_999);
    assert.deepEqual(h.captures, ['large']);
    h.state.pixel = 200;
    const second = h.tick(72_000);
    await flush();
    await h.tick(74_000);
    await second;
    h.observe.reset();
    assert.deepEqual(h.captures, ['large', 'small', 'large']);
    assert.equal(h.requests.length, 2);
    assert.equal(h.requests[1].body.tier, 'diff');
    assert.equal(h.requests[1].body.change, 1);
});

test('title changes in the same window keep the observation going and report the latest title', async () => {
    const h = harness({ recognize: async () => null });
    h.state.settings.vision = false;
    await h.tick(0);
    await h.tick(4_000, { title: 'Notes (1)' });
    const task = h.tick(10_000, { title: 'Notes (2)' });
    await flush();
    await h.tick(12_000, { title: 'Notes (3)' });
    await task;
    h.observe.reset();
    assert.equal(h.requests.length, 1);
    assert.equal(h.requests[0].body.title, 'Notes (3)');
    assert.deepEqual(h.captures, ['large']);
});

test('her own window is ignored without a log entry or restarting the dwell', async () => {
    const h = harness({ recognize: async () => null });
    h.state.settings.vision = false;
    await h.tick(0);
    await h.tick(6_000, { processId: process.pid });
    await h.tick(8_000, { processId: 9001 });
    const task = h.tick(10_000);
    await flush();
    await h.tick(12_000);
    await task;
    h.observe.reset();
    assert.equal(h.requests.length, 1);
    assert.equal(h.requests[0].body.skipped, undefined);
    assert.equal(h.requests[0].body.dwellSec, 12);
});

test('fullscreen windows get window-level reports without any screen copy or frame', async () => {
    const h = harness();
    await h.tick(0, { fullscreen: true });
    await h.tick(10_000);
    assert.deepEqual(h.captures, []);
    assert.equal(h.requests.length, 1);
    assert.equal(h.requests[0].body.tier, 'window');
    assert.equal(h.requests[0].body.quiet.fullscreen, true);
    assert.equal(h.requests[0].body.visionAllowed, false);
});

test('a password field found by the worker becomes a category-only skip and backs off', async () => {
    let captures = 0;
    const h = harness({ capture: async () => { captures++; return { password: true }; } });
    await h.tick(0);
    await h.tick(10_000);
    assert.equal(h.requests.length, 0);
    await h.tick(12_000);
    assert.equal(h.requests.length, 1);
    assert.equal(h.requests[0].body.skipped, '密码输入框');
    assert.deepEqual(Object.keys(h.requests[0].body).sort(), ['app', 'at', 'category', 'id', 'skipped', 'v']);
    for (let at = 14_000; at < 30_000; at += 2000) await h.tick(at);
    assert.equal(captures, 1);
});
