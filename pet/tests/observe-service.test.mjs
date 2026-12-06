import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setImmediate as nextTurn, setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { createObserver } from '../observe-relay/service.mjs';

const SPOKEN = { silent: false, reply: '那份文档写得怎么样？' };
const QUIET = { fullscreen: false, meeting: false, game: false };

// A single gray JPEG pixel generated from constant quantization and Huffman tables.
function pixel() {
    const jpeg = Buffer.from([
        0xff, 0xd8, 0xff, 0xdb, 0, 67, 0, ...Array(64).fill(1),
        0xff, 0xc0, 0, 11, 8, 0, 1, 0, 1, 1, 1, 0x11, 0,
        0xff, 0xc4, 0, 38, 0, 1, ...Array(15).fill(0), 0, 0x10, 1, ...Array(15).fill(0), 0,
        0xff, 0xda, 0, 8, 1, 1, 0, 0, 63, 0, 0x3f, 0xff, 0xd9,
    ]);
    return 'data:image/jpeg;base64,' + jpeg.toString('base64');
}

async function fixture(t) {
    const dataDir = await mkdtemp(path.join(tmpdir(), 'jingjing-observe-service-'));
    const events = [], history = [], calls = [];
    let time = new Date(2026, 11, 6, 12).getTime();
    const caps = { think: true, vision: true };
    const options = {
        dataDir, now: () => time, random: () => 0.5,
        conversations: { list: () => history, save: row => history.push(row) },
        capabilities: async () => caps,
        think: (input, signal) => {
            const completion = Promise.withResolvers();
            calls.push({ input, signal, completion });
            return completion.promise;
        },
        publish: event => events.push(event),
    };
    let observer = createObserver(options);
    t.after(async () => {
        observer.close();
        await rm(dataDir, { recursive: true, force: true });
    });
    return {
        events, history, calls, caps,
        async settings(patch = {}) {
            const policy = { enabled: true, consented: true, vision: true, ...patch };
            await writeFile(path.join(dataDir, 'observe-settings.json'), JSON.stringify(policy));
        },
        get api() { return observer; },
        advance(ms) { time += ms; },
        restart() { observer.close(); observer = createObserver(options); },
        row(patch = {}) {
            return {
                v: 1, id: randomUUID(), at: new Date(time).toISOString(), app: 'Code.exe',
                category: 'coding', title: '设计文档.md', tier: 'ocr', ocr: '草稿',
                change: 0.4, dwellSec: 40, quiet: { ...QUIET }, visionAllowed: true, ...patch,
            };
        },
        async finish(index, result) {
            calls[index].completion.resolve(result);
            await nextTurn();
            // Queue a harmless read through the service after its model completion.
            await assert.rejects(observer.feedback(randomUUID(), 'ok'), { status: 404 });
        },
    };
}

test('a frame needs its matching unexpired ticket and duplicate frames cannot spend another image call', async t => {
    const fx = await fixture(t);
    const row = fx.row();
    const frame = { v: 1, id: row.id, image: pixel() };
    await assert.rejects(fx.api.frame(frame), { status: 409 });
    assert.equal((await fx.api.observe(row)).wantImage, true);
    assert.equal((await fx.api.observe(row)).wantImage, true);
    await assert.rejects(fx.api.frame({ ...frame, id: randomUUID() }), { status: 409 });
    await assert.rejects(fx.api.frame({ ...frame, image: 'broken' }), { status: 400 });
    fx.advance(10_001);
    await assert.rejects(fx.api.frame(frame), { status: 409 });
    assert.equal(fx.calls.length, 0);
    const next = fx.row();
    assert.equal((await fx.api.observe(next)).wantImage, true);
    const valid = { ...frame, id: next.id };
    const responses = await Promise.allSettled([fx.api.frame(valid), fx.api.frame(valid)]);
    assert.equal(responses.filter(result => result.status === 'fulfilled').length, 1);
    assert.equal(responses.find(result => result.status === 'rejected').reason.status, 409);
    assert.equal(fx.calls.length, 1);
    assert.equal(fx.calls[0].input.image, valid.image);
    assert.equal((await fx.api.observe(next)).wantImage, false);
    await fx.finish(0, { silent: true, description: '在画草图' });
    const logged = await fx.api.store.get(next.id);
    assert.equal(logged.summary, '在画草图');
    assert.equal(logged.tier, 'vision');
    assert.equal((await fx.api.store.loadBudget()).dailyImages, 1);
    assert.equal(fx.events.length, 0);
});

