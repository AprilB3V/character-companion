import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import http from 'node:http';
import test from 'node:test';
import { setImmediate as flush } from 'node:timers/promises';
import captureTools from '../observe/capture.cjs';
import pipeline from '../observe/pipeline.cjs';
import settingsTools from '../observe/settings.cjs';

const { createCapture, difference, grayscale, encodeJpeg } = captureTools;
const { createObservePipeline } = pipeline;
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

test('requests ID-only enumeration on multiple screens and uses the matched physical rectangle', async () => {
    const options = [];
    const regions = [];
    const screen = {
        screenToDipPoint: p => ({ x: p.x / 1.5, y: p.y / 1.5 }),
        getDisplayNearestPoint: p => ({ id: p.x < 0 ? 8 : 2, bounds: {} }),
        dipToScreenRect: () => ({ x: -1920, y: 0, width: 1920, height: 1080 }),
        getAllDisplays: () => [{ id: 2 }, { id: 8 }]
    };
    const target = { monitor, windowId: '123', titleHash: 'a'.repeat(64) };
    const signal = new AbortController().signal;
    const image = fakeImage();
    const desktopCapturer = { async getSources(opt) {
        options.push(opt);
        return [{ display_id: '2' }, { display_id: '8' }];
    } };
    const capture = createCapture({
        screen, desktopCapturer, nativeImage: { createFromBuffer: () => image },
        captureMonitor: async (...args) => { regions.push(args); return Buffer.from([1]); }
    });
    assert.equal(await capture(target, false, signal), image);
    assert.deepEqual(options[0].thumbnailSize, { width: 0, height: 0 });
    assert.deepEqual(regions[0], [target, { width: 1280, height: 720 }, signal]);
    assert.equal(await capture(target, true, signal), image);
    assert.deepEqual(regions[1], [target, { width: 64, height: 36 }, signal]);
    desktopCapturer.getSources = async () => [{ display_id: '2' }];
    assert.equal(await capture(target, true, signal), null);
    assert.equal(regions.length, 2);
});

