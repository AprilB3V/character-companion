import test from 'node:test';
import assert from 'node:assert/strict';
import { appendFile, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { ObservationStore } from '../observe-relay/store.mjs';

const date = (day, hour = 12) => new Date(2026, 11, day, hour).getTime();

function seededRandom(seed) {
    return () => {
        seed = (1664525 * seed + 1013904223) >>> 0;
        return seed / 2 ** 32;
    };
}

async function fixture(t, seed = 7) {
    const dataDir = await mkdtemp(path.join(tmpdir(), 'jingjing-observations-'));
    t.after(() => rm(dataDir, { recursive: true, force: true }));
    let clock = date(1);
    const options = { dataDir, now: () => clock, random: seededRandom(seed) };
    const store = new ObservationStore(options);
    return {
        store, dir: path.join(dataDir, 'observations'), reopen: () => new ObservationStore(options),
        setClock: value => { clock = value; },
        append: (id, overrides) => store.append({
            id, at: new Date(clock).toISOString(), app: 'Code.exe', category: 'coding',
            title: '设计文档.md', tier: 'ocr', ocr: '修改草稿', dwellSec: 30, change: 0.5, ...overrides,
        }),
    };
}

test('daily journal stores only allowed fields, orders by time and updates one observation in place', async t => {
    const fx = await fixture(t);
    const image = 'data:' + 'image/jpeg;base64,PRIVATEFRAME';
    const first = await fx.append('first', { image });
    assert.match(first.summary, /设计文档.*修改草稿/);
    fx.setClock(date(1, 13));
    const second = await fx.append('second', { title: image, ocr: image, image });
    assert.equal(second.title, null);
    assert.equal(await fx.append('second').then(row => row.title), null);
    await Promise.all([
        fx.store.update('first', { summary: '正在整理手绘草图', tier: 'vision' }),
        fx.store.update('first', { sentToModel: true, decision: 'spoke', utterance: '那幅画怎么样？' }),
        fx.store.update('second', { summary: image, utterance: image }),
    ]);
    await appendFile(path.join(fx.dir, '2026-12-01.jsonl'), '{"v":');
    const rows = await fx.reopen().list('2026-12-01');
    assert.deepEqual(rows.map(row => row.id), ['second', 'first']);
    assert.equal(rows[1].tier, 'vision');
    assert.equal(rows[1].decision, 'spoke');
    assert.equal(rows[1].sentToModel, true);
    assert.equal(rows[0].utterance, null);
    const disk = await readFile(path.join(fx.dir, '2026-12-01.jsonl'), 'utf8');
    assert.equal(disk.trim().split('\n').length, 2);
    assert.doesNotMatch(disk, /PRIVATEFRAME|"image":|"ocr":/);
});

test('skipped scenes retain only their safe reason, never become dreams or interests', async t => {
    const fx = await fixture(t);
    const skipped = await fx.append('private', { category: 'chat', app: 'QQ.exe', title: 'private title', ocr: 'private text', skipped: '聊天软件' });
    assert.equal(skipped.summary, '在聊天');
    assert.equal(skipped.title, null);
    assert.equal(skipped.app, null);
    assert.equal((await fx.store.update('private', { utterance: 'unexpected' })).utterance, null);
    assert.deepEqual(await fx.store.interests(), []);
    fx.setClock(date(8));
    assert.deepEqual(await fx.store.list(), []);
    assert.deepEqual(await fx.store.dreams(), []);
    assert.deepEqual(await fx.store.interests(), []);
});

test('midnight keeps seven local calendar dates and updates decayed category and topic weights', async t => {
    const fx = await fixture(t);
    await fx.append('old');
    fx.setClock(date(2));
    await fx.append('new');
    assert.equal((await fx.store.interests()).find(tag => tag.tag === 'coding').weight, 1.85);
    fx.setClock(date(7));
    assert.equal((await fx.store.list()).length, 2);
    fx.setClock(date(8));
    assert.deepEqual((await fx.store.list()).map(row => row.id), ['new']);
    assert.deepEqual((await fx.store.dreams()).map(row => row.id), ['old']);
    await fx.store.update('old', { feedback: 'ok' });
    assert.equal((await fx.store.dreams())[0].feedback, 'ok');
    assert.equal((await readdir(fx.dir)).includes('2026-12-01.jsonl'), false);
    assert.equal((await fx.store.interests()).find(tag => tag.tag === 'coding').weight,
        Number((0.85 ** 7 + 0.85 ** 6).toFixed(4)));
    assert.ok((await fx.store.interests()).some(item => item.tag === '设计'));
    const restart = fx.reopen();
    assert.deepEqual(await restart.interests(), await fx.store.interests());
    assert.deepEqual(await restart.dreams(), await fx.store.dreams());
});

test('a seeded dream draw is reproducible and spends at most three slots across the expired backlog', async t => {
    async function run() {
        const fx = await fixture(t, 42);
        for (let index = 0; index < 10; index += 1) {
            if (index === 5) fx.setClock(date(2));
            await fx.append('id' + index, { dwellSec: index === 9 ? 600 : 3 });
        }
        await fx.store.update('id9', { decision: 'spoke', utterance: '记住了', feedback: 'ok' });
        fx.setClock(date(9));
        const dreams = await fx.store.dreams();
        assert.equal(dreams.length, 3);
        assert.equal(new Set(dreams.map(row => row.id)).size, 3);
        assert.deepEqual(await fx.reopen().dreams(), dreams);
        return dreams.map(row => row.id);
    }
    const first = await run();
    assert.deepEqual(first, await run());
    assert.ok(first.includes('id9'));
});

test('dream journal evicts oldest selections after reaching two hundred entries', async t => {
    const fx = await fixture(t);
    const sample = await fx.append('fresh');
    const existing = Array.from({ length: 200 }, (_, index) => ({
        ...sample, id: 'dream' + index, dreamedOn: '2026-11-30',
    }));
    await writeFile(path.join(fx.dir, 'dream.jsonl'), existing.map(row => JSON.stringify(row) + '\n').join(''));
    fx.setClock(date(8));
    const dreams = await fx.store.dreams();
    assert.equal(dreams.length, 200);
    assert.ok(dreams.some(row => row.id === 'fresh'));
    assert.ok(!dreams.some(row => row.id === 'dream0'));
});

test('delete a record, dream, interest, day or the full journal, including derived counts after restart', async t => {
    const fx = await fixture(t);
    await fx.append('old');
    fx.setClock(date(8));
    await fx.append('today');
    assert.equal(await fx.store.remove({ id: 'old' }), 1);
    assert.deepEqual(await fx.store.dreams(), []);
    assert.equal((await fx.store.interests()).find(tag => tag.tag === 'coding').weight, 1);
    await fx.store.remove({ id: 'interest:设计' });
    assert.ok(!(await fx.reopen().interests()).some(tag => tag.tag === '设计'));
    fx.setClock(date(8, 13));
    await fx.append('later');
    assert.equal((await fx.store.interests()).find(tag => tag.tag === '设计').weight, 1);
    assert.equal(await fx.store.remove({ id: 'today' }), 1);
    assert.equal(await fx.store.get('today'), null);
    assert.equal(await fx.store.remove({ day: '2026-12-08' }), 1);
    assert.deepEqual(await fx.store.list(), []);
    assert.deepEqual(await fx.store.interests(), []);
    await fx.append('again');
    await fx.store.saveBudget({ dailySpoken: 8 });
    await fx.store.remove({ all: true });
    const restored = fx.reopen();
    assert.deepEqual(await restored.list(), []);
    assert.deepEqual(await restored.dreams(), []);
    assert.deepEqual(await restored.interests(), []);
    assert.equal((await restored.loadBudget()).dailySpoken, 8);
    await assert.rejects(restored.remove({ day: '../outside' }), /Invalid journal day/);
});

test('summaries read like a sentence: app label, short title and joined OCR text', async t => {
    const fx = await fixture(t);
    const row = await fx.append('browser', { app: 'chrome.exe', category: 'browsing', title: '闲鱼 - 闲不住？上闲鱼！ - Google Chrome',
        ocr: '闲 鱼 - 闲 不 住 ？ x ◎ 9 Q 搜 索 宝 贝 iPhone 二 手' });
    assert.equal(row.summary, '主人在 Chrome 里浏览网页：闲鱼 - 闲不住？上闲鱼！；窗口上的字：闲鱼 闲不住？ 搜索宝贝 iPhone 二手');
    const plain = await fx.append('tool', { app: 'SomeTool.exe', ocr: 'x 1 ·' });
    assert.match(plain.summary, /^主人在 SomeTool 里.*：设计文档\.md$/u);
});