test('an unfulfilled image ticket falls back to text without spending the image allowance', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const fx = await fixture(t);
    assert.equal((await fx.api.observe(fx.row())).wantImage, true);
    fx.advance(10_001);
    t.mock.timers.tick(10_001);
    await assert.rejects(fx.api.feedback(randomUUID(), 'ok'), { status: 404 });
    assert.equal(fx.calls.length, 1);
    assert.equal(fx.calls[0].input.image, undefined);
    await fx.finish(0, { silent: true });
    const state = await fx.api.store.loadBudget();
    assert.deepEqual([state.dailyThinks, state.dailyImages], [1, 0]);
});

test('quiet observations and user chat cancel outstanding frame tickets before any image call', async t => {
    const fx = await fixture(t);
    const first = fx.row();
    await fx.api.observe(first);
    const quiet = fx.row({ quiet: { ...QUIET, meeting: true } });
    assert.equal((await fx.api.observe(quiet)).wantImage, false);
    await assert.rejects(fx.api.frame({ v: 1, id: first.id, image: pixel() }), { status: 409 });
    const second = fx.row();
    assert.equal((await fx.api.observe(second)).wantImage, true);
    fx.api.chatStarted();
    await assert.rejects(fx.api.frame({ v: 1, id: second.id, image: pixel() }), { status: 409 });
    assert.equal((await fx.api.observe(fx.row())).wantImage, false);
    fx.api.chatFinished();
    fx.advance(119_999);
    assert.equal((await fx.api.observe(fx.row())).wantImage, false);
    fx.advance(1);
    assert.equal((await fx.api.observe(fx.row())).wantImage, true);
    assert.equal(fx.calls.length, 0);
});

test('concurrent posts and replays call the thinker just once, and chat during the call suppresses its late reply', async t => {
    const fx = await fixture(t);
    const first = fx.row({ visionAllowed: false });
    const second = fx.row({ visionAllowed: false });
    await Promise.all([fx.api.observe(first), fx.api.observe(first), fx.api.observe(second)]);
    assert.equal((await fx.api.store.list()).length, 2);
    assert.equal(fx.calls.length, 1);
    assert.equal((await fx.api.store.loadBudget()).dailyThinks, 1);
    fx.api.chatStarted();
    fx.api.chatFinished();
    await fx.finish(0, SPOKEN);
    assert.equal(fx.events.length, 0);
    assert.equal(fx.history.length, 0);
    assert.equal((await fx.api.store.get(first.id)).decision, 'silent');
});

test('chat starting while the relay saves a reservation cancels transmission of the accepted frame', async t => {
    const fx = await fixture(t);
    const row = fx.row();
    assert.equal((await fx.api.observe(row)).wantImage, true);
    const entered = Promise.withResolvers();
    const resume = Promise.withResolvers();
    const save = fx.api.store.saveBudget.bind(fx.api.store);
    fx.api.store.saveBudget = async state => {
        entered.resolve();
        await resume.promise;
        return save(state);
    };
    const sending = fx.api.frame({ v: 1, id: row.id, image: pixel() });
    await entered.promise;
    fx.api.chatStarted();
    fx.api.chatFinished();
    resume.resolve();
    await Promise.allSettled([sending]);
    assert.equal(fx.calls.length, 0);
});

