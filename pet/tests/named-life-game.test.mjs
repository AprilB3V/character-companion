import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createSave } from '../launcher/instance-saves.mjs';
import { createNamedLifeGame } from '../named-life-game.mjs';

async function fixture(t) {
    const home = await mkdtemp(join(tmpdir(), 'named-game-'));
    t.after(() => rm(home, { recursive: true, force: true }));
    let clock = 1_800_000_000_000;
    const statePath = join(home, 'state.json');
    const reader = 'reader-1';
    const runId = '31:test-run';
    const create = id => createNamedLifeGame({ home, saveId: id, statePath, now: () => clock });
    const [saveA, saveB] = await Promise.all(['人生A', '人生B'].map(name => createSave(home, 'jingjing', name)));
    const a = await create(saveA.id);
    const b = await create(saveB.id);
    const snapshot = (overrides = {}) => writeFile(statePath, JSON.stringify({
        schemaVersion: 1, source: 'probably-stolen', sessionId: reader, ready: true, saveSlot: 31,
        runId: 'test-run', capturedAt: clock, cash: 500, items: [], events: [], eventSequence: 0, ...overrides,
    }));
    const trade = (seq, overrides = {}) => ({ type: 'item_bought', id: reader + ':' + seq, at: clock,
        runId, itemId: 'lamp', itemName: '台灯', amount: 120, ...overrides });
    return { a, b, runId, snapshot, trade, reader, restartA: () => create(saveA.id), advance: ms => clock += ms };
}

test('a visible game run requires an explicit single-life bind and a player-selected post-bind trade', async t => {
    const { a, b, runId, snapshot, trade, reader, restartA, advance } = await fixture(t);
    await snapshot({ events: [trade(1)], eventSequence: 1 });
    const preview = await a.inspect();
    assert.equal(preview.canBind, true);
    assert.equal(preview.cash, null);
    assert.deepEqual(preview.events, []);
    await assert.rejects(a.receipt('ps-event:reader-1:1'), { status: 409 });
    await assert.rejects(a.bind('31:previous'), { status: 409 });
    await a.bind(runId);
    assert.equal((await a.inspect()).cash, 500);
    const old = trade(1);
    advance(1000);
    await snapshot({ cash: 373, eventSequence: 3, events: [old, trade(2), trade(3, { itemName: '纸夹', amount: 7 })] });
    const state = await a.inspect();
    assert.deepEqual(state.events.map(row => row.eventId), ['ps-event:reader-1:2', 'ps-event:reader-1:3']);
    const expected = { eventId: 'ps-event:reader-1:2', type: 'item_bought', runId, itemName: '台灯',
        amount: 120, readerSession: reader, readerSeq: 2 };
    assert.deepEqual(await a.receipt(expected.eventId), expected);
    const restored = await restartA();
    assert.deepEqual(await restored.receipt(expected.eventId), expected);
    assert.deepEqual(await restored.bind(runId), state);
    await assert.rejects(a.receipt('ps-event:reader-1:1'), { status: 409 });
    assert.equal((await b.inspect()).runId, null);
    assert.equal((await b.inspect()).cash, null);
    assert.deepEqual((await b.inspect()).events, []);
    await assert.rejects(b.bind(runId), { status: 409 });
    await assert.rejects(b.receipt(expected.eventId), { status: 409 });
});

test('competing bind requests choose a single owner; another game run cannot silently replace it', async t => {
    const { a, b, runId, snapshot } = await fixture(t);
    await snapshot();
    const results = await Promise.allSettled([a.bind(runId), b.bind(runId)]);
    assert.equal(results.filter(item => item.status === 'fulfilled').length, 1);
    assert.equal(results.find(item => item.status === 'rejected').reason.status, 409);
    const winner = results[0].status === 'fulfilled' ? a : b;
    const other = winner === a ? b : a;
    await snapshot({ runId: 'different', cash: 9999 });
    assert.equal((await winner.inspect()).cash, null);
    await assert.rejects(winner.bind('31:different'), { status: 409 });
    assert.equal((await other.bind('31:different')).cash, 9999);
});

test('bad, stale and different-source snapshots cannot supply a run or receipt', async t => {
    const { a, runId, snapshot, trade, advance } = await fixture(t);
    assert.equal((await a.inspect()).ready, false);
    for (const overrides of [{ source: 'player' }, { runId: 'slot-31' }, { eventSequence: -2 }, { ready: false }]) {
        await snapshot(overrides);
        assert.equal((await a.inspect()).ready, false);
    }
    await snapshot();
    await a.bind(runId);
    advance(10);
    await snapshot({ eventSequence: 4, events: [trade(1, { runId: '99:wrong' }), trade(2, { id: 'elsewhere:2' }),
        trade(3, { type: 'rent_paid' }), trade(4), trade(4, { itemName: '伪造' }), trade(5)] });
    assert.deepEqual((await a.inspect()).events, []);
    await snapshot({ sessionId: 'reader-2', eventSequence: 1, events: [trade(1, { id: 'reader-2:1' })] });
    assert.equal((await a.receipt('ps-event:reader-2:1')).readerSeq, 1);
    advance(15001);
    assert.equal((await a.inspect()).cash, null);
    await assert.rejects(a.receipt('ps-event:reader-2:1'), { status: 409 });
});
