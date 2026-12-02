import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { COMMAND_FILE, RESULT_FILE } from '../game-actions.mjs';
import { createTradeRuntime, receiptAction, TradeJournal } from '../trade-context.mjs';

const OWNER = 'verified-owner-A';
const ITEM = { id: 'lamp', name: '台灯', location: 'inner-counter', owner: 'client', quantity: 1,
    offer: 120, quoteId: 'physical-lamp:120:1' };
const STATE = { ready: true, sessionId: 'reader', saveSlot: 1, runId: 'shop-run', cash: 500, scene: { id: 'store' },
    client: { intent: 'sell', businessComplete: false, visitKey: 'reader:1:shop-run:4' }, items: [ITEM] };
const INTENT = { source: 'auto', decision: 'accept', decisionMode: 'model', action: 'buy', status: 'pending',
    commandId: 'a'.repeat(32), runId: '1:shop-run', sessionId: STATE.sessionId, visitKey: STATE.client.visitKey,
    quoteId: ITEM.quoteId, itemName: ITEM.name, itemId: ITEM.id, price: ITEM.offer, eventId: null };
const RESULT = { ok: true, id: INTENT.commandId, action: 'buy', itemId: ITEM.id, price: ITEM.offer,
    cashBefore: 500, cashAfter: 380, runId: INTENT.runId, eventId: 'reader:5' };

test('an original pre-attestation row blocks resubmission but cannot attribute a receipt to the verified life', () => {
    const journal = new TradeJournal(':memory:', { sharedGameQuotes: true });
    try {
        journal.save('legacy-owner', INTENT);
        journal.recover('legacy-owner', INTENT.runId, RESULT);
        const callback = { type: 'item_bought', amount: ITEM.offer, itemName: ITEM.name, itemId: ITEM.id,
            commandId: INTENT.commandId, readerSession: STATE.sessionId, runId: INTENT.runId, eventId: 'ps-event:reader:5' };
        assert.equal(receiptAction(callback, journal, OWNER).actor, 'unknown');
        assert.deepEqual(journal.recent(OWNER, INTENT.runId), []);
        assert.throws(() => journal.save(OWNER, { ...INTENT, commandId: 'b'.repeat(32) }), { code: 'CL_QUOTE_RESERVED' });
        assert.equal(journal.recent('legacy-owner', INTENT.runId)[0].eventId, RESULT.eventId);
    } finally {
        journal.close();
    }
});

async function reopenAfterIntent(t) {
    const directory = await mkdtemp(join(tmpdir(), 'cl-trade-restart-'));
    const path = join(directory, 'trade-actions.sqlite');
    const original = new TradeJournal(path);
    try { original.save(OWNER, INTENT); } finally { original.close(); }
    const journal = new TradeJournal(path);
    t.after(async () => {
        journal.close();
        await rm(directory, { recursive: true, force: true });
    });
    return { directory, journal };
}

test('a restarted relay cannot publish the same reserved quote before or after the first publication', async t => {
    for (const published of [false, true]) {
        await t.test(published ? 'command already published' : 'reservation committed before publication', async t => {
            const { directory, journal } = await reopenAfterIntent(t);
            const path = join(directory, COMMAND_FILE);
            const originalCommand = JSON.stringify({ id: INTENT.commandId, action: 'buy', visitKey: INTENT.visitKey,
                quoteId: INTENT.quoteId, itemId: INTENT.itemId, runId: INTENT.runId, issuedAt: Date.now() });
            if (published) await writeFile(path, originalCommand);
            let publications = 0;
            const relay = createTradeRuntime({ directory, journal, settleMs: 0,
                access: async () => ({ principal: OWNER, allowed: true, model: true, state: STATE }),
                decide: async () => ({ action: 'accept', reason: 'fixture' }),
                mayPublish: () => { publications++; return false; } });
            await relay.poll();
            await relay.poll();
            await relay.manual('buy', ITEM.id);
            assert.equal(publications, 0, 'neither the auto decision nor manual retry may publish another order');
            assert.deepEqual(journal.recent(OWNER, INTENT.runId).map(row => [row.commandId, row.status]),
                [[INTENT.commandId, 'pending']]);
            if (published) assert.equal(await readFile(path, 'utf8'), originalCommand);
            else await assert.rejects(readFile(path), { code: 'ENOENT' });
        });
    }
});

test('a result left by the mod recovers only its original pending order with matching settlement evidence', async t => {
    const { directory, journal } = await reopenAfterIntent(t);
    const resultPath = join(directory, RESULT_FILE);
    let principal = 'verified-owner-B';
    const relay = createTradeRuntime({ directory, journal,
        access: async () => ({ principal, allowed: true, model: true, state: { ...STATE, client: null } }),
        mayPublish: () => assert.fail('recovery must never submit a command') });
    const persisted = () => journal.recent(OWNER, INTENT.runId)[0];
    const callback = { type: 'item_bought', amount: ITEM.offer, itemName: ITEM.name, itemId: ITEM.id,
        commandId: INTENT.commandId, readerSession: STATE.sessionId, runId: INTENT.runId, eventId: 'ps-event:reader:5' };
    await writeFile(resultPath, JSON.stringify(RESULT));
    await relay.poll();
    assert.equal(persisted().status, 'pending');
    principal = OWNER;
    for (const mismatch of [{ id: 'other' }, { runId: '2:other' }, { eventId: 'other:5' }, { price: 10 },
        { cashAfter: 379 }, { action: 'sell' }, { itemId: 'other' }, { eventId: null }]) {
        await writeFile(resultPath, JSON.stringify({ ...RESULT, ...mismatch }));
        await relay.poll();
        assert.equal(persisted().status, 'pending', JSON.stringify(mismatch));
        assert.equal(receiptAction(callback, journal, OWNER).actor, 'unknown');
    }
    await writeFile(resultPath, JSON.stringify(RESULT));
    await relay.poll();
    await relay.poll();
    assert.deepEqual(journal.recent(OWNER, INTENT.runId).map(row => [row.commandId, row.status, row.eventId]),
        [[INTENT.commandId, 'succeeded', RESULT.eventId]]);
    assert.equal(receiptAction(callback, journal, OWNER).actor, 'self');
    const replay = { ...INTENT, status: 'succeeded', ok: true, cashBefore: 500, cashAfter: 380, eventId: RESULT.eventId };
    journal.save(OWNER, replay);
    assert.throws(() => journal.save(OWNER, { ...replay, eventId: 'reader:6' }), /Missing pending command/);
    assert.equal(journal.history(OWNER, INTENT.runId).length, 1);
    assert.equal(receiptAction(callback, journal, 'verified-owner-B').actor, 'unknown');
});