test('deleting in-flight observation then reusing the id cannot resurrect the deleted model reply', async t => {
    const fx = await fixture(t);
    const row = fx.row({ visionAllowed: false });
    await fx.api.observe(row);
    assert.equal((await fx.api.remove({ id: row.id })).removed, 1);
    assert.equal(await fx.api.store.get(row.id), null);
    await fx.api.observe({ ...row, title: '另一份设计.md' });
    await fx.finish(0, SPOKEN);
    assert.equal(fx.events.length, 0);
    assert.equal(fx.history.length, 0);
    assert.equal((await fx.api.store.get(row.id))?.utterance ?? null, null);
});

test('a chat beginning after model completion but before publishing keeps the turn silent', async t => {
    const fx = await fixture(t);
    const row = fx.row({ visionAllowed: false });
    await fx.api.observe(row);
    const entered = Promise.withResolvers();
    const resume = Promise.withResolvers();
    const save = fx.api.store.saveBudget.bind(fx.api.store);
    fx.api.store.saveBudget = async state => {
        if (state.dailySpoken > 0) {
            entered.resolve();
            await resume.promise;
        }
        return save(state);
    };
    const finished = fx.finish(0, SPOKEN);
    await entered.promise;
    fx.api.chatStarted();
    resume.resolve();
    await finished;
    assert.equal(fx.events.length, 0);
    assert.equal(fx.history.length, 0);
    assert.equal((await fx.api.store.get(row.id)).decision, 'silent');
    assert.equal((await fx.api.store.loadBudget()).dailySpoken, 0);
    fx.api.chatFinished();
});

test('a reopened relay settles ignored feedback once and a later click replaces it without compounding', async t => {
    const fx = await fixture(t);
    const row = fx.row({ visionAllowed: false });
    await fx.api.observe(row);
    await fx.finish(0, SPOKEN);
    assert.deepEqual(fx.events.map(event => event.type), ['start', 'end']);
    fx.advance(60_000);
    fx.restart();
    const deadline = performance.now() + 4_000;
    while ((await fx.api.store.get(row.id)).feedback !== 'ignored' && performance.now() < deadline) await delay(10);
    assert.equal((await fx.api.store.loadBudget()).intervalMin, 24);
    await Promise.all([fx.api.feedback(row.id, 'ok'), fx.api.feedback(row.id, 'ok')]);
    assert.equal((await fx.api.store.loadBudget()).intervalMin, 16);
    assert.equal((await fx.api.store.get(row.id)).feedback, 'ok');
});

test('only the first look of a session asks the host to let her speak', async t => {
    const fx = await fixture(t);
    assert.equal((await fx.api.observe(fx.row({ visionAllowed: false }))).wantImage, false);
    await nextTurn();
    assert.equal(fx.calls[0].input.first, true);
    await fx.finish(0, { silent: true });
    fx.advance(6 * 60_000);
    await fx.api.observe(fx.row({ visionAllowed: false }));
    await nextTurn();
    assert.equal(fx.calls.length, 2);
    assert.equal(fx.calls[1].input.first, undefined);
    await fx.finish(1, { silent: true });
});

test('chat turns get the screen state and only recent looks', async t => {
    const fx = await fixture(t);
    assert.deepEqual(await fx.api.screenContext(false), { on: false, recent: [] });
    assert.deepEqual(await fx.api.screenContext(true), { on: true, recent: [] });
    await fx.api.observe(fx.row({ title: '旧文档.md', ocr: null }));
    fx.advance(16 * 60_000);
    await fx.api.observe(fx.row({ app: 'chrome.exe', category: 'browsing', title: '闲鱼 - Google Chrome', ocr: '闲 鱼 搜 索' }));
    await fx.api.observe(fx.row({ app: 'QQ.exe', category: 'chat', title: 'private', ocr: 'private', skipped: '聊天软件' }));
    const context = await fx.api.screenContext(true);
    assert.equal(context.on, true);
    assert.equal(context.recent.length, 2);
    assert.match(context.recent[0], /^\d\d:\d\d （聊天软件，没有看）$/u);
    assert.match(context.recent[1], /^\d\d:\d\d 主人在 Chrome 里.*：闲鱼；窗口上的字：闲鱼搜索$/u);
    assert.ok(!JSON.stringify(context).includes('旧文档') && !JSON.stringify(context).includes('private'));
});

