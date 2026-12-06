import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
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
    const options = {
        dataDir, now: () => time, random: () => 0.5,
        conversations: { list: () => history, save: row => history.push(row) },
        capabilities: async () => ({ think: true, vision: true }),
        think: input => {
            const completion = Promise.withResolvers();
            calls.push({ input, completion });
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
        events, history, calls,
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