test('only single-screen L1 uses Electron pixels; single-screen OCR and L3 check the raw title digest', async () => {
    const targetCalls = [];
    const requestedSizes = [];
    const image = fakeImage(10);
    const monitorCapture = createCapture({
        screen: {
            screenToDipPoint: p => p, getDisplayNearestPoint: () => ({ id: 8, bounds: {} }),
            dipToScreenRect: () => ({ x: -1920, y: 0, width: 1920, height: 1080 }), getAllDisplays: () => [{ id: 8 }]
        },
        desktopCapturer: { async getSources(options) {
            requestedSizes.push(options.thumbnailSize);
            return [{ display_id: '8', thumbnail: image }];
        } },
        nativeImage: { createFromBuffer: () => image },
        captureMonitor: async target => { targetCalls.push(target); return Buffer.from([10]); }
    });
    const title = '草稿 editor@example.org';
    const h = harness({ capture: monitorCapture });
    await h.tick(0, { title });
    const task = h.tick(20_000);
    await flush();
    await h.tick(22_000);
    await flush();
    await h.tick(24_000);
    await task;
    h.observe.reset();
    assert.deepEqual(requestedSizes, [{ width: 64, height: 36 }, { width: 0, height: 0 }, { width: 0, height: 0 }]);
    const expected = { windowId: '123', monitor, titleHash: createHash('sha256').update(title).digest('hex') };
    assert.deepEqual(targetCalls, [expected, expected]);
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

test('private runs are deduplicated, contain no title or OCR, and share the report rate limit', async () => {
    const h = harness();
    await h.tick(0, { processName: 'QQ.exe', title: 'Private conversation' });
    await h.tick(12_000);
    await h.tick(24_000);
    await h.tick(26_000, { processName: 'msedge.exe', title: 'InPrivate' });
    await h.tick(28_000, { processName: 'Discord.exe' });
    assert.equal(h.requests.length, 2);
    await h.tick(46_000);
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
    const task = h.tick(20_000);
    await flush();
    await h.tick(22_000);
    await frameReady;
    await flush();
    await h.tick(24_000);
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

test('dwell triggers local OCR, a two-phase request and the looking indicator', async t => {
    const h = harness();
    t.after(h.observe.reset);
    await h.tick(0);
    await h.tick(19_999);
    assert.deepEqual(h.captures, ['small']);
    const task = h.tick(20_000);
    await flush();
    await h.tick(22_000);
    await flush();
    assert.deepEqual(h.captures, ['small', 'large', 'large']);
    assert.equal(h.requests.length, 1);
    await h.tick(24_000);
    await task;
    assert.equal(h.requests.length, 2);
    const [record, frame] = h.requests;
    assert.ok(record.url.endsWith('/api/observe'));
    assert.equal(record.init.redirect, 'error');
    assert.deepEqual(record.init.headers, { Authorization: 'Bearer test-token', 'Content-Type': 'application/json' });
    assert.equal(record.body.tier, 'ocr');
    assert.equal(record.body.dwellSec, 22);
    assert.equal(record.body.ocr.includes('@'), false);
    assert.equal(record.body.visionAllowed, true);
    assert.ok(frame.url.endsWith('/api/observe/frame'));
    assert.equal(frame.body.id, record.body.id);
    assert.match(frame.body.image, /^data:image\/jpeg;base64,/);
    assert.deepEqual(h.looking, [true]);
    await new Promise(resolve => setTimeout(resolve, 1550));
    assert.deepEqual(h.looking, [true, false]);
});

test('a short private run keeps its original timestamp through the cooldown', async () => {
    const h = harness();
    await h.tick(0, { processName: 'Discord.exe' });
    await h.tick(2000, { processName: 'msedge.exe', title: 'InPrivate' });
    await h.tick(4000, { title: 'Notes' });
    await h.tick(20_000);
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
    const task = h.tick(20_000);
    await flush();
    await h.tick(22_000);
    await flush();
    await h.tick(32_000);
    await task;
    assert.equal(h.requests.length, 1);
    assert.deepEqual(h.looking, []);
});

test('disabling vision while OCR is pending discards the old observation', async () => {
    let release;
    const h = harness({ recognize: () => new Promise(resolve => { release = resolve; }) });
    await h.tick(0);
    const task = h.tick(20_000);
    await flush();
    await h.tick(22_000);
    await flush();
    h.state.settings.vision = false;
    release('Notes');
    await task;
    assert.deepEqual(h.requests, []);
    assert.deepEqual(h.looking, []);
});

test('a sensitive newly captured frame is checked again before sending', async () => {
    const h = harness({ recognize: async png => png[0] === 88 ? '余额' : 'Notes' });
    await h.tick(0);
    const task = h.tick(20_000);
    await flush();
    h.state.pixel = 88;
    await h.tick(22_000);
    await flush();
    await h.tick(24_000);
    await task;
    assert.equal(h.requests.length, 1);
    assert.equal(h.requests[0].body.visionAllowed, true);
    assert.deepEqual(h.looking, []);
});

test('a password field gaining focus cancels a captured frame awaiting confirmation', async () => {
    const h = harness();
    await h.tick(0);
    const task = h.tick(20_000);
    await flush();
    await h.tick(22_000);
    await flush();
    assert.deepEqual(h.captures, ['small', 'large', 'large']);
    await h.tick(24_000, { isPassword: true });
    await task;
    assert.equal(h.requests.length, 1);
    assert.deepEqual(h.looking, []);
});

test('same-app L0 changes trigger L1, with a 60-second heartbeat and a 20-second report throttle', async () => {
    const h = harness({ recognize: async () => null });
    h.state.settings.vision = false;
    await h.tick(0);
    h.state.pixel = 200;
    const first = h.tick(5000, { title: 'Other notes' });
    await flush();
    await h.tick(7000);
    await first;
    assert.equal(h.requests[0].body.tier, 'diff');
    assert.equal(h.requests[0].body.change, 1);
    h.state.pixel = 12;
    await h.tick(10_000, { title: 'Updated notes' });
    await h.tick(26_999);
    assert.equal(h.requests.length, 1);
    const second = h.tick(27_000);
    await flush();
    await h.tick(29_000);
    await second;
    assert.equal(h.requests.length, 2);
    await h.tick(69_999);
    assert.deepEqual(h.captures, ['small', 'small', 'large', 'small', 'large']);
    await h.tick(70_000);
    assert.equal(h.captures.at(-1), 'small');
});