test('OCR noise does not count as text when deciding whether to look at the frame', async t => {
    const wordy = await fixture(t);
    assert.equal((await wordy.api.observe(wordy.row({ ocr: '设计文档修改草稿'.repeat(6) }))).wantImage, false);
    const noisy = await fixture(t);
    assert.equal((await noisy.api.observe(noisy.row({ ocr: 'x ◎ 9 Q · 1 | '.repeat(12) }))).wantImage, true);
});

test('offering a look requires consent, vision, an active policy and the host capability', async t => {
    const fx = await fixture(t);
    for (const policy of [{ enabled: false }, { consented: false }, { vision: false }, { pausedUntil: 'forever' }]) {
        await fx.settings(policy);
        assert.equal(await fx.api.canLook(), false);
    }
    await fx.settings({ pausedUntil: 0 });
    assert.equal(await fx.api.canLook(), true);
    fx.caps.vision = false;
    assert.equal(await fx.api.canLook(), false);
});

test('requested frames are correlated with the chat and leave only text in the journal', async t => {
    const fx = await fixture(t);
    await fx.settings();
    fx.api.chatStarted();
    fx.caps.think = false;
    const requested = Promise.withResolvers();
    fx.api.subscribeRequests(({ ticket }) => requested.resolve(ticket));
    const result = fx.api.requestLook();
    const row = fx.row({ requested: await requested.promise, ocr: '设计文档'.repeat(25) });
    assert.equal((await fx.api.observe(row)).wantImage, true);
    assert.equal((await fx.api.observe(row)).wantImage, true);
    await assert.rejects(fx.api.frame({ v: 1, id: randomUUID(), image: pixel() }), { status: 409 });
    const payload = { v: 1, id: row.id, image: pixel() };
    await fx.api.frame(payload);
    await assert.rejects(fx.api.frame(payload), { status: 409 });
    const outcome = await result;
    assert.equal(outcome.image, pixel());
    assert.match(outcome.summary, /设计文档/);
    const logged = await fx.api.store.get(row.id);
    assert.equal(logged.requested, row.requested);
    assert.equal(logged.tier, 'vision');
    assert.equal(logged.sentToModel, true);
    assert.doesNotMatch(JSON.stringify(logged), /base64/);
    const state = await fx.api.store.loadBudget();
    assert.deepEqual([state.dailyImages, state.dailyThinks, state.dailySpoken, state.requestedLooks.length], [0, 0, 0, 1]);
    assert.equal(fx.calls.length, 0);
    fx.api.chatFinished();
});

test('requested text, private windows and a revoked frame each settle the matching look', async t => {
    const fx = await fixture(t);
    await fx.settings();
    for (const mode of ['text', 'private', 'revoked']) {
        const issued = Promise.withResolvers();
        const unsubscribe = fx.api.subscribeRequests(({ ticket }) => issued.resolve(ticket));
        const result = fx.api.requestLook();
        const row = fx.row({ requested: await issued.promise, visionAllowed: mode === 'revoked' });
        const skipped = { ...row, category: 'private', skipped: '密码框' };
        if (mode === 'text') {
            assert.equal((await fx.api.observe(row)).wantImage, false);
            assert.deepEqual(await result, { summary: (await fx.api.store.get(row.id)).summary });
        } else {
            if (mode === 'revoked') assert.equal((await fx.api.observe(row)).wantImage, true);
            assert.equal((await fx.api.observe(skipped)).wantImage, false);
            assert.deepEqual(await result, { skipped: '密码框' });
            assert.equal((await fx.api.store.get(row.id)).title, null);
            await assert.rejects(fx.api.frame({ v: 1, id: row.id, image: pixel() }), { status: 409 });
        }
        unsubscribe();
    }
    assert.equal(fx.calls.length, 0);
});

test('a look times out after eight seconds and aborting invalidates its request immediately', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const fx = await fixture(t);
    await fx.settings();
    for (const mode of ['timeout', 'abort']) {
        const sent = Promise.withResolvers();
        const unsubscribe = fx.api.subscribeRequests(({ ticket }) => sent.resolve(ticket));
        const controller = new AbortController();
        const result = fx.api.requestLook(controller.signal);
        const row = fx.row({ requested: await sent.promise });
        assert.equal((await fx.api.observe(row)).wantImage, true);
        if (mode === 'timeout') t.mock.timers.tick(8000);
        else controller.abort();
        assert.deepEqual(await result, { skipped: mode === 'timeout' ? '等待屏幕观察超时' : '请求已取消' });
        await assert.rejects(fx.api.frame({ v: 1, id: row.id, image: pixel() }), { status: 409 });
        unsubscribe();
    }
});

test('hotkeys speak even during chat, including OCR-only looks, without consuming the interruption budget', async t => {
    const fx = await fixture(t);
    await fx.settings({ vision: false });
    fx.api.chatStarted();
    const row = fx.row({ requested: 'hotkey', visionAllowed: false });
    assert.equal((await fx.api.observe(row)).wantImage, false);
    assert.equal(fx.calls[0].input.first, true);
    assert.equal(fx.calls[0].input.requested, 'hotkey');
    assert.equal(fx.calls[0].input.image, undefined);
    await fx.finish(0, SPOKEN);
    assert.equal(fx.history.length, 1);
    assert.deepEqual(fx.events.map(e => e.type), ['start', 'end']);
    await fx.api.feedback(row.id, 'hush');
    const before = await fx.api.store.loadBudget();
    assert.deepEqual([before.dailyImages, before.dailyThinks, before.dailySpoken, before.intervalMin], [0, 0, 0, 20]);
    await fx.settings();
    const withFrame = fx.row({ requested: 'hotkey' });
    assert.equal((await fx.api.observe(withFrame)).wantImage, true);
    await fx.api.frame({ v: 1, id: withFrame.id, image: pixel() });
    assert.equal(fx.calls[1].input.first, true);
    assert.equal(fx.calls[1].input.image, pixel());
    await fx.finish(1, SPOKEN);
    assert.equal(fx.history.length, 2);
    fx.api.chatFinished();
});

test('the rolling hourly limit survives restart, excludes replays and includes hotkeys', async t => {
    const fx = await fixture(t);
    await fx.settings();
    for (let index = 0; index < 20; index++) {
        const issued = Promise.withResolvers();
        const unsubscribe = fx.api.subscribeRequests(({ ticket }) => issued.resolve(ticket));
        const result = fx.api.requestLook();
        const row = fx.row({ requested: await issued.promise, visionAllowed: false });
        await fx.api.observe(row);
        await fx.api.observe(row);
        assert.ok((await result).summary);
        unsubscribe();
    }
    assert.equal(await fx.api.canLook(), false);
    fx.restart();
    assert.equal(await fx.api.canLook(), false);
    const over = fx.row({ requested: 'hotkey' });
    assert.equal((await fx.api.observe(over)).wantImage, false);
    assert.equal(fx.calls.length, 1);
    assert.equal(fx.calls[0].input.first, true);
    assert.match(fx.calls[0].input.text, /每小时主动看上限/);
    assert.equal(fx.calls[0].input.image, undefined);
    assert.equal((await fx.api.store.get(over.id)).title, null);
    await fx.finish(0, SPOKEN);
    fx.advance(60 * 60_000);
    assert.equal(await fx.api.canLook(), true);
});

test('requested identifiers must be short plain text on normal and skipped observations', async t => {
    const fx = await fixture(t);
    for (const requested of [null, '', 'a'.repeat(65), 'data:image/jpeg;base64,x', false]) {
        for (const patch of [{}, { skipped: '在聊天' }]) {
            assert.throws(() => fx.api.observe(fx.row({ requested, ...patch })), { status: 400 });
        }
    }
    await fx.api.observe(fx.row({ requested: 't'.repeat(64), skipped: '在聊天' }));
});

test('a privacy skip during frame delivery removes its text and prevents a late image handoff', async t => {
    const fx = await fixture(t);
    await fx.settings();
    const sent = Promise.withResolvers();
    fx.api.subscribeRequests(({ ticket }) => sent.resolve(ticket));
    const result = fx.api.requestLook();
    const row = fx.row({ requested: await sent.promise });
    assert.equal((await fx.api.observe(row)).wantImage, true);
    const entered = Promise.withResolvers();
    const resume = Promise.withResolvers();
    const update = fx.api.store.update.bind(fx.api.store);
    fx.api.store.update = async (id, patch) => {
        if (patch.sentToModel) {
            entered.resolve();
            await resume.promise;
        }
        return update(id, patch);
    };
    const delivering = fx.api.frame({ v: 1, id: row.id, image: pixel() });
    await entered.promise;
    const skip = fx.api.observe({ ...row, skipped: '聊天软件', category: 'chat' });
    assert.deepEqual(await result, { skipped: '聊天软件' });
    resume.resolve();
    await Promise.all([delivering, skip]);
    const log = await fx.api.store.get(row.id);
    assert.deepEqual([log.title, log.app, log.sentToModel, log.requested], [null, null, false, row.requested]);
    assert.doesNotMatch(JSON.stringify(log), /设计文档|base64/);
    assert.equal(fx.calls.length, 0);
});

test('a skipped hotkey reports its safe reason exactly once', async t => {
    const fx = await fixture(t);
    await fx.settings();
    const row = fx.row({ requested: 'hotkey' });
    assert.equal((await fx.api.observe(row)).wantImage, true);
    const skip = { ...row, category: 'private', skipped: '密码框' };
    assert.equal((await fx.api.observe(skip)).wantImage, false);
    await fx.api.observe(skip);
    assert.equal(fx.calls.length, 1);
    assert.match(fx.calls[0].input.text, /密码框/);
    assert.equal(fx.calls[0].input.image, undefined);
    assert.equal(fx.calls[0].input.first, true);
    await fx.finish(0, SPOKEN);
    assert.equal(fx.history.length, 1);
    assert.equal((await fx.api.store.get(row.id)).title, null);
});

test('hotkeys recheck consent and image permission immediately before host delivery', async t => {
    for (const policy of [{ vision: false }, { consented: false }]) {
        const fx = await fixture(t);
        await fx.settings();
        const row = fx.row({ requested: 'hotkey' });
        assert.equal((await fx.api.observe(row)).wantImage, true);
        const original = fx.api.store.update.bind(fx.api.store);
        fx.api.store.update = async (id, patch) => {
            if (patch.sentToModel) await fx.settings(policy);
            return original(id, patch);
        };
        await fx.api.frame({ v: 1, id: row.id, image: pixel() });
        const logged = await fx.api.store.get(row.id);
        assert.equal(logged.tier, 'ocr');
        if (policy.vision === false) {
            assert.equal(fx.calls.length, 1);
            assert.equal(fx.calls[0].input.image, undefined);
            assert.equal(logged.sentToModel, true);
            await fx.finish(0, SPOKEN);
        } else {
            assert.equal(fx.calls.length, 0);
            assert.equal(logged.sentToModel, false);
        }
    }
});

test('a disconnected shell cancels its own tickets and pausing suppresses a late hotkey reply', async t => {
    const fx = await fixture(t);
    await fx.settings();
    const older = fx.api.subscribeRequests(() => assert.fail('only one active shell should receive a ticket'));
    const issued = Promise.withResolvers();
    const newer = fx.api.subscribeRequests(({ ticket }) => issued.resolve(ticket));
    const result = fx.api.requestLook();
    await issued.promise;
    newer();
    assert.deepEqual(await result, { skipped: '观察窗口已断开' });
    const row = fx.row({ requested: 'hotkey', visionAllowed: false });
    await fx.api.observe(row);
    await fx.settings({ pausedUntil: 'forever' });
    older();
    assert.equal(fx.calls[0].signal.aborted, true);
    await fx.finish(0, SPOKEN);
    assert.equal(fx.events.length, 0);
    assert.equal((await fx.api.store.get(row.id)).decision, 'silent');
});
